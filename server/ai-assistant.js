// 管理层 AI 助手路由（方案 A：零 DB 迁移，内存日限流 + 并发锁 + 无敏感原文结构化审计日志）
// 挂载在 /api/v2 下：GET /api/v2/ai/status、POST /api/v2/ai/chat
import express, { Router } from 'express'
import crypto from 'node:crypto'
import { canEnterMpConsole, canUseAiAssistant, canUseAiPayrollTool, hasMpConsoleAccess, hasReportAllStores, hasReportSalesView } from '../shared/accountPermissions.js'
import { getShanghaiNow as defaultGetShanghaiNow } from './daily-inventory.js'
import { createAiToolRegistry } from './ai-tools.js'
import { canUseAiAssetCenterTool } from './asset-center.js'
import { sanitizeAndParseChatFiles } from './ai-file-parser.js'
import { createAiExportStore } from './ai-export.js'
import { createAiActionStore, createAiActionsRouter, createDefaultActionExecutors } from './ai-actions.js'
import { filterChartCardsForUser } from './ai-charts.js'
import { buildInitialQuickPrompts, buildSuggestedFollowUps } from './ai-suggestions.js'
import { createAiBriefingService } from './ai-briefing.js'
import { prisma, dbReady } from './pg.js'
import {
  buildAsrHotwordPrompt,
  normalizeActiveStaffNames,
  postProcessAsrTranscript,
} from './ai-asr-lexicon.js'
import {
  buildOutboundModelParams,
  readModelRoutingConfig,
  resolveModelRoute,
  shouldFallbackModelError,
} from './ai-model-router.js'
import {
  buildModelHistoryFromDbMessages,
  buildToolSummaryForStorage,
  createAiConversationsRouter,
  createAiConversationStore,
} from './ai-conversations.js'

const DEFAULT_BASE_URL = 'https://api.deepseek.com'
const DEFAULT_MODEL = 'deepseek-chat'
const DEFAULT_VISION_MODEL = 'deepseek-flash'
const DEFAULT_DAILY_LIMIT = 30
const DEFAULT_SINGLE_TIMEOUT_MS = 20000
const DEFAULT_TOTAL_TIMEOUT_MS = 48000
const DEFAULT_STREAM_SINGLE_TIMEOUT_MS = 35000
const DEFAULT_STREAM_TOTAL_TIMEOUT_MS = 90000
const DEFAULT_SSE_HEARTBEAT_MS = 15000
const STREAM_TAG_HOLDBACK_CHARS = 24
const DEFAULT_MAX_TOKENS = 4096

const TOOL_PROGRESS_META = Object.freeze({
  get_sales_summary: { label: '门店营收汇总', verb: '正在查询' },
  get_daily_inventory_status: { label: '每日盘点与糖果在途', verb: '正在查询' },
  get_pending_approvals_and_alerts: { label: '待审批与库存预警', verb: '正在查询' },
  get_top_selling_products: { label: '热销单品排行', verb: '正在查询' },
  get_schedule_shifts: { label: '门店排班与值班', verb: '正在查询' },
  get_staff_payroll_and_roi: { label: '员工薪酬与人效', verb: '正在查询' },
  get_miniprogram_overview_and_orders: { label: '小程序成交与商品', verb: '正在查询' },
  get_mp_coupons: { label: '小程序优惠券', verb: '正在查询' },
  get_sweet_card_and_service_queue: { label: '甜意卡与邮寄开票', verb: '正在查询' },
  get_archive_assets_summary: { label: 'budu 档案馆摘要', verb: '正在查询' },
  get_store_transfers: { label: '门店调拨记录', verb: '正在查询' },
  generate_export_file: { label: '导出文件', verb: '正在生成' },
  propose_daily_inventory_count: { label: '盘点确认卡', verb: '正在生成' },
  propose_daily_cash_count: { label: '现金盘点确认卡', verb: '正在生成' },
  propose_store_waste: { label: '门店报损确认卡', verb: '正在生成' },
  propose_transfer_draft: { label: '调拨草稿确认卡', verb: '正在生成' },
  propose_reimbursement_draft: { label: '报销草稿确认卡', verb: '正在识别票据并生成' },
})

function formatToolProgressLabel(toolName, stage = 'tool_start') {
  const meta = TOOL_PROGRESS_META[toolName]
  const name = meta?.label || toolName || '业务数据'
  if (stage === 'tool_done') return `已完成：${name}`
  return `${meta?.verb || '正在查询'}${name}…`
}
const ASR_TIMEOUT_MS = 20000
const STAFF_NAME_CACHE_TTL_MS = 5 * 60 * 1000
const STAFF_NAME_ERROR_BACKOFF_MS = 30 * 1000
const STAFF_NAME_LOAD_TIMEOUT_MS = 1500
const MAX_AUDIO_BYTES = 8 * 1024 * 1024
const MAX_CHAT_IMAGES = 2
const MAX_IMAGE_BASE64_BYTES = Math.floor(1.5 * 1024 * 1024)
const ALLOWED_IMAGE_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/i
const MAX_HISTORY_MESSAGES = 10
const MAX_USER_MESSAGE_CHARS = 1000
const MAX_ASSISTANT_MESSAGE_CHARS = 6000
const MAX_TOOL_ROUNDS = 4
const MAX_TOTAL_TOOL_CALLS = 8
const MIN_ROUND_BUDGET_MS = 3000

function parseFlag(value) {
  const s = String(value ?? '').trim().toLowerCase()
  return s === '1' || s === 'true'
}

function parsePositiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

const ARCHIVE_DOC_TYPE_RULES = Object.freeze([
  { type: 'food_license', re: /食品(?:经营|生产)?许可(?:证)?|食品证|食药监/i },
  { type: 'business_license', re: /营业执照|工商执照/i },
  { type: 'health_cert', re: /健康证/i },
  { type: 'hygiene_license', re: /卫生许可(?:证)?/i },
  { type: 'fire_cert', re: /消防(?:许可|验收|安全|备案|证)/i },
  { type: 'trademark', re: /商标(?:注册)?证/i },
  { type: 'quality_report', re: /(?:质检|检验|检测|检疫)(?:报告|证明|单)/i },
  { type: 'lease_contract', re: /(?:租赁|租房|商铺|场地)合同/i },
  { type: 'bank_permit', re: /开户许可(?:证)?|基本户/i },
])

const ARCHIVE_ALL_INTENT_RE = /(全部|所有|两张|俩张|几张|都给我|都发|一并|全套|清单|汇总|列表|有哪些|全都要|一起发|全部资料|全部证照)/i

/**
 * 按本轮用户消息明确请求的证照/材料类型收敛档案馆卡片：
 * - 用户显式要求全部/多张，或未指定具体种类 -> 保留全部卡片；
 * - 用户明确请求特定种类且卡片中存在直接命中 -> 滤除明确属于其他互斥种类的卡片，泛命名卡片保留不误杀；
 * - 无直接命中或过滤结果为空 -> 安全回退原数组。
 */
export function filterArchiveCardsByUserIntent(cards, userMessage = '') {
  if (!Array.isArray(cards)) return []
  if (cards.length <= 1) return cards
  const msg = String(userMessage || '').trim()
  if (!msg || ARCHIVE_ALL_INTENT_RE.test(msg)) return cards

  const requestedTypes = new Set(
    ARCHIVE_DOC_TYPE_RULES.filter((rule) => rule.re.test(msg)).map((rule) => rule.type),
  )
  if (requestedTypes.size === 0) return cards

  const annotated = cards.map((card) => {
    const hay = [card?.name, card?.categoryLabel].filter(Boolean).join(' ')
    const cardTypes = ARCHIVE_DOC_TYPE_RULES.filter((rule) => rule.re.test(hay)).map((rule) => rule.type)
    const directHit = cardTypes.some((t) => requestedTypes.has(t))
    return { card, cardTypes, directHit }
  })

  if (!annotated.some((item) => item.directHit)) return cards
  const filtered = annotated
    .filter((item) => item.directHit || item.cardTypes.length === 0)
    .map((item) => item.card)
  return filtered.length > 0 ? filtered : cards
}

function finalizeArchiveCardsForUser(rawCards, user, userMessage = '') {
  if (!canUseAiAssetCenterTool(user)) return []
  const deduped = Array.from(
    new Map(
      (Array.isArray(rawCards) ? rawCards : [])
        .filter((card) => card && typeof card === 'object' && card.id)
        .map((card) => [String(card.id), card]),
    ).values(),
  )
  return filterArchiveCardsByUserIntent(deduped, userMessage).slice(0, 6)
}

