// 柚白 AI 可控写入通用提案底座
// 严格遵循：
// 1. AI 工具只能 propose_* 落 AiActionProposal（PENDING），绝不直接写业务表。
// 2. 只有用户点击前端确认卡后，经 POST /api/v2/ai/actions/:id/confirm 二次鉴权 + 原子幂等锁 + 乐观锁校验，
//    并在单事务内复用正式业务写入函数落库，同时记录 [柚白] 来源前缀到正式业务审计表。
// 3. confirm 请求体严格白名单，绝不接受前端回传的品项数量/面额/门店/日期等业务 payload。
import { Router } from 'express'
import crypto from 'node:crypto'
import { prisma, dbReady } from './pg.js'
import {
  canAccessTransferStore,
  canUseAiAssistant,
  hasInventoryTransferAll,
  hasModuleAccess,
  isSuperUser,
  MODULE_KEYS,
} from '../shared/accountPermissions.js'
import {
  assertOperatingStore as defaultAssertOperatingStore,
  assertOperatingStores as defaultAssertOperatingStores,
} from './store-operation-policy.js'
import {
  findActiveTransferItem,
  itemRows,
  maybeAlertLowStock as defaultMaybeAlertLowStock,
  serializeTransfer,
  transferItemCreates,
} from './v2.js'
import { canCreate as canCreateApproval } from './approvals-core.js'
import { createApprovalDraftInTx } from './approvals.js'
import { deleteAssetData as defaultDeleteAssetData } from './asset-storage.js'
import {
  assertDailyInventoryStoreAccess,
  commitDailyCashClosing,
  commitDailyCashOpening,
  commitDailyCashRevise,
  commitDailyInventoryDraft,
  commitDailyInventoryRevise,
  commitDailyInventorySubmit,
  formatDailyDateOnly,
  getShanghaiNow as defaultGetShanghaiNow,
} from './daily-inventory.js'

export const ACTION_TYPES = Object.freeze({
  DAILY_INVENTORY_COUNT: 'daily_inventory_count',
  DAILY_CASH_COUNT: 'daily_cash_count',
  STORE_WASTE: 'store_waste',
  TRANSFER_DRAFT: 'transfer_draft',
  REIMBURSEMENT_DRAFT: 'reimbursement_draft',
})

export const LEGAL_INVOICE_TITLE_KEYWORD = '北京三三得久'
export const EXPENSE_TYPES = Object.freeze(['餐饮', '交通', '办公', '物料', '其他'])

export function hasReimbursementDraftAccess(user) {
  return Boolean(
    user
    && user.status !== 'disabled'
    && hasModuleAccess(user, MODULE_KEYS.APPROVAL)
    && canCreateApproval(user),
  )
}

export function evaluateInvoiceTitleMatch(rawCompanyName) {
  const clean = String(rawCompanyName ?? '').replace(/\u3000/g, ' ').trim()
  if (!clean) {
    return {
      status: 'missing_title',
      label: '无公司抬头',
      matched: false,
      companyName: '',
      warning: '票据未识别到购买方公司抬头，请确认是否属合规可报销票据后在审批中心核对提交。',
    }
  }
  const normalized = clean
    .replace(/\s+/g, '')
    .replace(/[（）()]/g, (ch) => (ch === '（' ? '(' : ch === '）' ? ')' : ch))
  if (normalized.includes(LEGAL_INVOICE_TITLE_KEYWORD)) {
    return {
      status: 'matched',
      label: '抬头一致',
      matched: true,
      companyName: clean,
      warning: '',
    }
  }
  return {
    status: 'mismatch',
    label: '抬头不符',
    matched: false,
    companyName: clean,
    warning: `发票抬头为「${clean}」，与法定抬头「${LEGAL_INVOICE_TITLE_KEYWORD}」不符，请核对是否允许报销。`,
  }
}

export function formatReimbursementDraftRemark({
  userRemark = '',
  sellerName = '',
  invoiceNo = '',
  titleCheck = null,
  duplicateWarning = null,
} = {}) {
  const parts = []
  if (titleCheck?.status === 'mismatch') {
    parts.push(`抬头不符(${titleCheck.companyName})`)
  } else if (titleCheck?.status === 'missing_title') {
    parts.push('无公司抬头')
  }
  const cleanSeller = String(sellerName || '').trim()
  if (cleanSeller) parts.push(`销方:${cleanSeller}`)
  const cleanInvoiceNo = String(invoiceNo || '').trim()
  if (cleanInvoiceNo) parts.push(`发票号:${cleanInvoiceNo}`)
  if (duplicateWarning?.matchedRequestNo) {
    parts.push(`疑似重复:${duplicateWarning.matchedRequestNo}`)
  }
  const cleanUserRemark = String(userRemark ?? '')
    .replace(/^\s*\[柚白\]\s*/g, '')
    .trim()
  if (cleanUserRemark) parts.push(cleanUserRemark)
  const body = parts.join('；') || '拍票存报销草稿'
  return `${YOUBAI_AUDIT_PREFIX}${body}`.slice(0, 500)
}

/** 清理仍未绑定审批单（requestId: null）的孤儿附件记录及 COS 对象 */
export async function cleanupOrphanReimbursementAttachments({
  db = prisma,
  attachmentIds = [],
  deleteAsset = defaultDeleteAssetData,
} = {}) {
  const cleanIds = [...new Set((Array.isArray(attachmentIds) ? attachmentIds : []).map((v) => String(v || '').trim()).filter(Boolean))]
  if (cleanIds.length === 0 || !db?.approvalAttachment) return { deletedCount: 0 }
  try {
    const rows = await db.approvalAttachment.findMany({
      where: { id: { in: cleanIds }, requestId: null },
      select: { id: true, storageProvider: true, storageKey: true },
    })
    if (!Array.isArray(rows) || rows.length === 0) return { deletedCount: 0 }
    const targetIds = rows.map((r) => r.id)
    const deleted = await db.approvalAttachment.deleteMany({
      where: { id: { in: targetIds }, requestId: null },
    })
    for (const row of rows) {
      if (row.storageProvider === 'cos' && row.storageKey && typeof deleteAsset === 'function') {
        await Promise.resolve(deleteAsset(row.storageKey)).catch(() => {})
      }
    }
    return { deletedCount: Number(deleted?.count ?? targetIds.length) || 0 }
  } catch (err) {
    console.warn('[ai-actions] cleanupOrphanReimbursementAttachments failed:', err?.message || err)
    return { deletedCount: 0 }
  }
}

