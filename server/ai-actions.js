// 柚白 AI 可控写入通用提案底座
// 严格遵循：
// 1. AI 工具只能 propose_* 落 AiActionProposal（PENDING），绝不直接写业务表。
// 2. 只有用户点击前端确认卡后，经 POST /api/v2/ai/actions/:id/confirm 二次鉴权 + 原子幂等锁 + 乐观锁校验，
//    并在单事务内复用正式业务写入函数落库，同时记录 [柚白] 来源前缀到正式业务审计表。
// 3. confirm 请求体严格白名单，绝不接受前端回传的品项数量/面额/门店/日期等业务 payload。
import { Router } from 'express'
import crypto from 'node:crypto'
import { prisma, dbReady } from './pg.js'
import { canUseAiAssistant, hasModuleAccess, MODULE_KEYS } from '../shared/accountPermissions.js'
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
})

export const DEFAULT_PROPOSAL_TTL_MS = 15 * 60 * 1000
export const EXECUTING_STALE_MS = 60 * 1000
export const YOUBAI_AUDIT_PREFIX = '[柚白] '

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
      await db.aiActionProposal.updateMany({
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
  }
}

export function createAiActionsRouter({
  getConfig,
  actionStore,
  executors,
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
