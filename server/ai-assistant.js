// 管理层 AI 助手路由（方案 A：零 DB 迁移，内存日限流 + 并发锁 + 无敏感原文结构化审计日志）
// 挂载在 /api/v2 下：GET /api/v2/ai/status、POST /api/v2/ai/chat
import express, { Router } from 'express'
import crypto from 'node:crypto'
import { canEnterMpConsole, canUseAiAssistant, canUseAiPayrollTool, hasMpConsoleAccess } from '../shared/accountPermissions.js'
import { getShanghaiNow as defaultGetShanghaiNow } from './daily-inventory.js'
import { createAiToolRegistry } from './ai-tools.js'
import { canUseAiAssetCenterTool } from './asset-center.js'
import { sanitizeAndParseChatFiles } from './ai-file-parser.js'
import { createAiExportStore } from './ai-export.js'
import { createAiActionStore, createAiActionsRouter, createDefaultActionExecutors } from './ai-actions.js'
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
const DEFAULT_MAX_TOKENS = 4096
const ASR_TIMEOUT_MS = 20000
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
  const maxTokens = parsePositiveInt(env.DEEPSEEK_MAX_TOKENS, DEFAULT_MAX_TOKENS, 512, 8192)
  return {
    apiKey,
    configured: Boolean(apiKey),
    enabled,
    allowBoundManager,
    baseUrl,
    model,
    visionModel,
    dailyLimit,
    singleTimeoutMs,
    totalTimeoutMs,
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
    '1. 涉及营收、订单、热销单品、每日盘点、缺货、糖果工厂在途、门店调拨记录、待审批、库存预警、排班、员工薪酬与人效、小程序、甜意卡、budu 档案馆、小程序优惠券的数据问题，必须先调用对应只读工具，严禁编造或猜测数字。',
    '2. 金额统一按“元”展示（保留必要小数）；太妃糖（candy_box）工厂在途与盘点统一按“2500g = 1 箱”口径展示。',
    '3. 若工具返回的 coverage.state 不是 COMPLETE 或仅覆盖 POS 门店日，必须在回答中简要说明数据覆盖范围。',
    '4. 严禁在未调用工具前自行猜测权限不足而拒答，一切权限裁决以服务端工具返回为准；若某工具返回 ok=false 或权限不足，再如实说明无法查询该项及原因，不得伪造数据，也不得建议绕过权限。',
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
    '15. 小程序经营多步下钻规则：get_miniprogram_overview_and_orders 已完整支持筛选（deliveryType="pickup"/"delivery"/"unknown"、status、storeName 自提门店、carrier 承运商）、分组（groupBy="day"/"product"/"status"/"refund"/"delivery"/"store"/"carrier"）、商品总额/运费/包邮单数/发货时长（avgShipHours）、环比（comparePrev=true）及发布异常（includeAnomalies=true）。回答上述维度或优惠券效果（get_mp_coupons(includeReport=true)）时必须主动串联调用，严禁声称查不到已有维度。',
    '16. 全版块 Pro Max 下钻能力指引（严禁对已支持维度误报查不到）：① 营收/POS 查同比环比传 compare="previous"/"year"、查趋势传 includeTrend=true、查经营利润传 includeProfit=true（受成本与人工双权限校验）、查定额减免（满100减6/自定义减免）/百分比折扣/赠品/时段分布/退款原因/甜意卡与平台单/大单奖门店汇总传 includePosDrilldown=true（可叠 orderSource/settlementType）；② 热销单品含赠品量/额、折扣额与退款占比；③ 盘点工具支持 includeStockLedger=true（分店库存台账/零库存/近30天报损）与 includeCatalogHealth=true（缺售价/缺成本[按权限]/无分类/30天零销量滞销）；④ 审批工具支持 approvalStatus 与超48h未处理/按模板汇总；⑤ 调拨工具自带 avgShipHours、超时未发(>48h)、在途单数、少发异常与流向汇总；⑥ 甜意卡工具支持 includeBatches=true（商业批次）、includePolicies=true（排除品类/可用门店/30天临期/台账汇总）及邮寄/开票超48h与7天堆积；⑦ 排班工具支持 includeActualAttendanceSummary=true 对比脱敏实际出勤人数与工时。',
    '17. 已知暂无独立数据源的 C 类缺口（如实说明、严禁编造）：库存商品批次效期（expiryDate）。小程序订单现已支持券名、券抵扣、券带动成交额、取消原因、微信发货同步状态、买赠赠品与自提日期/有码单数统计（严禁输出具体取餐码原码）。',
    '18. 可控写入规则（极其重要）：你**绝不能**直接写入数据库。目前仅对「每日盘点」（propose_daily_inventory_count）和「每日盘点 · 现金盘点」（propose_daily_cash_count）提供生成待确认提案卡的能力。调用成功后必须明确告诉用户「尚未写入数据库，请核对下方确认卡并点击『确认录入』」，严禁声称「已保存」「已录入」「已提交」。若工具返回 needsClarification=true、NEEDS_BREAKDOWN 或 NEEDS_TARGET_SHIFT，必须清晰列出候选项、反问目标班次或反问六档面额张数（100/50/20/10/5/1元），严禁自行猜测品项分类、默认改早班或拆分面额。管理员修正现金盘点（shift="revise"）单次仅修正一个班次，若需同时修正早晚班请拆分为两次独立调用。其余业务模块（审批、调拨、改价、发货、同步订单、下单、费用等）依然仅只读，不支持任何写入。',
    '19. 历史消息末尾可能包含 <internal_tool_context>...</internal_tool_context> 标签，仅用于系统向你提供上轮已查询的筛选口径参考；严禁在任何回复中输出、复述、引用或提及该标签及其内部 JSON。',
  ].join('\n')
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
    const body = {
      model: config.model,
      messages,
      temperature: 0.2,
      max_tokens: Number.isInteger(config.maxTokens) ? config.maxTokens : DEFAULT_MAX_TOKENS,
    }
    if (tools && tools.length > 0 && toolChoice !== 'none') {
      body.tools = tools
      body.tool_choice = toolChoice || 'auto'
    } else if (toolChoice === 'none') {
      body.tool_choice = 'none'
    }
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
      throw rateErr
    }
    if (err?.upstreamStatus) {
      const badGw = new Error('AI 服务暂时不可用，请稍后重试')
      badGw.status = 502
      throw badGw
    }
    const netErr = new Error('AI 服务暂时不可用，请稍后重试')
    netErr.status = 502
    throw netErr
  } finally {
    clearTimeout(timer)
  }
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
  conversationStore = null,
  getShanghaiNow = defaultGetShanghaiNow,
  emitAudit = defaultEmitAudit,
  nowMs = () => Date.now(),
} = {}) {
  const router = Router()
  const activeExportStore = exportStore || createAiExportStore({ nowMs })
  const activeActionStore = actionStore || createAiActionStore({ nowMs })
  const activeConversationStore = conversationStore || createAiConversationStore({ nowMs })
  const activeActionExecutors = actionExecutors || createDefaultActionExecutors({ db: activeActionStore.getDb(), getShanghaiNow })
  const tools = toolRegistry || createAiToolRegistry({ ...toolDeps, exportStore: activeExportStore, actionStore: activeActionStore, getShanghaiNow })
  router.use(createAiActionsRouter({
    getConfig,
    actionStore: activeActionStore,
    executors: activeActionExecutors,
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

  function writeAudit({ requestId, user, model, toolNames, toolRounds, status, startedAt, promptTokens = 0, completionTokens = 0, imageCount = 0, fileCount = 0, fileExts = [], exportCount = 0, exportFormats = [], proposalCount = 0 }) {
    try {
      // 白名单审计字段：严禁记录提问原文、回答原文、工具参数/结果、图片 base64、文件内容、表头业务数据、转写正文与任何密钥。
      emitAudit({
        requestId,
        userId: String(user?.id || ''),
        username: String(user?.username || ''),
        role: String(user?.role || ''),
        model: String(model || ''),
        toolNames: Array.isArray(toolNames) ? toolNames.slice(0, 20) : [],
        toolRounds: Number(toolRounds) || 0,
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

  function writeTranscribeAudit({ requestId, user, bytes = 0, status, startedAt }) {
    try {
      // 语音审计白名单：仅记录字节数、状态与耗时，绝不记录转写文本。
      emitAudit({
        requestId,
        userId: String(user?.id || ''),
        username: String(user?.username || ''),
        role: String(user?.role || ''),
        action: 'transcribe',
        bytes: Number(bytes) || 0,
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
    })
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
      try {
        const form = new FormData()
        form.append('file', new Blob([audioBuffer], { type: 'audio/wav' }), 'recording.wav')
        const upstream = await fetchImpl(`${config.baseUrl}/v1/tools/asr`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${config.apiKey}` },
          body: form,
          signal: controller.signal,
        })
        if (!upstream.ok) {
          const status = upstream.status === 429 ? 429 : 502
          const msg = status === 429 ? '语音服务当前繁忙，请稍后再试' : '语音转写服务暂时不可用，请稍后重试'
          writeTranscribeAudit({ requestId, user: req.user, bytes: audioBuffer.length, status: `upstream_${upstream.status}`, startedAt })
          return res.status(status).json({ error: msg })
        }
        const data = await upstream.json()
        const text = String(data?.text ?? data?.data?.text ?? data?.result?.text ?? '').trim()
        const durationMs = Math.max(0, nowMs() - startedAt)
        writeTranscribeAudit({ requestId, user: req.user, bytes: audioBuffer.length, status: 'ok', startedAt })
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

    const activeModel = imageCount > 0 ? config.visionModel : config.model
    const activeConfig = activeModel === config.model ? config : { ...config, model: activeModel }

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
      writeAudit({ requestId, user: req.user, model: activeModel, toolNames, toolRounds, status: 'invalid_input', startedAt, imageCount, fileCount, fileExts })
      return res.status(400).json({ error: sanitized.error })
    }

    const userId = String(req.user.id || req.user.username || '')
    const todayStr = getShanghaiNow().dateStr
    if (inFlightUsers.has(userId)) {
      writeAudit({ requestId, user: req.user, model: activeModel, toolNames, toolRounds, status: 'concurrent_limit', startedAt, imageCount, fileCount, fileExts })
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
      exportDatasets: new Map(),
      toolExecutions: [],
      conversationId: activeConversationId || null,
      messageId: assistantMessageId || null,
    }
    try {
      const deadline = nowMs() + config.totalTimeoutMs
      const latestUserContent = sanitized.messages[sanitized.messages.length - 1].content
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

      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        const remainingMs = deadline - nowMs()
        if (remainingMs < MIN_ROUND_BUDGET_MS) {
          const timeoutErr = new Error('AI 分析超时，请缩小查询范围后重试')
          timeoutErr.status = 504
          throw timeoutErr
        }
        const canCallTools = round < MAX_TOOL_ROUNDS && totalToolCalls < MAX_TOTAL_TOOL_CALLS
        const responseData = await callDeepSeek({
          fetchImpl,
          config: activeConfig,
          messages: conversation,
          tools: canCallTools ? tools.definitions : [],
          toolChoice: canCallTools ? 'auto' : 'none',
          timeoutMs: Math.min(config.singleTimeoutMs, remainingMs),
        })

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

      finalReply = stripLeakedDsmlTags(finalReply)
      if (!finalReply) {
        if (actionProposals.length > 0) {
          finalReply = '已为你生成待确认录入卡，请核对无误后点击下方「确认录入」。'
        } else if (sideChannel.generatedFiles.length > 0) {
          finalReply = '已为你生成所需文件，请点击下方卡片预览或下载。'
        } else {
          finalReply = '已完成相关数据查询，但暂时未能生成总结，请尝试更具体地提问。'
        }
      }

      const archiveCards = canUseAiAssetCenterTool(req.user)
        ? Array.from(
            new Map(
              sideChannel.archiveCards
                .filter((card) => card && typeof card === 'object' && card.id)
                .map((card) => [String(card.id), card]),
            ).values(),
          ).slice(0, 6)
        : []

      const generatedFiles = Array.isArray(sideChannel.generatedFiles)
        ? sideChannel.generatedFiles.slice(0, 3)
        : []

      const dedupToolsUsed = [...new Set(toolNames)]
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
          },
          toolSummaryJson: buildToolSummaryForStorage(sideChannel.toolExecutions),
          promptTokens,
          completionTokens,
        })
      }

      writeAudit({
        requestId,
        user: req.user,
        model: activeModel,
        toolNames,
        toolRounds,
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
          const orphanArchiveCards = canUseAiAssetCenterTool(req.user)
            ? Array.from(
                new Map(
                  sideChannel.archiveCards
                    .filter((card) => card && typeof card === 'object' && card.id)
                    .map((card) => [String(card.id), card]),
                ).values(),
              ).slice(0, 6)
            : []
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

  return router
}

export const aiAssistantRouter = createAiAssistantRouter()