export function readAiAssistantConfig(env = process.env) {
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim()
  const rawBaseUrl = String(env.DEEPSEEK_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  const baseUrl = /^https?:\/\/[^/\s]+/i.test(rawBaseUrl) ? rawBaseUrl : DEFAULT_BASE_URL
  const model = String(env.DEEPSEEK_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL
  const visionModel = String(env.DEEPSEEK_VISION_MODEL || DEFAULT_VISION_MODEL).trim() || DEFAULT_VISION_MODEL
  const enabled = parseFlag(env.AI_ASSISTANT_ENABLED)
  const allowBoundManager = parseFlag(env.AI_ASSISTANT_ALLOW_MANAGER)
  const dailyLimit = parsePositiveInt(env.AI_ASSISTANT_DAILY_LIMIT, DEFAULT_DAILY_LIMIT, 1, 500)
  const singleTimeoutMs = parsePositiveInt(env.AI_ASSISTANT_SINGLE_TIMEOUT_MS, DEFAULT_SINGLE_TIMEOUT_MS, 1000, 50000)
  const totalTimeoutMs = parsePositiveInt(env.AI_ASSISTANT_TOTAL_TIMEOUT_MS, DEFAULT_TOTAL_TIMEOUT_MS, 2000, 55000)
  const streamSingleTimeoutMs = parsePositiveInt(env.AI_ASSISTANT_STREAM_SINGLE_TIMEOUT_MS, DEFAULT_STREAM_SINGLE_TIMEOUT_MS, 1000, 90000)
  const streamTotalTimeoutMs = parsePositiveInt(env.AI_ASSISTANT_STREAM_TOTAL_TIMEOUT_MS, DEFAULT_STREAM_TOTAL_TIMEOUT_MS, 2000, 115000)
  const maxTokens = parsePositiveInt(env.DEEPSEEK_MAX_TOKENS, DEFAULT_MAX_TOKENS, 512, 8192)
  const asrPromptEnabled = env.AI_ASR_PROMPT_ENABLED === undefined ? true : parseFlag(env.AI_ASR_PROMPT_ENABLED)
  const routing = readModelRoutingConfig(env, model)
  return {
    apiKey,
    configured: Boolean(apiKey),
    enabled,
    allowBoundManager,
    baseUrl,
    model,
    visionModel,
    asrPromptEnabled,
    ...routing,
    dailyLimit,
    singleTimeoutMs,
    totalTimeoutMs,
    streamSingleTimeoutMs,
    streamTotalTimeoutMs,
    maxTokens,
  }
}

/** 兜底剥离模型偶发泄露的 <｜DSML｜...> 或 <internal_tool_context> 内部标签（含未闭合截断残留）。 */
export function stripLeakedDsmlTags(rawText) {
  let s = String(rawText ?? '')
  if (!s) return ''
  const sep = '(?:[|｜]\\s*)+'
  s = s.replace(new RegExp(`<\\s*${sep}DSML\\s*${sep}[^>]*>[\\s\\S]*?<\\s*\\/\\s*${sep}DSML\\s*${sep}[^>]*>`, 'gi'), '')
  s = s.replace(new RegExp(`<\\s*\\/?\\s*${sep}DSML\\s*${sep}[\\s\\S]*$`, 'gi'), '')
  s = s.replace(/<internal_tool_context>[\s\S]*?(?:<\/internal_tool_context>|$)/gi, '')
  s = s.replace(/<\/internal_tool_context>/gi, '')
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

export const stripLeakedInternalTags = stripLeakedDsmlTags

const INTERNAL_CONTEXT_OPEN = '<internal_tool_context>'
const INTERNAL_CONTEXT_CLOSE = '</internal_tool_context>'
const DSML_OPEN_PREFIX_RE = /^<\s*(?:[|｜]\s*)+DSML\s*(?:[|｜]\s*)+/i
const DSML_OPEN_TAG_FULL_RE = /^<\s*(?:[|｜]\s*)+DSML\s*(?:[|｜]\s*)+[^>]*>/i
const DSML_CLOSE_PREFIX_RE = /^<\s*\/\s*(?:[|｜]\s*)+DSML\s*(?:[|｜]\s*)+/i
const DSML_CLOSE_TAG_FULL_RE = /^<\s*\/\s*(?:[|｜]\s*)+DSML\s*(?:[|｜]\s*)+[^>]*>/i
const DSML_ANY_TAG_RE = /<\s*(\/?)\s*(?:[|｜]\s*)+DSML\s*(?:[|｜]\s*)+[^>]*>/i
const DSML_PARTIAL_PREFIX_RE = /^<\s*(?:\/?\s*(?:[|｜]\s*)*(?:D(?:S(?:M(?:L(?:\s*(?:[|｜]\s*)*)?)?)?)?)?)?$/i

function isPossibleInternalTagPrefix(rawTail) {
  const s = String(rawTail || '')
  if (!s || s[0] !== '<') return false
  const lower = s.toLowerCase()
  if (INTERNAL_CONTEXT_OPEN.startsWith(lower) || INTERNAL_CONTEXT_CLOSE.startsWith(lower)) return true
  if (DSML_PARTIAL_PREFIX_RE.test(s)) return true
  return false
}

/**
 * 流式内部标签尾缓冲过滤器（默认 24 字符 holdback）：
 * - 普通文本零延迟透传（遇到首个 `<` 前立即 emit）。
 * - 同时拦截跨 chunk 拆分的 `<｜DSML｜...>`（支持嵌套深度计数与孤立闭合标签剥离）与 `<internal_tool_context>...</internal_tool_context>`（含未闭合截断残留），防止标签闪屏泄露。
 */
export function createStreamTagFilter({ holdbackChars = STREAM_TAG_HOLDBACK_CHARS } = {}) {
  let pending = ''
  let suppressMode = null // null | 'internal_tool_context' | 'dsml' | 'dsml_tag_head'
  let dsmlDepth = 0
  let pendingHeadKind = null // null | 'open' | 'close'
  let headTailChar = ''

  return {
    push(chunk) {
      if (chunk) pending += String(chunk)
      let out = ''
      while (pending.length > 0) {
        if (suppressMode === 'internal_tool_context') {
          const closeIdx = pending.toLowerCase().indexOf(INTERNAL_CONTEXT_CLOSE)
          if (closeIdx >= 0) {
            pending = pending.slice(closeIdx + INTERNAL_CONTEXT_CLOSE.length)
            suppressMode = null
            continue
          }
          const keepLen = Math.max(holdbackChars, INTERNAL_CONTEXT_CLOSE.length)
          if (pending.length > keepLen) pending = pending.slice(-keepLen)
          break
        }
        if (suppressMode === 'dsml_tag_head') {
          const gtIdx = pending.indexOf('>')
          if (gtIdx < 0) {
            const trimmed = pending.trimEnd()
            if (trimmed) headTailChar = trimmed[trimmed.length - 1]
            pending = ''
            break
          }
          const beforeGt = pending.slice(0, gtIdx).trimEnd()
          const lastNonWs = beforeGt ? beforeGt[beforeGt.length - 1] : headTailChar
          pending = pending.slice(gtIdx + 1)
          headTailChar = ''
          if (pendingHeadKind === 'open' && lastNonWs !== '/') {
            dsmlDepth += 1
          } else if (pendingHeadKind === 'close') {
            dsmlDepth = Math.max(0, dsmlDepth - 1)
          }
          pendingHeadKind = null
          suppressMode = dsmlDepth > 0 ? 'dsml' : null
          continue
        }
        if (suppressMode === 'dsml') {
          const match = DSML_ANY_TAG_RE.exec(pending)
          if (match) {
            pending = pending.slice(match.index + match[0].length)
            if (match[1] === '/') {
              dsmlDepth = Math.max(0, dsmlDepth - 1)
            } else if (!/\/\s*>$/.test(match[0])) {
              dsmlDepth += 1
            }
            if (dsmlDepth === 0) {
              suppressMode = null
            }
            continue
          }
          const lastLt = pending.lastIndexOf('<')
          if (lastLt < 0) {
            pending = ''
            break
          }
          const tail = pending.slice(lastLt)
          if (DSML_OPEN_PREFIX_RE.test(tail)) {
            suppressMode = 'dsml_tag_head'
            pendingHeadKind = 'open'
            const trimmed = tail.trimEnd()
            headTailChar = trimmed ? trimmed[trimmed.length - 1] : ''
            pending = ''
            break
          }
          if (DSML_CLOSE_PREFIX_RE.test(tail)) {
            suppressMode = 'dsml_tag_head'
            pendingHeadKind = 'close'
            headTailChar = ''
            pending = ''
            break
          }
          const keepLen = Math.max(32, holdbackChars)
          if (tail.length < keepLen && DSML_PARTIAL_PREFIX_RE.test(tail)) {
            pending = tail
            break
          }
          pending = ''
          break
        }

        const ltIdx = pending.indexOf('<')
        if (ltIdx < 0) {
          out += pending
          pending = ''
          break
        }
        if (ltIdx > 0) {
          out += pending.slice(0, ltIdx)
          pending = pending.slice(ltIdx)
        }

        const lowerTail = pending.toLowerCase()
        if (lowerTail.startsWith(INTERNAL_CONTEXT_OPEN)) {
          pending = pending.slice(INTERNAL_CONTEXT_OPEN.length)
          suppressMode = 'internal_tool_context'
          continue
        }
        if (lowerTail.startsWith(INTERNAL_CONTEXT_CLOSE)) {
          pending = pending.slice(INTERNAL_CONTEXT_CLOSE.length)
          continue
        }
        const openMatch = DSML_OPEN_TAG_FULL_RE.exec(pending)
        if (openMatch) {
          pending = pending.slice(openMatch[0].length)
          if (!/\/\s*>$/.test(openMatch[0])) {
            dsmlDepth = 1
            suppressMode = 'dsml'
          }
          continue
        }
        const closeMatch = DSML_CLOSE_TAG_FULL_RE.exec(pending)
        if (closeMatch) {
          pending = pending.slice(closeMatch[0].length)
          continue
        }
        if (DSML_OPEN_PREFIX_RE.test(pending)) {
          suppressMode = 'dsml_tag_head'
          pendingHeadKind = 'open'
          const trimmed = pending.trimEnd()
          headTailChar = trimmed ? trimmed[trimmed.length - 1] : ''
          pending = ''
          break
        }
        if (DSML_CLOSE_PREFIX_RE.test(pending)) {
          suppressMode = 'dsml_tag_head'
          pendingHeadKind = 'close'
          headTailChar = ''
          pending = ''
          break
        }
        if (pending.length < holdbackChars && isPossibleInternalTagPrefix(pending)) {
          break
        }
        // 已确认非内部标签（如 `< 100`），立即放出 `<`
        out += '<'
        pending = pending.slice(1)
      }
      return out
    },

    flush() {
      if (suppressMode) {
        pending = ''
        suppressMode = null
        dsmlDepth = 0
        pendingHeadKind = null
        headTailChar = ''
        return ''
      }
      const rest = pending
      pending = ''
      if (!rest) return ''
      return stripLeakedDsmlTags(rest)
    },
  }
}

export function sanitizeChatImages(rawImages) {
  if (rawImages === undefined || rawImages === null) return { images: [] }
  if (!Array.isArray(rawImages)) return { error: '图片参数格式无效' }
  if (rawImages.length > MAX_CHAT_IMAGES) return { error: `单次最多上传 ${MAX_CHAT_IMAGES} 张图片` }
  const images = []
  for (const item of rawImages) {
    const url = String(item ?? '').trim()
    if (!url || !ALLOWED_IMAGE_DATA_URL_RE.test(url)) {
      return { error: '仅支持 JPEG / PNG / WebP 格式图片' }
    }
    const commaIdx = url.indexOf(',')
    const base64Part = commaIdx >= 0 ? url.slice(commaIdx + 1) : ''
    if (!base64Part || base64Part.length > MAX_IMAGE_BASE64_BYTES) {
      return { error: '单张图片大小不能超过 1.5 MB' }
    }
    images.push(url)
  }
  return { images }
}

function isValidWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return false
  return buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WAVE'
}

/** 仅接受最后 N 条 user/assistant 文本消息，丢弃任何客户端伪造的 system/tool 角色。 */
export function sanitizeChatMessages(rawMessages, { hasImages = false, hasFiles = false } = {}) {
  const hasAttachments = hasImages || hasFiles
  const defaultAttachmentPrompt = hasFiles && !hasImages ? '请帮我分析上传的文件内容' : '请分析图片内容'
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    if (hasAttachments) return { messages: [{ role: 'user', content: defaultAttachmentPrompt }] }
    return { error: '请输入提问内容' }
  }
  const cleaned = []
  for (let i = 0; i < rawMessages.length; i += 1) {
    const item = rawMessages[i]
    if (!item || typeof item !== 'object') continue
    const role = item.role
    if (role !== 'user' && role !== 'assistant') continue
    const content = String(item.content ?? '').trim()
    if (!content) {
      if (hasAttachments && role === 'user' && i === rawMessages.length - 1) {
        cleaned.push({ role: 'user', content: defaultAttachmentPrompt })
      }
      continue
    }
    if (role === 'user') {
      if (content.length > MAX_USER_MESSAGE_CHARS) {
        return { error: `单条提问长度不能超过 ${MAX_USER_MESSAGE_CHARS} 字` }
      }
      cleaned.push({ role, content })
    } else {
      const safeAssistantContent = content.length > MAX_ASSISTANT_MESSAGE_CHARS
        ? `${content.slice(0, MAX_ASSISTANT_MESSAGE_CHARS - 1)}…`
        : content
      cleaned.push({ role, content: safeAssistantContent })
    }
  }
  const trimmed = cleaned.slice(-MAX_HISTORY_MESSAGES)
  if (trimmed.length === 0 || trimmed[trimmed.length - 1].role !== 'user') {
    if (hasAttachments) {
      return { messages: [...trimmed, { role: 'user', content: defaultAttachmentPrompt }].slice(-MAX_HISTORY_MESSAGES) }
    }
    return { error: '消息必须以用户提问结尾' }
  }
  return { messages: trimmed }
}

function buildSystemPrompt(user, todayStr) {
  const role = String(user?.role || 'unknown')
  const canPayroll = canUseAiPayrollTool(user)
  const canArchive = canUseAiAssetCenterTool(user)
  const canMp = canEnterMpConsole(user)
  const canMpMarketing = hasMpConsoleAccess(user, 'marketing')
  const storeScope = role === 'manager'
    ? `当前账号角色：${role}（受限店长视角，仅可查询已绑定门店，具体范围由服务端工具校验）。`
    : `当前账号角色：${role}（管理层视角，具体数据范围仍由各只读工具服务端权限严格校验）。`
  const capabilityLine = `当前账号敏感只读工具开通状态：员工薪酬与人效=${canPayroll ? '已开通' : '未开通'}、budu档案馆=${canArchive ? '已开通' : '未开通'}、小程序管理台=${canMp ? '已开通' : '未开通'}、小程序优惠券=${canMpMarketing ? '已开通' : '未开通'}。`
  return [
    '你是 buduOS 的经营助手「柚白」，请始终使用简体中文回答，风格简洁、条理清晰、先给结论再列关键数据。',
    `当前北京时间日期：${todayStr}。`,
    storeScope,
    capabilityLine,
    '核心规则：',
    '1. 涉及营收、订单、热销单品、每日盘点、缺货、糖果工厂在途、门店调拨记录、待审批、库存预警、排班、员工薪酬与人效、小程序、甜意卡、budu 档案馆、小程序优惠券的数据问题，必须先调用对应只读工具，严禁编造或猜测数字；多轮续问中只要筛选范围发生任何变化（变更门店、日期、配送方式、状态，或从单店扩大到「一共/全部」），必须重新调用工具核查，严禁沿用上轮数据推算或凭空补全。',
    '2. 金额统一按“元”展示（保留必要小数）；太妃糖（candy_box）工厂在途与盘点统一按“2500g = 1 箱”口径展示。',
    '3. 若工具返回的 coverage.state 不是 COMPLETE 或仅覆盖 POS 门店日，必须在回答中简要说明数据覆盖范围。',
    '4. 严禁在未调用工具前自行猜测权限不足而拒答，一切权限裁决以服务端工具返回为准；若某项业务数据没有对应的只读工具、或工具返回为空/无权限，必须直接诚实说明「当前没有工具或权限查询该项数据」，严禁凭记忆、历史上下文或模板编造任何金额、门槛、有效期、数量、时间戳、统计口径或工具名；严禁在未真实完成工具调用时声称「已调用工具」「已查询数据库」或「工具返回真实结果」，也不得建议绕过权限。',
    '5. 排班工具返回的是门店排班计划表（含计划班次时间），不等同于日录实际出勤考勤；薪酬与人效工具中的 ROI 定义为“按值班人数均摊的门店营业额 ÷ 个人应发工资”，不含商品成本、房租水电及企业社保/公积金，若 calculationReady=false 须如实说明存在未就绪项与 blockers。',
    '6. 小程序订单来自本地只读归档镜像（每 5 分钟定时同步，无变化行不刷新 importedAt，故 archiveLatestImportedAt 是最近一次订单新增/变更写入时间而非同步任务故障时间）；回答小程序数据时须注明该时间；所有顾客个人信息均已脱敏，严禁猜测或编造收件人姓名、手机号、地址、openid/unionid、交易号或税号。',
    '7. 当用户查税号、统一社会信用代码、开票信息或索要营业执照/PDF/照片原件时，必须调用 get_archive_assets_summary（按门店/关键词检索）；系统会自动把可一键复制的信息卡片和 PDF/图片预览下载卡片附在回复下方，你只需简短说明已找到哪几份并提醒到期日，不要声称无法提供税号或原件，也严禁猜测或编造具体证件号、链接或合同正文。',
    '8. 展示商品时只写商品名称，不要输出 SKU 编码（如 BUDU-BOX-12）。',
    '9. 手机端排版要求：优先用简短编号或要点列表（例如「1. **12颗礼盒**：9件 · ¥621（5.96%）」），不要输出宽 Markdown 表格，避免使用竖线 `|` 表格语法。',
    '10. 门店名称必须原样使用工具返回的中文名称，严禁自行音译英文 key（如将通盈写成桐樱），也不要输出 store-xxx / emp-xxx 等内部 ID。',
    '11. 用户上传表格/文件时，严格基于解析出的表头与数据回答；若标记已截断，先告知当前仅分析前 N 行。',
    '12. 当用户要求生成 Excel / 表格 / PDF 文件（如「把这个月通盈店的调拨记录生成表格给我」）时，必须先调用对应查询工具拿真实数据，再调用 generate_export_file；全部查询工具（营收/热销/盘点/审批/调拨/甜意卡与服务队列/排班/薪酬/档案馆/小程序下钻）均返回 exportDatasetId，导出时必须优先传 exportDatasetId（同时要 Excel 和 PDF 时传 format: "both"），严禁手动复制粘贴大段 rows 数组；系统会自动把可预览/可下载卡片附在回答下方，严禁声称「无法生成/发送 Excel 或 PDF 文件」，也不要只甩纯文本 TSV。',
    '13. 严禁在未调用工具的情况下凭记忆编造 budu 商品口味编号（NO.0–NO.11）、价格、配料或库存；系统没有对应数据时直接说明「当前系统未查到该项数据」。',
    '14. 询问小程序优惠券种类、面额、门槛、有效期、启用状态以及适用/排除规则（如酒水、12样商店、赠品、甜意卡订单）时，必须先调用 get_mp_coupons，严禁凭猜测回答或声称查不到优惠券。',
    '15. 小程序经营多步下钻规则：get_miniprogram_overview_and_orders 已完整支持筛选（deliveryType="pickup"/"delivery"/"unknown"、status、storeName 自提门店、carrier 承运商）、分组（groupBy="day"/"product"/"status"/"refund"/"delivery"/"store"/"carrier"）、已支付口径商品总额/运费/包邮单数/发货时长（avgShipHours）、环比（comparePrev=true）及发布异常（includeAnomalies=true）。问单一门店或单一配送方式（自提/邮寄快递）时必须传对应 storeName / deliveryType（"pickup" / "delivery"）；回答首行必须用一句话回显工具返回的 appliedFilters 实际统计口径（日期范围 · 门店 · 配送方式）；主金额/运费仅统计已支付订单，取消/未付单以 unpaidOrCancelled 单独列示，严禁混加。回答上述维度或优惠券效果（get_mp_coupons(includeReport=true)）时必须主动串联调用，严禁声称查不到已有维度。',
    '16. 全版块 Pro Max 下钻能力指引（严禁对已支持维度误报查不到）：① 营收/POS 查同比环比传 compare="previous"/"year"、查趋势传 includeTrend=true、查经营利润传 includeProfit=true（受成本与人工双权限校验）、查定额减免（满100减6/自定义减免）/百分比折扣/赠品/时段分布/退款原因/甜意卡与平台单/大单奖门店汇总传 includePosDrilldown=true（可叠 orderSource/settlementType）；② 热销单品含赠品量/额、折扣额与退款占比；③ 盘点工具支持 includeStockLedger=true（分店库存台账/零库存/近30天报损）与 includeCatalogHealth=true（缺售价/缺成本[按权限]/无分类/30天零销量滞销）；④ 审批工具支持 approvalStatus 与超48h未处理/按模板汇总；⑤ 调拨工具自带 avgShipHours、超时未发(>48h)、在途单数、少发异常与流向汇总；⑥ 甜意卡工具支持 includeBatches=true（商业批次）、includePolicies=true（排除品类/可用门店/30天临期/台账汇总）及邮寄/开票超48h与7天堆积；⑦ 排班工具支持 includeActualAttendanceSummary=true 对比脱敏实际出勤人数与工时。',
    '17. 已知暂无独立数据源的 C 类缺口（如实说明、严禁编造）：库存商品批次效期（expiryDate）。小程序订单现已支持券名、券抵扣、券带动成交额、取消原因、微信发货同步状态、买赠赠品与自提日期/有码单数统计（严禁输出具体取餐码原码）。',
    '18. 可控写入规则（极其重要）：你**绝不能**直接写入数据库。目前仅对「每日盘点」（propose_daily_inventory_count）、「每日盘点 · 现金盘点」（propose_daily_cash_count）、「门店报损」（propose_store_waste）、「门店调拨草稿」（propose_transfer_draft）和「拍票存报销草稿」（propose_reimbursement_draft）提供生成待确认提案卡的能力。调用成功后必须明确告诉用户「尚未写入数据库，请核对下方确认卡并点击对应确认按钮」，严禁声称「已保存」「已录入」「已提交」「已报损」「已扣库」「已发送备货提醒」或「已提交审批」。若工具返回 needsClarification=true、NEEDS_BREAKDOWN、NEEDS_TARGET_SHIFT、WASTE_REASON_REQUIRED、PACKAGING_UNIT_REQUIRED 或 OCR_MISSING_FIELDS，必须清晰列出候选项、反问目标班次、六档面额张数、报损原因、箱/颗数量或缺失的报销金额/日期，严禁自行猜测品项分类、默认改早班、拆分面额、自动新建货品、绕过包装规格或凭图片猜测发票金额/日期。当用户上传发票/小票/收据要求报销或存报销草稿时必须调用 propose_reimbursement_draft（由服务端调腾讯 OCR 确定性提取，仅当用户文字明确写出金额/日期时才传入对应参数）；若返回 DUPLICATE_INVOICE_NO 则如实说明已拦截防一票两报。门店报损不可撤销且仅限店长/管理员/开发者操作；调拨草稿仅保存为 draft（不会发送企微备货群提醒），报销草稿仅保存为 draft（不会自动提交审批或发通知），绝不能修改历史调拨单。管理员修正现金盘点（shift="revise"）单次仅修正一个班次，若需同时修正早晚班请拆分为两次独立调用。收到「【极速盘点】」语音口述消息时，直接提取门店、品项与数量/水位调用 propose_daily_inventory_count（若口述为六档现金面额则调用 propose_daily_cash_count）生成待确认卡，严禁直写库存。其余业务模块（审批正式提交、调拨正式提交/发货、改价、发货、同步订单、下单等）依然仅只读，不支持任何写入。',
    '19. 历史消息末尾可能包含 <internal_tool_context>...</internal_tool_context> 标签，仅用于系统向你提供上轮已查询的筛选口径参考；严禁在任何回复中输出、复述、引用或提及该标签及其内部 JSON。',
  ].join('\n')
}

const PURE_CHITCHAT_RE = /^(?:你好|您好|hi|hello|hey|哈喽|早上好|上午好|中午好|下午好|晚上好|早安|晚安|谢谢|感谢|多谢|辛苦了|好的|好哒|好滴|好嘞|收到|明白|明白了|了解|知道了|ok|okay|嗯|嗯嗯|行|可以|没问题|再见|拜拜|掰掰|不客气)$/i
const PURE_TEXT_TASK_RE = /^(?:帮我|请)?(?:翻译|润色|改写|扩写|缩写|总结这段话|把下面这段话|写一段|起个标题)/
const PURE_CONCEPT_PREFIX_RE = /^(?:什么是|怎么用|如何使用|规则是什么|解释一下|介绍一下|你有什么功能|你能做什么|支持哪些|怎么操作)/
const CONCEPT_DATA_SIGNAL_RE = /(?:\d|多少|一共|几笔|几单|今天|昨天|本周|上周|本月|上月|近\d|情况|看看|查一下)/
const STAT_METRIC_NUMBER_RE = /(?:\d[\d,]*(?:\.\d+)?\s*(?:笔|单|元|张|件|箱|颗|克|人|次|个|%|小时|天|份|盒|袋|瓶)|(?:¥|￥)\s*\d[\d,]*(?:\.\d+)?|满\s*\d+\s*减\s*\d+|20\d{2}-\d{2}-\d{2})/
const UNVERIFIED_TOOL_CLAIM_RE = /(?:已(?:经)?(?:实际|重新|再次)?调用|重新调用工具|调用工具核实|工具返回的(?:真实)?结果|以下为工具返回|根据(?:数据库|系统|工具|实时)查询|数据库显示|实时查询结果|统计口径[：:]|\b(?:get|list|query|propose)_[a-z0-9_]+\b|source\s*=\s*(?:repurchase|newcomer))/i
const BUSINESS_DOMAIN_RE = /(?:优惠券|首单券|复购券|新人券|满减券|代金券|发券|核销|甜意卡|订单|自提|邮寄|快递|营收|营业额|销售额|实收|流水|客单价|会员|门店|官舍|太古坊|通盈|西单|朝外|库存|盘点|缺货|在途|报损|采购|收货|退货|调拨|排班|值班|早班|晚班|通班|考勤|出勤|工资|薪酬|薪资|人效|提成|大单奖|请假|报销|发票|开票|商品|礼盒|散糖|生巧|成本|利润|证照|执照|税号|档案|审批|退款|小程序)/
const HONEST_NO_TOOL_REFUSAL_RE = /(?:当前没有(?:对应)?工具|暂无(?:对应)?工具|没有工具或权限|暂不支持查询|当前系统未查到|无权限查询|暂无.*权限|无法查询该项|请提供|请问您要查哪|请告知)/
const ZERO_TOOL_RECHECK_REMINDER = '【系统核验提醒】上一轮你未调用任何只读工具就直接输出了业务数据或声称已查库。严禁编造、估算或沿用历史轮次推算任何数据，也严禁在未调工具时声称已调用工具；请立刻调用对应的只读查询工具获取真实数据，若确无对应工具请直接说明「当前没有工具或权限查询该项数据」。'

export const UNVERIFIED_CLAIM_FALLBACK_REPLY = '本轮未成功调用业务查询工具，无法核实该数据，请重试或换一种问法。'

/**
 * 全局默认拦截版「防零工具幻觉」判定（纯函数）：
 * - 仅放行极短纯寒暄/致谢/确认、纯文字改写/翻译、无数据依赖的纯概念解释，以及诚实无工具拒答；
 * - 其余存在可用只读工具的提问，只要第 1 轮返回 toolRounds === 0 且命中：
 *   (a) 具体业务数字/金额/数量/百分比/日期统计；
 *   (b) 声称已查询/已调用/工具返回/统计口径/疑似工具名；
 *   (c) 涉及业务域名词；
 *   一律触发一次 tool_choice: 'required' 定向重查。
 */
export function shouldForceToolRecheck({
  userMessage = '',
  replyText = '',
  toolRounds = 0,
  canCallTools = false,
  availableToolNames = [],
  hasAttachments = false,
} = {}) {
  if (!canCallTools || toolRounds > 0 || hasAttachments) return false
  if (!Array.isArray(availableToolNames) || !availableToolNames.some((n) => String(n || '').startsWith('get_'))) {
    return false
  }
  const q = String(userMessage || '').trim()
  const r = String(replyText || '').trim()
  if (!q || !r) return false

  const hasFakeClaim = UNVERIFIED_TOOL_CLAIM_RE.test(r)
  const hasStatNum = STAT_METRIC_NUMBER_RE.test(r)
  const hasDomainNoun = BUSINESS_DOMAIN_RE.test(r) || BUSINESS_DOMAIN_RE.test(q)

  const cleanQ = q.replace(/^[！!。.~～?？，,、\s]+|[！!。.~～?？，,、\s]+$/g, '')
  if (PURE_CHITCHAT_RE.test(cleanQ) && !hasFakeClaim && !hasStatNum) return false
  if (PURE_TEXT_TASK_RE.test(q) && !BUSINESS_DOMAIN_RE.test(q) && !hasFakeClaim) return false
  if (PURE_CONCEPT_PREFIX_RE.test(q) && !CONCEPT_DATA_SIGNAL_RE.test(q) && !hasFakeClaim && !hasStatNum) return false
  if (HONEST_NO_TOOL_REFUSAL_RE.test(r) && !hasStatNum && !hasFakeClaim) return false

  return Boolean(hasStatNum || hasFakeClaim || hasDomainNoun)
}

/**
 * 服务端最终输出硬拦截：
 * 当本轮最终 toolRounds === 0 时，禁止原文放行任何伪造查库声称、疑似内部工具名或重查后仍输出的编造数字。
 */
export function sanitizeUnverifiedToolClaims({
  replyText = '',
  toolRounds = 0,
  hasAttachments = false,
  zeroToolRecheckTriggered = false,
} = {}) {
  const text = String(replyText ?? '').trim()
  if (toolRounds > 0 || hasAttachments || !text) {
    return { reply: text, blocked: false }
  }
  const hasClaim = UNVERIFIED_TOOL_CLAIM_RE.test(text)
  const stillFabricatingAfterRecheck = Boolean(zeroToolRecheckTriggered && STAT_METRIC_NUMBER_RE.test(text))
  if (hasClaim || stillFabricatingAfterRecheck) {
    return { reply: UNVERIFIED_CLAIM_FALLBACK_REPLY, blocked: true }
  }
  return { reply: text, blocked: false }
}

function defaultEmitAudit(entry) {
  console.log(`[ai-audit] ${JSON.stringify(entry)}`)
}

function createAbortError(message = 'AI 请求超时') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

async function callDeepSeek({
  fetchImpl,
  config,
  messages,
  tools,
  toolChoice,
  timeoutMs,
}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(createAbortError()), timeoutMs)
  try {
    const body = buildOutboundModelParams({
      model: config.model,
      messages,
      tools,
      toolChoice,
      maxTokens: Number.isInteger(config.maxTokens) ? config.maxTokens : DEFAULT_MAX_TOKENS,
      stream: false,
    })
    const res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      const upstreamErr = new Error('AI 上游请求失败')
      upstreamErr.upstreamStatus = res.status
      throw upstreamErr
    }
    return await res.json()
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      const timeoutErr = new Error('AI 分析超时，请缩小查询范围后重试')
      timeoutErr.status = 504
      throw timeoutErr
    }
    if (err?.upstreamStatus === 429) {
      const rateErr = new Error('AI 服务当前繁忙，请稍后再试')
      rateErr.status = 429
      rateErr.upstreamStatus = 429
      throw rateErr
    }
    if (err?.upstreamStatus) {
      const badGw = new Error('AI 服务暂时不可用，请稍后重试')
      badGw.status = 502
      badGw.upstreamStatus = err.upstreamStatus
      throw badGw
    }
    const netErr = new Error('AI 服务暂时不可用，请稍后重试')
    netErr.status = 502
    throw netErr
  } finally {
    clearTimeout(timer)
  }
}

