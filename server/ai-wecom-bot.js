// 企业微信 1 对 1 柚白机器人（严格仅限 dh、严禁群聊、默认 AI_WECOM_BOT_ENABLED=false）
// 安全红线：
// 1. 总开关 AI_WECOM_BOT_ENABLED 默认 false，关闭时静默 ack 200 success 不调用 LLM。
// 2. 硬白名单仅限 developerWecomRecipientBinding().userId（dh），其他任何 FromUserName 静默丢弃。
// 3. 携带 <ChatId> 的群聊报文一律丢弃，严禁响应。
// 4. MsgId 10 分钟 TTL + 上限淘汰幂等去重，吸收企微 3 次重试。
// 5. 独立持久化会话「企微 · 柚白 1对1」，不打断 Web 端当前活跃会话；支持「新对话」/「重置对话」。
// 6. 微信端零直写红线：触发任意 propose_* 工具仅生成 PENDING 提案卡并回 textcard 深链引导回 budu 确认。
// 7. 审计日志脱敏：严禁打印消息正文、回复正文、密钥或员工/买家 PII。
import {
  developerWecomRecipientBinding as defaultGetBinding,
  publicBaseUrl as defaultPublicBaseUrl,
  sendWecomAppText as defaultSendText,
  sendWecomAppTextcard as defaultSendTextcard,
} from './notification-center.js'
import { getUserByUsername as defaultGetUserByUsername } from './user-store.js'
import {
  defaultAiConversationStore,
  runDefaultAiChatTurn,
} from './ai-assistant.js'

export const WECOM_CONVERSATION_TITLE = '企微 · 柚白 1对1'
export const WECOM_RESET_COMMANDS = new Set(['新对话', '重置对话', '/new', '/reset'])

const DEFAULT_DEDUP_TTL_MS = 10 * 60 * 1000
const DEFAULT_DEDUP_MAX_ENTRIES = 2000

export function isWecomBotEnabled(env = process.env) {
  const s = String(env.AI_WECOM_BOT_ENABLED ?? '').trim().toLowerCase()
  return s === '1' || s === 'true'
}

/** 轻量确定性 XML 提取（不依赖第三方库，防 XXE，支持 CDATA 与纯文本节点） */
export function parseWecomXml(xmlText) {
  const raw = String(xmlText || '')
  if (!raw || /<!DOCTYPE|<!ENTITY/i.test(raw)) return {}
  const fields = {}
  const tagNames = [
    'ToUserName',
    'FromUserName',
    'CreateTime',
    'MsgType',
    'Content',
    'MsgId',
    'AgentID',
    'ChatId',
    'Encrypt',
    'Event',
    'MediaId',
  ]
  for (const tag of tagNames) {
    const cdataRe = new RegExp(`<${tag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`, 'i')
    const cm = raw.match(cdataRe)
    if (cm) {
      fields[tag] = cm[1]
      continue
    }
    const plainRe = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i')
    const pm = raw.match(plainRe)
    if (pm) fields[tag] = pm[1].trim()
  }
  return fields
}

/** MsgId 幂等去重器（内存 TTL + 上限淘汰，吸收企微 3 次重试） */
export function createMsgIdDeduper({
  ttlMs = DEFAULT_DEDUP_TTL_MS,
  maxEntries = DEFAULT_DEDUP_MAX_ENTRIES,
  nowMs = () => Date.now(),
} = {}) {
  const seen = new Map()
  const prune = (now) => {
    for (const [key, exp] of seen.entries()) {
      if (exp <= now) seen.delete(key)
    }
    while (seen.size > maxEntries) {
      const oldestKey = seen.keys().next().value
      if (oldestKey === undefined) break
      seen.delete(oldestKey)
    }
  }
  return {
    claim(rawId) {
      const id = String(rawId || '').trim()
      if (!id) return true
      const now = nowMs()
      prune(now)
      if (seen.has(id) && seen.get(id) > now) return false
      seen.set(id, now + ttlMs)
      if (seen.size > maxEntries) prune(now)
      return true
    },
    size() {
      return seen.size
    },
  }
}

const ACTION_TYPE_LABELS = Object.freeze({
  daily_inventory_count: '每日盘点录入',
  daily_cash_count: '现金盘点录入',
  store_waste: '门店报损确认',
  transfer_draft: '调拨草稿确认',
  reimbursement_draft: '费用报销草稿确认',
})

