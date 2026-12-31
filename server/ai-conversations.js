// 柚白 AI 对话持久化模块（AiConversation + AiMessage）
// 严格遵循：
// 1. 严格按 userId 隔离（非本人 / 已软删统一返回 404，不泄露他人会话存在性）。
// 2. 写入消息严禁裸查 MAX(seq) + 1：必须在事务内原子自增 AiConversation.messageCount 分配 seq。
// 3. 防膨胀：绝不持久化图片 base64、上传表格原文或大体积工具 rows 数组。
// 4. 上下文防污染：仅拼装完整成对的 user/assistant 轮次，跳过悬空 user；
//    最近 2 轮工具摘要以 <internal_tool_context>...</internal_tool_context> 注入（仅喂模型，不展示给用户）。
// 5. 历史回显安全：实时复核 archiveCards 权限、实时查询提案最新态（惰性过期）、
//    同时校验 Date.now() < expiresAt && exportStore.has(file.id, user) 标记已过期导出文件。
import { Router } from 'express'
import crypto from 'node:crypto'
import { prisma, dbReady } from './pg.js'
import { canUseAiAssistant } from '../shared/accountPermissions.js'
import { canUseAiAssetCenterTool } from './asset-center.js'
import { serializeActionProposalForClient } from './ai-actions.js'
import { filterChartCardsForUser } from './ai-charts.js'

const MAX_TITLE_CHARS = 40
const AUTO_TITLE_CHARS = 24
const MAX_TOOL_SUMMARY_CHARS = 1500
const DEFAULT_CONTEXT_PAIRS = 6
const DEFAULT_CONTEXT_MAX_CHARS = 12000
const DEFAULT_CONTEXT_ASSISTANT_CHARS = 3000
const DEFAULT_TOOL_SUMMARY_RECENT_TURNS = 2

const SENSITIVE_SUMMARY_KEYS = new Set([
  'rows',
  'raw',
  'dataUrl',
  'base64',
  'pickupCode',
  'licenseNo',
  'invoiceInfo',
  'recipientName',
  'recipientPhone',
  'recipientAddress',
  'trackingNo',
  'transactionId',
  'openid',
  'unionid',
  'archiveCards',
  'generatedFiles',
  'chartCards',
  'suggestedFollowUps',
  'acl',
  'exportDatasetId',
  'images',
  'files',
  'data',
])

function makeHttpError(message, status = 400, code = '') {
  const err = new Error(message)
  err.status = status
  if (code) err.code = code
  return err
}

function toIso(value) {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function jsonSafeReplacer(_key, value) {
  if (typeof value === 'bigint') return Number(value)
  return value
}

const PRIORITY_TOTAL_KEYS = [
  'orders',
  'paidOrders',
  'cancelled',
  'paidYuan',
  'grossYuan',
  'refundYuan',
  'goodsYuan',
  'discountYuan',
  'shippingYuan',
]

function safeCompactValue(value, depth = 0, maxKeys = 8, priorityKeys = null) {
  if (value === null || value === undefined) return value
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const clean = value.replace(/[\r\n]+/g, ' ').trim()
    return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean
  }
  if (depth >= 2) return undefined
  if (Array.isArray(value)) {
    return value.slice(0, 5).map((item) => safeCompactValue(item, depth + 1)).filter((v) => v !== undefined)
  }
  if (typeof value === 'object') {
    const out = {}
    let count = 0
    const entries = Object.entries(value)
    const ordered = Array.isArray(priorityKeys) && priorityKeys.length > 0
      ? [
          ...priorityKeys.filter((k) => Object.prototype.hasOwnProperty.call(value, k)).map((k) => [k, value[k]]),
          ...entries.filter(([k]) => !priorityKeys.includes(k)),
        ]
      : entries
    for (const [k, v] of ordered) {
      if (SENSITIVE_SUMMARY_KEYS.has(k)) continue
      const next = safeCompactValue(v, depth + 1)
      if (next !== undefined && next !== '' && next !== null) {
        out[k] = next
        count += 1
        if (count >= maxKeys) break
      }
    }
    return count > 0 ? out : undefined
  }
  return undefined
}