/** 惰性过期并清理本人 EXPIRED/CANCELLED 报销草稿提案残留的未绑定附件 */
export async function cleanupUserExpiredReimbursementAttachments({
  db = prisma,
  userId = '',
  now = new Date(),
  deleteAsset = defaultDeleteAssetData,
} = {}) {
  const cleanUserId = String(userId || '').trim()
  if (!cleanUserId || !db?.aiActionProposal) return { deletedCount: 0 }
  try {
    await db.aiActionProposal.updateMany({
      where: {
        userId: cleanUserId,
        actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
        status: 'PENDING',
        expiresAt: { lte: now },
      },
      data: {
        status: 'EXPIRED',
        errorCode: 'PROPOSAL_EXPIRED',
        errorMessage: TERMINAL_MESSAGES.EXPIRED,
        updatedAt: now,
      },
    })
    const staleProposals = await db.aiActionProposal.findMany({
      where: {
        userId: cleanUserId,
        actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
        status: { in: ['EXPIRED', 'CANCELLED'] },
      },
      select: { payloadJson: true },
      orderBy: { updatedAt: 'desc' },
      take: 30,
    })
    const orphanIds = []
    for (const p of staleProposals || []) {
      const ids = p?.payloadJson?.attachmentIds
      if (Array.isArray(ids)) {
        for (const aid of ids) {
          const cleanAid = String(aid || '').trim()
          if (cleanAid) orphanIds.push(cleanAid)
        }
      }
    }
    if (orphanIds.length === 0) return { deletedCount: 0 }
    return cleanupOrphanReimbursementAttachments({ db, attachmentIds: orphanIds, deleteAsset })
  } catch (err) {
    console.warn('[ai-actions] cleanupUserExpiredReimbursementAttachments failed:', err?.message || err)
    return { deletedCount: 0 }
  }
}

export const DEFAULT_PROPOSAL_TTL_MS = 15 * 60 * 1000
export const EXECUTING_STALE_MS = 60 * 1000
export const YOUBAI_AUDIT_PREFIX = '[柚白] '

export function hasStoreWasteModuleAccess(user) {
  if (!user || user.status === 'disabled' || user.role === 'public') return false
  return hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER) || hasModuleAccess(user, MODULE_KEYS.INVENTORY_PURCHASE)
}

export function isStoreWasteManager(user) {
  return Boolean(user && user.status !== 'disabled' && (isSuperUser(user) || user.role === 'manager'))
}

export function canStoreWasteAccessStore(user, storeKey) {
  const cleanKey = String(storeKey || '').trim()
  if (!cleanKey || !user || user.status === 'disabled' || user.role === 'public') return false
  if (isSuperUser(user)) return true
  return Array.isArray(user.storeKeys) && user.storeKeys.includes(cleanKey)
}

export function formatStoreWasteAuditReason(rawReason) {
  const clean = String(rawReason ?? '')
    .replace(/^\s*\[柚白\]\s*/g, '')
    .trim()
  if (!clean) return ''
  return `${YOUBAI_AUDIT_PREFIX}${clean}`.slice(0, 100)
}

export function hasTransferDraftModuleAccess(user) {
  if (!user || user.status === 'disabled' || user.role === 'public') return false
  return hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER)
}

export function canCreateTransferDraftForStore(user, toStoreKey) {
  const cleanKey = String(toStoreKey || '').trim()
  if (!cleanKey || !hasTransferDraftModuleAccess(user)) return false
  return hasInventoryTransferAll(user) || canAccessTransferStore(user, cleanKey)
}

export function formatTransferDraftNote(rawNote) {
  const clean = String(rawNote ?? '')
    .replace(/^\s*\[柚白\]\s*/g, '')
    .trim()
  return `${YOUBAI_AUDIT_PREFIX}${clean || 'AI 调拨草稿'}`.slice(0, 200)
}

export const RECOVERABLE_CONFIRM_ERROR_CODES = Object.freeze(new Set([
  'EARLY_CONFIRM_REQUIRED',
  'DIFF_REASON_REQUIRED',
  'REASON_REQUIRED',
]))

const CONFLICT_ERROR_CODES = Object.freeze(new Set([
  'CONFLICT_STALE_DATA',
  'ALREADY_SUBMITTED',
]))

const TERMINAL_MESSAGES = Object.freeze({
  CONFIRMED: '该提案已确认录入，请勿重复操作',
  CANCELLED: '该提案已取消，如需录入请重新告知柚白生成',
  EXPIRED: '该提案已超过 15 分钟有效期，请重新生成确认卡',
  IN_PROGRESS: '该提案正在录入中，请勿重复点击',
  STALE_EXECUTING: '上次执行异常中断，请前往盘点页核实后再重新生成提案',
  CONFLICTED: '对应业务单据已发生变化，请重新生成确认卡后再录入',
  FAILED: '该提案执行失败，请检查后重新生成确认卡',
})

function makeHttpError(message, status = 400, code = '', extra = null) {
  const err = new Error(message)
  err.status = status
  if (code) err.code = code
  if (extra) err.extra = extra
  return err
}

function toDateOnly(dateStr) {
  const clean = String(dateStr || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    throw makeHttpError('业务日期格式无效', 400, 'INVALID_DATE')
  }
  const d = new Date(`${clean}T00:00:00.000Z`)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== clean) {
    throw makeHttpError('业务日期无效', 400, 'INVALID_DATE')
  }
  return d
}

function toIso(value) {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function serializeActionProposalForClient(row) {
  if (!row) return null
  return {
    id: row.id,
    actionType: row.actionType,
    status: row.status,
    storeKey: row.storeKey,
    storeName: row.storeName || row.storeKey,
    businessDate: formatDailyDateOnly(row.businessDate),
    preview: row.previewJson ?? null,
    result: row.resultJson ?? null,
    errorCode: row.errorCode || '',
    errorMessage: row.errorMessage || '',
    source: row.source || 'youbai',
    conversationId: row.conversationId || null,
    messageId: row.messageId || null,
    expiresAt: toIso(row.expiresAt),
    confirmedAt: toIso(row.confirmedAt),
    cancelledAt: toIso(row.cancelledAt),
    createdAt: toIso(row.createdAt),
  }
}

export function extractConfirmWhitelist(rawBody) {
  const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}
  const commitMode = body.commitMode === 'draft' || body.commitMode === 'submit'
    ? body.commitMode
    : undefined
  return {
    earlyConfirmed: body.earlyConfirmed === true,
    diffReason: typeof body.diffReason === 'string' ? body.diffReason.trim().slice(0, 300) : undefined,
    reviseReason: typeof body.reviseReason === 'string' ? body.reviseReason.trim().slice(0, 300) : undefined,
    commitMode,
  }
}