/** 生成引导 dh 返回 budu 确认的 textcard（严禁微信端直接落库） */
export function buildProposalWecomCard(proposals, baseUrl) {
  const safeBase = String(baseUrl || 'https://buducandy.cn').replace(/\/+$/, '')
  const list = Array.isArray(proposals) ? proposals : []
  const first = list[0] || {}
  const label = ACTION_TYPE_LABELS[first.actionType] || first.preview?.title || '待确认操作提案'
  const count = list.length
  const nav = first.actionType === 'reimbursement_draft'
    ? 'approval'
    : (first.actionType === 'transfer_draft' ? 'inventory-transfer' : '')
  const url = nav ? `${safeBase}/?ai=1&nav=${encodeURIComponent(nav)}` : `${safeBase}/?ai=1`
  const title = count > 1 ? `柚白生成 ${count} 张待确认提案卡` : `待确认：${label}`
  const summaryLines = [
    first.storeName ? `范围：${first.storeName}` : '',
    first.businessDate ? `日期：${first.businessDate}` : '',
    '尚未写入数据库，请点击卡片进入 budu 核对并确认。',
  ].filter(Boolean)
  return {
    title,
    description: summaryLines.join('\n'),
    url,
    btntxt: '前往确认',
  }
}

function defaultEmitBotAudit(entry) {
  console.log(`[ai-wecom-bot] ${JSON.stringify(entry)}`)
}