export function deriveConversationTitle(text, attachments = null) {
  const clean = String(text ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (clean) {
    return clean.length > AUTO_TITLE_CHARS ? `${clean.slice(0, AUTO_TITLE_CHARS)}…` : clean
  }
  const files = Array.isArray(attachments?.files) ? attachments.files : []
  if (files.length > 0 && files[0]?.name) {
    const name = String(files[0].name).trim()
    return name.length > AUTO_TITLE_CHARS ? `${name.slice(0, AUTO_TITLE_CHARS)}…` : name
  }
  if (Number(attachments?.imageCount) > 0) return '图片分析'
  return '新对话'
}

export function buildToolSummaryForStorage(toolExecutions = []) {
  if (!Array.isArray(toolExecutions) || toolExecutions.length === 0) return null
  const items = []
  for (const exec of toolExecutions.slice(0, 8)) {
    const tool = String(exec?.tool || '').trim()
    if (!tool) continue
    const argsSummary = safeCompactValue(exec?.args) || {}
    const r = exec?.result && typeof exec.result === 'object' ? exec.result : {}
    const factSummary = {}
    if (typeof r.ok === 'boolean') factSummary.ok = r.ok
    if (r.range && typeof r.range === 'object') factSummary.range = safeCompactValue(r.range)
    if (r.appliedFilters && typeof r.appliedFilters === 'object') factSummary.appliedFilters = safeCompactValue(r.appliedFilters, 0, 8)
    if (r.filters && typeof r.filters === 'object') factSummary.filters = safeCompactValue(r.filters, 0, 8)
    if (r.deliveryTypeCounts && typeof r.deliveryTypeCounts === 'object') factSummary.deliveryTypeCounts = safeCompactValue(r.deliveryTypeCounts, 0, 4)
    if (typeof r.groupBy === 'string') factSummary.groupBy = r.groupBy
    if (typeof r.storeName === 'string' && r.storeName) factSummary.storeName = r.storeName.slice(0, 40)
    if (typeof r.date === 'string' && r.date) factSummary.date = r.date
    if (typeof r.shift === 'string' && r.shift) factSummary.shift = r.shift
    if (typeof r.targetShift === 'string' && r.targetShift) factSummary.targetShift = r.targetShift
    if (typeof r.actionId === 'string' && r.actionId) factSummary.actionId = r.actionId
    if (r.code && typeof r.code === 'string') factSummary.code = r.code
    if (r.totals && typeof r.totals === 'object') {
      const compactTotals = safeCompactValue(r.totals, 0, 10, PRIORITY_TOTAL_KEYS)
      if (compactTotals) factSummary.totals = compactTotals
    }
    items.push({
      tool,
      ...(Object.keys(argsSummary).length > 0 ? { args: argsSummary } : {}),
      ...(Object.keys(factSummary).length > 0 ? { facts: factSummary } : {}),
    })
  }
  if (items.length === 0) return null

  let result = items
  let serialized = JSON.stringify(result, jsonSafeReplacer)
  while (serialized.length > MAX_TOOL_SUMMARY_CHARS && result.length > 1) {
    result = result.slice(0, -1)
    serialized = JSON.stringify(result, jsonSafeReplacer)
  }
  if (serialized.length > MAX_TOOL_SUMMARY_CHARS) {
    result = result.map((it) => ({ tool: it.tool, ...(it.args ? { args: it.args } : {}) }))
    serialized = JSON.stringify(result, jsonSafeReplacer)
  }
  if (serialized.length > MAX_TOOL_SUMMARY_CHARS) {
    result = items.map((it) => ({ tool: it.tool })).slice(0, 8)
  }
  return result
}

function truncateMiddle(text, maxChars) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  const head = Math.floor(maxChars * 0.65)
  const tail = Math.max(0, maxChars - head - 12)
  return `${s.slice(0, head)}\n…（已裁剪）…\n${tail > 0 ? s.slice(-tail) : ''}`
}

/**
 * 从 DB 历史消息组装严格交替的 LLM 上下文。
 * - 仅取 status === 'COMPLETE' 的完整成对 user/assistant 轮次，彻底跳过悬空无回复 user 消息。
 * - 对最终窗口内最近 toolSummaryRecentTurns 条带 toolSummaryJson 的 assistant 消息，
 *   在其 content 尾部包裹 <internal_tool_context>...</internal_tool_context>（严禁使用易被模仿的普通中文标签）。
 */