function mapUpstreamStreamError(err, { controller, externalSignal }) {
  if (externalSignal?.aborted) {
    const abortErr = new Error('客户端已断开')
    abortErr.name = 'AbortError'
    abortErr.clientAborted = true
    return abortErr
  }
  if (err?.name === 'AbortError' || controller.signal.aborted) {
    const timeoutErr = new Error('AI 分析超时，请缩小查询范围后重试')
    timeoutErr.status = 504
    return timeoutErr
  }
  if (err?.upstreamStatus === 429) {
    const rateErr = new Error('AI 服务当前繁忙，请稍后再试')
    rateErr.status = 429
    rateErr.upstreamStatus = 429
    return rateErr
  }
  const badGw = new Error('AI 服务暂时不可用，请稍后重试')
  badGw.status = 502
  if (err?.upstreamStatus) badGw.upstreamStatus = err.upstreamStatus
  return badGw
}

/**
 * DeepSeek SSE 流式请求封装：
 * - 显式启用 `stream: true` 与 `stream_options: { include_usage: true }`，从 `choices: []` 末帧读取 usage。
 * - 严格按 `delta.tool_calls[i].index` 聚合 id / type / function.name / function.arguments 分片。
 * - 使用 UTF-8 流式 Decoder（`{ stream: true }`），兼容 Web ReadableStream 与 Node AsyncIterable。
 */
export async function callDeepSeekStream({
  fetchImpl,
  config,
  messages,
  tools,
  toolChoice,
  timeoutMs,
  signal: externalSignal = null,
  onContentDelta = null,
  onToolCallDetected = null,
}) {
  const controller = new AbortController()
  const onExternalAbort = () => controller.abort(externalSignal?.reason || createAbortError('客户端已断开'))
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(createAbortError()), timeoutMs)
  try {
    const body = buildOutboundModelParams({
      model: config.model,
      messages,
      tools,
      toolChoice,
      maxTokens: Number.isInteger(config.maxTokens) ? config.maxTokens : DEFAULT_MAX_TOKENS,
      stream: true,
    })
    const res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) {
      res.body?.cancel?.().catch?.(() => {})
      const upstreamErr = new Error('AI 上游请求失败')
      upstreamErr.upstreamStatus = res.status
      throw upstreamErr
    }
    if (!res.body) {
      const badResp = new Error('AI 服务返回格式异常，请稍后重试')
      badResp.status = 502
      throw badResp
    }

    const decoder = new TextDecoder('utf-8')
    let lineBuffer = ''
    let fullContent = ''
    let finishReason = ''
    let promptTokens = 0
    let completionTokens = 0
    let sawToolCall = false
    const toolCallsByIndex = new Map()

    const handleLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (!line || line.startsWith(':')) return false
      if (!line.startsWith('data:')) return false
      const payload = line.slice(5).trim()
      if (!payload) return false
      if (payload === '[DONE]') return true

      let chunk
      try {
        chunk = JSON.parse(payload)
      } catch {
        return false
      }
      if (chunk?.usage && typeof chunk.usage === 'object') {
        if (Number.isFinite(Number(chunk.usage.prompt_tokens))) promptTokens = Number(chunk.usage.prompt_tokens)
        if (Number.isFinite(Number(chunk.usage.completion_tokens))) completionTokens = Number(chunk.usage.completion_tokens)
      }
      const choices = Array.isArray(chunk?.choices) ? chunk.choices : []
      if (choices.length === 0) return false
      const choice = choices[0]
      if (choice?.finish_reason) finishReason = String(choice.finish_reason)
      const delta = choice?.delta
      if (!delta || typeof delta !== 'object') return false

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        fullContent += delta.content
        onContentDelta?.(delta.content)
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        if (!sawToolCall) {
          sawToolCall = true
          onToolCallDetected?.()
        }
        for (const tc of delta.tool_calls) {
          if (!tc || typeof tc !== 'object') continue
          const idx = Number.isInteger(tc.index) ? tc.index : 0
          let entry = toolCallsByIndex.get(idx)
          if (!entry) {
            entry = { id: '', type: 'function', function: { name: '', arguments: '' } }
            toolCallsByIndex.set(idx, entry)
          }
          if (tc.id) entry.id = String(tc.id)
          if (tc.type) entry.type = String(tc.type)
          if (tc.function && typeof tc.function === 'object') {
            if (typeof tc.function.name === 'string') entry.function.name += tc.function.name
            if (typeof tc.function.arguments === 'string') entry.function.arguments += tc.function.arguments
          }
        }
      }
      return false
    }

    const processText = (text) => {
      lineBuffer += text
      let nlIdx
      let done = false
      while ((nlIdx = lineBuffer.indexOf('\n')) >= 0) {
        const line = lineBuffer.slice(0, nlIdx)
        lineBuffer = lineBuffer.slice(nlIdx + 1)
        if (handleLine(line)) {
          done = true
          break
        }
      }
      return done
    }

    if (typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const chunkText = typeof value === 'string' ? value : decoder.decode(value, { stream: true })
          if (processText(chunkText)) {
            await reader.cancel().catch(() => {})
            break
          }
        }
      } finally {
        reader.releaseLock?.()
      }
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        const chunkText = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
        if (processText(chunkText)) break
      }
    }
    const tailText = decoder.decode()
    if (tailText) processText(tailText)
    if (lineBuffer.trim()) handleLine(lineBuffer)

    const toolCalls = [...toolCallsByIndex.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => entry)

    return {
      content: fullContent,
      tool_calls: toolCalls,
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
      finishReason,
    }
  } catch (err) {
    throw mapUpstreamStreamError(err, { controller, externalSignal })
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
  }
}

