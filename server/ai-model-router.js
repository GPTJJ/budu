// 柚白双模型可配置路由（纯函数，零 LLM 分类开销，默认关闭安全回退单模型）
// 环境变量：
// - AI_MODEL_ROUTING_ENABLED（默认 false：关闭时固定回退 config.model）
// - DEEPSEEK_FAST_MODEL（默认回退 config.model）
// - DEEPSEEK_STRONG_MODEL（默认回退 config.model）
// - AI_MODEL_ROUTING_FALLBACK_ON_ERROR（默认 true：首轮遇上游 4xx/5xx、超时或不支持 tool_calls 时自动降级至 config.model）

const REASONING_MODEL_RE = /\b(?:deepseek-reasoner|r1|o1|o3|o4-mini)\b|reasoner/i

const WRITE_PROPOSAL_INTENT_RE = /(盘点|现金|报损|调拨|报销|草稿|极速盘点|修正|补录|录入|点钞|发票|小票|收据)/i

const COMPLEX_ANALYTICS_INTENT_RE = /(利润|毛利|成本|人效|roi|同比|环比|趋势|减免|拆解|导出|excel|pdf|表格|异常|滞销|排查|原因|分析|对比|汇总|排班|薪酬|工资|优惠券|甜意卡)/i

const LONG_QUERY_CHAR_THRESHOLD = 80
const LONG_HISTORY_TURN_THRESHOLD = 4

function parseFlagDefaultFalse(value) {
  const s = String(value ?? '').trim().toLowerCase()
  return s === '1' || s === 'true'
}

function parseFlagDefaultTrue(value) {
  if (value === undefined || value === null || String(value).trim() === '') return true
  const s = String(value).trim().toLowerCase()
  return s !== '0' && s !== 'false'
}

/** 识别推理型模型名（此类模型通常不接受 temperature 等采样参数） */
export function isReasoningModel(modelName) {
  return REASONING_MODEL_RE.test(String(modelName || '').trim())
}

/** 读取双模型路由可选配置，默认全部安全回退到 fallbackModel */
export function readModelRoutingConfig(env = process.env, fallbackModel = 'deepseek-chat') {
  const base = String(fallbackModel || 'deepseek-chat').trim() || 'deepseek-chat'
  return {
    routingEnabled: parseFlagDefaultFalse(env.AI_MODEL_ROUTING_ENABLED),
    fastModel: String(env.DEEPSEEK_FAST_MODEL || '').trim() || base,
    strongModel: String(env.DEEPSEEK_STRONG_MODEL || '').trim() || base,
    routingFallbackOnError: parseFlagDefaultTrue(env.AI_MODEL_ROUTING_FALLBACK_ON_ERROR),
  }
}

/**
 * 确定性双模型路由决策（零额外 LLM 分类调用）：
 * - imageCount > 0 -> vision (config.visionModel)
 * - !routingEnabled -> default (config.model)
 * - 文件 / 写入提案意图 / 复杂下钻导出分析 / 长多轮或长提问 -> strong
 * - 其余轻量单点问答与寒暄 -> fast
 */
export function resolveModelRoute({
  config = {},
  latestUserContent = '',
  imageCount = 0,
  fileCount = 0,
  historyTurnCount = 0,
} = {}) {
  const defaultModel = String(config.model || 'deepseek-chat').trim() || 'deepseek-chat'
  const visionModel = String(config.visionModel || defaultModel).trim() || defaultModel
  const routingEnabled = Boolean(config.routingEnabled)
  const fallbackOnError = config.routingFallbackOnError !== false

  if (Number(imageCount) > 0) {
    return {
      tier: 'vision',
      model: visionModel,
      reason: 'has_images',
      routingEnabled,
      canFallback: false,
    }
  }

  if (!routingEnabled) {
    return {
      tier: 'default',
      model: defaultModel,
      reason: 'routing_disabled',
      routingEnabled: false,
      canFallback: false,
    }
  }

  const fastModel = String(config.fastModel || defaultModel).trim() || defaultModel
  const strongModel = String(config.strongModel || defaultModel).trim() || defaultModel
  const text = String(latestUserContent || '').trim()
  const turns = Number(historyTurnCount) || 0

  let strongReason = ''
  if (Number(fileCount) > 0) strongReason = 'has_files'
  else if (WRITE_PROPOSAL_INTENT_RE.test(text)) strongReason = 'write_proposal_intent'
  else if (COMPLEX_ANALYTICS_INTENT_RE.test(text)) strongReason = 'complex_analytics_intent'
  else if (turns >= LONG_HISTORY_TURN_THRESHOLD || text.length >= LONG_QUERY_CHAR_THRESHOLD) {
    strongReason = 'long_context_or_query'
  }

  if (strongReason) {
    return {
      tier: 'strong',
      model: strongModel,
      reason: strongReason,
      routingEnabled: true,
      canFallback: fallbackOnError && strongModel !== defaultModel,
    }
  }

  return {
    tier: 'fast',
    model: fastModel,
    reason: 'lightweight_query',
    routingEnabled: true,
    canFallback: fallbackOnError && fastModel !== defaultModel,
  }
}

/** 构造兼容普通模型与推理型模型的上游请求体 */
export function buildOutboundModelParams({
  model,
  messages,
  tools = [],
  toolChoice = 'auto',
  maxTokens = 4096,
  stream = false,
} = {}) {
  const safeModel = String(model || 'deepseek-chat').trim() || 'deepseek-chat'
  const body = {
    model: safeModel,
    messages,
    max_tokens: Number.isInteger(maxTokens) ? maxTokens : 4096,
  }
  if (!isReasoningModel(safeModel)) {
    body.temperature = 0.2
  }
  if (stream) {
    body.stream = true
    body.stream_options = { include_usage: true }
  }
  if (Array.isArray(tools) && tools.length > 0 && toolChoice !== 'none') {
    body.tools = tools
    body.tool_choice = toolChoice || 'auto'
  } else if (toolChoice === 'none') {
    body.tool_choice = 'none'
  }
  return body
}

/** 判断上游错误是否允许降级回退至默认单模型 */
export function shouldFallbackModelError(err) {
  if (!err || err.clientAborted) return false
  if (Number(err.upstreamStatus) >= 400) return true
  const status = Number(err.status)
  return status === 400 || status === 404 || status === 422 || status === 429 || status === 502 || status === 504
}