export function buildModelHistoryFromDbMessages(
  dbMessages,
  {
    maxPairs = DEFAULT_CONTEXT_PAIRS,
    maxChars = DEFAULT_CONTEXT_MAX_CHARS,
    maxAssistantChars = DEFAULT_CONTEXT_ASSISTANT_CHARS,
    toolSummaryRecentTurns = DEFAULT_TOOL_SUMMARY_RECENT_TURNS,
  } = {},
) {
  const list = Array.isArray(dbMessages)
    ? [...dbMessages].sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0))
    : []

  const pairs = []
  let pendingUser = null
  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue
    if (String(msg.status || 'COMPLETE') !== 'COMPLETE') continue
    const content = String(msg.content ?? '').trim()
    if (!content) continue
    if (msg.role === 'user') {
      // 若连续出现 user，说明前一条 user 悬空无有效回复，直接丢弃前者防止连续两个 user 角色。
      pendingUser = { role: 'user', content }
    } else if (msg.role === 'assistant') {
      if (!pendingUser) continue
      pairs.push({
        user: pendingUser,
        assistant: {
          role: 'assistant',
          content: truncateMiddle(content, maxAssistantChars),
          toolSummaryJson: Array.isArray(msg.toolSummaryJson) && msg.toolSummaryJson.length > 0
            ? msg.toolSummaryJson
            : null,
        },
      })
      pendingUser = null
    }
  }

  const recentPairs = pairs.slice(-Math.max(1, maxPairs))
  const chosenPairs = []
  let charBudget = 0
  for (let i = recentPairs.length - 1; i >= 0; i -= 1) {
    const pair = recentPairs[i]
    const pairLen = pair.user.content.length + pair.assistant.content.length
    if (chosenPairs.length > 0 && charBudget + pairLen > maxChars) break
    chosenPairs.unshift(pair)
    charBudget += pairLen
  }

  let summarySlotsLeft = Math.max(0, toolSummaryRecentTurns)
  const injectIndices = new Set()
  for (let i = chosenPairs.length - 1; i >= 0 && summarySlotsLeft > 0; i -= 1) {
    if (chosenPairs[i].assistant.toolSummaryJson) {
      injectIndices.add(i)
      summarySlotsLeft -= 1
    }
  }

  const messages = []
  chosenPairs.forEach((pair, idx) => {
    messages.push({ role: 'user', content: pair.user.content })
    let assistantContent = pair.assistant.content
    if (injectIndices.has(idx)) {
      const compactJson = JSON.stringify(pair.assistant.toolSummaryJson, jsonSafeReplacer)
      const safeJson = compactJson.length > MAX_TOOL_SUMMARY_CHARS
        ? `${compactJson.slice(0, MAX_TOOL_SUMMARY_CHARS - 1)}…`
        : compactJson
      assistantContent = `${assistantContent}\n\n<internal_tool_context>${safeJson}</internal_tool_context>`
    }
    messages.push({ role: 'assistant', content: assistantContent })
  })
  return messages
}

export function serializeConversation(row) {
  if (!row) return null
  return {
    id: row.id,
    title: row.title || '新对话',
    pinned: Boolean(row.pinned),
    messageCount: Number(row.messageCount) || 0,
    lastMessageAt: toIso(row.lastMessageAt),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  }
}