async function defaultLoadActiveStaffNames() {
  if (!dbReady() || !prisma?.employee?.findMany) return []
  const rows = await prisma.employee.findMany({
    where: { status: { in: ['ACTIVE', 'PROBATION'] } },
    select: { name: true },
  })
  return normalizeActiveStaffNames(rows.map((r) => r?.name))
}

export function createAiAssistantRouter({
  env = process.env,
  getConfig = () => readAiAssistantConfig(env),
  fetchImpl = globalThis.fetch,
  toolRegistry = null,
  toolDeps = undefined,
  exportStore = null,
  actionStore = null,
  actionExecutors = null,
  alertLowStock = undefined,
  conversationStore = null,
  briefingService = null,
  loadActiveStaffNames = defaultLoadActiveStaffNames,
  heartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
  getShanghaiNow = defaultGetShanghaiNow,
  emitAudit = defaultEmitAudit,
  nowMs = () => Date.now(),
} = {}) {
  const router = Router()
  let cachedStaffNames = []
  let staffCacheExpiresAt = 0
  let staffNamesInFlight = null

  async function getActiveStaffNamesSafe() {
    const now = nowMs()
    if (now < staffCacheExpiresAt) return cachedStaffNames
    if (staffNamesInFlight) return staffNamesInFlight
    staffNamesInFlight = (async () => {
      let timeoutId = null
      try {
        const raw = await Promise.race([
          Promise.resolve().then(() => loadActiveStaffNames()),
          new Promise((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('staff_load_timeout')), STAFF_NAME_LOAD_TIMEOUT_MS)
            timeoutId.unref?.()
          }),
        ])
        const normalized = normalizeActiveStaffNames(raw)
        cachedStaffNames = normalized
        staffCacheExpiresAt = nowMs() + STAFF_NAME_CACHE_TTL_MS
        return normalized
      } catch {
        cachedStaffNames = []
        staffCacheExpiresAt = nowMs() + STAFF_NAME_ERROR_BACKOFF_MS
        return []
      } finally {
        if (timeoutId) clearTimeout(timeoutId)
        staffNamesInFlight = null
      }
    })()
    return staffNamesInFlight
  }
  const activeExportStore = exportStore || createAiExportStore({ nowMs })
  const activeActionStore = actionStore || createAiActionStore({ nowMs })
  const activeConversationStore = conversationStore || createAiConversationStore({ nowMs })
  const activeBriefingService = briefingService || createAiBriefingService({
    ...(toolDeps || {}),
    db: toolDeps?.db || activeActionStore.getDb(),
    getShanghaiNow,
    nowMs,
  })
  const activeActionExecutors = actionExecutors || createDefaultActionExecutors({ db: activeActionStore.getDb(), getShanghaiNow })
  const tools = toolRegistry || createAiToolRegistry({ ...toolDeps, exportStore: activeExportStore, actionStore: activeActionStore, getShanghaiNow })
  router.use(createAiActionsRouter({
    getConfig,
    actionStore: activeActionStore,
    executors: activeActionExecutors,
    ...(alertLowStock !== undefined ? { alertLowStock } : {}),
    emitAudit,
    nowMs,
  }))
  router.use(createAiConversationsRouter({
    getConfig,
    conversationStore: activeConversationStore,
    actionStore: activeActionStore,
    exportStore: activeExportStore,
    nowMs,
  }))
  const dailyCounts = new Map()
  const dailyTranscribeCounts = new Map()
  const inFlightUsers = new Set()
  const inFlightTranscribeUsers = new Set()

  function pruneOldMapKeys(map, todayStr) {
    const suffix = `:${todayStr}`
    for (const key of map.keys()) {
      if (!key.endsWith(suffix)) map.delete(key)
    }
  }

  function getUsedToday(userId, todayStr) {
    if (!userId) return 0
    return dailyCounts.get(`${userId}:${todayStr}`) || 0
  }

  function incrementUsedToday(userId, todayStr) {
    pruneOldMapKeys(dailyCounts, todayStr)
    const key = `${userId}:${todayStr}`
    const next = (dailyCounts.get(key) || 0) + 1
    dailyCounts.set(key, next)
    return next
  }

  function getTranscribeUsedToday(userId, todayStr) {
    if (!userId) return 0
    return dailyTranscribeCounts.get(`${userId}:${todayStr}`) || 0
  }

  function incrementTranscribeUsedToday(userId, todayStr) {
    pruneOldMapKeys(dailyTranscribeCounts, todayStr)
    const key = `${userId}:${todayStr}`
    const next = (dailyTranscribeCounts.get(key) || 0) + 1
    dailyTranscribeCounts.set(key, next)
    return next
  }

  function writeAudit({ requestId, user, model, routeTier = '', routeReason = '', routeFallback = false, toolNames, toolRounds, zeroToolRecheck = false, unverifiedClaimBlocked = false, status, startedAt, promptTokens = 0, completionTokens = 0, imageCount = 0, fileCount = 0, fileExts = [], exportCount = 0, exportFormats = [], proposalCount = 0 }) {
    try {
      // 白名单审计字段：严禁记录提问原文、回答原文、工具参数/结果、图片 base64、文件内容、表头业务数据、转写正文与任何密钥。
      emitAudit({
        requestId,
        userId: String(user?.id || ''),
        username: String(user?.username || ''),
        role: String(user?.role || ''),
        model: String(model || ''),
        routeTier: String(routeTier || ''),
        routeReason: String(routeReason || ''),
        routeFallback: Boolean(routeFallback),
        toolNames: Array.isArray(toolNames) ? toolNames.slice(0, 20) : [],
        toolRounds: Number(toolRounds) || 0,
        ...(zeroToolRecheck ? { zeroToolRecheck: true } : {}),
        ...(unverifiedClaimBlocked ? { unverifiedClaimBlocked: true } : {}),
        imageCount: Number(imageCount) || 0,
        fileCount: Number(fileCount) || 0,
        fileExts: Array.isArray(fileExts) ? fileExts.slice(0, 5) : [],
        exportCount: Number(exportCount) || 0,
        exportFormats: Array.isArray(exportFormats) ? exportFormats.slice(0, 5) : [],
        proposalCount: Number(proposalCount) || 0,
        status: String(status || 'unknown'),
        durationMs: Math.max(0, nowMs() - startedAt),
        promptTokens: Number(promptTokens) || 0,
        completionTokens: Number(completionTokens) || 0,
        timestamp: new Date(nowMs()).toISOString(),
      })
    } catch {
      /* 审计输出异常不得影响主流程 */
    }
  }

  function writeTranscribeAudit({ requestId, user, bytes = 0, lexiconHits, staffNameHits, promptFallback, status, startedAt }) {
    try {
      // 语音审计白名单：仅记录字节数、状态、耗时及纠偏命中数，绝不记录转写文本或员工姓名。
      emitAudit({
        requestId,
        userId: String(user?.id || ''),
        username: String(user?.username || ''),
        role: String(user?.role || ''),
        action: 'transcribe',
        bytes: Number(bytes) || 0,
        ...(typeof lexiconHits === 'number' ? { lexiconHits } : {}),
        ...(typeof staffNameHits === 'number' ? { staffNameHits } : {}),
        ...(promptFallback === true ? { promptFallback: true } : {}),
        status: String(status || 'unknown'),
        durationMs: Math.max(0, nowMs() - startedAt),
        timestamp: new Date(nowMs()).toISOString(),
      })
    } catch {
      /* 审计输出异常不得影响主流程 */
    }
  }

  router.get('/ai/status', (req, res) => {
    const config = getConfig()
    const allowed = canUseAiAssistant(req.user, { allowBoundManager: config.allowBoundManager })
    const todayStr = getShanghaiNow().dateStr
    const used = allowed ? getUsedToday(req.user?.id, todayStr) : 0
    const remainingToday = allowed ? Math.max(0, config.dailyLimit - used) : 0
    const serviceReady = config.enabled && config.configured
    let reason = 'ok'
    if (!req.user || req.user.status !== 'active') reason = 'inactive'
    else if (!allowed) reason = 'forbidden'
    else if (!config.enabled) reason = 'disabled'
    else if (!config.configured) reason = 'unconfigured'
    res.json({
      ok: true,
      canUse: allowed,
      allowed,
      reason,
      enabled: allowed ? serviceReady : false,
      configured: allowed ? config.configured : false,
      model: allowed && config.enabled && config.configured ? config.model : '',
      dailyLimit: allowed ? config.dailyLimit : 0,
      remainingToday,
      canViewPayroll: allowed ? canUseAiPayrollTool(req.user) : false,
      canViewMpConsole: allowed ? canEnterMpConsole(req.user) : false,
      canViewAssetCenter: allowed ? canUseAiAssetCenterTool(req.user) : false,
      canViewSalesReport: allowed ? hasReportSalesView(req.user) : false,
      canViewAllStores: allowed ? hasReportAllStores(req.user) : false,
      quickPrompts: allowed ? buildInitialQuickPrompts(req.user) : [],
    })
  })

  // 零幻觉经营晨报：纯只读权威服务聚合，零 LLM 调用、零每日配额扣减、不占用 inFlightUsers 并发锁。
  router.get('/ai/briefing', async (req, res) => {
    const config = getConfig()
    if (!canUseAiAssistant(req.user, { allowBoundManager: config.allowBoundManager })) {
      return res.status(403).json({ error: '暂未开通柚白使用权限' })
    }
    if (!config.enabled) {
      return res.status(503).json({ error: 'AI 助手尚未启用' })
    }
    const mode = req.query?.mode ? String(req.query.mode).trim() : 't1'
    const date = req.query?.date ? String(req.query.date).trim() : ''
    const rawRefresh = String(req.query?.refresh || '').trim().toLowerCase()
    const refresh = rawRefresh === '1' || rawRefresh === 'true'
    try {
      const result = await activeBriefingService.getDailyBriefing(req.user, { mode, date, refresh })
      if (!result?.ok) {
        return res.status(result?.status || 400).json({ error: result?.error || '晨报参数无效' })
      }
      return res.json(result)
    } catch {
      return res.status(502).json({ error: '经营晨报生成失败，请稍后重试' })
    }
  })

  const rawAudioParser = express.raw({
    type: (req) => /^(audio\/(wav|wave|x-wav)|application\/octet-stream|multipart\/form-data)/i.test(String(req.headers['content-type'] || '')),
    limit: '9mb',
  })

  router.post(
    '/ai/transcribe',
    (req, res, next) => {
      rawAudioParser(req, res, (err) => {
        if (err) {
          if (err.type === 'entity.too.large' || err.status === 413) {
            return res.status(413).json({ error: '音频文件过大，请控制在 8 MB 以内' })
          }
          return res.status(400).json({ error: '音频上传格式无效' })
        }
        return next()
      })
    },
    async (req, res) => {
      const startedAt = nowMs()
      const requestId = crypto.randomUUID().slice(0, 8)
      const config = getConfig()

      if (!canUseAiAssistant(req.user, { allowBoundManager: config.allowBoundManager })) {
        writeTranscribeAudit({ requestId, user: req.user, status: 'forbidden', startedAt })
        return res.status(403).json({ error: '暂未开通柚白使用权限' })
      }
      if (!config.enabled || !config.configured) {
        writeTranscribeAudit({ requestId, user: req.user, status: 'disabled', startedAt })
        return res.status(503).json({ error: 'AI 助手尚未启用或未完成服务端配置' })
      }

      const userId = String(req.user.id || req.user.username || '')
      const todayStr = getShanghaiNow().dateStr
      if (inFlightTranscribeUsers.has(userId)) {
        writeTranscribeAudit({ requestId, user: req.user, status: 'concurrent_limit', startedAt })
        return res.status(429).json({ error: '上一条语音仍在转写中，请稍候' })
      }

      const transcribeDailyLimit = Math.max(config.dailyLimit * 2, 60)
      if (getTranscribeUsedToday(userId, todayStr) >= transcribeDailyLimit) {
        writeTranscribeAudit({ requestId, user: req.user, status: 'rate_limited', startedAt })
        return res.status(429).json({ error: '今日语音转写次数已达上限，请明天再试' })
      }

      const contentType = String(req.headers['content-type'] || '')
      let audioBuffer = null
      try {
        if (/^multipart\/form-data/i.test(contentType)) {
          if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            writeTranscribeAudit({ requestId, user: req.user, status: 'invalid_input', startedAt })
            return res.status(400).json({ error: '请上传 WAV 音频文件' })
          }
          const formData = await new Response(req.body, {
            headers: { 'content-type': contentType },
          }).formData()
          const fileField = formData.get('file')
          if (!fileField || typeof fileField.arrayBuffer !== 'function') {
            writeTranscribeAudit({ requestId, user: req.user, status: 'invalid_input', startedAt })
            return res.status(400).json({ error: '缺少音频字段 file' })
          }
          audioBuffer = Buffer.from(await fileField.arrayBuffer())
        } else if (/^(audio\/(wav|wave|x-wav)|application\/octet-stream)/i.test(contentType)) {
          audioBuffer = Buffer.isBuffer(req.body) ? req.body : null
        } else {
          writeTranscribeAudit({ requestId, user: req.user, status: 'invalid_input', startedAt })
          return res.status(400).json({ error: '仅支持 WAV 音频（multipart/form-data 或 audio/wav）' })
        }
      } catch {
        writeTranscribeAudit({ requestId, user: req.user, status: 'invalid_input', startedAt })
        return res.status(400).json({ error: '音频解析失败，请重新录制' })
      }

      if (!audioBuffer || audioBuffer.length === 0) {
        writeTranscribeAudit({ requestId, user: req.user, status: 'invalid_input', startedAt })
        return res.status(400).json({ error: '音频内容为空，请重新录制' })
      }
      if (audioBuffer.length > MAX_AUDIO_BYTES) {
        writeTranscribeAudit({ requestId, user: req.user, bytes: audioBuffer.length, status: 'invalid_input', startedAt })
        return res.status(400).json({ error: '音频文件不能超过 8 MB' })
      }
      if (!isValidWavBuffer(audioBuffer)) {
        writeTranscribeAudit({ requestId, user: req.user, bytes: audioBuffer.length, status: 'invalid_input', startedAt })
        return res.status(400).json({ error: '仅支持 16-bit PCM WAV 格式音频' })
      }

      incrementTranscribeUsedToday(userId, todayStr)
      inFlightTranscribeUsers.add(userId)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(createAbortError('语音转写超时')), ASR_TIMEOUT_MS)
      const activeStaffNames = await getActiveStaffNamesSafe()
      const effectivePrompt = buildAsrHotwordPrompt(activeStaffNames)

      const callUpstreamAsr = (withPrompt) => {
        const form = new FormData()
        form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'recording.wav')
        if (withPrompt && effectivePrompt) {
          form.append('prompt', effectivePrompt)
        }
        return fetchImpl(`${config.baseUrl}/v1/tools/asr`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${config.apiKey}` },
          body: form,
          signal: controller.signal,
        })
      }

      try {
        const usePrompt = config.asrPromptEnabled !== false
        let promptFallback = false
        let upstream = await callUpstreamAsr(usePrompt)
        if (usePrompt && (upstream.status === 400 || upstream.status === 422)) {
          promptFallback = true
          upstream = await callUpstreamAsr(false)
        }
        if (!upstream.ok) {
          const status = upstream.status === 429 ? 429 : 502
          const msg = status === 429 ? '语音服务当前繁忙，请稍后再试' : '语音转写服务暂时不可用，请稍后重试'
          writeTranscribeAudit({
            requestId,
            user: req.user,
            bytes: audioBuffer.length,
            promptFallback,
            status: `upstream_${upstream.status}`,
            startedAt,
          })
          return res.status(status).json({ error: msg })
        }
        const data = await upstream.json()
        const rawText = String(data?.text ?? data?.data?.text ?? data?.result?.text ?? '').trim()
        const { text, lexiconHits, staffNameHits } = postProcessAsrTranscript(rawText, { staffNames: activeStaffNames })
        const durationMs = Math.max(0, nowMs() - startedAt)
        writeTranscribeAudit({
          requestId,
          user: req.user,
          bytes: audioBuffer.length,
          lexiconHits,
          staffNameHits,
          promptFallback,
          status: 'ok',
          startedAt,
        })
        return res.json({ ok: true, text, durationMs })
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          writeTranscribeAudit({ requestId, user: req.user, bytes: audioBuffer.length, status: 'timeout', startedAt })
          return res.status(504).json({ error: '语音转写超时，请缩短录音后重试' })
        }
        writeTranscribeAudit({ requestId, user: req.user, bytes: audioBuffer.length, status: 'error', startedAt })
        return res.status(502).json({ error: '语音转写服务暂时不可用，请稍后重试' })
      } finally {
        clearTimeout(timer)
        inFlightTranscribeUsers.delete(userId)
      }
    },
  )

  router.get('/ai/exports/:exportId', (req, res) => {
    const config = getConfig()
    if (!canUseAiAssistant(req.user, { allowBoundManager: config.allowBoundManager })) {
      return res.status(403).json({ error: '暂未开通柚白使用权限' })
    }
    const result = activeExportStore.get(req.params.exportId, req.user)
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error })
    }
    const { entry } = result
    const fallbackName = `export.${entry.format}`
    const encodedName = encodeURIComponent(entry.filename)
    res.setHeader('Content-Type', entry.mimeType)
    res.setHeader('Content-Disposition', `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'private, no-store')
    return res.send(entry.buffer)
  })

  router.post('/ai/chat/stream', async (req, res) => {
    const startedAt = nowMs()
    const requestId = crypto.randomUUID().slice(0, 8)
    const config = getConfig()
    const toolNames = []
    let toolRounds = 0
    let promptTokens = 0
    let completionTokens = 0
    let imageCount = 0
    let fileCount = 0
    let fileExts = []

    if (!canUseAiAssistant(req.user, { allowBoundManager: config.allowBoundManager })) {
      writeAudit({ requestId, user: req.user, model: '', toolNames, toolRounds, status: 'forbidden', startedAt, imageCount, fileCount, fileExts })
      return res.status(403).json({ error: '暂未开通柚白使用权限' })
    }
    if (!config.enabled || !config.configured) {
      writeAudit({ requestId, user: req.user, model: config.model, toolNames, toolRounds, status: 'disabled', startedAt, imageCount, fileCount, fileExts })
      return res.status(503).json({ error: 'AI 助手尚未启用或未完成服务端配置' })
    }

    const sanitizedImages = sanitizeChatImages(req.body?.images)
    if (sanitizedImages.error) {
      writeAudit({ requestId, user: req.user, model: config.model, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: sanitizedImages.error })
    }
    const images = sanitizedImages.images
    imageCount = images.length

    const parsedFiles = sanitizeAndParseChatFiles(req.body?.files)
    if (parsedFiles.error) {
      writeAudit({ requestId, user: req.user, model: config.model, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: parsedFiles.error })
    }
    const files = parsedFiles.files
    fileCount = files.length
    fileExts = files.map((f) => f.ext)

    let routeInfo = resolveModelRoute({ config, imageCount, fileCount })
    let activeModel = routeInfo.model
    let activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }
    let routeFallback = false
    const requestedConversationId = req.body?.conversationId ? String(req.body.conversationId).trim() : ''
    const persistenceEnabled = typeof activeConversationStore?.isAvailable === 'function'
      ? activeConversationStore.isAvailable()
      : false
    if (!persistenceEnabled && requestedConversationId) {
      return res.status(503).json({ error: '数据库未配置，暂无法加载或保存历史对话' })
    }

    const rawMessagesInput = typeof req.body?.message === 'string'
      ? [{ role: 'user', content: req.body.message }]
      : req.body?.messages
    const sanitized = sanitizeChatMessages(rawMessagesInput, { hasImages: imageCount > 0, hasFiles: fileCount > 0 })
    if (sanitized.error) {
      writeAudit({ requestId, user: req.user, model: activeModel, routeTier: routeInfo.tier, routeReason: routeInfo.reason, routeFallback, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: sanitized.error })
    }
    routeInfo = resolveModelRoute({
      config,
      latestUserContent: sanitized.messages[sanitized.messages.length - 1].content,
      imageCount,
      fileCount,
      historyTurnCount: Math.floor((sanitized.messages.length - 1) / 2),
    })
    activeModel = routeInfo.model
    activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }

    const userId = String(req.user.id || req.user.username || '')
    const todayStr = getShanghaiNow().dateStr
    if (inFlightUsers.has(userId)) {
      writeAudit({ requestId, user: req.user, model: activeModel, routeTier: routeInfo.tier, routeReason: routeInfo.reason, routeFallback, toolNames, toolRounds, status: 'concurrent_limit', startedAt, imageCount, fileCount, fileExts })
      return res.status(429).json({ error: '上一条提问仍在处理中，请稍候' })
    }

    let existingConversation = null
    if (persistenceEnabled && requestedConversationId) {
      existingConversation = await activeConversationStore.getConversation(requestedConversationId, userId)
      if (!existingConversation) {
        return res.status(404).json({ error: '会话不存在或无权访问', code: 'CONVERSATION_NOT_FOUND' })
      }
    }

    const usedBefore = getUsedToday(userId, todayStr)
    if (usedBefore >= config.dailyLimit) {
      res.setHeader('X-RateLimit-Limit', String(config.dailyLimit))
      res.setHeader('X-RateLimit-Remaining', '0')
      writeAudit({ requestId, user: req.user, model: activeModel, toolNames, toolRounds, status: 'rate_limited', startedAt, imageCount, fileCount, fileExts })
      return res.status(429).json({ error: '今日 AI 提问次数已达上限，请明天再试' })
    }

    const usedAfter = incrementUsedToday(userId, todayStr)
    const remainingToday = Math.max(0, config.dailyLimit - usedAfter)

    inFlightUsers.add(userId)
    let activeConversationId = existingConversation?.id || ''
    let activeConversationTitle = existingConversation?.title || ''
    let userMessageId = ''
    const assistantMessageId = persistenceEnabled ? `msg_${crypto.randomUUID()}` : ''
    const sideChannel = {
      archiveCards: [],
      generatedFiles: [],
      actionProposals: [],
      chartCards: [],
      exportDatasets: new Map(),
      toolExecutions: [],
      conversationId: activeConversationId || null,
      messageId: assistantMessageId || null,
      // 仅驻留当轮请求内存，绝不落库 AiMessage、不回传前端、不写入审计日志。
      uploadedImages: images,
      latestUserContent: '',
    }

    let clientAborted = false
    const streamAbortController = new AbortController()
    let heartbeatTimer = null
    let latestDraftText = ''
    let headersSent = false
    let assistantMessagePersisted = false

    const onResClose = () => {
      // Express 5 / Node 22：严禁使用 req.on('close')（POST body 读完即触发）；仅以 res.on('close') && !res.writableEnded 判中断。
      if (!res.writableEnded) {
        clientAborted = true
        streamAbortController.abort(createAbortError('客户端已断开'))
      }
    }

    const safeWriteSse = (chunk) => {
      if (clientAborted || res.writableEnded || res.destroyed) return false
      try {
        res.write(chunk)
        return true
      } catch {
        clientAborted = true
        streamAbortController.abort(createAbortError('客户端已断开'))
        try {
          if (!res.writableEnded && !res.destroyed) res.destroy?.()
        } catch {
          /* 连接已销毁 */
        }
        return false
      }
    }

    const sendEvent = (type, data) => {
      safeWriteSse(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    try {
      const latestUserContent = sanitized.messages[sanitized.messages.length - 1].content
      sideChannel.latestUserContent = latestUserContent
      const attachmentsMeta = (imageCount > 0 || fileCount > 0)
        ? {
            imageCount,
            files: files.map((f) => ({ name: f.name, ext: f.ext, sizeBytes: Number(f.sizeBytes) || 0 })),
          }
        : null

      let modelHistoryMessages = sanitized.messages
      if (persistenceEnabled) {
        if (existingConversation) {
          const recentRows = await activeConversationStore.listRecentMessagesForContext(existingConversation.id, userId, { limit: 24 })
          const pairedHistory = buildModelHistoryFromDbMessages(recentRows)
          modelHistoryMessages = [...pairedHistory, { role: 'user', content: latestUserContent }]
          const savedUser = await activeConversationStore.appendMessage({
            conversationId: existingConversation.id,
            userId,
            role: 'user',
            content: latestUserContent,
            attachmentsJson: attachmentsMeta,
          })
          userMessageId = savedUser.message.id
          activeConversationId = savedUser.conversation.id
          activeConversationTitle = savedUser.conversation.title
        } else {
          const created = await activeConversationStore.createConversationWithUserMessage({
            userId,
            content: latestUserContent,
            attachmentsJson: attachmentsMeta,
          })
          userMessageId = created.message.id
          activeConversationId = created.conversation.id
          activeConversationTitle = created.conversation.title
          modelHistoryMessages = [{ role: 'user', content: latestUserContent }]
        }
        sideChannel.conversationId = activeConversationId
        sideChannel.messageId = assistantMessageId
      }

      routeInfo = resolveModelRoute({
        config,
        latestUserContent,
        imageCount,
        fileCount,
        historyTurnCount: Math.floor((modelHistoryMessages.length - 1) / 2),
      })
      activeModel = routeInfo.model
      activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }

      res.status(200)
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache, no-transform')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
      res.setHeader('X-RateLimit-Limit', String(config.dailyLimit))
      res.setHeader('X-RateLimit-Remaining', String(remainingToday))
      res.flushHeaders?.()
      headersSent = true
      res.on('close', onResClose)

      const safeHeartbeatMs = Math.max(20, Number(heartbeatMs) || DEFAULT_SSE_HEARTBEAT_MS)
      heartbeatTimer = setInterval(() => {
        safeWriteSse(': ping\n\n')
      }, safeHeartbeatMs)
      heartbeatTimer.unref?.()

      sendEvent('meta', {
        requestId,
        conversationId: activeConversationId || null,
        conversationTitle: activeConversationTitle || '',
        userMessageId: userMessageId || null,
        model: activeModel,
        remainingToday,
      })

      const streamSingleTimeoutMs = Number.isInteger(config.streamSingleTimeoutMs)
        ? config.streamSingleTimeoutMs
        : DEFAULT_STREAM_SINGLE_TIMEOUT_MS
      const streamTotalTimeoutMs = Number.isInteger(config.streamTotalTimeoutMs)
        ? config.streamTotalTimeoutMs
        : DEFAULT_STREAM_TOTAL_TIMEOUT_MS
      const deadline = nowMs() + streamTotalTimeoutMs

      const outboundMessages = modelHistoryMessages.map((msg, idx) => {
        if (idx === modelHistoryMessages.length - 1 && msg.role === 'user') {
          const textWithFiles = parsedFiles.promptBlock
            ? `${msg.content}\n\n${parsedFiles.promptBlock}`
            : msg.content
          if (imageCount > 0) {
            return {
              role: 'user',
              content: [
                { type: 'text', text: textWithFiles },
                ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
              ],
            }
          }
          return { role: 'user', content: textWithFiles }
        }
        return msg
      })
      const conversation = [
        { role: 'system', content: buildSystemPrompt(req.user, todayStr) },
        ...outboundMessages,
      ]

      let totalToolCalls = 0
      let finalReply = ''
      let zeroToolRecheckTriggered = false
      const hasAttachments = imageCount > 0 || fileCount > 0
      const availableToolNames = tools.definitions.map((d) => d?.function?.name).filter(Boolean)

      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        if (clientAborted) {
          const abortErr = new Error('客户端已断开')
          abortErr.name = 'AbortError'
          abortErr.clientAborted = true
          throw abortErr
        }
        const remainingMs = deadline - nowMs()
        if (remainingMs < MIN_ROUND_BUDGET_MS) {
          const timeoutErr = new Error('AI 分析超时，请缩小查询范围后重试')
          timeoutErr.status = 504
          throw timeoutErr
        }
        const canCallTools = round < MAX_TOOL_ROUNDS && totalToolCalls < MAX_TOTAL_TOOL_CALLS
        const roundToolChoice = canCallTools
          ? (zeroToolRecheckTriggered && toolRounds === 0 ? 'required' : 'auto')
          : 'none'
        sendEvent('status', {
          stage: 'thinking',
          label: round === 0 ? '正在理解问题…' : '正在整理分析结果…',
          round,
        })

        const tagFilter = createStreamTagFilter()
        let roundEmittedDelta = false
        let roundResetSent = false
        let roundDraftText = ''

        let streamResult
        try {
          streamResult = await callDeepSeekStream({
            fetchImpl,
            config: activeConfig,
            messages: conversation,
            tools: canCallTools ? tools.definitions : [],
            toolChoice: roundToolChoice,
            timeoutMs: Math.min(streamSingleTimeoutMs, remainingMs),
            signal: streamAbortController.signal,
            onContentDelta: (rawChunk) => {
              if (clientAborted || roundResetSent) return
              const safe = tagFilter.push(rawChunk)
              if (!safe) return
              if (!roundEmittedDelta) {
                sendEvent('status', { stage: 'writing', label: '正在生成回答…', round })
                roundEmittedDelta = true
              }
              roundDraftText += safe
              latestDraftText = roundDraftText
              sendEvent('delta', { text: safe })
            },
            onToolCallDetected: () => {
              if (canCallTools && roundEmittedDelta && !roundResetSent) {
                roundResetSent = true
                roundDraftText = ''
                latestDraftText = ''
                sendEvent('reset_draft', { reason: 'tool_call_started' })
              }
            },
          })
        } catch (callErr) {
          const retryRemainingMs = deadline - nowMs()
          if (
            round === 0
            && routeInfo.canFallback
            && !roundEmittedDelta
            && !clientAborted
            && retryRemainingMs >= MIN_ROUND_BUDGET_MS
            && shouldFallbackModelError(callErr)
          ) {
            routeFallback = true
            activeModel = config.model
            activeConfig = config
            routeInfo = {
              ...routeInfo,
              model: config.model,
              canFallback: false,
              reason: `${routeInfo.reason}_fallback`,
            }
            streamResult = await callDeepSeekStream({
              fetchImpl,
              config: activeConfig,
              messages: conversation,
              tools: canCallTools ? tools.definitions : [],
              toolChoice: roundToolChoice,
              timeoutMs: Math.min(streamSingleTimeoutMs, retryRemainingMs),
              signal: streamAbortController.signal,
              onContentDelta: (rawChunk) => {
                if (clientAborted || roundResetSent) return
                const safe = tagFilter.push(rawChunk)
                if (!safe) return
                if (!roundEmittedDelta) {
                  sendEvent('status', { stage: 'writing', label: '正在生成回答…', round })
                  roundEmittedDelta = true
                }
                roundDraftText += safe
                latestDraftText = roundDraftText
                sendEvent('delta', { text: safe })
              },
              onToolCallDetected: () => {
                if (canCallTools && roundEmittedDelta && !roundResetSent) {
                  roundResetSent = true
                  roundDraftText = ''
                  latestDraftText = ''
                  sendEvent('reset_draft', { reason: 'tool_call_started' })
                }
              },
            })
          } else {
            throw callErr
          }
        }

        promptTokens += Number(streamResult?.usage?.prompt_tokens || 0)
        completionTokens += Number(streamResult?.usage?.completion_tokens || 0)

        const requestedCalls = Array.isArray(streamResult?.tool_calls) ? streamResult.tool_calls : []
        if (requestedCalls.length === 0 || !canCallTools) {
          const tail = tagFilter.flush()
          const candidateReply = stripLeakedDsmlTags(
            `${roundDraftText}${tail && !roundResetSent ? tail : ''}` || streamResult?.content || '',
          )
          if (
            canCallTools
            && toolRounds === 0
            && !zeroToolRecheckTriggered
            && (deadline - nowMs()) >= MIN_ROUND_BUDGET_MS
            && shouldForceToolRecheck({
              userMessage: latestUserContent,
              replyText: candidateReply,
              toolRounds,
              canCallTools,
              availableToolNames,
              hasAttachments,
            })
          ) {
            zeroToolRecheckTriggered = true
            roundDraftText = ''
            latestDraftText = ''
            if (!clientAborted) {
              sendEvent('reset_draft', { reason: 'tool_recheck_required' })
              sendEvent('status', { stage: 'thinking', label: '正在调用工具核实数据…', round: round + 1 })
            }
            conversation.push({ role: 'assistant', content: candidateReply })
            conversation.push({ role: 'user', content: ZERO_TOOL_RECHECK_REMINDER })
            continue
          }
          if (tail && !clientAborted && !roundResetSent) {
            if (!roundEmittedDelta) {
              sendEvent('status', { stage: 'writing', label: '正在生成回答…', round })
              roundEmittedDelta = true
            }
            roundDraftText += tail
            latestDraftText = roundDraftText
            sendEvent('delta', { text: tail })
          }
          finalReply = stripLeakedDsmlTags(roundDraftText || streamResult?.content || '')
          break
        }

        // 本轮若因 tool_call 结束且未触发 reset_draft（例如极端场景仅留在 holdback 中），清理尾缓冲确保不泄露
        tagFilter.flush()
        const remainingCallSlots = MAX_TOTAL_TOOL_CALLS - totalToolCalls
        const callsToRun = requestedCalls.slice(0, remainingCallSlots)
        toolRounds += 1
        conversation.push({
          role: 'assistant',
          content: streamResult.content || '',
          tool_calls: callsToRun,
        })

        const toolResults = await Promise.all(callsToRun.map(async (call) => {
          const name = String(call?.function?.name || '')
          const rawArgs = call?.function?.arguments
          toolNames.push(name)
          sendEvent('status', {
            stage: 'tool_start',
            tool: name,
            label: formatToolProgressLabel(name, 'tool_start'),
            round,
          })
          const content = await tools.execute(name, rawArgs, req.user, sideChannel)
          sendEvent('status', {
            stage: 'tool_done',
            tool: name,
            label: formatToolProgressLabel(name, 'tool_done'),
            round,
          })
          let parsedArgs = null
          let parsedResult = null
          try {
            parsedArgs = typeof rawArgs === 'string' && rawArgs.trim() ? JSON.parse(rawArgs) : (rawArgs || null)
          } catch {
            parsedArgs = null
          }
          try {
            parsedResult = typeof content === 'string' ? JSON.parse(content) : content
          } catch {
            parsedResult = null
          }
          sideChannel.toolExecutions.push({ tool: name, args: parsedArgs, result: parsedResult })
          return {
            role: 'tool',
            tool_call_id: String(call?.id || ''),
            content,
          }
        }))
        totalToolCalls += callsToRun.length
        conversation.push(...toolResults)
      }

      if (clientAborted) {
        const abortErr = new Error('客户端已断开')
        abortErr.name = 'AbortError'
        abortErr.clientAborted = true
        throw abortErr
      }

      const actionProposals = Array.isArray(sideChannel.actionProposals)
        ? Array.from(
            new Map(
              sideChannel.actionProposals
                .filter((p) => p && typeof p === 'object' && p.id)
                .map((p) => [String(p.id), p]),
            ).values(),
          ).slice(0, 3)
        : []

      let unverifiedClaimBlocked = false
      finalReply = stripLeakedDsmlTags(finalReply)
      const streamClaimCheck = sanitizeUnverifiedToolClaims({
        replyText: finalReply,
        toolRounds,
        hasAttachments,
        zeroToolRecheckTriggered,
      })
      if (streamClaimCheck.blocked) {
        unverifiedClaimBlocked = true
        finalReply = streamClaimCheck.reply
        latestDraftText = finalReply
        if (!clientAborted) {
          sendEvent('reset_draft', { reason: 'unverified_claim_blocked' })
          sendEvent('delta', { text: finalReply })
        }
      }
      if (!finalReply) {
        if (actionProposals.length > 0) {
          finalReply = '已为你生成待确认录入卡，请核对无误后点击下方「确认录入」。'
        } else if (sideChannel.generatedFiles.length > 0) {
          finalReply = '已为你生成所需文件，请点击下方卡片预览或下载。'
        } else if (toolRounds === 0) {
          finalReply = UNVERIFIED_CLAIM_FALLBACK_REPLY
        } else {
          finalReply = '已完成相关数据查询，但暂时未能生成总结，请尝试更具体地提问。'
        }
      }

      const archiveCards = finalizeArchiveCardsForUser(sideChannel.archiveCards, req.user, sideChannel.latestUserContent)

      const generatedFiles = Array.isArray(sideChannel.generatedFiles)
        ? sideChannel.generatedFiles.slice(0, 3)
        : []

      const persistedChartCards = filterChartCardsForUser(sideChannel.chartCards, req.user, { stripAcl: false })
      const chartCards = filterChartCardsForUser(persistedChartCards, req.user, { stripAcl: true })
      const suggestedFollowUps = unverifiedClaimBlocked || toolRounds === 0
        ? []
        : buildSuggestedFollowUps({
            user: req.user,
            toolExecutions: sideChannel.toolExecutions,
            sideChannel,
          })

      const dedupToolsUsed = toolRounds === 0 ? [] : [...new Set(toolNames)]
      const safeToolSummaryJson = toolRounds === 0 ? null : buildToolSummaryForStorage(sideChannel.toolExecutions)
      if (persistenceEnabled && activeConversationId) {
        await activeConversationStore.appendMessage({
          conversationId: activeConversationId,
          userId,
          messageId: assistantMessageId,
          role: 'assistant',
          content: finalReply,
          status: 'COMPLETE',
          model: activeModel,
          toolsUsed: dedupToolsUsed,
          metaJson: {
            archiveCards,
            generatedFiles,
            proposalIds: actionProposals.map((p) => p.id),
            ...(persistedChartCards.length > 0 ? { chartCards: persistedChartCards } : {}),
          },
          toolSummaryJson: safeToolSummaryJson,
          promptTokens,
          completionTokens,
        })
        assistantMessagePersisted = true
      }

      if (
        archiveCards.length > 0
        || generatedFiles.length > 0
        || actionProposals.length > 0
        || chartCards.length > 0
        || suggestedFollowUps.length > 0
        || dedupToolsUsed.length > 0
      ) {
        sendEvent('side_channel', {
          archiveCards,
          generatedFiles,
          actionProposals,
          chartCards,
          suggestedFollowUps,
          toolsUsed: dedupToolsUsed,
        })
      }

      writeAudit({
        requestId,
        user: req.user,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        toolNames: dedupToolsUsed,
        toolRounds,
        zeroToolRecheck: zeroToolRecheckTriggered,
        unverifiedClaimBlocked,
        status: 'ok',
        startedAt,
        promptTokens,
        completionTokens,
        imageCount,
        fileCount,
        fileExts,
        exportCount: generatedFiles.length,
        exportFormats: generatedFiles.map((f) => f.format),
        proposalCount: actionProposals.length,
      })

      sendEvent('done', {
        assistantMessageId: assistantMessageId || null,
        reply: finalReply,
        toolsUsed: dedupToolsUsed,
        remainingToday,
        truncated: false,
      })
      if (!clientAborted && !res.writableEnded && !res.destroyed) {
        try {
          res.end()
        } catch {
          /* 连接已关闭 */
        }
      }
    } catch (err) {
      const partialReply = stripLeakedDsmlTags(latestDraftText)
      const hasProposals = Array.isArray(sideChannel.actionProposals) && sideChannel.actionProposals.length > 0
      let partialSaved = false

      const orphanChartCards = filterChartCardsForUser(sideChannel.chartCards, req.user, { stripAcl: false })
      if (!assistantMessagePersisted && persistenceEnabled && activeConversationId && (partialReply.length > 0 || hasProposals || orphanChartCards.length > 0)) {
        try {
          const orphanProposals = Array.from(
            new Map(
              sideChannel.actionProposals
                .filter((p) => p && typeof p === 'object' && p.id)
                .map((p) => [String(p.id), p]),
            ).values(),
          ).slice(0, 3)
          const orphanArchiveCards = finalizeArchiveCardsForUser(sideChannel.archiveCards, req.user, sideChannel.latestUserContent)
          await activeConversationStore.appendMessage({
            conversationId: activeConversationId,
            userId,
            messageId: assistantMessageId,
            role: 'assistant',
            content: partialReply || '本轮分析已中止，已生成的待确认提案卡保留在下方，请核对后操作。',
            status: 'ABORTED',
            model: activeModel,
            toolsUsed: [...new Set(toolNames)],
            metaJson: {
              archiveCards: orphanArchiveCards,
              generatedFiles: Array.isArray(sideChannel.generatedFiles) ? sideChannel.generatedFiles.slice(0, 3) : [],
              proposalIds: orphanProposals.map((p) => p.id),
              ...(orphanChartCards.length > 0 ? { chartCards: orphanChartCards } : {}),
            },
            toolSummaryJson: buildToolSummaryForStorage(sideChannel.toolExecutions),
            promptTokens,
            completionTokens,
          })
          assistantMessagePersisted = true
          partialSaved = true
        } catch {
          /* 中止兜底落库异常不得吞掉原响应 */
        }
      }

      const isAbort = Boolean(clientAborted || err?.clientAborted)
      const status = Number(err?.status) || (isAbort ? 499 : 502)
      const code = isAbort
        ? 'CLIENT_ABORTED'
        : status === 504
          ? 'TIMEOUT'
          : status === 429
            ? 'UPSTREAM_RATE_LIMITED'
            : 'UPSTREAM_ERROR'
      const safeMessage = status === 504
        ? 'AI 分析超时，请缩小查询范围后重试'
        : status === 429
          ? 'AI 服务当前繁忙，请稍后再试'
          : 'AI 服务暂时不可用，请稍后重试'

      writeAudit({
        requestId,
        user: req.user,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        toolNames,
        toolRounds,
        status: isAbort ? 'aborted' : (status === 504 ? 'timeout' : status === 429 ? 'upstream_rate_limited' : 'error'),
        startedAt,
        promptTokens,
        completionTokens,
        imageCount,
        fileCount,
        fileExts,
      })

      if (!headersSent && !res.writableEnded && !res.destroyed) {
        return res.status(status === 499 ? 500 : status).json({ error: safeMessage, code })
      }
      if (!clientAborted && !res.writableEnded && !res.destroyed) {
        sendEvent('error', { code, message: safeMessage, partialSaved })
        if (!clientAborted && !res.writableEnded && !res.destroyed) {
          try {
            res.end()
          } catch {
            /* 连接已关闭 */
          }
        }
      }
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      res.off('close', onResClose)
      inFlightUsers.delete(userId)
    }
  })

  router.post('/ai/chat', async (req, res) => {
    const startedAt = nowMs()
    const requestId = crypto.randomUUID().slice(0, 8)
    const config = getConfig()
    const toolNames = []
    let toolRounds = 0
    let promptTokens = 0
    let completionTokens = 0
    let imageCount = 0
    let fileCount = 0
    let fileExts = []

    if (!canUseAiAssistant(req.user, { allowBoundManager: config.allowBoundManager })) {
      writeAudit({ requestId, user: req.user, model: '', toolNames, toolRounds, status: 'forbidden', startedAt, imageCount, fileCount, fileExts })
      return res.status(403).json({ error: '暂未开通柚白使用权限' })
    }

    if (!config.enabled || !config.configured) {
      writeAudit({ requestId, user: req.user, model: config.model, toolNames, toolRounds, status: 'disabled', startedAt, imageCount, fileCount, fileExts })
      return res.status(503).json({ error: 'AI 助手尚未启用或未完成服务端配置' })
    }

    const sanitizedImages = sanitizeChatImages(req.body?.images)
    if (sanitizedImages.error) {
      writeAudit({ requestId, user: req.user, model: config.model, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: sanitizedImages.error })
    }
    const images = sanitizedImages.images
    imageCount = images.length

    const parsedFiles = sanitizeAndParseChatFiles(req.body?.files)
    if (parsedFiles.error) {
      writeAudit({ requestId, user: req.user, model: config.model, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: parsedFiles.error })
    }
    const files = parsedFiles.files
    fileCount = files.length
    fileExts = files.map((f) => f.ext)

    let routeInfo = resolveModelRoute({ config, imageCount, fileCount })
    let activeModel = routeInfo.model
    let activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }
    let routeFallback = false

    const requestedConversationId = req.body?.conversationId ? String(req.body.conversationId).trim() : ''
    const persistenceEnabled = typeof activeConversationStore?.isAvailable === 'function'
      ? activeConversationStore.isAvailable()
      : false
    if (!persistenceEnabled && requestedConversationId) {
      return res.status(503).json({ error: '数据库未配置，暂无法加载或保存历史对话' })
    }

    const rawMessagesInput = typeof req.body?.message === 'string'
      ? [{ role: 'user', content: req.body.message }]
      : req.body?.messages
    const sanitized = sanitizeChatMessages(rawMessagesInput, { hasImages: imageCount > 0, hasFiles: fileCount > 0 })
    if (sanitized.error) {
      writeAudit({ requestId, user: req.user, model: activeModel, routeTier: routeInfo.tier, routeReason: routeInfo.reason, routeFallback, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: sanitized.error })
    }
    routeInfo = resolveModelRoute({
      config,
      latestUserContent: sanitized.messages[sanitized.messages.length - 1].content,
      imageCount,
      fileCount,
      historyTurnCount: Math.floor((sanitized.messages.length - 1) / 2),
    })
    activeModel = routeInfo.model
    activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }

    const userId = String(req.user.id || req.user.username || '')
    const todayStr = getShanghaiNow().dateStr
    if (inFlightUsers.has(userId)) {
      writeAudit({ requestId, user: req.user, model: activeModel, routeTier: routeInfo.tier, routeReason: routeInfo.reason, routeFallback, toolNames, toolRounds, status: 'concurrent_limit', startedAt, imageCount, fileCount, fileExts })
      return res.status(429).json({ error: '上一条提问仍在处理中，请稍候' })
    }

    // 若携带 conversationId，提前校验本人归属与未软删，避免无效请求消耗当日额度。
    let existingConversation = null
    if (persistenceEnabled && requestedConversationId) {
      existingConversation = await activeConversationStore.getConversation(requestedConversationId, userId)
      if (!existingConversation) {
        return res.status(404).json({ error: '会话不存在或无权访问', code: 'CONVERSATION_NOT_FOUND' })
      }
    }

    const usedBefore = getUsedToday(userId, todayStr)
    if (usedBefore >= config.dailyLimit) {
      res.setHeader('X-RateLimit-Limit', String(config.dailyLimit))
      res.setHeader('X-RateLimit-Remaining', '0')
      writeAudit({ requestId, user: req.user, model: activeModel, toolNames, toolRounds, status: 'rate_limited', startedAt, imageCount, fileCount, fileExts })
      return res.status(429).json({ error: '今日 AI 提问次数已达上限，请明天再试' })
    }

    const usedAfter = incrementUsedToday(userId, todayStr)
    const remainingToday = Math.max(0, config.dailyLimit - usedAfter)
    res.setHeader('X-RateLimit-Limit', String(config.dailyLimit))
    res.setHeader('X-RateLimit-Remaining', String(remainingToday))

    inFlightUsers.add(userId)
    let activeConversationId = existingConversation?.id || ''
    let activeConversationTitle = existingConversation?.title || ''
    let userMessageId = ''
    const assistantMessageId = persistenceEnabled ? `msg_${crypto.randomUUID()}` : ''
    const sideChannel = {
      archiveCards: [],
      generatedFiles: [],
      actionProposals: [],
      chartCards: [],
      exportDatasets: new Map(),
      toolExecutions: [],
      conversationId: activeConversationId || null,
      messageId: assistantMessageId || null,
      // 仅驻留当轮请求内存，绝不落库 AiMessage、不回传前端、不写入审计日志。
      uploadedImages: images,
      latestUserContent: '',
    }
    try {
      const deadline = nowMs() + config.totalTimeoutMs
      const latestUserContent = sanitized.messages[sanitized.messages.length - 1].content
      sideChannel.latestUserContent = latestUserContent
      const attachmentsMeta = (imageCount > 0 || fileCount > 0)
        ? {
            imageCount,
            files: files.map((f) => ({ name: f.name, ext: f.ext, sizeBytes: Number(f.sizeBytes) || 0 })),
          }
        : null

      let modelHistoryMessages = sanitized.messages
      if (persistenceEnabled) {
        if (existingConversation) {
          const recentRows = await activeConversationStore.listRecentMessagesForContext(existingConversation.id, userId, { limit: 24 })
          const pairedHistory = buildModelHistoryFromDbMessages(recentRows)
          modelHistoryMessages = [...pairedHistory, { role: 'user', content: latestUserContent }]
          const savedUser = await activeConversationStore.appendMessage({
            conversationId: existingConversation.id,
            userId,
            role: 'user',
            content: latestUserContent,
            attachmentsJson: attachmentsMeta,
          })
          userMessageId = savedUser.message.id
          activeConversationId = savedUser.conversation.id
          activeConversationTitle = savedUser.conversation.title
        } else {
          const created = await activeConversationStore.createConversationWithUserMessage({
            userId,
            content: latestUserContent,
            attachmentsJson: attachmentsMeta,
          })
          userMessageId = created.message.id
          activeConversationId = created.conversation.id
          activeConversationTitle = created.conversation.title
          modelHistoryMessages = [{ role: 'user', content: latestUserContent }]
        }
        sideChannel.conversationId = activeConversationId
        sideChannel.messageId = assistantMessageId
      }

      routeInfo = resolveModelRoute({
        config,
        latestUserContent,
        imageCount,
        fileCount,
        historyTurnCount: Math.floor((modelHistoryMessages.length - 1) / 2),
      })
      activeModel = routeInfo.model
      activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }

      const outboundMessages = modelHistoryMessages.map((msg, idx) => {
        if (idx === modelHistoryMessages.length - 1 && msg.role === 'user') {
          const textWithFiles = parsedFiles.promptBlock
            ? `${msg.content}\n\n${parsedFiles.promptBlock}`
            : msg.content
          if (imageCount > 0) {
            return {
              role: 'user',
              content: [
                { type: 'text', text: textWithFiles },
                ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
              ],
            }
          }
          return { role: 'user', content: textWithFiles }
        }
        return msg
      })
      const conversation = [
        { role: 'system', content: buildSystemPrompt(req.user, todayStr) },
        ...outboundMessages,
      ]
      let totalToolCalls = 0
      let finalReply = ''
      let zeroToolRecheckTriggered = false
      const hasAttachments = imageCount > 0 || fileCount > 0
      const availableToolNames = tools.definitions.map((d) => d?.function?.name).filter(Boolean)

      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        const remainingMs = deadline - nowMs()
        if (remainingMs < MIN_ROUND_BUDGET_MS) {
          const timeoutErr = new Error('AI 分析超时，请缩小查询范围后重试')
          timeoutErr.status = 504
          throw timeoutErr
        }
        const canCallTools = round < MAX_TOOL_ROUNDS && totalToolCalls < MAX_TOTAL_TOOL_CALLS
        const roundToolChoice = canCallTools
          ? (zeroToolRecheckTriggered && toolRounds === 0 ? 'required' : 'auto')
          : 'none'
        let responseData
        try {
          responseData = await callDeepSeek({
            fetchImpl,
            config: activeConfig,
            messages: conversation,
            tools: canCallTools ? tools.definitions : [],
            toolChoice: roundToolChoice,
            timeoutMs: Math.min(config.singleTimeoutMs, remainingMs),
          })
        } catch (callErr) {
          const retryRemainingMs = deadline - nowMs()
          if (
            round === 0
            && routeInfo.canFallback
            && retryRemainingMs >= MIN_ROUND_BUDGET_MS
            && shouldFallbackModelError(callErr)
          ) {
            routeFallback = true
            activeModel = config.model
            activeConfig = config
            routeInfo = {
              ...routeInfo,
              model: config.model,
              canFallback: false,
              reason: `${routeInfo.reason}_fallback`,
            }
            responseData = await callDeepSeek({
              fetchImpl,
              config: activeConfig,
              messages: conversation,
              tools: canCallTools ? tools.definitions : [],
              toolChoice: roundToolChoice,
              timeoutMs: Math.min(config.singleTimeoutMs, retryRemainingMs),
            })
          } else {
            throw callErr
          }
        }

        promptTokens += Number(responseData?.usage?.prompt_tokens || 0)
        completionTokens += Number(responseData?.usage?.completion_tokens || 0)
        const assistantMessage = responseData?.choices?.[0]?.message
        if (!assistantMessage || typeof assistantMessage !== 'object') {
          const badResp = new Error('AI 服务返回格式异常，请稍后重试')
          badResp.status = 502
          throw badResp
        }

        const requestedCalls = Array.isArray(assistantMessage.tool_calls) ? assistantMessage.tool_calls : []
        if (requestedCalls.length === 0 || !canCallTools) {
          const candidateReply = stripLeakedDsmlTags(String(assistantMessage.content || '').trim())
          if (
            canCallTools
            && toolRounds === 0
            && !zeroToolRecheckTriggered
            && (deadline - nowMs()) >= MIN_ROUND_BUDGET_MS
            && shouldForceToolRecheck({
              userMessage: latestUserContent,
              replyText: candidateReply,
              toolRounds,
              canCallTools,
              availableToolNames,
              hasAttachments,
            })
          ) {
            zeroToolRecheckTriggered = true
            conversation.push({ role: 'assistant', content: candidateReply })
            conversation.push({ role: 'user', content: ZERO_TOOL_RECHECK_REMINDER })
            continue
          }
          finalReply = String(assistantMessage.content || '').trim()
          break
        }

        const remainingCallSlots = MAX_TOTAL_TOOL_CALLS - totalToolCalls
        const callsToRun = requestedCalls.slice(0, remainingCallSlots)
        toolRounds += 1
        conversation.push({
          role: 'assistant',
          content: assistantMessage.content || '',
          tool_calls: callsToRun,
        })

        const toolResults = await Promise.all(callsToRun.map(async (call) => {
          const name = String(call?.function?.name || '')
          const rawArgs = call?.function?.arguments
          toolNames.push(name)
          const content = await tools.execute(name, rawArgs, req.user, sideChannel)
          let parsedArgs = null
          let parsedResult = null
          try {
            parsedArgs = typeof rawArgs === 'string' && rawArgs.trim() ? JSON.parse(rawArgs) : (rawArgs || null)
          } catch {
            parsedArgs = null
          }
          try {
            parsedResult = typeof content === 'string' ? JSON.parse(content) : content
          } catch {
            parsedResult = null
          }
          sideChannel.toolExecutions.push({ tool: name, args: parsedArgs, result: parsedResult })
          return {
            role: 'tool',
            tool_call_id: String(call?.id || ''),
            content,
          }
        }))
        totalToolCalls += callsToRun.length
        conversation.push(...toolResults)
      }

      const actionProposals = Array.isArray(sideChannel.actionProposals)
        ? Array.from(
            new Map(
              sideChannel.actionProposals
                .filter((p) => p && typeof p === 'object' && p.id)
                .map((p) => [String(p.id), p]),
            ).values(),
          ).slice(0, 3)
        : []

      let unverifiedClaimBlocked = false
      finalReply = stripLeakedDsmlTags(finalReply)
      const chatClaimCheck = sanitizeUnverifiedToolClaims({
        replyText: finalReply,
        toolRounds,
        hasAttachments,
        zeroToolRecheckTriggered,
      })
      if (chatClaimCheck.blocked) {
        unverifiedClaimBlocked = true
        finalReply = chatClaimCheck.reply
      }
      if (!finalReply) {
        if (actionProposals.length > 0) {
          finalReply = '已为你生成待确认录入卡，请核对无误后点击下方「确认录入」。'
        } else if (sideChannel.generatedFiles.length > 0) {
          finalReply = '已为你生成所需文件，请点击下方卡片预览或下载。'
        } else if (toolRounds === 0) {
          finalReply = UNVERIFIED_CLAIM_FALLBACK_REPLY
        } else {
          finalReply = '已完成相关数据查询，但暂时未能生成总结，请尝试更具体地提问。'
        }
      }

      const archiveCards = finalizeArchiveCardsForUser(sideChannel.archiveCards, req.user, sideChannel.latestUserContent)

      const generatedFiles = Array.isArray(sideChannel.generatedFiles)
        ? sideChannel.generatedFiles.slice(0, 3)
        : []

      const persistedChartCards = filterChartCardsForUser(sideChannel.chartCards, req.user, { stripAcl: false })
      const chartCards = filterChartCardsForUser(persistedChartCards, req.user, { stripAcl: true })
      const suggestedFollowUps = unverifiedClaimBlocked || toolRounds === 0
        ? []
        : buildSuggestedFollowUps({
            user: req.user,
            toolExecutions: sideChannel.toolExecutions,
            sideChannel,
          })

      const dedupToolsUsed = toolRounds === 0 ? [] : [...new Set(toolNames)]
      const safeToolSummaryJson = toolRounds === 0 ? null : buildToolSummaryForStorage(sideChannel.toolExecutions)
      if (persistenceEnabled && activeConversationId) {
        await activeConversationStore.appendMessage({
          conversationId: activeConversationId,
          userId,
          messageId: assistantMessageId,
          role: 'assistant',
          content: finalReply,
          status: 'COMPLETE',
          model: activeModel,
          toolsUsed: dedupToolsUsed,
          metaJson: {
            archiveCards,
            generatedFiles,
            proposalIds: actionProposals.map((p) => p.id),
            ...(persistedChartCards.length > 0 ? { chartCards: persistedChartCards } : {}),
          },
          toolSummaryJson: safeToolSummaryJson,
          promptTokens,
          completionTokens,
        })
      }

      writeAudit({
        requestId,
        user: req.user,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        toolNames: dedupToolsUsed,
        toolRounds,
        zeroToolRecheck: zeroToolRecheckTriggered,
        unverifiedClaimBlocked,
        status: 'ok',
        startedAt,
        promptTokens,
        completionTokens,
        imageCount,
        fileCount,
        fileExts,
        exportCount: generatedFiles.length,
        exportFormats: generatedFiles.map((f) => f.format),
        proposalCount: actionProposals.length,
      })
      return res.json({
        ok: true,
        reply: finalReply,
        toolsUsed: dedupToolsUsed,
        archiveCards,
        generatedFiles,
        actionProposals,
        chartCards,
        suggestedFollowUps,
        model: activeModel,
        remainingToday,
        ...(persistenceEnabled && activeConversationId
          ? {
              conversationId: activeConversationId,
              conversationTitle: activeConversationTitle,
              userMessageId,
              assistantMessageId,
            }
          : {}),
      })
    } catch (err) {
      // 防孤儿提案兜底：若中间轮次已生成待确认提案但后续异常中止，必须落一条 ABORTED 的 assistant 消息承接。
      if (persistenceEnabled && activeConversationId && Array.isArray(sideChannel.actionProposals) && sideChannel.actionProposals.length > 0) {
        try {
          const orphanProposals = Array.from(
            new Map(
              sideChannel.actionProposals
                .filter((p) => p && typeof p === 'object' && p.id)
                .map((p) => [String(p.id), p]),
            ).values(),
          ).slice(0, 3)
          const orphanArchiveCards = finalizeArchiveCardsForUser(sideChannel.archiveCards, req.user, sideChannel.latestUserContent)
          await activeConversationStore.appendMessage({
            conversationId: activeConversationId,
            userId,
            messageId: assistantMessageId,
            role: 'assistant',
            content: '本轮分析异常中断，已生成的待确认提案卡保留在下方，请核对后操作。',
            status: 'ABORTED',
            model: activeModel,
            toolsUsed: [...new Set(toolNames)],
            metaJson: {
              archiveCards: orphanArchiveCards,
              generatedFiles: Array.isArray(sideChannel.generatedFiles) ? sideChannel.generatedFiles.slice(0, 3) : [],
              proposalIds: orphanProposals.map((p) => p.id),
            },
            toolSummaryJson: buildToolSummaryForStorage(sideChannel.toolExecutions),
            promptTokens,
            completionTokens,
          })
        } catch {
          /* 兜底落库异常不得吞掉原错误响应 */
        }
      }

      const status = Number(err?.status) || 502
      const safeMessage = status === 504
        ? 'AI 分析超时，请缩小查询范围后重试'
        : status === 429
          ? 'AI 服务当前繁忙，请稍后再试'
          : 'AI 服务暂时不可用，请稍后重试'
      writeAudit({
        requestId,
        user: req.user,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        toolNames,
        toolRounds,
        status: status === 504 ? 'timeout' : status === 429 ? 'upstream_rate_limited' : 'error',
        startedAt,
        promptTokens,
        completionTokens,
        imageCount,
        fileCount,
        fileExts,
      })
      return res.status(status).json({ error: safeMessage })
    } finally {
      inFlightUsers.delete(userId)
    }
  })

  /**
   * 无头单轮执行入口（供企业微信 1 对 1 机器人等非 HTTP 通道复用）：
   * 共用鉴权、限流、inFlightUsers 并发锁、AiConversation 持久化、双模型路由与降级、工具链与脱敏审计。
   */
  async function runAiChatTurn({
    user,
    message,
    conversationId = '',
    conversationTitle = '',
    images: rawImages = [],
    files: rawFiles = [],
  } = {}) {
    const startedAt = nowMs()
    const requestId = crypto.randomUUID().slice(0, 8)
    const config = getConfig()
    const toolNames = []
    let toolRounds = 0
    let promptTokens = 0
    let completionTokens = 0
    let imageCount = 0
    let fileCount = 0
    let fileExts = []

    const makeErr = (msg, status = 400, code = '') => {
      const e = new Error(msg)
      e.status = status
      if (code) e.code = code
      return e
    }

    if (!canUseAiAssistant(user, { allowBoundManager: config.allowBoundManager })) {
      writeAudit({ requestId, user, model: '', toolNames, toolRounds, status: 'forbidden', startedAt, imageCount, fileCount, fileExts })
      throw makeErr('暂未开通柚白使用权限', 403, 'AI_FORBIDDEN')
    }
    if (!config.enabled || !config.configured) {
      writeAudit({ requestId, user, model: config.model, toolNames, toolRounds, status: 'disabled', startedAt, imageCount, fileCount, fileExts })
      throw makeErr('AI 助手尚未启用或未完成服务端配置', 503, 'AI_DISABLED')
    }

    const sanitizedImages = sanitizeChatImages(rawImages)
    if (sanitizedImages.error) throw makeErr(sanitizedImages.error, 400, 'INVALID_INPUT')
    const images = sanitizedImages.images
    imageCount = images.length

    const parsedFiles = sanitizeAndParseChatFiles(rawFiles)
    if (parsedFiles.error) throw makeErr(parsedFiles.error, 400, 'INVALID_INPUT')
    const files = parsedFiles.files
    fileCount = files.length
    fileExts = files.map((f) => f.ext)

    const sanitized = sanitizeChatMessages([{ role: 'user', content: String(message ?? '') }], {
      hasImages: imageCount > 0,
      hasFiles: fileCount > 0,
    })
    if (sanitized.error) throw makeErr(sanitized.error, 400, 'INVALID_INPUT')

    const userId = String(user?.id || user?.username || '')
    const todayStr = getShanghaiNow().dateStr
    if (inFlightUsers.has(userId)) {
      writeAudit({ requestId, user, model: config.model, toolNames, toolRounds, status: 'concurrent_limit', startedAt, imageCount, fileCount, fileExts })
      throw makeErr('上一条提问仍在处理中，请稍候', 429, 'CONCURRENT_LIMIT')
    }

    const requestedConversationId = String(conversationId || '').trim()
    const persistenceEnabled = typeof activeConversationStore?.isAvailable === 'function'
      ? activeConversationStore.isAvailable()
      : false
    let existingConversation = null
    if (persistenceEnabled && requestedConversationId) {
      existingConversation = await activeConversationStore.getConversation(requestedConversationId, userId)
    }

    const usedBefore = getUsedToday(userId, todayStr)
    if (usedBefore >= config.dailyLimit) {
      writeAudit({ requestId, user, model: config.model, toolNames, toolRounds, status: 'rate_limited', startedAt, imageCount, fileCount, fileExts })
      throw makeErr('今日 AI 提问次数已达上限，请明天再试', 429, 'RATE_LIMITED')
    }
    const usedAfter = incrementUsedToday(userId, todayStr)
    const remainingToday = Math.max(0, config.dailyLimit - usedAfter)

    inFlightUsers.add(userId)
    let activeConversationId = existingConversation?.id || ''
    let activeConversationTitle = existingConversation?.title || String(conversationTitle || '').trim()
    let userMessageId = ''
    const assistantMessageId = persistenceEnabled ? `msg_${crypto.randomUUID()}` : ''
    let routeInfo = resolveModelRoute({
      config,
      latestUserContent: sanitized.messages[sanitized.messages.length - 1].content,
      imageCount,
      fileCount,
      historyTurnCount: 0,
    })
    let activeModel = routeInfo.model
    let activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }
    let routeFallback = false

    const sideChannel = {
      archiveCards: [],
      generatedFiles: [],
      actionProposals: [],
      chartCards: [],
      exportDatasets: new Map(),
      toolExecutions: [],
      conversationId: activeConversationId || null,
      messageId: assistantMessageId || null,
      uploadedImages: images,
      latestUserContent: '',
    }

    try {
      const deadline = nowMs() + config.totalTimeoutMs
      const latestUserContent = sanitized.messages[sanitized.messages.length - 1].content
      sideChannel.latestUserContent = latestUserContent
      const attachmentsMeta = (imageCount > 0 || fileCount > 0)
        ? {
            imageCount,
            files: files.map((f) => ({ name: f.name, ext: f.ext, sizeBytes: Number(f.sizeBytes) || 0 })),
          }
        : null

      let modelHistoryMessages = sanitized.messages
      if (persistenceEnabled) {
        if (existingConversation) {
          const recentRows = await activeConversationStore.listRecentMessagesForContext(existingConversation.id, userId, { limit: 24 })
          const pairedHistory = buildModelHistoryFromDbMessages(recentRows)
          modelHistoryMessages = [...pairedHistory, { role: 'user', content: latestUserContent }]
          const savedUser = await activeConversationStore.appendMessage({
            conversationId: existingConversation.id,
            userId,
            role: 'user',
            content: latestUserContent,
            attachmentsJson: attachmentsMeta,
          })
          userMessageId = savedUser.message.id
          activeConversationId = savedUser.conversation.id
          activeConversationTitle = savedUser.conversation.title
        } else {
          const created = await activeConversationStore.createConversationWithUserMessage({
            userId,
            title: String(conversationTitle || '').trim(),
            content: latestUserContent,
            attachmentsJson: attachmentsMeta,
          })
          userMessageId = created.message.id
          activeConversationId = created.conversation.id
          activeConversationTitle = created.conversation.title
          modelHistoryMessages = [{ role: 'user', content: latestUserContent }]
        }
        sideChannel.conversationId = activeConversationId
        sideChannel.messageId = assistantMessageId
      }

      routeInfo = resolveModelRoute({
        config,
        latestUserContent,
        imageCount,
        fileCount,
        historyTurnCount: Math.floor((modelHistoryMessages.length - 1) / 2),
      })
      activeModel = routeInfo.model
      activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }

      const outboundMessages = modelHistoryMessages.map((msg, idx) => {
        if (idx === modelHistoryMessages.length - 1 && msg.role === 'user') {
          const textWithFiles = parsedFiles.promptBlock ? `${msg.content}\n\n${parsedFiles.promptBlock}` : msg.content
          if (imageCount > 0) {
            return {
              role: 'user',
              content: [{ type: 'text', text: textWithFiles }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))],
            }
          }
          return { role: 'user', content: textWithFiles }
        }
        return msg
      })
      const conversation = [{ role: 'system', content: buildSystemPrompt(user, todayStr) }, ...outboundMessages]
      let totalToolCalls = 0
      let finalReply = ''
      let zeroToolRecheckTriggered = false
      const hasAttachments = imageCount > 0 || fileCount > 0
      const availableToolNames = tools.definitions.map((d) => d?.function?.name).filter(Boolean)

      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        const remainingMs = deadline - nowMs()
        if (remainingMs < MIN_ROUND_BUDGET_MS) {
          throw makeErr('AI 分析超时，请缩小查询范围后重试', 504, 'TIMEOUT')
        }
        const canCallTools = round < MAX_TOOL_ROUNDS && totalToolCalls < MAX_TOTAL_TOOL_CALLS
        const roundToolChoice = canCallTools
          ? (zeroToolRecheckTriggered && toolRounds === 0 ? 'required' : 'auto')
          : 'none'
        let responseData
        try {
          responseData = await callDeepSeek({
            fetchImpl,
            config: activeConfig,
            messages: conversation,
            tools: canCallTools ? tools.definitions : [],
            toolChoice: roundToolChoice,
            timeoutMs: Math.min(config.singleTimeoutMs, remainingMs),
          })
        } catch (callErr) {
          const retryRemainingMs = deadline - nowMs()
          if (
            round === 0
            && routeInfo.canFallback
            && retryRemainingMs >= MIN_ROUND_BUDGET_MS
            && shouldFallbackModelError(callErr)
          ) {
            routeFallback = true
            activeModel = config.model
            activeConfig = config
            routeInfo = { ...routeInfo, model: config.model, canFallback: false, reason: `${routeInfo.reason}_fallback` }
            responseData = await callDeepSeek({
              fetchImpl,
              config: activeConfig,
              messages: conversation,
              tools: canCallTools ? tools.definitions : [],
              toolChoice: roundToolChoice,
              timeoutMs: Math.min(config.singleTimeoutMs, retryRemainingMs),
            })
          } else {
            throw callErr
          }
        }

        promptTokens += Number(responseData?.usage?.prompt_tokens || 0)
        completionTokens += Number(responseData?.usage?.completion_tokens || 0)
        const assistantMessage = responseData?.choices?.[0]?.message
        if (!assistantMessage || typeof assistantMessage !== 'object') {
          throw makeErr('AI 服务返回格式异常，请稍后重试', 502, 'UPSTREAM_ERROR')
        }
        const requestedCalls = Array.isArray(assistantMessage.tool_calls) ? assistantMessage.tool_calls : []
        if (requestedCalls.length === 0 || !canCallTools) {
          const candidateReply = stripLeakedDsmlTags(String(assistantMessage.content || '').trim())
          if (
            canCallTools
            && toolRounds === 0
            && !zeroToolRecheckTriggered
            && (deadline - nowMs()) >= MIN_ROUND_BUDGET_MS
            && shouldForceToolRecheck({
              userMessage: latestUserContent,
              replyText: candidateReply,
              toolRounds,
              canCallTools,
              availableToolNames,
              hasAttachments,
            })
          ) {
            zeroToolRecheckTriggered = true
            conversation.push({ role: 'assistant', content: candidateReply })
            conversation.push({ role: 'user', content: ZERO_TOOL_RECHECK_REMINDER })
            continue
          }
          finalReply = String(assistantMessage.content || '').trim()
          break
        }
        const callsToRun = requestedCalls.slice(0, MAX_TOTAL_TOOL_CALLS - totalToolCalls)
        toolRounds += 1
        conversation.push({ role: 'assistant', content: assistantMessage.content || '', tool_calls: callsToRun })
        const toolResults = await Promise.all(callsToRun.map(async (call) => {
          const name = String(call?.function?.name || '')
          const rawArgs = call?.function?.arguments
          toolNames.push(name)
          const content = await tools.execute(name, rawArgs, user, sideChannel)
          let parsedArgs = null
          let parsedResult = null
          try { parsedArgs = typeof rawArgs === 'string' && rawArgs.trim() ? JSON.parse(rawArgs) : (rawArgs || null) } catch { parsedArgs = null }
          try { parsedResult = typeof content === 'string' ? JSON.parse(content) : content } catch { parsedResult = null }
          sideChannel.toolExecutions.push({ tool: name, args: parsedArgs, result: parsedResult })
          return { role: 'tool', tool_call_id: String(call?.id || ''), content }
        }))
        totalToolCalls += callsToRun.length
        conversation.push(...toolResults)
      }

      let unverifiedClaimBlocked = false
      finalReply = stripLeakedDsmlTags(finalReply)
      const wecomClaimCheck = sanitizeUnverifiedToolClaims({
        replyText: finalReply,
        toolRounds,
        hasAttachments,
        zeroToolRecheckTriggered,
      })
      if (wecomClaimCheck.blocked) {
        unverifiedClaimBlocked = true
        finalReply = wecomClaimCheck.reply
      }
      if (!finalReply) {
        finalReply = toolRounds === 0
          ? UNVERIFIED_CLAIM_FALLBACK_REPLY
          : '已完成查询，但未生成有效回答，请换一种问法重试。'
      }

      const archiveCards = finalizeArchiveCardsForUser(sideChannel.archiveCards, user, sideChannel.latestUserContent)
      const generatedFiles = Array.from(new Map(sideChannel.generatedFiles.filter((f) => f && f.id).map((f) => [String(f.id), f])).values()).slice(0, 3)
      const actionProposals = Array.from(new Map(sideChannel.actionProposals.filter((p) => p && p.id).map((p) => [String(p.id), p])).values()).slice(0, 3)
      const persistedChartCards = filterChartCardsForUser(sideChannel.chartCards, user, { stripAcl: false })
      const chartCards = filterChartCardsForUser(sideChannel.chartCards, user, { stripAcl: true })
      const dedupToolsUsed = toolRounds === 0 ? [] : [...new Set(toolNames)]
      const safeToolSummaryJson = toolRounds === 0 ? null : buildToolSummaryForStorage(sideChannel.toolExecutions)

      if (persistenceEnabled && activeConversationId) {
        await activeConversationStore.appendMessage({
          conversationId: activeConversationId,
          userId,
          messageId: assistantMessageId,
          role: 'assistant',
          content: finalReply,
          status: 'COMPLETE',
          model: activeModel,
          toolsUsed: dedupToolsUsed,
          metaJson: {
            archiveCards,
            generatedFiles,
            proposalIds: actionProposals.map((p) => p.id),
            ...(persistedChartCards.length > 0 ? { chartCards: persistedChartCards } : {}),
          },
          toolSummaryJson: safeToolSummaryJson,
          promptTokens,
          completionTokens,
        })
      }

      writeAudit({
        requestId,
        user,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        toolNames: dedupToolsUsed,
        toolRounds,
        zeroToolRecheck: zeroToolRecheckTriggered,
        unverifiedClaimBlocked,
        status: 'ok',
        startedAt,
        promptTokens,
        completionTokens,
        imageCount,
        fileCount,
        fileExts,
        exportCount: generatedFiles.length,
        exportFormats: generatedFiles.map((f) => f.format),
        proposalCount: actionProposals.length,
      })

      return {
        ok: true,
        reply: finalReply,
        toolsUsed: dedupToolsUsed,
        archiveCards,
        generatedFiles,
        actionProposals,
        chartCards,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        remainingToday,
        conversationId: activeConversationId || null,
        conversationTitle: activeConversationTitle || '',
        userMessageId: userMessageId || null,
        assistantMessageId: assistantMessageId || null,
      }
    } catch (err) {
      if (persistenceEnabled && activeConversationId && Array.isArray(sideChannel.actionProposals) && sideChannel.actionProposals.length > 0) {
        try {
          const orphanProposals = Array.from(new Map(sideChannel.actionProposals.filter((p) => p && p.id).map((p) => [String(p.id), p])).values()).slice(0, 3)
          await activeConversationStore.appendMessage({
            conversationId: activeConversationId,
            userId,
            messageId: assistantMessageId,
            role: 'assistant',
            content: '本轮分析异常中断，已生成的待确认提案卡保留在下方，请核对后操作。',
            status: 'ABORTED',
            model: activeModel,
            toolsUsed: [...new Set(toolNames)],
            metaJson: { archiveCards: [], generatedFiles: [], proposalIds: orphanProposals.map((p) => p.id) },
            toolSummaryJson: buildToolSummaryForStorage(sideChannel.toolExecutions),
            promptTokens,
            completionTokens,
          })
        } catch {
          /* 兜底落库异常不得吞掉原错误 */
        }
      }
      const status = Number(err?.status) || 502
      writeAudit({
        requestId,
        user,
        model: activeModel,
        routeTier: routeInfo.tier,
        routeReason: routeInfo.reason,
        routeFallback,
        toolNames,
        toolRounds,
        status: status === 504 ? 'timeout' : status === 429 ? 'upstream_rate_limited' : 'error',
        startedAt,
        promptTokens,
        completionTokens,
        imageCount,
        fileCount,
        fileExts,
      })
      throw err
    } finally {
      inFlightUsers.delete(userId)
    }
  }

  router.runAiChatTurn = runAiChatTurn
  router.conversationStore = activeConversationStore
  return router
}

export const aiAssistantRouter = createAiAssistantRouter()
export const runDefaultAiChatTurn = (...args) => aiAssistantRouter.runAiChatTurn(...args)
export const defaultAiConversationStore = aiAssistantRouter.conversationStore