export function createAiActionStore({
  db = prisma,
  isDbReady = dbReady,
  nowMs = () => Date.now(),
  ttlMs = DEFAULT_PROPOSAL_TTL_MS,
  executingStaleMs = EXECUTING_STALE_MS,
  deleteAsset = defaultDeleteAssetData,
} = {}) {
  const assertReady = () => {
    if (typeof isDbReady === 'function' && !isDbReady()) {
      throw makeHttpError('数据库未配置，暂无法生成待确认提案', 503, 'DB_UNAVAILABLE')
    }
  }

  return {
    getDb() {
      return db
    },

    async createProposal({
      actionType,
      user,
      storeKey,
      storeName = '',
      businessDate,
      baseVersion = 0,
      baseSnapshotJson = null,
      payloadJson,
      previewJson,
      idempotencyKey = null,
      conversationId = null,
      messageId = null,
    }) {
      assertReady()
      const userId = String(user?.id || '').trim()
      if (!userId) throw makeHttpError('缺少操作人身份', 401, 'UNAUTHORIZED')
      const now = new Date(nowMs())
      const expiresAt = new Date(nowMs() + ttlMs)
      const id = `act_${crypto.randomUUID()}`
      const cleanIdem = idempotencyKey ? String(idempotencyKey).trim().slice(0, 128) : null

      if (cleanIdem) {
        const existing = await db.aiActionProposal.findUnique({ where: { idempotencyKey: cleanIdem } })
        if (existing) return existing
      }

      return db.aiActionProposal.create({
        data: {
          id,
          actionType: String(actionType || ''),
          status: 'PENDING',
          userId,
          username: String(user?.username || ''),
          userRole: String(user?.role || ''),
          storeKey: String(storeKey || '').trim(),
          storeName: String(storeName || storeKey || '').trim(),
          businessDate: businessDate instanceof Date ? businessDate : toDateOnly(businessDate),
          idempotencyKey: cleanIdem,
          baseVersion: baseVersion === null || baseVersion === undefined ? null : Number(baseVersion),
          baseSnapshotJson,
          payloadJson,
          previewJson,
          source: 'youbai',
          conversationId: conversationId ? String(conversationId).trim().slice(0, 128) : null,
          messageId: messageId ? String(messageId).trim().slice(0, 128) : null,
          expiresAt,
          createdAt: now,
          updatedAt: now,
        },
      })
    },

    async getProposalById(id) {
      assertReady()
      const cleanId = String(id || '').trim()
      if (!cleanId) return null
      return db.aiActionProposal.findUnique({ where: { id: cleanId } })
    },

    async listUserPendingProposals(userId, { limit = 10 } = {}) {
      assertReady()
      const cleanUserId = String(userId || '').trim()
      if (!cleanUserId) return []
      const now = new Date(nowMs())
      // 惰性将已过期的 PENDING 提案标记为 EXPIRED
      const expiredRes = await db.aiActionProposal.updateMany({
        where: {
          userId: cleanUserId,
          status: 'PENDING',
          expiresAt: { lte: now },
        },
        data: {
          status: 'EXPIRED',
          errorCode: 'PROPOSAL_EXPIRED',
          errorMessage: TERMINAL_MESSAGES.EXPIRED,
          updatedAt: now,
        },
      })
      if (expiredRes?.count > 0) {
        await cleanupUserExpiredReimbursementAttachments({ db, userId: cleanUserId, now, deleteAsset }).catch(() => {})
      }
      return db.aiActionProposal.findMany({
        where: {
          userId: cleanUserId,
          status: 'PENDING',
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
        take: Math.max(1, Math.min(20, Number(limit) || 10)),
      })
    },

    async listUserProposalsByIdsOrMessageIds(userId, { proposalIds = [], messageIds = [] } = {}) {
      assertReady()
      const cleanUserId = String(userId || '').trim()
      if (!cleanUserId) return []
      const cleanPropIds = [...new Set((proposalIds || []).map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 100)
      const cleanMsgIds = [...new Set((messageIds || []).map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 100)
      if (cleanPropIds.length === 0 && cleanMsgIds.length === 0) return []
      const orClauses = []
      if (cleanPropIds.length > 0) orClauses.push({ id: { in: cleanPropIds } })
      if (cleanMsgIds.length > 0) orClauses.push({ messageId: { in: cleanMsgIds } })
      const now = new Date(nowMs())
      // 惰性将已过期的 PENDING 提案标记为 EXPIRED
      await db.aiActionProposal.updateMany({
        where: {
          userId: cleanUserId,
          status: 'PENDING',
          expiresAt: { lte: now },
          OR: orClauses,
        },
        data: {
          status: 'EXPIRED',
          errorCode: 'PROPOSAL_EXPIRED',
          errorMessage: TERMINAL_MESSAGES.EXPIRED,
          updatedAt: now,
        },
      })
      return db.aiActionProposal.findMany({
        where: {
          userId: cleanUserId,
          OR: orClauses,
        },
        orderBy: { createdAt: 'asc' },
      })
    },

    async claimForExecution(id, userId) {
      assertReady()
      const cleanId = String(id || '').trim()
      const cleanUserId = String(userId || '').trim()
      const now = new Date(nowMs())

      // 原子幂等抢锁：仅本人 + PENDING + 未过期 才能进入 EXECUTING
      const claimed = await db.aiActionProposal.updateMany({
        where: {
          id: cleanId,
          userId: cleanUserId,
          status: 'PENDING',
          expiresAt: { gt: now },
        },
        data: {
          status: 'EXECUTING',
          errorCode: '',
          errorMessage: '',
          updatedAt: now,
        },
      })

      if (claimed.count === 1) {
        const proposal = await db.aiActionProposal.findUnique({ where: { id: cleanId } })
        return { claimed: true, proposal }
      }

      const row = await db.aiActionProposal.findUnique({ where: { id: cleanId } })
      // 不泄露他人提案的存在性
      if (!row || row.userId !== cleanUserId) {
        return { claimed: false, reason: 'NOT_FOUND', proposal: null }
      }

      if (row.status === 'PENDING' && new Date(row.expiresAt).getTime() <= now.getTime()) {
        await db.aiActionProposal.updateMany({
          where: { id: cleanId, userId: cleanUserId, status: 'PENDING', expiresAt: { lte: now } },
          data: {
            status: 'EXPIRED',
            errorCode: 'PROPOSAL_EXPIRED',
            errorMessage: TERMINAL_MESSAGES.EXPIRED,
            updatedAt: now,
          },
        })
        const updated = await db.aiActionProposal.findUnique({ where: { id: cleanId } })
        if (updated?.actionType === ACTION_TYPES.REIMBURSEMENT_DRAFT) {
          await cleanupOrphanReimbursementAttachments({
            db,
            attachmentIds: updated?.payloadJson?.attachmentIds || [],
            deleteAsset,
          }).catch(() => {})
        }
        return { claimed: false, reason: 'EXPIRED', proposal: updated }
      }

      if (row.status === 'EXECUTING') {
        const updatedAtMs = row.updatedAt ? new Date(row.updatedAt).getTime() : 0
        if (now.getTime() - updatedAtMs > executingStaleMs) {
          await db.aiActionProposal.updateMany({
            where: { id: cleanId, userId: cleanUserId, status: 'EXECUTING' },
            data: {
              status: 'FAILED',
              errorCode: 'EXECUTION_STALE_TIMEOUT',
              errorMessage: TERMINAL_MESSAGES.STALE_EXECUTING,
              updatedAt: now,
            },
          })
          const updated = await db.aiActionProposal.findUnique({ where: { id: cleanId } })
          return { claimed: false, reason: 'STALE_EXECUTING', proposal: updated }
        }
        return { claimed: false, reason: 'IN_PROGRESS', proposal: row }
      }

      return { claimed: false, reason: row.status || 'UNKNOWN', proposal: row }
    },

    async completeInTx(tx, id, { resultJson }) {
      const now = new Date(nowMs())
      return tx.aiActionProposal.update({
        where: { id },
        data: {
          status: 'CONFIRMED',
          confirmedAt: now,
          resultJson,
          errorCode: '',
          errorMessage: '',
          updatedAt: now,
        },
      })
    },

    async resetToPending(id) {
      const now = new Date(nowMs())
      await db.aiActionProposal.updateMany({
        where: { id, status: 'EXECUTING' },
        data: { status: 'PENDING', updatedAt: now },
      })
      return db.aiActionProposal.findUnique({ where: { id } })
    },

    async markTerminalError(id, { status = 'FAILED', errorCode = '', errorMessage = '' }) {
      const now = new Date(nowMs())
      await db.aiActionProposal.updateMany({
        where: { id, status: 'EXECUTING' },
        data: {
          status,
          errorCode: String(errorCode || ''),
          errorMessage: String(errorMessage || '').slice(0, 300),
          updatedAt: now,
        },
      })
      return db.aiActionProposal.findUnique({ where: { id } })
    },

    async cancelProposal(id, userId) {
      assertReady()
      const cleanId = String(id || '').trim()
      const cleanUserId = String(userId || '').trim()
      const now = new Date(nowMs())

      const updated = await db.aiActionProposal.updateMany({
        where: {
          id: cleanId,
          userId: cleanUserId,
          status: 'PENDING',
        },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          updatedAt: now,
        },
      })

      const row = await db.aiActionProposal.findUnique({ where: { id: cleanId } })
      if (!row || row.userId !== cleanUserId) {
        return { cancelled: false, reason: 'NOT_FOUND', proposal: null }
      }
      if (updated.count === 1) {
        if (row.actionType === ACTION_TYPES.REIMBURSEMENT_DRAFT) {
          await cleanupOrphanReimbursementAttachments({
            db,
            attachmentIds: row?.payloadJson?.attachmentIds || [],
            deleteAsset,
          }).catch(() => {})
        }
        return { cancelled: true, reason: 'CANCELLED', proposal: row }
      }
      return { cancelled: false, reason: row.status || 'UNKNOWN', proposal: row }
    },
  }
}

export function createDefaultActionExecutors({
  db = prisma,
  getShanghaiNow = defaultGetShanghaiNow,
  ensureTemplates = undefined,
  assertOperatingStore = defaultAssertOperatingStore,
  assertOperatingStores = defaultAssertOperatingStores,
  nowMs = () => Date.now(),
} = {}) {
  return {
    async [ACTION_TYPES.DAILY_INVENTORY_COUNT]({ tx, user, proposal, confirmInput }) {
      if (!hasModuleAccess(user, MODULE_KEYS.INVENTORY_DAILY_COUNT)) {
        throw makeHttpError('当前账号无每日盘点权限', 403, 'MODULE_FORBIDDEN')
      }
      const payload = proposal.payloadJson || {}
      const storeKey = assertDailyInventoryStoreAccess(user, proposal.storeKey)
      if (payload.storeKey && payload.storeKey !== storeKey) {
        throw makeHttpError('提案门店信息异常', 400, 'INVALID_PROPOSAL_PAYLOAD')
      }
      const dateStr = String(payload.dateStr || formatDailyDateOnly(proposal.businessDate))
      const records = Array.isArray(payload.records) ? payload.records : []
      if (records.length === 0) {
        throw makeHttpError('提案盘点明细为空', 400, 'EMPTY_RECORDS')
      }
      const now = getShanghaiNow()
      const defaultMode = payload.defaultMode === 'revise'
        ? 'revise'
        : (payload.defaultMode === 'submit' ? 'submit' : 'draft')
      const allowModeSwitch = Boolean(payload.allowModeSwitch)

      let effectiveMode = defaultMode
      if (defaultMode === 'revise') {
        effectiveMode = 'revise'
      } else if (allowModeSwitch && confirmInput.commitMode) {
        effectiveMode = confirmInput.commitMode
      }

      const commonArgs = {
        db,
        tx,
        user,
        storeKey,
        date: dateStr,
        records,
        expectedVersion: proposal.baseVersion,
        sourcePrefix: YOUBAI_AUDIT_PREFIX,
        now,
        ...(ensureTemplates ? { ensureTemplates } : {}),
      }

      if (effectiveMode === 'draft') {
        const res = await commitDailyInventoryDraft(commonArgs)
        return {
          mode: 'draft',
          action: 'draft',
          sheetId: res.sheet.id,
          storeKey: res.sheet.storeKey,
          storeName: proposal.storeName || storeKey,
          date: formatDailyDateOnly(res.sheet.date),
          status: res.sheet.status,
          savedCount: res.savedCount,
          version: res.sheet.version,
          auditId: null,
          auditReason: `${YOUBAI_AUDIT_PREFIX}保存盘点草稿`,
          source: 'youbai',
        }
      }

      if (effectiveMode === 'revise') {
        const reviseReason = confirmInput.reviseReason !== undefined && confirmInput.reviseReason !== ''
          ? confirmInput.reviseReason
          : String(payload.reason || '').trim()
        const res = await commitDailyInventoryRevise({
          ...commonArgs,
          reason: reviseReason,
        })
        return {
          mode: 'revise',
          action: res.audit.action,
          sheetId: res.sheet.id,
          storeKey: res.sheet.storeKey,
          storeName: proposal.storeName || storeKey,
          date: formatDailyDateOnly(res.sheet.date),
          status: res.sheet.status,
          savedCount: records.length,
          version: res.sheet.version,
          auditId: res.audit.id,
          auditReason: res.audit.reason,
          source: 'youbai',
        }
      }

      const res = await commitDailyInventorySubmit({
        ...commonArgs,
        earlyConfirmed: confirmInput.earlyConfirmed === true,
        reason: String(payload.reason || '').trim(),
      })
      return {
        mode: 'submit',
        action: res.action,
        sheetId: res.sheet.id,
        storeKey: res.sheet.storeKey,
        storeName: proposal.storeName || storeKey,
        date: formatDailyDateOnly(res.sheet.date),
        status: res.sheet.status,
        savedCount: records.length,
        version: res.sheet.version,
        auditId: res.audit.id,
        auditReason: res.audit.reason,
        source: 'youbai',
      }
    },

    async [ACTION_TYPES.DAILY_CASH_COUNT]({ tx, user, proposal, confirmInput }) {
      if (!hasModuleAccess(user, MODULE_KEYS.INVENTORY_DAILY_COUNT)) {
        throw makeHttpError('当前账号无每日盘点权限', 403, 'MODULE_FORBIDDEN')
      }
      const payload = proposal.payloadJson || {}
      const storeKey = assertDailyInventoryStoreAccess(user, proposal.storeKey)
      if (payload.storeKey && payload.storeKey !== storeKey) {
        throw makeHttpError('提案门店信息异常', 400, 'INVALID_PROPOSAL_PAYLOAD')
      }
      const dateStr = String(payload.dateStr || formatDailyDateOnly(proposal.businessDate))
      const shift = payload.shift === 'opening' || payload.shift === 'closing' || payload.shift === 'revise'
        ? payload.shift
        : ''
      if (!shift) {
        throw makeHttpError('现金盘点班次无效', 400, 'INVALID_CASH_SHIFT')
      }

      const effectiveDiffReason = confirmInput.diffReason !== undefined && confirmInput.diffReason !== ''
        ? confirmInput.diffReason
        : (payload.diffReason !== undefined && payload.diffReason !== null ? String(payload.diffReason).trim() : undefined)

      const now = getShanghaiNow()
      const commonArgs = {
        db,
        tx,
        user,
        storeKey,
        date: dateStr,
        expectedVersion: proposal.baseVersion,
        sourcePrefix: YOUBAI_AUDIT_PREFIX,
        now,
      }

      if (shift === 'opening') {
        const res = await commitDailyCashOpening({
          ...commonArgs,
          breakdown: payload.breakdown,
          diffReason: effectiveDiffReason,
          reason: String(payload.reason || '').trim(),
        })
        return {
          shift: 'opening',
          action: res.action,
          cashCountId: res.row.id,
          storeKey: res.row.storeKey,
          storeName: proposal.storeName || storeKey,
          date: formatDailyDateOnly(res.row.date),
          openingCents: res.row.openingCents,
          closingCents: res.row.closingCents,
          diffCents: res.row.diffCents,
          diffReason: res.row.diffReason || '',
          version: res.row.version,
          auditId: res.audit.id,
          auditReason: res.audit.reason,
          source: 'youbai',
        }
      }

      if (shift === 'closing') {
        const res = await commitDailyCashClosing({
          ...commonArgs,
          breakdown: payload.breakdown,
          diffReason: effectiveDiffReason ?? '',
          reason: String(payload.reason || '').trim(),
        })
        return {
          shift: 'closing',
          action: res.action,
          cashCountId: res.row.id,
          storeKey: res.row.storeKey,
          storeName: proposal.storeName || storeKey,
          date: formatDailyDateOnly(res.row.date),
          openingCents: res.row.openingCents,
          closingCents: res.row.closingCents,
          diffCents: res.row.diffCents,
          diffReason: res.row.diffReason || '',
          version: res.row.version,
          auditId: res.audit.id,
          auditReason: res.audit.reason,
          source: 'youbai',
        }
      }

      const effectiveReviseReason = confirmInput.reviseReason !== undefined && confirmInput.reviseReason !== ''
        ? confirmInput.reviseReason
        : String(payload.reason || '').trim()
      const res = await commitDailyCashRevise({
        ...commonArgs,
        openingBreakdown: payload.openingBreakdown,
        closingBreakdown: payload.closingBreakdown,
        diffReason: effectiveDiffReason,
        reviseReason: effectiveReviseReason,
      })
      return {
        shift: 'revise',
        targetShift: payload.targetShift || (payload.closingBreakdown ? 'closing' : 'opening'),
        action: 'admin_revise',
        cashCountId: res.row.id,
        storeKey: res.row.storeKey,
        storeName: proposal.storeName || storeKey,
        date: formatDailyDateOnly(res.row.date),
        openingCents: res.row.openingCents,
        closingCents: res.row.closingCents,
        diffCents: res.row.diffCents,
        diffReason: res.row.diffReason || '',
        version: res.row.version,
        auditId: res.audit.id,
        auditReason: res.audit.reason,
        source: 'youbai',
      }
    },

    async [ACTION_TYPES.STORE_WASTE]({ tx, user, proposal }) {
      if (!hasStoreWasteModuleAccess(user)) {
        throw makeHttpError('当前账号无门店库存/报损模块权限', 403, 'MODULE_FORBIDDEN')
      }
      if (!isStoreWasteManager(user)) {
        throw makeHttpError('仅店长/管理员/开发者可执行门店报损', 403, 'MANAGER_REQUIRED')
      }
      const storeKey = String(proposal.storeKey || '').trim()
      if (!canStoreWasteAccessStore(user, storeKey)) {
        throw makeHttpError('当前账号无权操作该门店库存', 403, 'STORE_FORBIDDEN')
      }
      const payload = proposal.payloadJson || {}
      if (payload.storeKey && payload.storeKey !== storeKey) {
        throw makeHttpError('提案门店信息异常', 400, 'INVALID_PROPOSAL_PAYLOAD')
      }
      const items = Array.isArray(payload.items) ? payload.items : []
      if (items.length === 0 || items.length > 50) {
        throw makeHttpError('报损货品明细无效', 400, 'INVALID_PROPOSAL_PAYLOAD')
      }

      const snapItems = Array.isArray(proposal.baseSnapshotJson?.items) ? proposal.baseSnapshotJson.items : []
      const snapMap = new Map(snapItems.map((s) => [String(s.itemId || '').trim(), s]))
      for (const it of items) {
        const itemId = String(it?.itemId || '').trim()
        const snap = snapMap.get(itemId)
        if (!itemId || !snap || !Number.isInteger(Number(snap.expectedQuantity))) {
          throw makeHttpError('报损提案缺少库存快照，请重新生成报损提案', 409, 'CONFLICT_STALE_DATA')
        }
      }

      await assertOperatingStore(tx, storeKey, { lock: true })

      const sortedItems = [...items].sort((a, b) => String(a.itemId).localeCompare(String(b.itemId)))
      const seenIds = new Set()
      const operator = String(user?.username || user?.id || '')
      const now = new Date(nowMs())
      const records = []
      let totalQuantity = 0

      for (const it of sortedItems) {
        const itemId = String(it.itemId || '').trim()
        if (seenIds.has(itemId)) {
          throw makeHttpError('报损提案存在重复货品', 400, 'INVALID_PROPOSAL_PAYLOAD')
        }
        seenIds.add(itemId)

        const quantity = Number(it.quantity)
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999999) {
          throw makeHttpError('报损数量应为正整数', 400, 'INVALID_WASTE_QUANTITY')
        }
        const auditReason = formatStoreWasteAuditReason(it.reason)
        if (!auditReason) {
          throw makeHttpError('报损原因不能为空', 400, 'WASTE_REASON_REQUIRED')
        }

        const snap = snapMap.get(itemId)
        const expectedQuantity = Number(snap.expectedQuantity)
        const expectedUpdatedAtIso = snap.expectedUpdatedAt ? toIso(snap.expectedUpdatedAt) : null
        const itemName = String(it.itemName || snap.itemName || itemId)

        const bal = await tx.stockBalance.findUnique({ where: { storeKey_itemId: { storeKey, itemId } } })
        const currentQty = bal ? Number(bal.quantity) : null
        const currentUpdatedAtIso = bal?.updatedAt ? toIso(bal.updatedAt) : null
        if (
          !bal
          || currentQty !== expectedQuantity
          || (expectedUpdatedAtIso && currentUpdatedAtIso !== expectedUpdatedAtIso)
        ) {
          throw makeHttpError(
            `「${itemName}」库存已发生变化（提案时 ${expectedQuantity}，当前 ${bal ? bal.quantity : 0}），已拦截防误扣，请重新向柚白发起报损提案`,
            409,
            'CONFLICT_STALE_DATA',
          )
        }
        if (currentQty < quantity) {
          throw makeHttpError(`「${itemName}」当前库存不足（${currentQty}），无法报损 ${quantity}`, 409, 'CONFLICT_STALE_DATA')
        }

        const newQuantity = currentQty - quantity
        const casWhere = {
          storeKey,
          itemId,
          quantity: expectedQuantity,
          ...(expectedUpdatedAtIso ? { updatedAt: new Date(expectedUpdatedAtIso) } : {}),
        }
        const updated = await tx.stockBalance.updateMany({
          where: casWhere,
          data: { quantity: newQuantity, updatedAt: now },
        })
        if (updated.count !== 1) {
          throw makeHttpError(
            `「${itemName}」库存正被其他操作更新，已拦截防误扣，请重新向柚白发起报损提案`,
            409,
            'CONFLICT_STALE_DATA',
          )
        }

        const wrId = `wr-${crypto.randomUUID().slice(0, 12)}`
        const slId = `sl-${crypto.randomUUID().slice(0, 12)}`
        await tx.wasteRecord.create({
          data: {
            id: wrId,
            storeKey,
            itemId,
            quantity,
            reason: auditReason,
            operator,
          },
        })
        await tx.stockLedger.create({
          data: {
            id: slId,
            storeKey,
            itemId,
            change: -quantity,
            balance: newQuantity,
            type: 'waste',
            refId: wrId,
            operator,
          },
        })

        totalQuantity += quantity
        records.push({
          id: wrId,
          itemId,
          itemName,
          oldQuantity: currentQty,
          quantity,
          newQuantity,
          reason: auditReason,
        })
      }

      return {
        action: 'store_waste',
        storeKey,
        storeName: proposal.storeName || storeKey,
        itemCount: records.length,
        totalQuantity,
        records,
        source: 'youbai',
      }
    },

    async [ACTION_TYPES.TRANSFER_DRAFT]({ tx, user, proposal }) {
      if (!hasTransferDraftModuleAccess(user)) {
        throw makeHttpError('当前账号无门店调拨权限', 403, 'MODULE_FORBIDDEN')
      }
      const payload = proposal.payloadJson || {}
      const fromStoreKey = String(payload.fromStoreKey || '').trim()
      const toStoreKey = String(payload.toStoreKey || proposal.storeKey || '').trim()
      if (!fromStoreKey || !toStoreKey) {
        throw makeHttpError('调拨草稿缺少调出或调入门店', 400, 'INVALID_PROPOSAL_PAYLOAD')
      }
      if (fromStoreKey === toStoreKey) {
        throw makeHttpError('调出门店不能与调入门店相同', 400, 'SAME_STORE_FORBIDDEN')
      }
      if (!canCreateTransferDraftForStore(user, toStoreKey)) {
        throw makeHttpError('无权为所选调入门店创建调拨草稿', 403, 'STORE_FORBIDDEN')
      }

      const rawItems = Array.isArray(payload.items) ? payload.items : []
      const rows = itemRows(rawItems)
      await assertOperatingStores(tx, [fromStoreKey, toStoreKey], { lock: true })

      const createItems = []
      for (const row of rows) {
        const item = await findActiveTransferItem(row, tx)
        for (const data of transferItemCreates(row, item)) {
          createItems.push({ id: `ti-${crypto.randomUUID().slice(0, 12)}`, ...data })
        }
      }

      const note = formatTransferDraftNote(payload.note)
      const transferId = `tr-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`
      const created = await tx.transferRequest.create({
        data: {
          id: transferId,
          purpose: 'REAL',
          fromStoreKey,
          toStoreKey,
          fromLocationName: '',
          toLocationName: '',
          status: 'draft',
          note,
          createdBy: String(user.username || user.id || ''),
          items: { create: createItems },
        },
        include: { items: { include: { item: true } }, fromStore: true, toStore: true },
      })

      // 严守红线：调拨草稿落库阶段绝不调用 deliverTransferRequestNotification 或任何群通知。
      const serialized = serializeTransfer(created)
      return {
        action: 'transfer_draft',
        transferId: serialized.id,
        fromStoreKey: serialized.fromStoreKey,
        fromStoreName: serialized.fromStoreName || fromStoreKey,
        toStoreKey: serialized.storeKey,
        toStoreName: serialized.storeName || toStoreKey,
        status: 'draft',
        itemCount: serialized.items.length,
        note: serialized.note,
        notificationSent: false,
        source: 'youbai',
      }
    },

    async [ACTION_TYPES.REIMBURSEMENT_DRAFT]({ tx, user, proposal }) {
      if (!hasReimbursementDraftAccess(user)) {
        throw makeHttpError('当前账号无费用报销创建权限', 403, 'APPROVAL_FORBIDDEN')
      }
      const payload = proposal.payloadJson || {}
      const expenseType = String(payload.expenseType || '').trim()
      if (!EXPENSE_TYPES.includes(expenseType)) {
        throw makeHttpError('报销类型无效', 400, 'INVALID_EXPENSE_TYPE')
      }
      const amountYuan = Number(payload.amountYuan)
      if (!Number.isFinite(amountYuan) || amountYuan <= 0 || amountYuan > 9999999) {
        throw makeHttpError('报销金额无效', 400, 'INVALID_AMOUNT')
      }
      const occurredDate = String(payload.occurredDate || formatDailyDateOnly(proposal.businessDate)).trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredDate)) {
        throw makeHttpError('发生日期格式无效', 400, 'INVALID_DATE')
      }
      const attachmentIds = Array.isArray(payload.attachmentIds)
        ? [...new Set(payload.attachmentIds.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 10)
        : []
      const remark = String(payload.remark || `${YOUBAI_AUDIT_PREFIX}拍票存报销草稿`).slice(0, 500)
      const invoiceNo = String(payload.invoiceNo || '').trim()

      // 强制 submit=false，仅落 status='draft'，零审批节点、零站内/企微通知。
      const created = await createApprovalDraftInTx(tx, {
        user,
        templateKey: 'expense',
        formData: {
          expenseType,
          amount: amountYuan.toFixed(2),
          occurredDate,
          remark,
        },
        attachmentIds,
        extraMeta: invoiceNo ? { _invoiceNo: invoiceNo } : null,
        now: new Date(nowMs()),
        enforceUnboundAttachments: true,
      })

      return {
        action: 'reimbursement_draft',
        requestId: created.id,
        requestNo: created.requestNo,
        title: created.title,
        status: 'draft',
        expenseType,
        amountYuan: Number(amountYuan.toFixed(2)),
        occurredDate,
        attachmentCount: attachmentIds.length,
        notificationSent: false,
        nodeCount: 0,
        source: 'youbai',
      }
    },
  }
}