export function createAiConversationStore({
  db = prisma,
  isDbReady = dbReady,
  nowMs = () => Date.now(),
  available = undefined,
} = {}) {
  const isAvailable = () => {
    if (typeof available === 'boolean') return available
    if (typeof isDbReady === 'function') return Boolean(isDbReady())
    return Boolean(db?.aiConversation && db?.aiMessage)
  }

  const assertReady = () => {
    if (!isAvailable()) {
      throw makeHttpError('数据库未配置，暂无法使用历史对话', 503, 'DB_UNAVAILABLE')
    }
  }

  function encodeCursor(row) {
    const raw = JSON.stringify({
      pinned: Boolean(row.pinned),
      lastMessageAt: toIso(row.lastMessageAt),
      id: row.id,
    })
    return Buffer.from(raw, 'utf8').toString('base64url')
  }

  function decodeCursor(rawCursor) {
    const s = String(rawCursor || '').trim()
    if (!s) return null
    try {
      const parsed = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
      if (!parsed || typeof parsed !== 'object' || !parsed.id || !parsed.lastMessageAt) return null
      const dt = new Date(parsed.lastMessageAt)
      if (Number.isNaN(dt.getTime())) return null
      return { pinned: Boolean(parsed.pinned), lastMessageAt: dt, id: String(parsed.id) }
    } catch {
      return null
    }
  }

  return {
    isAvailable,

    getDb() {
      return db
    },

    async getConversation(conversationId, userId) {
      assertReady()
      const cleanId = String(conversationId || '').trim()
      const cleanUserId = String(userId || '').trim()
      if (!cleanId || !cleanUserId) return null
      const row = await db.aiConversation.findFirst({
        where: { id: cleanId, userId: cleanUserId, deletedAt: null },
      })
      return row || null
    },

    async createConversation(userId, { title = '新对话' } = {}) {
      assertReady()
      const cleanUserId = String(userId || '').trim()
      if (!cleanUserId) throw makeHttpError('缺少用户身份', 401, 'UNAUTHORIZED')
      const cleanTitle = String(title || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_TITLE_CHARS) || '新对话'
      const now = new Date(nowMs())
      return db.aiConversation.create({
        data: {
          id: `conv_${crypto.randomUUID()}`,
          userId: cleanUserId,
          title: cleanTitle,
          pinned: false,
          messageCount: 0,
          lastMessageAt: now,
          createdAt: now,
          updatedAt: now,
        },
      })
    },

    async createConversationWithUserMessage({
      userId,
      title = '',
      content = '',
      attachmentsJson = null,
      messageId = null,
    }) {
      assertReady()
      const cleanUserId = String(userId || '').trim()
      if (!cleanUserId) throw makeHttpError('缺少用户身份', 401, 'UNAUTHORIZED')
      const resolvedTitle = String(title || '').trim().slice(0, MAX_TITLE_CHARS)
        || deriveConversationTitle(content, attachmentsJson)
      const now = new Date(nowMs())
      const convId = `conv_${crypto.randomUUID()}`
      const msgId = messageId ? String(messageId).trim() : `msg_${crypto.randomUUID()}`

      return db.$transaction(async (tx) => {
        const conversation = await tx.aiConversation.create({
          data: {
            id: convId,
            userId: cleanUserId,
            title: resolvedTitle,
            pinned: false,
            messageCount: 1,
            lastMessageAt: now,
            createdAt: now,
            updatedAt: now,
          },
        })
        const message = await tx.aiMessage.create({
          data: {
            id: msgId,
            conversationId: convId,
            userId: cleanUserId,
            seq: 1,
            role: 'user',
            content: String(content ?? ''),
            status: 'COMPLETE',
            model: '',
            toolsUsed: [],
            attachmentsJson: attachmentsJson ?? null,
            metaJson: null,
            toolSummaryJson: null,
            promptTokens: 0,
            completionTokens: 0,
            createdAt: now,
          },
        })
        return { conversation, message }
      })
    },

    async appendMessage({
      conversationId,
      userId,
      role,
      content = '',
      messageId = null,
      status = 'COMPLETE',
      model = '',
      toolsUsed = [],
      attachmentsJson = null,
      metaJson = null,
      toolSummaryJson = null,
      promptTokens = 0,
      completionTokens = 0,
    }) {
      assertReady()
      const cleanConvId = String(conversationId || '').trim()
      const cleanUserId = String(userId || '').trim()
      if (!cleanConvId || !cleanUserId) throw makeHttpError('会话不存在或无权访问', 404, 'CONVERSATION_NOT_FOUND')
      const msgId = messageId ? String(messageId).trim() : `msg_${crypto.randomUUID()}`
      const now = new Date(nowMs())

      try {
        return await db.$transaction(async (tx) => {
          // 原子自增 messageCount 分配严格递增 seq（PG 单条 UPDATE 持行锁，杜绝并发撞唯一索引）。
          const conversation = await tx.aiConversation.update({
            where: { id: cleanConvId, userId: cleanUserId, deletedAt: null },
            data: {
              messageCount: { increment: 1 },
              lastMessageAt: now,
              updatedAt: now,
            },
          })
          const seq = Number(conversation.messageCount)
          const message = await tx.aiMessage.create({
            data: {
              id: msgId,
              conversationId: cleanConvId,
              userId: cleanUserId,
              seq,
              role: role === 'assistant' ? 'assistant' : 'user',
              content: String(content ?? ''),
              status: ['COMPLETE', 'ABORTED', 'ERROR'].includes(status) ? status : 'COMPLETE',
              model: String(model || ''),
              toolsUsed: Array.isArray(toolsUsed) ? toolsUsed : [],
              attachmentsJson: attachmentsJson ?? null,
              metaJson: metaJson ?? null,
              toolSummaryJson: toolSummaryJson ?? null,
              promptTokens: Number(promptTokens) || 0,
              completionTokens: Number(completionTokens) || 0,
              createdAt: now,
            },
          })
          return { conversation, message }
        })
      } catch (err) {
        if (err?.code === 'P2025' || err?.status === 404) {
          throw makeHttpError('会话不存在或无权访问', 404, 'CONVERSATION_NOT_FOUND')
        }
        throw err
      }
    },

    async listConversations(userId, { cursor = '', limit = 20 } = {}) {
      assertReady()
      const cleanUserId = String(userId || '').trim()
      if (!cleanUserId) return { conversations: [], nextCursor: null }
      const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)))
      const decoded = decodeCursor(cursor)

      const where = {
        userId: cleanUserId,
        deletedAt: null,
        ...(decoded
          ? {
              OR: decoded.pinned
                ? [
                    { pinned: true, lastMessageAt: { lt: decoded.lastMessageAt } },
                    { pinned: true, lastMessageAt: decoded.lastMessageAt, id: { lt: decoded.id } },
                    { pinned: false },
                  ]
                : [
                    { pinned: false, lastMessageAt: { lt: decoded.lastMessageAt } },
                    { pinned: false, lastMessageAt: decoded.lastMessageAt, id: { lt: decoded.id } },
                  ],
            }
          : {}),
      }

      const rows = await db.aiConversation.findMany({
        where,
        orderBy: [{ pinned: 'desc' }, { lastMessageAt: 'desc' }, { id: 'desc' }],
        take: safeLimit + 1,
      })
      const hasMore = rows.length > safeLimit
      const page = hasMore ? rows.slice(0, safeLimit) : rows
      const nextCursor = hasMore ? encodeCursor(page[page.length - 1]) : null
      return {
        conversations: page.map(serializeConversation),
        nextCursor,
      }
    },

    async updateConversation(conversationId, userId, { title = undefined, pinned = undefined } = {}) {
      assertReady()
      const cleanConvId = String(conversationId || '').trim()
      const cleanUserId = String(userId || '').trim()
      const data = {}
      if (title !== undefined) {
        const cleanTitle = String(title ?? '').replace(/[\r\n\t]+/g, ' ').trim()
        if (!cleanTitle) throw makeHttpError('对话标题不能为空', 400, 'INVALID_TITLE')
        if (cleanTitle.length > MAX_TITLE_CHARS) throw makeHttpError(`对话标题不能超过 ${MAX_TITLE_CHARS} 个字`, 400, 'INVALID_TITLE')
        data.title = cleanTitle
      }
      if (pinned !== undefined) {
        if (typeof pinned !== 'boolean') throw makeHttpError('置顶参数无效', 400, 'INVALID_PINNED')
        data.pinned = pinned
      }
      if (Object.keys(data).length === 0) throw makeHttpError('请至少提供一项修改内容', 400, 'EMPTY_UPDATE')
      data.updatedAt = new Date(nowMs())

      const result = await db.aiConversation.updateMany({
        where: { id: cleanConvId, userId: cleanUserId, deletedAt: null },
        data,
      })
      if (result.count !== 1) throw makeHttpError('会话不存在或无权访问', 404, 'CONVERSATION_NOT_FOUND')
      const updated = await db.aiConversation.findFirst({
        where: { id: cleanConvId, userId: cleanUserId, deletedAt: null },
      })
      return serializeConversation(updated)
    },

    async softDeleteConversation(conversationId, userId) {
      assertReady()
      const cleanConvId = String(conversationId || '').trim()
      const cleanUserId = String(userId || '').trim()
      const now = new Date(nowMs())
      const result = await db.aiConversation.updateMany({
        where: { id: cleanConvId, userId: cleanUserId, deletedAt: null },
        data: { deletedAt: now, updatedAt: now },
      })
      if (result.count !== 1) throw makeHttpError('会话不存在或无权访问', 404, 'CONVERSATION_NOT_FOUND')
      return { ok: true, id: cleanConvId, deletedAt: now.toISOString() }
    },

    async listMessages(conversationId, userId, { beforeSeq = undefined, limit = 30 } = {}) {
      assertReady()
      const cleanConvId = String(conversationId || '').trim()
      const cleanUserId = String(userId || '').trim()
      const conv = await db.aiConversation.findFirst({
        where: { id: cleanConvId, userId: cleanUserId, deletedAt: null },
      })
      if (!conv) throw makeHttpError('会话不存在或无权访问', 404, 'CONVERSATION_NOT_FOUND')

      const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)))
      const hasBefore = beforeSeq !== undefined && beforeSeq !== null && beforeSeq !== ''
      const parsedBefore = hasBefore ? Number(beforeSeq) : null
      const rows = await db.aiMessage.findMany({
        where: {
          conversationId: cleanConvId,
          userId: cleanUserId,
          ...(Number.isInteger(parsedBefore) && parsedBefore > 0 ? { seq: { lt: parsedBefore } } : {}),
        },
        orderBy: { seq: 'desc' },
        take: safeLimit + 1,
      })
      const hasMore = rows.length > safeLimit
      const page = (hasMore ? rows.slice(0, safeLimit) : rows).reverse()
      return {
        conversation: serializeConversation(conv),
        messages: page,
        hasMore,
        oldestSeq: page.length > 0 ? Number(page[0].seq) : null,
      }
    },

    async listRecentMessagesForContext(conversationId, userId, { limit = 24 } = {}) {
      assertReady()
      const cleanConvId = String(conversationId || '').trim()
      const cleanUserId = String(userId || '').trim()
      const rows = await db.aiMessage.findMany({
        where: { conversationId: cleanConvId, userId: cleanUserId, status: 'COMPLETE' },
        orderBy: { seq: 'desc' },
        take: Math.max(2, Math.min(40, Number(limit) || 24)),
      })
      return rows.reverse()
    },
  }
}