export function createWecomBotHandler({
  env = process.env,
  getBinding = defaultGetBinding,
  getUserByUsername = defaultGetUserByUsername,
  runAiChatTurn = runDefaultAiChatTurn,
  conversationStore = defaultAiConversationStore,
  sendText = defaultSendText,
  sendTextcard = defaultSendTextcard,
  getPublicBaseUrl = defaultPublicBaseUrl,
  deduper = createMsgIdDeduper(),
  nowMs = () => Date.now(),
  emitAudit = defaultEmitBotAudit,
} = {}) {
  // 记录每个账号当前企微 1 对 1 独立会话 ID（重启后按固定标题从 DB 恢复，不打断 Web 端活跃会话）
  const activeConversationByUser = new Map()

  const safeAudit = (entry) => {
    try {
      emitAudit({
        ...entry,
        timestamp: new Date(nowMs()).toISOString(),
      })
    } catch {
      /* 审计日志失败不得影响主流程 */
    }
  }

  async function resolveWecomConversationId(userId) {
    const cached = activeConversationByUser.get(userId)
    if (cached) return cached
    if (typeof conversationStore?.isAvailable === 'function' && conversationStore.isAvailable()) {
      try {
        const db = conversationStore.getDb?.()
        if (db?.aiConversation?.findFirst) {
          const row = await db.aiConversation.findFirst({
            where: { userId, title: WECOM_CONVERSATION_TITLE, deletedAt: null },
            orderBy: { lastMessageAt: 'desc' },
            select: { id: true },
          })
          if (row?.id) {
            activeConversationByUser.set(userId, row.id)
            return row.id
          }
        }
      } catch {
        /* 恢复失败则由本轮懒创建新企微会话 */
      }
    }
    return ''
  }

  function handleIncomingDecryptedXml(xmlStr) {
    if (!isWecomBotEnabled(env)) {
      return { accepted: false, reason: 'bot_disabled', taskPromise: null }
    }

    const msg = parseWecomXml(xmlStr)
    // 红线 1：严禁任何群聊报文
    if (msg.ChatId && String(msg.ChatId).trim()) {
      safeAudit({ action: 'drop', reason: 'group_chat_forbidden', msgType: String(msg.MsgType || '') })
      return { accepted: false, reason: 'group_chat_forbidden', taskPromise: null }
    }

    // 红线 2：硬白名单仅限已验证开发者（dh）
    const binding = getBinding()
    const sender = String(msg.FromUserName || '').trim()
    if (!binding || !binding.userId || sender !== binding.userId) {
      safeAudit({ action: 'drop', reason: 'sender_not_allowed', msgType: String(msg.MsgType || '') })
      return { accepted: false, reason: 'sender_not_allowed', taskPromise: null }
    }

    // 红线 3：MsgId 幂等去重（吸收企微 3 次重试）
    const msgId = String(msg.MsgId || '').trim()
    if (msgId && !deduper.claim(msgId)) {
      safeAudit({ action: 'drop', reason: 'duplicate_msg_id', msgId })
      return { accepted: false, reason: 'duplicate_msg_id', taskPromise: null }
    }

    const msgType = String(msg.MsgType || '').trim().toLowerCase()
    const startedAt = nowMs()

    const taskPromise = (async () => {
      if (msgType === 'event') {
        safeAudit({ action: 'ignore_event', msgId, msgType, status: 'ignored', durationMs: Math.max(0, nowMs() - startedAt) })
        return
      }
      if (msgType !== 'text') {
        await sendText({
          touser: binding.userId,
          content: '柚白企微 1 对 1 暂仅支持文本提问，图片、语音或表格分析请前往 budu 网页端使用。',
        })
        safeAudit({ action: 'unsupported_type', msgId, msgType, status: 'replied', durationMs: Math.max(0, nowMs() - startedAt) })
        return
      }

      const content = String(msg.Content || '').trim()
      if (!content) return

      const user = await getUserByUsername(binding.username)
      if (!user || user.status === 'disabled' || user.role === 'public') {
        safeAudit({ action: 'user_invalid', msgId, msgType, status: 'skipped', durationMs: Math.max(0, nowMs() - startedAt) })
        return
      }

      const userId = String(user.id || user.username || '')
      if (WECOM_RESET_COMMANDS.has(content)) {
        activeConversationByUser.delete(userId)
        await sendText({
          touser: binding.userId,
          content: '已为你开启新的企微对话，上一轮上下文已重置。',
        })
        safeAudit({ action: 'reset_conversation', msgId, msgType, status: 'ok', durationMs: Math.max(0, nowMs() - startedAt) })
        return
      }

      try {
        const existingConvId = await resolveWecomConversationId(userId)
        const result = await runAiChatTurn({
          user,
          message: content,
          conversationId: existingConvId,
          conversationTitle: WECOM_CONVERSATION_TITLE,
        })
        if (result?.conversationId) {
          activeConversationByUser.set(userId, result.conversationId)
        }

        const proposals = Array.isArray(result?.actionProposals) ? result.actionProposals : []
        if (proposals.length > 0) {
          // 微信端零直写红线：绝不执行任何 confirm / 写库，仅发摘要 + textcard 引导回 budu 确认
          const baseUrl = (typeof getPublicBaseUrl === 'function' ? getPublicBaseUrl() : '') || 'https://buducandy.cn'
          const card = buildProposalWecomCard(proposals, baseUrl)
          if (result.reply) {
            await sendText({ touser: binding.userId, content: result.reply })
          }
          await sendTextcard({
            touser: binding.userId,
            title: card.title,
            description: card.description,
            url: card.url,
            btntxt: card.btntxt,
          })
        } else {
          await sendText({
            touser: binding.userId,
            content: result?.reply || '已完成查询。',
          })
        }

        safeAudit({
          action: 'reply',
          msgId,
          msgType,
          status: 'ok',
          routeTier: result?.routeTier || '',
          proposalCount: proposals.length,
          durationMs: Math.max(0, nowMs() - startedAt),
        })
      } catch (err) {
        const status = Number(err?.status) || 500
        const safeReply = status === 429
          ? (err?.message || '当前提问过于频繁或上一条仍在处理中，请稍后再试。')
          : status === 504
            ? '柚白分析超时，请缩小查询范围后重试。'
            : '柚白暂时无法响应，请稍后重试。'
        await sendText({ touser: binding.userId, content: safeReply }).catch(() => {})
        safeAudit({
          action: 'reply',
          msgId,
          msgType,
          status: status === 429 ? 'rate_limited' : status === 504 ? 'timeout' : 'error',
          durationMs: Math.max(0, nowMs() - startedAt),
        })
      }
    })()

    return { accepted: true, reason: 'queued', taskPromise }
  }

  return {
    handleIncomingDecryptedXml,
    resetUserConversationCache(userId) {
      activeConversationByUser.delete(String(userId || ''))
    },
    getCachedConversationId(userId) {
      return activeConversationByUser.get(String(userId || '')) || ''
    },
  }
}

export const defaultWecomBotHandler = createWecomBotHandler()