export function createAiActionsRouter({
  getConfig,
  actionStore,
  executors,
  alertLowStock = defaultMaybeAlertLowStock,
  emitAudit = () => {},
  nowMs = () => Date.now(),
} = {}) {
  const router = Router()
  const activeStore = actionStore || createAiActionStore({ nowMs })
  const activeExecutors = executors || createDefaultActionExecutors({ db: activeStore.getDb() })

  function logActionAudit({ action, proposalId, actionType, user, status, errorCode = '', startedAt }) {
    try {
      emitAudit({
        action,
        proposalId: String(proposalId || ''),
        actionType: String(actionType || ''),
        userId: String(user?.id || ''),
        username: String(user?.username || ''),
        role: String(user?.role || ''),
        status: String(status || ''),
        errorCode: String(errorCode || ''),
        durationMs: Math.max(0, nowMs() - startedAt),
        timestamp: new Date(nowMs()).toISOString(),
      })
    } catch {
      /* 审计输出异常不得影响主流程 */
    }
  }

  function ensureAiAccess(req, res) {
    const config = typeof getConfig === 'function' ? getConfig() : { allowBoundManager: false }
    if (!canUseAiAssistant(req.user, { allowBoundManager: Boolean(config?.allowBoundManager) })) {
      res.status(403).json({ error: '暂未开通柚白使用权限', code: 'AI_FORBIDDEN' })
      return false
    }
    return true
  }

  router.get('/ai/actions', async (req, res) => {
    const startedAt = nowMs()
    if (!ensureAiAccess(req, res)) return
    const statusParam = String(req.query.status || 'PENDING').trim().toUpperCase()
    if (statusParam !== 'PENDING') {
      return res.status(400).json({ error: '仅支持查询 PENDING 状态的待确认提案' })
    }
    try {
      const rows = await activeStore.listUserPendingProposals(req.user.id, { limit: 10 })
      return res.json({
        ok: true,
        proposals: rows.map(serializeActionProposalForClient),
      })
    } catch (err) {
      const status = Number(err?.status) || 500
      logActionAudit({ action: 'action_list', user: req.user, status: 'error', errorCode: err?.code, startedAt })
      return res.status(status).json({ error: err?.message || '读取待确认提案失败', code: err?.code || '' })
    }
  })

  router.post('/ai/actions/:id/confirm', async (req, res) => {
    const startedAt = nowMs()
    const proposalId = String(req.params.id || '').trim()
    if (!ensureAiAccess(req, res)) return

    // 严格白名单抽取确认项，绝不读取客户端传入的任何品项/数量/面额/门店/日期字段
    const confirmInput = extractConfirmWhitelist(req.body)

    let claimedProposal = null
    try {
      const claim = await activeStore.claimForExecution(proposalId, req.user.id)
      if (!claim.claimed) {
        if (claim.reason === 'NOT_FOUND') {
          logActionAudit({ action: 'action_confirm', proposalId, user: req.user, status: 'not_found', startedAt })
          return res.status(404).json({ error: '提案不存在或无权操作', code: 'PROPOSAL_NOT_FOUND' })
        }
        const statusCode = claim.reason === 'EXPIRED' ? 410 : 409
        const codeMap = {
          EXPIRED: 'PROPOSAL_EXPIRED',
          CANCELLED: 'PROPOSAL_CANCELLED',
          CONFIRMED: 'ALREADY_CONFIRMED',
          IN_PROGRESS: 'IN_PROGRESS',
          STALE_EXECUTING: 'EXECUTION_STALE_TIMEOUT',
          CONFLICTED: 'CONFLICT_STALE_DATA',
          FAILED: 'PROPOSAL_FAILED',
        }
        const errCode = codeMap[claim.reason] || 'PROPOSAL_NOT_PENDING'
        logActionAudit({
          action: 'action_confirm',
          proposalId,
          actionType: claim.proposal?.actionType,
          user: req.user,
          status: claim.reason.toLowerCase(),
          errorCode: errCode,
          startedAt,
        })
        return res.status(statusCode).json({
          error: TERMINAL_MESSAGES[claim.reason] || '该提案当前不可确认',
          code: errCode,
          proposal: serializeActionProposalForClient(claim.proposal),
        })
      }

      claimedProposal = claim.proposal
      const executor = activeExecutors[claimedProposal.actionType]
      if (typeof executor !== 'function') {
        const failed = await activeStore.markTerminalError(proposalId, {
          status: 'FAILED',
          errorCode: 'UNSUPPORTED_ACTION_TYPE',
          errorMessage: '不支持的提案操作类型',
        })
        return res.status(400).json({
          error: '不支持的提案操作类型',
          code: 'UNSUPPORTED_ACTION_TYPE',
          proposal: serializeActionProposalForClient(failed),
        })
      }

      const db = activeStore.getDb()
      const { resultJson, updatedProposal } = await db.$transaction(async (tx) => {
        const execResult = await executor({
          tx,
          user: req.user,
          proposal: claimedProposal,
          confirmInput,
        })
        const updated = await activeStore.completeInTx(tx, proposalId, { resultJson: execResult })
        return { resultJson: execResult, updatedProposal: updated }
      })

      logActionAudit({
        action: 'action_confirm',
        proposalId,
        actionType: claimedProposal.actionType,
        user: req.user,
        status: 'confirmed',
        startedAt,
      })

      // 事务已成功提交，低库存告警异步执行且失败不得影响或回滚报损结果。
      if (claimedProposal.actionType === ACTION_TYPES.STORE_WASTE && typeof alertLowStock === 'function') {
        Promise.resolve()
          .then(() => alertLowStock(claimedProposal.storeKey))
          .catch(() => {})
      }

      return res.json({
        ok: true,
        proposal: serializeActionProposalForClient(updatedProposal),
        result: resultJson,
      })
    } catch (err) {
      const code = String(err?.code || '')
      const httpStatus = Number(err?.status) || 500
      const message = err?.message || '确认录入失败'

      if (claimedProposal) {
        if (RECOVERABLE_CONFIRM_ERROR_CODES.has(code)) {
          const reset = await activeStore.resetToPending(proposalId)
          logActionAudit({
            action: 'action_confirm',
            proposalId,
            actionType: claimedProposal.actionType,
            user: req.user,
            status: 'needs_input',
            errorCode: code,
            startedAt,
          })
          return res.status(httpStatus).json({
            error: message,
            code,
            ...(err?.extra && typeof err.extra === 'object' ? err.extra : {}),
            proposal: serializeActionProposalForClient(reset),
          })
        }

        if (CONFLICT_ERROR_CODES.has(code)) {
          const conflicted = await activeStore.markTerminalError(proposalId, {
            status: 'CONFLICTED',
            errorCode: code,
            errorMessage: message,
          })
          logActionAudit({
            action: 'action_confirm',
            proposalId,
            actionType: claimedProposal.actionType,
            user: req.user,
            status: 'conflicted',
            errorCode: code,
            startedAt,
          })
          return res.status(409).json({
            error: message,
            code,
            proposal: serializeActionProposalForClient(conflicted),
          })
        }

        const failed = await activeStore.markTerminalError(proposalId, {
          status: 'FAILED',
          errorCode: code || 'EXECUTION_FAILED',
          errorMessage: message,
        })
        logActionAudit({
          action: 'action_confirm',
          proposalId,
          actionType: claimedProposal.actionType,
          user: req.user,
          status: 'failed',
          errorCode: code || 'EXECUTION_FAILED',
          startedAt,
        })
        return res.status(httpStatus).json({
          error: message,
          code: code || 'EXECUTION_FAILED',
          proposal: serializeActionProposalForClient(failed),
        })
      }

      logActionAudit({
        action: 'action_confirm',
        proposalId,
        user: req.user,
        status: 'error',
        errorCode: code,
        startedAt,
      })
      return res.status(httpStatus).json({ error: message, code })
    }
  })

  router.post('/ai/actions/:id/cancel', async (req, res) => {
    const startedAt = nowMs()
    const proposalId = String(req.params.id || '').trim()
    if (!ensureAiAccess(req, res)) return

    try {
      const outcome = await activeStore.cancelProposal(proposalId, req.user.id)
      if (outcome.reason === 'NOT_FOUND') {
        return res.status(404).json({ error: '提案不存在或无权操作', code: 'PROPOSAL_NOT_FOUND' })
      }
      if (!outcome.cancelled) {
        return res.status(409).json({
          error: TERMINAL_MESSAGES[outcome.reason] || '该提案当前不可取消',
          code: `PROPOSAL_${outcome.reason}`,
          proposal: serializeActionProposalForClient(outcome.proposal),
        })
      }
      logActionAudit({
        action: 'action_cancel',
        proposalId,
        actionType: outcome.proposal?.actionType,
        user: req.user,
        status: 'cancelled',
        startedAt,
      })
      return res.json({
        ok: true,
        proposal: serializeActionProposalForClient(outcome.proposal),
      })
    } catch (err) {
      const status = Number(err?.status) || 500
      return res.status(status).json({ error: err?.message || '取消提案失败', code: err?.code || '' })
    }
  })

  return router
}