export function createAiConversationsRouter({
  getConfig,
  conversationStore,
  actionStore,
  exportStore,
  nowMs = () => Date.now(),
} = {}) {
  const router = Router()

  function ensureAiAccess(req, res) {
    const config = typeof getConfig === 'function' ? getConfig() : { allowBoundManager: false }
    if (!canUseAiAssistant(req.user, { allowBoundManager: Boolean(config?.allowBoundManager) })) {
      res.status(403).json({ error: '暂未开通柚白使用权限', code: 'AI_FORBIDDEN' })
      return false
    }
    return true
  }

  function handleRouteError(res, err, fallbackMessage) {
    const status = Number(err?.status) || 500
    return res.status(status).json({ error: err?.message || fallbackMessage, code: err?.code || '' })
  }

  router.get('/ai/conversations', async (req, res) => {
    if (!ensureAiAccess(req, res)) return
    try {
      const data = await conversationStore.listConversations(req.user.id, {
        cursor: String(req.query.cursor || ''),
        limit: Number(req.query.limit || 20),
      })
      return res.json({ ok: true, ...data })
    } catch (err) {
      return handleRouteError(res, err, '加载历史对话失败')
    }
  })

  router.post('/ai/conversations', async (req, res) => {
    if (!ensureAiAccess(req, res)) return
    try {
      const row = await conversationStore.createConversation(req.user.id, {
        title: req.body?.title,
      })
      return res.status(201).json({ ok: true, conversation: serializeConversation(row) })
    } catch (err) {
      return handleRouteError(res, err, '创建对话失败')
    }
  })

  router.get('/ai/conversations/:id/messages', async (req, res) => {
    if (!ensureAiAccess(req, res)) return
    try {
      const result = await conversationStore.listMessages(req.params.id, req.user.id, {
        beforeSeq: req.query.beforeSeq,
        limit: Number(req.query.limit || 30),
      })

      const canArchive = canUseAiAssetCenterTool(req.user)
      const assistantIds = result.messages.filter((m) => m.role === 'assistant').map((m) => m.id)
      const proposalIds = result.messages.flatMap((m) => (Array.isArray(m.metaJson?.proposalIds) ? m.metaJson.proposalIds : []))

      let liveProposals = []
      if (actionStore?.listUserProposalsByIdsOrMessageIds && (assistantIds.length > 0 || proposalIds.length > 0)) {
        try {
          liveProposals = await actionStore.listUserProposalsByIdsOrMessageIds(req.user.id, {
            proposalIds,
            messageIds: assistantIds,
          })
        } catch {
          liveProposals = []
        }
      }
      const proposalById = new Map(liveProposals.map((p) => [p.id, serializeActionProposalForClient(p)]))
      const proposalsByMsgId = new Map()
      for (const p of liveProposals) {
        if (!p.messageId) continue
        const list = proposalsByMsgId.get(p.messageId) || []
        list.push(serializeActionProposalForClient(p))
        proposalsByMsgId.set(p.messageId, list)
      }

      const now = nowMs()
      const messages = result.messages.map((m) => {
        const meta = m.metaJson && typeof m.metaJson === 'object' ? m.metaJson : {}
        const rawArchiveCards = Array.isArray(meta.archiveCards) ? meta.archiveCards : []
        const archiveCards = canArchive ? rawArchiveCards : []
        const chartCards = filterChartCardsForUser(meta.chartCards, req.user, { stripAcl: true })

        const rawFiles = Array.isArray(meta.generatedFiles) ? meta.generatedFiles : []
        const generatedFiles = rawFiles.map((file) => {
          const expMs = file?.expiresAt ? Date.parse(file.expiresAt) : NaN
          const notTimeExpired = Number.isFinite(expMs) && now < expMs
          const existsInMemory = typeof exportStore?.has === 'function'
            ? exportStore.has(file?.id, req.user)
            : false
          return {
            ...file,
            expired: !(notTimeExpired && existsInMemory),
          }
        })

        const mergedProposals = []
        const seenIds = new Set()
        for (const pid of (Array.isArray(meta.proposalIds) ? meta.proposalIds : [])) {
          const found = proposalById.get(pid)
          if (found && !seenIds.has(found.id)) {
            seenIds.add(found.id)
            mergedProposals.push(found)
          }
        }
        for (const found of (proposalsByMsgId.get(m.id) || [])) {
          if (found && !seenIds.has(found.id)) {
            seenIds.add(found.id)
            mergedProposals.push(found)
          }
        }

        const attachments = m.attachmentsJson && typeof m.attachmentsJson === 'object' ? m.attachmentsJson : null
        return {
          id: m.id,
          seq: Number(m.seq),
          role: m.role,
          content: String(m.content || ''),
          status: m.status || 'COMPLETE',
          model: m.model || '',
          toolsUsed: Array.isArray(m.toolsUsed) ? m.toolsUsed : [],
          ...(attachments ? { attachments } : {}),
          ...(attachments && Array.isArray(attachments.files) && attachments.files.length > 0 ? { files: attachments.files } : {}),
          archiveCards,
          generatedFiles,
          chartCards,
          actionProposals: mergedProposals,
          createdAt: toIso(m.createdAt),
        }
      })

      return res.json({
        ok: true,
        conversation: result.conversation,
        messages,
        hasMore: result.hasMore,
        oldestSeq: result.oldestSeq,
      })
    } catch (err) {
      return handleRouteError(res, err, '加载对话消息失败')
    }
  })

  router.patch('/ai/conversations/:id', async (req, res) => {
    if (!ensureAiAccess(req, res)) return
    try {
      const conversation = await conversationStore.updateConversation(req.params.id, req.user.id, {
        title: req.body?.title,
        pinned: req.body?.pinned,
      })
      return res.json({ ok: true, conversation })
    } catch (err) {
      return handleRouteError(res, err, '更新对话失败')
    }
  })

  router.delete('/ai/conversations/:id', async (req, res) => {
    if (!ensureAiAccess(req, res)) return
    try {
      const outcome = await conversationStore.softDeleteConversation(req.params.id, req.user.id)
      return res.json(outcome)
    } catch (err) {
      return handleRouteError(res, err, '删除对话失败')
    }
  })

  return router
}
