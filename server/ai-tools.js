// 管理层 AI 助手只读 Function Calling 工具层
// 严格 fail-closed：原样透传 req.user 给现有权威只读服务，不重复写 SQL、不借 AI 提权。
import { prisma } from './pg.js'
import {
  reportQueryService as defaultReportQueryService,
  operatingCostAuthority as defaultOperatingCostAuthority,
} from './report-center.js'
import {
  buildDailyInventoryOverview as defaultBuildDailyInventoryOverview,
  getShanghaiNow as defaultGetShanghaiNow,
  accessibleDailyInventoryStoresFor as defaultAccessibleDailyInventoryStoresFor,
  listDailyInventoryOperatingStores as defaultListDailyInventoryOperatingStores,
  loadEnabledDailyInventoryStoreItems as defaultLoadEnabledDailyInventoryStoreItems,
  evaluateDailyInventorySheetPermissions as defaultEvaluateDailyInventorySheetPermissions,
  evaluateDailyCashPermissions as defaultEvaluateDailyCashPermissions,
  parseDailyInventoryDateStr as defaultParseDailyInventoryDateStr,
  formatDailyDateOnly,
  normalizeDailyInventoryUnit,
  normalizeCashBreakdown,
  CASH_DENOMINATIONS,
  levelLabel,
} from './daily-inventory.js'
import { STORE_EARLIEST_TIMES } from './daily-inventory-seed.js'
import {
  ACTION_TYPES,
  EXPENSE_TYPES,
  canCreateTransferDraftForStore,
  canStoreWasteAccessStore,
  cleanupOrphanReimbursementAttachments,
  cleanupUserExpiredReimbursementAttachments,
  evaluateInvoiceTitleMatch,
  formatReimbursementDraftRemark,
  formatStoreWasteAuditReason,
  formatTransferDraftNote,
  hasReimbursementDraftAccess,
  hasStoreWasteModuleAccess,
  hasTransferDraftModuleAccess,
  isStoreWasteManager,
  serializeActionProposalForClient,
} from './ai-actions.js'
import { transferItemCreates } from './v2.js'
import { listApprovalRequests as defaultListApprovalRequests, stageApprovalAttachment as defaultStageApprovalAttachment } from './approvals.js'
import { deleteAssetData as defaultDeleteAssetData } from './asset-storage.js'
import { extractInvoiceFromBase64 as defaultExtractInvoiceFromBase64, normalizeOcrDate } from './ocr.js'
import { listStockAlerts as defaultListStockAlerts, summarizePendingStoreServices as defaultSummarizePendingStoreServices } from './v2.js'
import { listScheduleShifts as defaultListScheduleShifts } from './schedule.js'
import { loadAuthoritativePayrollRange as defaultLoadAuthoritativePayrollRange } from './payroll-authority.js'
import {
  buildOnlineCatalogOverview as defaultBuildOnlineCatalogOverview,
  buildOnlineCatalogAnalytics as defaultBuildOnlineCatalogAnalytics,
  buildOnlineCatalogDrilldown as defaultBuildOnlineCatalogDrilldown,
  buildOnlineCouponReport as defaultBuildOnlineCouponReport,
  listOnlineArchiveOrdersSafe as defaultListOnlineArchiveOrdersSafe,
  listOnlineProductProfilesSummary as defaultListOnlineProductProfilesSummary,
  listOnlineRefundsSummarySafe as defaultListOnlineRefundsSummarySafe,
} from './online-catalog.js'
import { buildSweetCardOverview as defaultBuildSweetCardOverview } from './sweet-card.js'
import {
  buildAssetCenterSummarySafe as defaultBuildAssetCenterSummarySafe,
  canUseAiAssetCenterTool,
  loadArchiveCardsByIds as defaultLoadArchiveCardsByIds,
} from './asset-center.js'
import {
  MODULE_KEYS,
  canUseAiPayrollTool,
  hasInventoryTransferAll,
  hasModuleAccess,
  hasMpConsoleAccess,
  hasReportAllStores,
  hasReportCostView,
  hasReportLaborView,
  isSuperUser,
} from '../shared/accountPermissions.js'
import {
  queryPosOrdersDrilldown as defaultQueryPosOrdersDrilldown,
  queryInventoryAndCatalogHealth as defaultQueryInventoryAndCatalogHealth,
  querySweetCardDetailsSafe as defaultQuerySweetCardDetailsSafe,
  queryActualAttendanceAggregate as defaultQueryActualAttendanceAggregate,
  round1,
  round2 as round2Helper,
} from './ai-drilldown-queries.js'
import { getOnlineCatalogPublisher as defaultGetOnlineCatalogPublisher } from './online-catalog-publisher.js'
import { serializeCouponTemplate } from './mini-program-coupons.js'
import { createAiExportStore } from './ai-export.js'
import {
  buildDailyInventoryCharts,
  buildMiniprogramCharts,
  buildMpCouponsCharts,
  buildPayrollCharts,
  buildSalesSummaryCharts,
  buildTopProductsCharts,
  pushChartCardsToContext,
} from './ai-charts.js'
import { FIXED_STORES, fixedStoreName } from '../shared/storeDirectory.js'

const MP_COUPON_TIMEOUT_MS = 8000
const MP_COUPON_EXCLUDED_CATEGORIES = Object.freeze(['酒水', '12样商店'])
const MP_COUPON_EXCLUDE_RULES = Object.freeze([
  '赠品不计入优惠券门槛金额',
  '第三方商品（酒水/12样商店）暂不支持使用优惠券',
  '甜意卡在线结算订单不能使用优惠券',
])

const MAX_TOOL_OUTPUT_CHARS = 16000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const STORE_INTERNAL_ID_RE = /^store-[a-z0-9_-]+$/i
const ASCII_KEY_RE = /^[a-z0-9_-]+$/i
const HAN_RE = /[\u4e00-\u9fff]/
const UNKNOWN_STORE_NAME = '未知门店'
const reverseStoreNameToKey = new WeakMap()
const storeEntriesByMap = new WeakMap()
const ALL_STORE_KEYWORDS = new Set(['all', '全部', '全部门店', '所有门店', '全门店', '全部店铺'])
const STORE_CITY_PREFIX_RE = /^(?:北京市?|上海市?|广州市?|深圳市?|杭州市?|成都市?|南京市?|武汉市?|重庆市?|天津市?|苏州市?|西安市?)/
const STORE_SUFFIX_RE = /(?:中心店|旗舰店|体验店|专卖店|形象店|概念店|总店|分店|门店|商店|中心|店)$/

function normalizeStoreRawToken(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000·•\-_—–−－()（）]+/g, '')
}

function normalizeStoreCoreToken(raw) {
  let token = normalizeStoreRawToken(raw)
  if (!token) return ''
  const withoutCity = token.replace(STORE_CITY_PREFIX_RE, '')
  if (withoutCity.length >= 2) token = withoutCity
  for (let i = 0; i < 3; i += 1) {
    const stripped = token.replace(STORE_SUFFIX_RE, '')
    if (stripped === token || stripped.length < 2) break
    token = stripped
  }
  return token
}

function registerStoreAlias(map, alias, name) {
  const cleanAlias = String(alias ?? '').trim()
  if (!cleanAlias) return
  map.set(cleanAlias, name)
  map.set(cleanAlias.toLowerCase(), name)
}

function registerCanonicalName(reverseMap, name, canonicalKey) {
  const cleanName = String(name ?? '').trim()
  const cleanKey = String(canonicalKey ?? '').trim()
  if (!cleanName || !cleanKey) return
  reverseMap.set(cleanName, cleanKey)
  reverseMap.set(cleanName.toLowerCase(), cleanKey)
}

function upsertStoreEntry(entryMap, { key, name, aliases = [] }) {
  const cleanKey = String(key ?? '').trim()
  const cleanName = String(name ?? '').trim()
  if (!cleanKey || !cleanName) return
  const existing = entryMap.get(cleanKey)
  if (existing) {
    existing.name = cleanName
    existing.fullNorm = normalizeStoreRawToken(cleanName)
    existing.coreNorm = normalizeStoreCoreToken(cleanName)
    existing.aliases.add(cleanKey)
    existing.aliases.add(cleanKey.toLowerCase())
    for (const a of aliases) {
      const ca = String(a ?? '').trim()
      if (ca) {
        existing.aliases.add(ca)
        existing.aliases.add(ca.toLowerCase())
      }
    }
    return
  }
  const aliasSet = new Set([cleanKey, cleanKey.toLowerCase()])
  for (const a of aliases) {
    const ca = String(a ?? '').trim()
    if (ca) {
      aliasSet.add(ca)
      aliasSet.add(ca.toLowerCase())
    }
  }
  entryMap.set(cleanKey, {
    key: cleanKey,
    name: cleanName,
    fullNorm: normalizeStoreRawToken(cleanName),
    coreNorm: normalizeStoreCoreToken(cleanName),
    aliases: aliasSet,
  })
}

export async function loadStoreDisplayNameMap(db = prisma) {
  const map = new Map()
  const reverse = new Map()
  const entryMap = new Map()
  for (const s of FIXED_STORES) {
    const key = String(s?.key || '').trim()
    const name = String(s?.name || '').trim()
    if (key && name) {
      registerStoreAlias(map, key, name)
      registerCanonicalName(reverse, name, key)
      upsertStoreEntry(entryMap, { key, name, aliases: [key] })
    }
  }
  if (db?.store?.findMany) {
    try {
      const rows = await db.store.findMany({ select: { key: true, name: true } })
      for (const row of rows || []) {
        const name = String(row?.name || '').trim()
        if (!name) continue
        const canonicalKey = String(row?.key || row?.code || row?.id || '').trim()
        registerStoreAlias(map, row?.key, name)
        registerStoreAlias(map, row?.id, name)
        registerStoreAlias(map, row?.code, name)
        if (canonicalKey) {
          registerCanonicalName(reverse, name, canonicalKey)
          upsertStoreEntry(entryMap, {
            key: canonicalKey,
            name,
            aliases: [row?.key, row?.id, row?.code],
          })
        }
      }
    } catch {
      /* 门店目录查询失败时回退预置门店名称映射 */
    }
  }
  reverseStoreNameToKey.set(map, reverse)
  storeEntriesByMap.set(map, [...entryMap.values()])
  return map
}

export function resolveStoreDisplayName(rawKey, storeNameMap, fallbackName = '', { allowEmpty = false } = {}) {
  const key = String(rawKey ?? '').trim()
  const fallback = String(fallbackName ?? '').trim()
  const map = storeNameMap instanceof Map ? storeNameMap : null

  const lookup = (value) => {
    if (!map || !value) return ''
    return map.get(value) || map.get(value.toLowerCase()) || ''
  }

  if (!key) {
    if (fallback) {
      const hitFallback = lookup(fallback)
      if (hitFallback) return hitFallback
      if (!STORE_INTERNAL_ID_RE.test(fallback) && !ASCII_KEY_RE.test(fallback)) {
        return fallback
      }
    }
    return allowEmpty ? '' : UNKNOWN_STORE_NAME
  }

  if (key.toLowerCase() === 'unknown') return UNKNOWN_STORE_NAME

  const hit = lookup(key)
  if (hit) return hit

  if (fallback && fallback !== key) {
    const hitFallback = lookup(fallback)
    if (hitFallback) return hitFallback
    if (!STORE_INTERNAL_ID_RE.test(fallback) && !ASCII_KEY_RE.test(fallback)) {
      return fallback
    }
  }

  if (HAN_RE.test(key) && !STORE_INTERNAL_ID_RE.test(key)) {
    return key
  }

  return UNKNOWN_STORE_NAME
}

function listAvailableStoreNames(storeNameMap, allowedStores = null) {
  const entries = storeNameMap instanceof Map ? (storeEntriesByMap.get(storeNameMap) || []) : []
  const allowedSet = Array.isArray(allowedStores) && allowedStores.length > 0
    ? new Set(allowedStores.map((k) => String(k || '').trim()).filter(Boolean))
    : null
  const names = []
  const seen = new Set()
  for (const entry of entries) {
    if (allowedSet && !allowedSet.has(entry.key)) continue
    if (!seen.has(entry.name)) {
      seen.add(entry.name)
      names.push(entry.name)
    }
  }
  return names
}

function buildStoreResolveError(resolved, { label = '门店', allowedStores = null, storeNameMap = null } = {}) {
  const availableStores = listAvailableStoreNames(storeNameMap, allowedStores)
  if (resolved.errorCode === 'STORE_AMBIGUOUS') {
    const allowedSet = Array.isArray(allowedStores) && allowedStores.length > 0
      ? new Set(allowedStores.map((k) => String(k || '').trim()).filter(Boolean))
      : null
    const visibleCandidates = resolved.ambiguousMatches
      .filter((m) => (!allowedSet || allowedSet.has(m.key)))
      .map((m) => m.name)
    const candidateNames = visibleCandidates.length > 0 ? visibleCandidates : availableStores
    return {
      ok: false,
      status: 400,
      code: 'STORE_AMBIGUOUS',
      error: `${label}「${resolved.unresolvedTokens.join('、')}」匹配到多家门店，请确认具体门店${candidateNames.length > 0 ? `：${candidateNames.join('、')}` : ''}`,
      availableStores: candidateNames,
    }
  }
  return {
    ok: false,
    status: 400,
    code: 'STORE_NOT_FOUND',
    error: `未找到${label}「${resolved.unresolvedTokens.join('、')}」，请改用以下门店名称之一重试${availableStores.length > 0 ? `：${availableStores.join('、')}` : ''}`,
    availableStores,
  }
}

/**
 * 统一门店筛选解析（供全部 AI 查询工具复用）：
 * - 支持英文 key / id / code、中文全称、以及去「北京」前缀和末尾「店 / 中心店 / 中心」后的唯一核心词匹配；
 * - 遇到歧义或未命中绝不静默透传成无效字符串去查 DB 制造假 0 条，而是返回结构化错误。
 */
export function resolveStoreFilterDetailed(rawStore, storeNameMap) {
  const cleaned = cleanOptionalStore(rawStore)
  const availableStores = listAvailableStoreNames(storeNameMap)
  if (!cleaned) {
    return {
      ok: true,
      value: '',
      keys: [],
      errorCode: '',
      error: '',
      unresolvedTokens: [],
      ambiguousMatches: [],
      availableStores,
    }
  }
  const normalizedWhole = normalizeStoreRawToken(cleaned)
  if (ALL_STORE_KEYWORDS.has(cleaned.toLowerCase()) || ALL_STORE_KEYWORDS.has(normalizedWhole)) {
    return {
      ok: true,
      value: '',
      keys: [],
      errorCode: '',
      error: '',
      unresolvedTokens: [],
      ambiguousMatches: [],
      availableStores,
    }
  }

  const reverse = storeNameMap instanceof Map ? reverseStoreNameToKey.get(storeNameMap) : null
  const entries = storeNameMap instanceof Map ? (storeEntriesByMap.get(storeNameMap) || []) : []
  const tokens = cleaned.split(/[,，、]+/).map((part) => part.trim()).filter(Boolean)
  if (tokens.length === 0) {
    return {
      ok: true,
      value: '',
      keys: [],
      errorCode: '',
      error: '',
      unresolvedTokens: [],
      ambiguousMatches: [],
      availableStores,
    }
  }

  const resolvedKeys = []
  const seenKeys = new Set()
  const addKey = (key) => {
    const k = String(key || '').trim()
    if (!k || seenKeys.has(k)) return
    seenKeys.add(k)
    resolvedKeys.push(k)
  }

  for (const token of tokens) {
    const lowerToken = token.toLowerCase()
    const fullNorm = normalizeStoreRawToken(token)
    const coreNorm = normalizeStoreCoreToken(token)

    // 1. 精确命中 alias (key / id / code) 或完整中文名
    const exactAlias = entries.filter((e) => e.aliases.has(token) || e.aliases.has(lowerToken) || e.name === token || e.name.toLowerCase() === lowerToken)
    if (exactAlias.length === 1) {
      addKey(exactAlias[0].key)
      continue
    }
    if (reverse) {
      const revHit = reverse.get(token) || reverse.get(lowerToken)
      if (revHit) {
        addKey(revHit)
        continue
      }
    }

    // 2. 归一化全称精确匹配
    if (fullNorm) {
      const fullNormHits = entries.filter((e) => e.fullNorm === fullNorm)
      if (fullNormHits.length === 1) {
        addKey(fullNormHits[0].key)
        continue
      }
      if (fullNormHits.length > 1) {
        const res = {
          ok: false,
          value: '',
          keys: [],
          errorCode: 'STORE_AMBIGUOUS',
          unresolvedTokens: [token],
          ambiguousMatches: fullNormHits.map((e) => ({ key: e.key, name: e.name })),
          availableStores,
        }
        return { ...res, error: buildStoreResolveError(res, { storeNameMap }).error }
      }
    }

    // 3. 核心词精确匹配（去「北京」前缀与末尾「店 / 中心店 / 中心」）
    if (coreNorm.length >= 2) {
      const coreHits = entries.filter((e) => e.coreNorm === coreNorm)
      if (coreHits.length === 1) {
        addKey(coreHits[0].key)
        continue
      }
      if (coreHits.length > 1) {
        const res = {
          ok: false,
          value: '',
          keys: [],
          errorCode: 'STORE_AMBIGUOUS',
          unresolvedTokens: [token],
          ambiguousMatches: coreHits.map((e) => ({ key: e.key, name: e.name })),
          availableStores,
        }
        return { ...res, error: buildStoreResolveError(res, { storeNameMap }).error }
      }

      // 4. 核心词/全称模糊包含匹配（唯一才命中，多家报歧义）
      const fuzzyHits = entries.filter((e) => (
        e.fullNorm.includes(coreNorm)
        || e.coreNorm.includes(coreNorm)
        || (e.coreNorm.length >= 2 && coreNorm.includes(e.coreNorm))
      ))
      if (fuzzyHits.length === 1) {
        addKey(fuzzyHits[0].key)
        continue
      }
      if (fuzzyHits.length > 1) {
        const res = {
          ok: false,
          value: '',
          keys: [],
          errorCode: 'STORE_AMBIGUOUS',
          unresolvedTokens: [token],
          ambiguousMatches: fuzzyHits.map((e) => ({ key: e.key, name: e.name })),
          availableStores,
        }
        return { ...res, error: buildStoreResolveError(res, { storeNameMap }).error }
      }
    }

    // 5. 未命中：严禁静默透传无效 token 查出假 0 条
    const res = {
      ok: false,
      value: '',
      keys: [],
      errorCode: 'STORE_NOT_FOUND',
      unresolvedTokens: [token],
      ambiguousMatches: [],
      availableStores,
    }
    return { ...res, error: buildStoreResolveError(res, { storeNameMap }).error }
  }

  return {
    ok: true,
    value: resolvedKeys.join(','),
    keys: resolvedKeys,
    errorCode: '',
    error: '',
    unresolvedTokens: [],
    ambiguousMatches: [],
    availableStores,
  }
}

export function resolveStoreFilterParam(rawStore, storeNameMap) {
  const res = resolveStoreFilterDetailed(rawStore, storeNameMap)
  return res.ok ? res.value : ''
}

function round2(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) / 100
}

function centsToYuanText(value) {
  if (value === null || value === undefined || value === '') return null
  try {
    const cents = BigInt(value)
    const negative = cents < 0n
    const abs = negative ? -cents : cents
    const yuan = abs / 100n
    const frac = (abs % 100n).toString().padStart(2, '0')
    return `${negative ? '-' : ''}${yuan}.${frac}`
  } catch {
    return null
  }
}

function bpsToPctText(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return `${(n / 100).toFixed(2)}%`
}

function shiftDateDays(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + deltaDays)
  return d.toISOString().slice(0, 10)
}

function cleanOptionalDate(raw, fallback = '') {
  const s = String(raw ?? '').trim()
  if (!s) return fallback
  if (!DATE_RE.test(s)) return null
  return s
}

function cleanOptionalStore(raw) {
  return String(raw ?? '').trim().slice(0, 200)
}

function serializeToolResult(payload) {
  const raw = JSON.stringify(payload)
  if (raw.length <= MAX_TOOL_OUTPUT_CHARS) return raw
  // 安全截断：保留顶层摘要，对数组字段按半数缩减，仍超限则只返回截断提示。
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const compact = { ...payload, truncated: true }
    for (const key of Object.keys(compact)) {
      if (Array.isArray(compact[key]) && compact[key].length > 10) {
        compact[key] = compact[key].slice(0, 10)
      }
    }
    const compactJson = JSON.stringify(compact)
    if (compactJson.length <= MAX_TOOL_OUTPUT_CHARS) return compactJson
  }
  return JSON.stringify({
    ok: true,
    truncated: true,
    message: '查询结果过大已截断，请缩小日期范围或指定单店后重试。',
  })
}

function formatSafeToolError(err) {
  const status = Number(err?.status) || 500
  if (status >= 400 && status < 500) {
    return { ok: false, status, error: String(err?.message || '无权限或参数无效').slice(0, 120) }
  }
  if (status === 503) {
    return { ok: false, status, error: '数据库暂不可用' }
  }
  return { ok: false, status: 500, error: '查询服务暂时不可用' }
}

export const AI_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'get_sales_summary',
      description: '查询指定日期区间与门店的营业收入、订单量、客单价、退款/折扣及渠道与结算构成（单位：元）。支持同比/环比对比（compare）、趋势曲线（includeTrend）、经营利润/成本拆解（includeProfit，需成本与人工双权限）、以及 POS 深度下钻（includePosDrilldown：定额减免如满100减6/自定义减免、百分比折扣、赠品减免、北京时间时段分布、退款原因、甜意卡与平台单、大单奖门店汇总）。',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '开始日期 YYYY-MM-DD，默认北京时间今日' },
          to: { type: 'string', description: '结束日期 YYYY-MM-DD，默认等于 from，最长 92 天' },
          store: { type: 'string', description: '可选，门店 key 或逗号分隔多个门店 key，留空查权限内全部门店' },
          compare: {
            type: 'string',
            enum: ['none', 'previous', 'year'],
            description: '可选，对比模式：none（默认不对比）/ previous（环比上一等长周期）/ year（同比去年同期）',
          },
          includeTrend: { type: 'boolean', description: '可选，是否返回按日/周/月营收趋势点，默认 false' },
          includeProfit: { type: 'boolean', description: '可选，是否返回经营利润与成本拆解（权限由服务端实时校验，请直接调用），默认 false' },
          includePosDrilldown: { type: 'boolean', description: '可选，是否返回 POS 深度下钻（定额减免、百分比折扣、赠品、时段分布、退款原因、甜意卡与平台单、大单奖门店汇总），默认 false' },
          orderSource: {
            type: 'string',
            enum: ['STORE_POS', 'MEITUAN', 'TAOBAO_FLASH', 'JD_INSTANT', 'OTHER'],
            description: '可选，POS 深度下钻按订单来源筛选（传入自动开启 includePosDrilldown）',
          },
          settlementType: {
            type: 'string',
            enum: ['WECHAT', 'ALIPAY', 'CASH', 'SWEET_CARD', 'MIXED', 'PLATFORM', 'CUSTOM'],
            description: '可选，POS 深度下钻按结算方式筛选（传入自动开启 includePosDrilldown）',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_daily_inventory_status',
      description: '查询每日盘点进度、缺货/偏低明细及太妃糖工厂采购在途箱数（糖果口径：2500g = 1 箱）。支持附加分店库存台账/零库存/近30天报损（includeStockLedger）与 SKU 健康检查（includeCatalogHealth：缺售价、缺成本[按权限]、无分类、30天零销量滞销商品）。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '盘点日期 YYYY-MM-DD，默认北京时间今日' },
          storeKey: { type: 'string', description: '可选，单个门店 key，留空查权限内全部门店' },
          candyOnly: { type: 'boolean', description: '是否仅返回太妃糖（candy_box）相关缺货/偏低项，默认 false' },
          includeStockLedger: { type: 'boolean', description: '可选，是否返回分店库存台账汇总、零库存样本与近 30 天报损统计，默认 false' },
          includeCatalogHealth: { type: 'boolean', description: '可选，是否返回 SKU 主数据健康巡检（缺售价/缺成本/无分类/30天零销量，权限由服务端实时校验），默认 false' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_pending_approvals_and_alerts',
      description: '汇总审批单据（含总金额、超 48 小时未处理计数、最久等待小时数、按模板汇总）、待核准采购收货单、库存台账低库存预警以及今日盘点缺货/偏低摘要。',
      parameters: {
        type: 'object',
        properties: {
          store: { type: 'string', description: '可选，门店 key 过滤库存预警与盘点摘要' },
          approvalScope: {
            type: 'string',
            enum: ['todo', 'all'],
            description: '待审批查询范围：todo 为待本人审批（默认），all 为全部待审（仅超管有效）',
          },
          approvalStatus: {
            type: 'string',
            enum: ['pending', 'approved', 'rejected', 'all'],
            description: '可选，审批单状态筛选：pending（默认）/ approved / rejected / all',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_top_selling_products',
      description: '查询指定日期区间与门店的热销单品排行（基于 POS 权威门店日），含净销售额、销量、赠品数量/金额、折扣金额、退款占比与点单率。',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '开始日期 YYYY-MM-DD，默认近 7 天起点' },
          to: { type: 'string', description: '结束日期 YYYY-MM-DD，默认北京时间今日' },
          store: { type: 'string', description: '可选，门店 key 或逗号分隔多个门店 key' },
          sort: {
            type: 'string',
            enum: ['productRevenue', 'salesQuantity', 'salesCents'],
            description: '排序维度：productRevenue（净销售额，默认）/ salesQuantity（销量）/ salesCents（销售额）',
          },
          search: { type: 'string', description: '可选，商品名称关键词' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数上限 1–20，默认 10' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_schedule_shifts',
      description: '查询门店排班计划表（含值班员工姓名、计划班次时间、门店/按日排班汇总）。支持单周 weekStart 或跨周 from/to 区间（上限 31 天），以及按门店/员工筛选；传 includeActualAttendanceSummary=true 可同时查看脱敏的实际出勤人数与工时汇总（不含个人出勤明细或薪资）。',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '开始日期 YYYY-MM-DD，默认北京时间今日' },
          to: { type: 'string', description: '结束日期 YYYY-MM-DD，默认等于 from，最长 31 天' },
          weekStart: { type: 'string', description: '可选，周一日期 YYYY-MM-DD（传入时按该整周查询）' },
          store: { type: 'string', description: '可选，门店 key，留空查权限内全部门店' },
          staffName: { type: 'string', description: '可选，员工姓名关键词模糊筛选' },
          includeActualAttendanceSummary: { type: 'boolean', description: '可选，是否返回脱敏的实际出勤人数与工时汇总（对比计划排班），默认 false' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_staff_payroll_and_roi',
      description: '查询指定月份或日期区间的权威员工薪酬构成与毛营收人效（权限由服务端实时校验，请直接调用）。注意：人效 ROI = 值班人数均摊营业额 ÷ 个人应发工资，不含商品成本、房租水电及企业承担的社保/公积金。',
      parameters: {
        type: 'object',
        properties: {
          month: { type: 'string', description: '月份 YYYY-MM，默认北京时间当前月（传 from/to 时忽略）' },
          from: { type: 'string', description: '可选，自定义开始日期 YYYY-MM-DD（最长 92 天）' },
          to: { type: 'string', description: '可选，自定义结束日期 YYYY-MM-DD' },
          store: { type: 'string', description: '可选，门店 key 筛选' },
          staffName: { type: 'string', description: '可选，员工姓名关键词模糊筛选' },
          sort: {
            type: 'string',
            enum: ['salary', 'workedRevenue', 'roi', 'payableHours'],
            description: '排序维度：salary（应发工资，默认）/ workedRevenue（值班均摊营收）/ roi（人效倍数）/ payableHours（计薪工时）',
          },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回人数上限 1–50，默认 30' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_miniprogram_overview_and_orders',
      description: '查询小程序管理台的纯本地 PostgreSQL 只读数据与多维下钻分析：概览成交/待发货/退款、待发货订单摘要（已脱敏）、交易分析与商品榜、门店自提/快递配送（deliveryType）、订单状态（status）、自提门店（storeName）、快递承运商（carrier）筛选与分组、已支付口径商品总额/运费/包邮单数/发货时长汇总、券抵扣与带动成交额（coupon）、取消原因（cancel_reason）、微信发货同步状态（wechat_shipping）、买赠赠品（gift）、自提日期与有码单数（pickup，绝不返回自提码原码）、按日/商品/状态/退款/配送/门店/承运商拆解、环比对比（comparePrev）及发布异常排查（includeAnomalies）。返回固定附带 appliedFilters（实际生效门店/日期/配送方式/状态）、deliveryTypeCounts（pickup/delivery/unknown 三类笔数）、unpaidOrCancelled（取消/待付单隔离统计）与 amountEquation（主金额/运费仅统计已支付订单，保证等式闭合）。用户追问一旦变更门店/日期/配送方式/状态或扩大范围，必须重新调用本工具，严禁复用旧轮次数据推算。支持写入 exportDatasetId 供 generate_export_file 一键导出 Excel/PDF。注意：archiveLatestImportedAt 表示最近一次发生订单新增或变更的写入时间（5 分钟定时同步会跳过无变化行而不刷新该字段）。',
      parameters: {
        type: 'object',
        properties: {
          section: {
            type: 'string',
            enum: ['overview', 'pending_shipments', 'analytics', 'products', 'refunds'],
            description: '查询模块：overview（概览，默认）/ pending_shipments（待发货脱敏清单）/ analytics（交易分析与商品榜）/ products（商品上下架）/ refunds（退款汇总）。若传 startDate/endDate/groupBy/deliveryType/status/storeName/carrier/comparePrev/includeAnomalies 则自动走下钻分析模式。',
          },
          days: { type: 'integer', minimum: 1, maximum: 90, description: '统计天数 1–90，下钻模式默认 7，analytics 兼容模式默认 30' },
          startDate: { type: 'string', description: '可选，下钻分析开始日期 YYYY-MM-DD（默认近 7 天，最长跨度 90 天）' },
          endDate: { type: 'string', description: '可选，下钻分析结束日期 YYYY-MM-DD（默认今日）' },
          deliveryType: {
            type: 'string',
            enum: ['all', 'pickup', 'delivery', 'unknown'],
            description: '可选，按配送/履约方式筛选：all（全部，默认）/ pickup（门店自提）/ delivery（快递配送）/ unknown（未标记）',
          },
          status: {
            type: 'string',
            enum: ['all', 'PENDING_PAYMENT', 'PENDING_SHIPMENT', 'PAID', 'SHIPPED', 'PENDING_REVIEW', 'COMPLETED', 'REFUNDED', 'CANCELLED'],
            description: '可选，按订单状态筛选（默认 all）',
          },
          storeName: { type: 'string', description: '可选，按自提门店名关键词筛选（如 官舍 / 太古坊 / 西单 / 通盈，限 40 字）' },
          carrier: { type: 'string', description: '可选，按快递承运商精确筛选（如 SF / JD / 美团跑腿 / 顺丰同城，限 40 字）' },
          groupBy: {
            type: 'string',
            enum: ['summary', 'day', 'product', 'status', 'refund', 'delivery', 'store', 'carrier', 'coupon', 'cancel_reason', 'wechat_shipping', 'gift', 'pickup'],
            description: '可选，下钻拆解维度：summary（汇总）/ day（按日趋势）/ product（商品动销 Top 20）/ status（订单状态分布）/ refund（退款状态与原因聚合）/ delivery（门店自提 vs 快递配送）/ store（按自提门店）/ carrier（按快递承运商）/ coupon（按优惠券与带动成交额）/ cancel_reason（按取消原因）/ wechat_shipping（微信发货同步状态）/ gift（买赠赠品汇总）/ pickup（按自提日期聚合，含脱敏有码单数，不含原码）',
          },
          comparePrev: {
            type: 'boolean',
            description: '可选，开启后自动对比等长上一周期，返回订单数/实收金额/客单价/退款笔数/退款率的绝对变化与环比百分比',
          },
          includeAnomalies: {
            type: 'boolean',
            description: '可选，开启后列出商品档案中发布失败（FAILED）、含错误或已上架但未发布的异常项',
          },
          productStatus: {
            type: 'string',
            enum: ['ON', 'OFF', 'DRAFT', 'FAILED'],
            description: 'products 筛选状态：ON / OFF / DRAFT / FAILED（发布失败）',
          },
          search: { type: 'string', description: '可选，按商品名称/mpId 或订单号尾号关键词搜索（限 50 字）' },
          limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回条数上限 1–30，默认 15（商品榜默认上限 20）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_sweet_card_and_service_queue',
      description: '查询甜意卡（商业批次）经营概况、批次清单（includeBatches）、排除品类/可用门店/30天临期与台账汇总（includePolicies），以及门店待处理邮寄/待开票队列汇总（含超 48h/7天未处理与最久等待小时数；已剔除卡号、收件人姓名、手机号、地址、抬头与税号等个人/隐私信息）。',
      parameters: {
        type: 'object',
        properties: {
          store: { type: 'string', description: '可选，门店 key，用于过滤待处理邮寄与开票' },
          includeSweetCard: { type: 'boolean', description: '是否查询甜意卡概况，默认 true' },
          includeBatches: { type: 'boolean', description: '可选，是否返回商业批次清单（面值、张数、总面值、有效期/载体类型），默认 false' },
          includePolicies: { type: 'boolean', description: '可选，是否返回排除品类、可用门店、30天内临期卡数/余额与台账核销/退款汇总，默认 false' },
          includeServices: { type: 'boolean', description: '是否查询待处理邮寄与开票队列，默认 true' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_archive_assets_summary',
      description: '查询 budu 档案馆（资产中心）文件与证照（含查税号、统一社会信用代码、开票信息、营业执照、PDF/图片原件）。本工具仅向模型返回非敏感元数据（名称、分类、门店、到期状态、文件类型与 hasLicenseNo/hasFile 布尔标记），系统会通过安全侧信道将可一键复制的信息与预览下载卡片直传给有权限前端（权限由服务端实时校验，请直接调用）。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: '可选，分类 key 或中文名（如 license / 企业证照、brand / 品牌信息、contract / 合同中心、quality / 产品质检、other / 其他文件）' },
          status: { type: 'string', enum: ['all', 'normal', 'expiring', 'expired'], description: '可选，证照状态筛选：all / normal / expiring / expired' },
          expiringWithinDays: { type: 'integer', minimum: 1, maximum: 365, description: '可选，即将到期天数窗口（1–365，默认 30）' },
          search: { type: 'string', description: '可选，仅按文件名称与标签搜索（限 50 字，不搜证件号/描述）' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '可选，返回文件条数上限 1–20，默认 10' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_store_transfers',
      description: '查询真实门店库存调拨记录（来自 TransferRequest，含调出/调入中文门店名、状态、货品明细与数量汇总）。支持按门店（简称如「官舍/通盈/西单」、中文全称或 key）、可选调出/调入门店（fromStore / toStore）、日期区间（默认本月）、方向（all/in/out）、状态和关键词筛选（权限由服务端实时校验，请直接调用）。',
      parameters: {
        type: 'object',
        properties: {
          store: { type: 'string', description: '可选，门店简称、中文全称或 key（如「官舍」「通盈店」「北京西单店」；留空查权限内全部门店）' },
          fromStore: { type: 'string', description: '可选，调出门店简称、中文全称或 key（如「官舍」「官舍店」「北京官舍店」）' },
          toStore: { type: 'string', description: '可选，调入门店简称、中文全称或 key（如「通盈」「通盈店」「北京通盈中心店」）' },
          from: { type: 'string', description: '可选，开始日期 YYYY-MM-DD，默认北京时间本月 1 日' },
          to: { type: 'string', description: '可选，结束日期 YYYY-MM-DD，默认北京时间今日，最长 180 天' },
          direction: {
            type: 'string',
            enum: ['all', 'in', 'out'],
            description: '可选，调拨方向（配合 store 使用）：all（全部，默认）/ in（调入）/ out（调出）',
          },
          status: {
            type: 'string',
            enum: ['pending', 'shipped', 'received', 'withdrawn'],
            description: '可选，状态筛选：pending / shipped / received / withdrawn',
          },
          search: { type: 'string', description: '可选，按货品名称或备注关键词筛选（限 50 字）' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_export_file',
      description: '将已查到的真实数据生成可预览、可下载的 Excel（.xlsx）或中文 PDF（.pdf）文件卡片。导出全部 9 个支持 exportDatasetId 的查询工具（get_sales_summary / get_top_selling_products / get_daily_inventory_status / get_pending_approvals_and_alerts / get_store_transfers / get_sweet_card_and_service_queue / get_schedule_shifts / get_staff_payroll_and_roi / get_archive_assets_summary / get_miniprogram_overview_and_orders）返回的数据时必须优先传 exportDatasetId（无需手抄 rows 数组！）；同时要 Excel 和 PDF 时传 format: "both" 一次生成两张卡片。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '文件标题（用于文件名与报表表头，如：2026年12月通盈店调拨记录）' },
          format: {
            type: 'string',
            enum: ['xlsx', 'pdf', 'both'],
            description: '导出格式：xlsx（默认）/ pdf（中文排版 PDF）/ both（同时生成 Excel 与 PDF 两张卡片）',
          },
          exportDatasetId: {
            type: 'string',
            description: '推荐优先使用：本轮查询工具返回的短引用 ID（如 transfers_1），直接导出全量真实数据并免除手抄 rows',
          },
          sheetName: { type: 'string', description: '可选，单表导出时主工作表名称，默认「明细」' },
          columns: {
            type: 'array',
            items: { type: 'string' },
            description: '仅未传 exportDatasetId 时使用：表头列名数组（1–30 列）',
          },
          rows: {
            type: 'array',
            items: {
              type: 'array',
              items: { type: ['string', 'number', 'null'] },
            },
            description: '仅未传 exportDatasetId 时使用：数据行二维数组（1–500 行，严禁对长查询结果手动抄写）',
          },
          summaryRows: {
            type: 'array',
            items: {
              type: 'array',
              items: { type: ['string', 'number', 'null'] },
            },
            description: '可选，汇总表二维数组（Excel 将生成独立的「汇总」Sheet）',
          },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_mp_coupons',
      description: '查询小程序优惠券模板列表、种类、面额、使用门槛、有效期、发放/剩余数量、启用状态以及权威适用/排除规则（如酒水、12样商店、赠品、甜意卡订单）。传 includeReport=true 可附加周期内发放/核销/核销率/过期/抵扣金额效果报表。仅返回脱敏模板元数据与聚合指标，不含任何顾客个人信息。权限由服务端实时校验，请直接调用。',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['all', 'on', 'off'],
            description: '可选，按启用状态筛选：all（默认全部）、on（仅启用中）、off（仅已停用）。',
          },
          source: {
            type: 'string',
            enum: ['all', 'newcomer', 'campaign', 'repurchase', 'share', 'manual', 'repurchase-code'],
            description: '可选，按券来源筛选：all（默认全部）、newcomer（新人券）、campaign（活动券）、repurchase（首单复购券）、share（分享券）、manual（后台手动发放）、repurchase-code（复购码券）。',
          },
          includeReport: {
            type: 'boolean',
            description: '可选，是否同时返回周期内优惠券效果报表（发放数、核销数、核销率、过期数、抵扣金额），默认 false。',
          },
          days: {
            type: 'integer',
            minimum: 1,
            maximum: 31,
            description: '可选，includeReport=true 时的统计天数（1–31，默认 7）。',
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_daily_inventory_count',
      description: '为「每日盘点」生成待确认提案卡（绝不直接写入数据库！）。当用户要求录入、修改或提交某门店某日的每日盘点品项数量/三档水位时调用。系统会自动做门店权限校验、启用品项匹配、跨分类重名消歧与整数/三档严格校验；若存在任何重名歧义、未启用、未匹配或非法值（如小数），工具会返回 needsClarification 与候选列表，你必须先向用户反问确认，严禁猜测。生成提案卡后，必须提示用户在下方卡片核对并点击「确认录入」才会落库，严禁声称已保存或已提交。',
      parameters: {
        type: 'object',
        properties: {
          storeName: {
            type: 'string',
            description: '门店名称或 key（例如：通盈、北京官舍店、guanshe）。',
          },
          date: {
            type: 'string',
            description: '可选，盘点日期 YYYY-MM-DD，默认当前北京时间今日，不可为未来日期。',
          },
          mode: {
            type: 'string',
            enum: ['draft', 'submit', 'revise'],
            description: '可选，默认规则：部分报数默认 draft（卡片可切 submit），当日已提交单固定走当日修改 submit，历史日期固定走管理员修正 revise。',
          },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            description: '待录入的盘点品项列表。',
            items: {
              type: 'object',
              properties: {
                itemName: {
                  type: 'string',
                  description: '用户报出的品项名称（如 No.1树莓、手提袋、柚子生巧）。',
                },
                categoryHint: {
                  type: 'string',
                  description: '可选，分类名称或 code（用于消除跨分类重名歧义，如「礼盒-成品」「物料」「生巧」「生巧试吃」）。',
                },
                value: {
                  description: '盘点值：整数品项必须传非负整数（0–999999，禁止小数）；三档品项传 0/1/2 或「缺货」「偏低」「充足」。',
                },
                note: {
                  type: 'string',
                  description: '可选，备注（最多 200 字）。',
                },
              },
              required: ['itemName', 'value'],
              additionalProperties: false,
            },
          },
          reason: {
            type: 'string',
            description: '可选，提前提交或隔天管理员修正原因。',
          },
        },
        required: ['items'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_daily_cash_count',
      description: '为「每日盘点 · 现金盘点」生成待确认提案卡（绝不直接写入数据库！）。仅支持按 100/50/20/10/5/1 元六档人民币面额张数录入早班开档（opening）、晚班闭店（closing）或管理员修正（revise）。当 shift="revise" 时必须明确指定 targetShift="opening" 或 "closing"（缺失将返回 NEEDS_TARGET_SHIFT 反问，严禁默认早班）；单次提案仅修正单个班次（早/晚互斥），若用户需同时修正早晚班，必须分两次独立调用分别生成两条确认卡。如果用户只报了总金额而完全没报面额张数，工具会返回 NEEDS_BREAKDOWN 强制反问明细，严禁 AI 猜测拆分；如果用户只报了部分面额，未提及面额会在确认卡显式补 0 供核对。生成提案卡后，必须提示用户在下方卡片核对并点击「确认录入」才会落库，严禁声称已录入。',
      parameters: {
        type: 'object',
        properties: {
          storeName: {
            type: 'string',
            description: '门店名称或 key（例如：通盈、北京官舍店、guanshe）。',
          },
          date: {
            type: 'string',
            description: '可选，现金盘点日期 YYYY-MM-DD，默认当前北京时间今日，不可为未来日期。',
          },
          shift: {
            type: 'string',
            enum: ['opening', 'closing', 'revise'],
            description: '班次类型：opening（早班开档）、closing（晚班闭店）、revise（管理员修正）。',
          },
          targetShift: {
            type: 'string',
            enum: ['opening', 'closing'],
            description: '当 shift="revise" 时必填：指定要修正的目标班次，opening（早班开档）或 closing（晚班闭店）。单次仅修正一个班次；若需同时修正早晚班请分两次调用。',
          },
          breakdown: {
            type: 'object',
            description: '面额张数映射，键仅支持 "100"、"50"、"20"、"10"、"5"、"1"，值为 0–9999 非负整数。只填用户明确报出的面额，未报出的不要编造（服务端会显式补 0 并在卡片高亮）。若用户完全未报面额，请传空对象 {} 并填写 reportedTotalYuan。',
            additionalProperties: { type: 'integer', minimum: 0, maximum: 9999 },
          },
          reportedTotalYuan: {
            type: 'number',
            description: '可选，用户口头报出的总金额（元），仅用于检测是否缺少面额或与面额汇总核对不一致。',
          },
          diffReason: {
            type: 'string',
            description: '可选，当晚班与早班存在差额时的差额说明（如 当日现金收款）。',
          },
          reason: {
            type: 'string',
            description: '可选，编辑备注或管理员隔天修正原因。',
          },
        },
        required: ['shift'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_store_waste',
      description: '为「门店报损」生成待确认提案卡（绝不直接扣减库存！）。仅限店长、管理员或开发者且拥有库存/调拨/采购模块权限使用。严禁自动新建货品：仅匹配该店当前 StockBalance.quantity > 0 的存量货品；若存在重名/模糊命中、库存为 0、未找到货品、库存不足或缺少报损原因，工具会返回 needsClarification=true 与候选项，你必须先向用户反问确认，严禁猜测。报损不可撤销，生成提案卡后必须提醒用户在下方卡片核对「当前库存 → 扣减后库存」与原因并点击「确认报损」才会扣库，严禁声称已报损或已扣库。',
      parameters: {
        type: 'object',
        properties: {
          storeName: {
            type: 'string',
            description: '门店名称或 key（例如 北京官舍店 / 通盈中心店）。若账号仅绑定 1 家门店可省略；绑定多家门店且未指定时工具会返回候选列表供反问。',
          },
          reason: {
            type: 'string',
            description: '整单默认报损原因（最多 95 字，写入时系统自动加 [柚白] 前缀）。若某行未单独传 reason，则使用该原因；最终每项均必须有明确非空原因。',
          },
          items: {
            type: 'array',
            description: '待报损货品明细（1–50 项）。',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                itemName: {
                  type: 'string',
                  description: '货品名称（必须匹配该店当前库存 > 0 的存量货品，严禁猜测或新建）。',
                },
                quantity: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 999999,
                  description: '报损数量（正整数 1–999999，且不得大于当前库存）。',
                },
                reason: {
                  type: 'string',
                  description: '可选，单行报损原因（覆盖整单 reason）。',
                },
              },
              required: ['itemName', 'quantity'],
              additionalProperties: false,
            },
          },
        },
        required: ['items'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_transfer_draft',
      description: '为「门店调拨」生成保存为草稿（status="draft"）的待确认提案卡（绝不直接创建调拨单，且确认后也仅存草稿、绝不推送企业微信备货群！）。权限按调入门店校验（INVENTORY_TRANSFER 模块 + hasInventoryTransferAll 或绑定调入门店）。调出门店与调入门店不能相同且均须营业中。严格校验货品已在调拨清单启用且遵守箱/颗包装规格（已开启整箱/散颗包装的货品严禁按普通件数 quantity 填写）；模糊/重名/未启用/规格错误必须返回 needsClarification=true 并向用户反问，严禁猜测。生成提案卡后，必须提醒用户核对方向、货品单位与备注，点击「保存调拨草稿」仅落草稿，后续需前往调拨页人工正式提交才会发企微备货群。',
      parameters: {
        type: 'object',
        properties: {
          fromStoreName: {
            type: 'string',
            description: '调出门店名称或 key（必填，须为营业中门店且不能与调入门店相同）。',
          },
          toStoreName: {
            type: 'string',
            description: '调入门店名称或 key（可选：若当前账号仅绑定 1 家可调入门店可省略；有多家或具全店调拨权限且未指定时会反问）。',
          },
          note: {
            type: 'string',
            description: '可选，整单备注（写入时自动加 [柚白] 审计前缀）。',
          },
          items: {
            type: 'array',
            description: '调拨货品明细（1–50 项）。普通货品传 quantity；开启整箱/散颗包装规格的货品必须传 boxQuantity 和/或 pieceQuantity。',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                itemName: {
                  type: 'string',
                  description: '货品名称（必须匹配已启用调拨的货品）。',
                },
                category: {
                  type: 'string',
                  enum: ['product', 'material'],
                  description: '可选，货品类别（用于消歧同名产品/物料）。',
                },
                quantity: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 999999,
                  description: '仅适用于未开启箱/颗包装规格的普通货品/物料（正整数件数）。',
                },
                boxQuantity: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 999999,
                  description: '整箱数量（仅适用于已启用整箱调拨的包装货品）。',
                },
                pieceQuantity: {
                  type: 'integer',
                  minimum: 0,
                  maximum: 999999,
                  description: '散颗数量（仅适用于已启用散颗调拨的包装货品）。',
                },
                note: {
                  type: 'string',
                  description: '可选，单行备注（最多 100 字）。',
                },
              },
              required: ['itemName'],
              additionalProperties: false,
            },
          },
        },
        required: ['fromStoreName', 'items'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_reimbursement_draft',
      description: '当用户拍摄/上传发票、小票、收据并要求报销或存报销草稿时，必须调用此工具生成待确认报销草稿卡（绝不自动提交审批或发通知！）。服务端会直接调用腾讯云 OCR 确定性提取金额、开票日期、抬头、销售方与发票号，并核验法定抬头「北京三三得久」及近 30 天本人重复报销。严禁视觉模型凭图片自行猜测或编造金额/日期：仅当用户文字中明确写出金额或日期时才可传入 amountYuan / occurredDate；若 OCR 未识别出金额或日期，工具将返回 needsClarification=true（OCR_MISSING_FIELDS），必须反问用户补齐后再重试。',
      parameters: {
        type: 'object',
        properties: {
          expenseType: {
            type: 'string',
            enum: ['餐饮', '交通', '办公', '物料', '其他'],
            description: '可选，报销类型；未指定时由服务端根据销方/项目名称保守归类。',
          },
          amountYuan: {
            type: 'number',
            description: '可选，金额（元）。仅当用户文字明确说出金额时传入，严禁凭图片自行猜测！',
          },
          occurredDate: {
            type: 'string',
            description: '可选，发生日期 YYYY-MM-DD。仅当用户文字明确说出日期时传入，严禁凭图片自行猜测！',
          },
          remark: {
            type: 'string',
            description: '可选，补充备注（最多 200 字，服务端自动附加 [柚白] 前缀及 OCR 抬头/销方/发票号核查信息）。',
          },
        },
        additionalProperties: false,
      },
    },
  },
])

function isAmountMentionedInText(rawText, amountYuan) {
  const num = Number(amountYuan)
  if (!Number.isFinite(num) || num <= 0) return false
  const text = String(rawText ?? '').replace(/,/g, '')
  if (!text) return false
  const fixed2 = num.toFixed(2)
  const trimmed = fixed2.replace(/\.?0+$/, '')
  const fixed1 = num.toFixed(1)
  const candidates = new Set([fixed2, trimmed, fixed1])
  for (const cand of candidates) {
    if (!cand) continue
    const escaped = cand.replace('.', '\\.')
    const re = new RegExp(`(?<![0-9.])${escaped}(?![0-9.])`)
    if (re.test(text)) return true
  }
  return false
}

function isDateMentionedInText(rawText, dateStr, todayStr) {
  const clean = String(dateStr || '').trim()
  if (!DATE_RE.test(clean)) return false
  const text = String(rawText ?? '')
  if (!text) return false
  if (text.includes(clean)) return true
  const [, y, m, d] = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/) || []
  const mNum = Number(m)
  const dNum = Number(d)
  if (new RegExp(`${y}\\s*[年./-]\\s*0?${mNum}\\s*[月./-]\\s*0?${dNum}\\s*日?`).test(text)) return true
  if (new RegExp(`(?<!\\d)0?${mNum}\\s*[月./-]\\s*0?${dNum}\\s*日?(?!\\d)`).test(text)) return true
  if (todayStr && DATE_RE.test(todayStr)) {
    const todayDate = new Date(`${todayStr}T00:00:00.000Z`)
    if (clean === todayStr && /(今天|今日|当天)/.test(text)) return true
    const yesterdayStr = new Date(todayDate.getTime() - 86400000).toISOString().slice(0, 10)
    if (clean === yesterdayStr && /(昨天|昨日)/.test(text)) return true
    const dayBeforeStr = new Date(todayDate.getTime() - 2 * 86400000).toISOString().slice(0, 10)
    if (clean === dayBeforeStr && /前天/.test(text)) return true
  }
  return false
}

function inferExpenseType(sellerName, itemName) {
  const hay = `${String(sellerName || '')} ${String(itemName || '')}`
  if (/(滴滴|高德|首汽|曹操|T3|享道|高铁|铁路|12306|航空|机票|出行|出租|打车|地铁|公交|高速|通行费|停车|加油)/i.test(hay)) return '交通'
  if (/(餐饮|饭店|酒楼|咖啡|茶饮|外卖|美团|饿了么|食堂|餐厅|小吃|面馆|烘焙)/i.test(hay)) return '餐饮'
  if (/(文具|办公|快递|顺丰|圆通|中通|韵达|印刷|打印|复印|软件|云服务|通讯)/i.test(hay)) return '办公'
  if (/(包装|纸箱|礼盒|物料|原料|食材|糖|奶油|耗材|贴纸|丝带|袋)/i.test(hay)) return '物料'
  return '其他'
}

function normalizeInventoryMatchToken(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（）()]/g, (ch) => (ch === '（' ? '(' : ch === '）' ? ')' : ch))
    .replace(/[—–−－]/g, '-')
    .replace(/ｎｏ\./gi, 'no.')
}

function parseInventoryLevelInput(raw) {
  if (typeof raw === 'number') {
    if (Number.isInteger(raw) && [0, 1, 2].includes(raw)) return { ok: true, value: raw }
    return { ok: false, error: '三档品项仅支持 0（缺货）/ 1（偏低）/ 2（充足）' }
  }
  const s = String(raw ?? '').trim()
  if (!s) return { ok: false, error: '盘点值不能为空' }
  if (/^[012]$/.test(s)) return { ok: true, value: Number(s) }
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    return { ok: false, error: '三档品项不按数量录入，仅支持 0（缺货）/ 1（偏低）/ 2（充足）' }
  }
  if (/^(缺货|无货|没了|没有了|断货|空|零)$/.test(s)) return { ok: true, value: 0 }
  if (/^(偏低|偏低需补|少|不多|快没了|快完了|需补|要补|少量|紧张)$/.test(s)) return { ok: true, value: 1 }
  if (/^(充足|够|足够|有货|很多|多|正常|满)$/.test(s)) return { ok: true, value: 2 }
  return { ok: false, error: '三档品项仅支持「充足」(2) /「偏低」(1) /「缺货」(0)' }
}

function parseInventoryIntegerInput(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { ok: false, error: '数量必须是有效数字' }
    if (!Number.isInteger(raw)) return { ok: false, error: '每日盘点数量仅支持非负整数，不支持小数' }
    if (raw < 0 || raw > 999999) return { ok: false, error: '数量必须为 0–999999 的非负整数' }
    return { ok: true, value: raw }
  }
  const s = String(raw ?? '').trim()
  if (!s) return { ok: false, error: '盘点值不能为空' }
  if (/^(缺货|无货|偏低|充足|够|有货)/.test(s)) {
    return { ok: false, error: '该品项按整数录入，请输入 0–999999 的非负整数' }
  }
  // 去掉常见末尾量词（仅限安全匹配，绝不改动数字本身）
  const cleaned = s.replace(/(箱|盒|个|盆|瓶|套|罐|包|张|袋|根)$/, '').trim()
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) {
    return { ok: false, error: '数量必须是 0–999999 的非负整数' }
  }
  if (cleaned.startsWith('-')) return { ok: false, error: '数量不能为负数' }
  if (cleaned.includes('.')) return { ok: false, error: '每日盘点数量仅支持非负整数，不支持小数（例如太妃糖整箱 2500g 以上计 1 箱）' }
  const n = Number(cleaned)
  if (!Number.isInteger(n) || n < 0 || n > 999999) {
    return { ok: false, error: '数量必须为 0–999999 的非负整数' }
  }
  return { ok: true, value: n }
}

function formatInventoryDisplayValue(item, intValue, levelValue) {
  if (item.inputType === 'level') {
    return levelValue === null || levelValue === undefined ? '未填' : levelLabel(levelValue)
  }
  if (intValue === null || intValue === undefined) return '未填'
  const unit = normalizeDailyInventoryUnit(item?.category?.code, item.unit)
  return `${intValue}${unit}`
}

function computeInventoryAlertSeverity(item, intValue, levelValue) {
  if (item.inputType === 'level') {
    if (levelValue === 0) return 'out'
    if (levelValue === 1) return 'low'
    return ''
  }
  if (intValue === null || intValue === undefined) return ''
  if (intValue === 0) return 'out'
  if (intValue <= (item.lowThreshold ?? 0)) return 'low'
  return ''
}

function formatYuanFromCents(cents) {
  if (cents === null || cents === undefined) return '未填'
  const abs = Math.abs(cents) / 100
  const numStr = Number.isInteger(abs)
    ? abs.toLocaleString('zh-CN')
    : abs.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${cents < 0 ? '-' : ''}¥${numStr}`
}

async function resolveDailyInventoryStoreForProposal({
  user,
  rawStoreName,
  accessibleStoresFor,
  listOperatingStores,
  db,
}) {
  const accessible = await accessibleStoresFor(user, db)
  if (accessible.length === 0) {
    return { ok: false, status: 403, error: '当前账号未绑定可操作的门店' }
  }
  const clean = String(rawStoreName || '').trim()
  if (!clean) {
    if (accessible.length === 1) {
      return { ok: true, store: accessible[0] }
    }
    return {
      ok: false,
      needsClarification: true,
      error: '请先说明要录入哪家门店',
      storeCandidates: accessible.map((s) => ({ key: s.key, name: s.name })),
    }
  }

  const token = normalizeInventoryMatchToken(clean)
  const exactInAccessible = accessible.filter((s) => (
    normalizeInventoryMatchToken(s.key) === token
    || normalizeInventoryMatchToken(s.name) === token
  ))
  if (exactInAccessible.length === 1) return { ok: true, store: exactInAccessible[0] }

  const fuzzyInAccessible = accessible.filter((s) => (
    normalizeInventoryMatchToken(s.name).includes(token)
    || normalizeInventoryMatchToken(s.key).includes(token)
    || token.includes(normalizeInventoryMatchToken(s.name))
  ))
  if (fuzzyInAccessible.length === 1) return { ok: true, store: fuzzyInAccessible[0] }
  if (fuzzyInAccessible.length > 1) {
    return {
      ok: false,
      needsClarification: true,
      error: `门店「${clean}」匹配到多家门店，请确认具体门店`,
      storeCandidates: fuzzyInAccessible.map((s) => ({ key: s.key, name: s.name })),
    }
  }

  // 检查是否命中了无权访问的其他门店 -> 明确返回 403
  const allStores = await listOperatingStores(db)
  const hitForbidden = allStores.find((s) => {
    const k = normalizeInventoryMatchToken(s.key)
    const n = normalizeInventoryMatchToken(s.name)
    return k === token || n === token || n.includes(token) || token.includes(n)
  })
  if (hitForbidden) {
    return {
      ok: false,
      status: 403,
      code: 'STORE_FORBIDDEN',
      error: `无权操作「${hitForbidden.name}」的每日盘点（权限受当前账号门店范围限制）`,
    }
  }

  return {
    ok: false,
    needsClarification: true,
    error: `未找到门店「${clean}」，请确认门店名称`,
    storeCandidates: accessible.map((s) => ({ key: s.key, name: s.name })),
  }
}

export function createAiToolRegistry({
  reportQueryService = defaultReportQueryService,
  operatingCostAuthority = defaultOperatingCostAuthority,
  buildDailyInventoryOverview = defaultBuildDailyInventoryOverview,
  listApprovalRequests = defaultListApprovalRequests,
  listStockAlerts = defaultListStockAlerts,
  listScheduleShifts = defaultListScheduleShifts,
  loadAuthoritativePayrollRange = defaultLoadAuthoritativePayrollRange,
  buildOnlineCatalogOverview = defaultBuildOnlineCatalogOverview,
  buildOnlineCatalogAnalytics = defaultBuildOnlineCatalogAnalytics,
  buildOnlineCatalogDrilldown = defaultBuildOnlineCatalogDrilldown,
  buildOnlineCouponReport = defaultBuildOnlineCouponReport,
  listOnlineArchiveOrdersSafe = defaultListOnlineArchiveOrdersSafe,
  listOnlineProductProfilesSummary = defaultListOnlineProductProfilesSummary,
  listOnlineRefundsSummarySafe = defaultListOnlineRefundsSummarySafe,
  buildSweetCardOverview = defaultBuildSweetCardOverview,
  summarizePendingStoreServices = defaultSummarizePendingStoreServices,
  buildAssetCenterSummarySafe = defaultBuildAssetCenterSummarySafe,
  loadArchiveCardsByIds = defaultLoadArchiveCardsByIds,
  getOnlineCatalogPublisher = defaultGetOnlineCatalogPublisher,
  queryPosOrdersDrilldown = defaultQueryPosOrdersDrilldown,
  queryInventoryAndCatalogHealth = defaultQueryInventoryAndCatalogHealth,
  querySweetCardDetailsSafe = defaultQuerySweetCardDetailsSafe,
  queryActualAttendanceAggregate = defaultQueryActualAttendanceAggregate,
  actionStore = null,
  accessibleDailyInventoryStoresFor = defaultAccessibleDailyInventoryStoresFor,
  listDailyInventoryOperatingStores = defaultListDailyInventoryOperatingStores,
  loadEnabledDailyInventoryStoreItems = defaultLoadEnabledDailyInventoryStoreItems,
  evaluateDailyInventorySheetPermissions = defaultEvaluateDailyInventorySheetPermissions,
  evaluateDailyCashPermissions = defaultEvaluateDailyCashPermissions,
  parseDailyInventoryDateStr = defaultParseDailyInventoryDateStr,
  exportStore = null,
  extractInvoiceFromBase64 = defaultExtractInvoiceFromBase64,
  stageApprovalAttachment = defaultStageApprovalAttachment,
  deleteAssetData = defaultDeleteAssetData,
  getShanghaiNow = defaultGetShanghaiNow,
  nowMs = () => Date.now(),
  db = prisma,
} = {}) {
  const activeExportStore = exportStore || createAiExportStore()
  const registerExportDataset = (context, prefix, spec) => {
    if (!(context?.exportDatasets instanceof Map)) return ''
    if (!spec || !Array.isArray(spec.sheets) || spec.sheets.length === 0) return ''
    let seq = 1
    while (context.exportDatasets.has(`${prefix}_${seq}`)) seq += 1
    const id = `${prefix}_${seq}`
    context.exportDatasets.set(id, spec)
    return id
  }
  const handlers = {
    async get_sales_summary(user, args = {}, context = null) {
      const today = getShanghaiNow().dateStr
      const from = cleanOptionalDate(args.from, today)
      const to = cleanOptionalDate(args.to, from || today)
      if (!from || !to) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) return buildStoreResolveError(storeResolved, { label: '门店', storeNameMap })
      const store = storeResolved.value
      const compare = ['none', 'previous', 'year'].includes(args.compare) ? args.compare : 'none'
      const includeTrend = args.includeTrend === true
      const includeProfit = args.includeProfit === true
      const orderSource = String(args.orderSource || '').trim().toUpperCase()
      const settlementType = String(args.settlementType || '').trim().toUpperCase()
      const includePosDrilldown = args.includePosDrilldown === true || Boolean(orderSource || settlementType)

      const useDashboard = (compare !== 'none' || includeTrend) && typeof reportQueryService.dashboard === 'function'
      const summary = await reportQueryService.summary(user, { from, to, ...(store ? { store } : {}) })
      let comparisons = null
      let trend = null
      if (useDashboard) {
        try {
          const dash = await reportQueryService.dashboard(user, {
            from,
            to,
            ...(store ? { store } : {}),
            compare: compare === 'none' ? 'previous' : compare,
          })
          if (dash?.comparisons) {
            const fmtCmp = (m, isCents) => {
              if (!m) return null
              const pct = m.changeBps != null ? `${(Number(m.changeBps) / 100).toFixed(2)}%` : null
              return {
                ...(isCents
                  ? { currentYuan: centsToYuanText(m.currentValue), previousYuan: centsToYuanText(m.comparisonValue) }
                  : { current: m.currentValue ?? null, previous: m.comparisonValue ?? null }),
                changePct: pct,
                coverageState: m.coverage?.state || '',
              }
            }
            comparisons = {
              mode: dash.comparison?.mode || compare,
              range: dash.comparison?.range || null,
              revenue: fmtCmp(dash.comparisons.revenue, true),
              orderCount: fmtCmp(dash.comparisons.orderCount, false),
              aov: fmtCmp(dash.comparisons.aov, true),
              grossSales: fmtCmp(dash.comparisons.grossSales, true),
              refund: fmtCmp(dash.comparisons.refund, true),
            }
          }
          if (includeTrend && dash?.trend) {
            trend = {
              granularity: dash.trend.granularity,
              points: (dash.trend.points || []).map((pt) => ({
                key: pt.key,
                from: pt.from,
                to: pt.to,
                revenueYuan: centsToYuanText(pt.revenueCents),
                orderCount: pt.orderCount != null ? Number(pt.orderCount) : null,
                aovYuan: centsToYuanText(pt.aovCents),
                coverageState: pt.coverage?.state || '',
              })),
            }
          }
        } catch {
          comparisons = null
          trend = null
        }
      }

      let profit = null
      if (includeProfit) {
        if (!hasReportCostView(user) || !hasReportLaborView(user)) {
          profit = { available: false, status: 403, reasonCode: 'PROFIT_PERMISSION_REQUIRED', error: '需要同时具备经营成本与人工成本查看权限' }
        } else if (operatingCostAuthority?.report) {
          try {
            const p = await operatingCostAuthority.report(user, { from, to, ...(store ? { store } : {}) })
            profit = {
              available: true,
              state: p.state,
              completenessCodes: p.completenessCodes || [],
              estimateCodes: p.estimateCodes || [],
              warningCodes: p.warningCodes || [],
              revenueYuan: centsToYuanText(p.totals?.revenueCents),
              cogsYuan: centsToYuanText(p.totals?.cogsCents),
              laborYuan: centsToYuanText(p.totals?.laborCents),
              rentYuan: centsToYuanText(p.totals?.rentCents),
              utilityYuan: centsToYuanText(p.totals?.utilityCents),
              otherYuan: centsToYuanText(p.totals?.otherCents),
              operatingProfitYuan: centsToYuanText(p.exactOperatingProfitCents ?? p.estimatedOperatingProfitCents),
              profitMarginPct: bpsToPctText(p.profitMarginBps ?? p.estimatedProfitMarginBps),
              stores: (p.stores || []).map((st) => ({
                storeName: resolveStoreDisplayName(st.storeKey, storeNameMap, st.storeName),
                state: st.state,
                revenueYuan: centsToYuanText(st.revenueCents),
                cogsYuan: centsToYuanText(st.cogsCents),
                laborYuan: centsToYuanText(st.laborCents),
                rentYuan: centsToYuanText(st.rentCents),
                utilityYuan: centsToYuanText(st.utilityCents),
                otherYuan: centsToYuanText(st.otherCents),
                operatingProfitYuan: centsToYuanText(st.exactOperatingProfitCents ?? st.estimatedOperatingProfitCents),
                profitMarginPct: bpsToPctText(st.profitMarginBps ?? st.estimatedProfitMarginBps),
              })),
            }
          } catch (err) {
            profit = { available: false, ...formatSafeToolError(err) }
          }
        }
      }

      let posDrilldown = null
      if (includePosDrilldown) {
        try {
          const pd = await queryPosOrdersDrilldown(user, {
            from,
            to,
            store,
            orderSource,
            settlementType,
            storeNameMap,
          }, db)
          posDrilldown = {
            ok: true,
            truncated: Boolean(pd.truncated),
            filters: pd.filters,
            settledOrderCount: pd.settledOrderCount,
            giftOrderCount: pd.giftOrderCount,
            giftDiscountYuan: centsToYuanText(pd.giftDiscountCents),
            percentDiscountOrderCount: pd.percentDiscountOrderCount,
            percentDiscountYuan: centsToYuanText(pd.percentDiscountCents),
            reductionOrderCount: pd.reductionOrderCount,
            reductionYuan: centsToYuanText(pd.reductionCents),
            full100Minus6OrderCount: pd.full100Minus6OrderCount ?? 0,
            full100Minus6Yuan: centsToYuanText(pd.full100Minus6Cents),
            customReductionOrderCount: pd.customReductionOrderCount ?? 0,
            customReductionYuan: centsToYuanText(pd.customReductionCents),
            legacyUnclassifiedReductionOrderCount: pd.legacyUnclassifiedReductionOrderCount ?? 0,
            legacyUnclassifiedReductionYuan: centsToYuanText(pd.legacyUnclassifiedReductionCents),
            totalDiscountYuan: centsToYuanText(pd.totalDiscountCents),
            sweetCardOrderCount: pd.sweetCardOrderCount,
            sweetCardYuan: centsToYuanText(pd.sweetCardCents),
            platformOrderCount: pd.platformOrderCount,
            platformRevenueYuan: centsToYuanText(pd.platformRevenueCents),
            hourlySeries: (pd.hourlySeries || []).map((h) => ({
              hour: h.hour,
              orders: h.orders,
              revenueYuan: centsToYuanText(h.revenueCents),
            })),
            refundSummary: {
              refundedOrderCount: pd.refundSummary?.refundedOrderCount ?? 0,
              refundCount: pd.refundSummary?.refundCount ?? 0,
              refundYuan: centsToYuanText(pd.refundSummary?.refundCents),
              providerRefundYuan: centsToYuanText(pd.refundSummary?.providerRefundCents),
              sweetCardRefundYuan: centsToYuanText(pd.refundSummary?.sweetCardRefundCents),
              byReason: (pd.refundSummary?.byReason || []).map((r) => ({
                reason: r.reason,
                count: r.count,
                amountYuan: centsToYuanText(r.amountCents),
              })),
            },
            bigOrderBonusSummary: pd.bigOrderBonusSummary
              ? {
                  count: pd.bigOrderBonusSummary.count,
                  totalOrderAmountYuan: centsToYuanText(pd.bigOrderBonusSummary.totalOrderAmountCents),
                  totalBonusYuan: centsToYuanText(pd.bigOrderBonusSummary.totalBonusCents),
                  byStore: (pd.bigOrderBonusSummary.byStore || []).map((s) => ({
                    storeName: s.storeName,
                    count: s.count,
                    totalOrderAmountYuan: centsToYuanText(s.totalOrderAmountCents),
                    totalBonusYuan: centsToYuanText(s.totalBonusCents),
                  })),
                }
              : null,
          }
        } catch (err) {
          posDrilldown = formatSafeToolError(err)
        }
      }

      const storeComparisonOut = (summary.storeComparison || []).map((row) => ({
        storeName: resolveStoreDisplayName(row.storeKey || row.storeId, storeNameMap, row.storeName),
        revenueYuan: centsToYuanText(row.revenueCents),
        orderCount: row.orderCount,
        aovYuan: centsToYuanText(row.aovCents),
        coverageState: row.coverageState,
        coveredDays: row.coveredDays,
        uncoveredDays: row.uncoveredDays,
      }))

      const sheets = []
      if (storeComparisonOut.length > 0) {
        sheets.push({
          name: '门店营收对比',
          columns: ['门店', '营收(元)', '订单数', '客单价(元)', '覆盖状态', '已覆盖天数', '未覆盖天数'],
          rows: storeComparisonOut.map((r) => [r.storeName, r.revenueYuan, r.orderCount, r.aovYuan, r.coverageState, r.coveredDays, r.uncoveredDays]),
        })
      }
      if (trend?.points?.length > 0) {
        sheets.push({
          name: '营收趋势',
          columns: ['周期', '开始日期', '结束日期', '营收(元)', '订单数', '客单价(元)', '覆盖状态'],
          rows: trend.points.map((pt) => [pt.key, pt.from, pt.to, pt.revenueYuan, pt.orderCount, pt.aovYuan, pt.coverageState]),
        })
      }
      if (posDrilldown?.ok) {
        sheets.push({
          name: 'POS优惠与退款拆解',
          columns: ['指标', '单数/值', '金额(元)'],
          rows: [
            ['已结算订单数', posDrilldown.settledOrderCount, ''],
            ['定额减免（满减/自定义）', posDrilldown.reductionOrderCount, posDrilldown.reductionYuan],
            ['其中：满100减6', posDrilldown.full100Minus6OrderCount, posDrilldown.full100Minus6Yuan],
            ['其中：自定义减免', posDrilldown.customReductionOrderCount, posDrilldown.customReductionYuan],
            ['其中：历史未分类减免', posDrilldown.legacyUnclassifiedReductionOrderCount, posDrilldown.legacyUnclassifiedReductionYuan],
            ['百分比折扣', posDrilldown.percentDiscountOrderCount, posDrilldown.percentDiscountYuan],
            ['赠品减免', posDrilldown.giftOrderCount, posDrilldown.giftDiscountYuan],
            ['优惠合计', '', posDrilldown.totalDiscountYuan],
            ['甜意卡支付', posDrilldown.sweetCardOrderCount, posDrilldown.sweetCardYuan],
            ['平台订单', posDrilldown.platformOrderCount, posDrilldown.platformRevenueYuan],
            ['退款', posDrilldown.refundSummary.refundCount, posDrilldown.refundSummary.refundYuan],
          ],
        })
      }
      const exportDatasetId = registerExportDataset(context, 'sales', {
        defaultTitle: `${from}至${to}营收经营汇总`,
        sheets,
        summaryRows: [
          ['统计区间', `${from} 至 ${to}`],
          ['营业收入(元)', centsToYuanText(summary.metrics?.revenue?.valueCents)],
          ['订单数', summary.metrics?.orderCount?.value ?? ''],
          ['客单价(元)', centsToYuanText(summary.metrics?.aov?.valueCents)],
          ['原价销售额(元)', centsToYuanText(summary.metrics?.grossSales?.valueCents)],
          ['优惠总额(元)', centsToYuanText(summary.metrics?.discount?.valueCents)],
          ['退款金额(元)', centsToYuanText(summary.metrics?.refund?.valueCents)],
        ],
      })

      const metricsOut = {
        revenueYuan: centsToYuanText(summary.metrics?.revenue?.valueCents),
        orderCount: summary.metrics?.orderCount?.value ?? null,
        aovYuan: centsToYuanText(summary.metrics?.aov?.valueCents),
        grossSalesYuan: centsToYuanText(summary.metrics?.grossSales?.valueCents),
        discountYuan: centsToYuanText(summary.metrics?.discount?.valueCents),
        refundYuan: centsToYuanText(summary.metrics?.refund?.valueCents),
      }
      const channelCompOut = (summary.channelComposition?.rows || []).map((row) => ({
        key: row.key,
        revenueYuan: centsToYuanText(row.revenueCents),
        settledOrders: row.settledOrders,
      }))
      const settlementCompOut = (summary.settlementComposition?.rows || []).map((row) => ({
        key: row.key,
        revenueYuan: centsToYuanText(row.revenueCents),
        settledOrders: row.settledOrders,
      }))
      const salesRawStoreKeys = [...new Set([
        ...(Array.isArray(summary.storeComparison) ? summary.storeComparison : []).map((r) => String(r?.storeKey || r?.storeId || '').trim()),
        ...(Array.isArray(summary.stores) ? summary.stores : []).map((s) => typeof s === 'string' ? String(s).trim() : String(s?.storeKey || s?.storeId || '').trim()),
      ].filter(Boolean))]
      const salesAllStores = !store && hasReportAllStores(user)
      pushChartCardsToContext(context, buildSalesSummaryCharts({
        range: summary.range || { from, to },
        rawStoreKeys: salesRawStoreKeys,
        allStores: salesAllStores,
        metrics: metricsOut,
        storeComparison: storeComparisonOut,
        trend,
        channelComposition: channelCompOut,
        settlementComposition: settlementCompOut,
        posDrilldown,
        profit,
      }))

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        unit: '元（yuan）',
        range: summary.range,
        businessDate: summary.businessDate,
        stores: (summary.stores || []).map((s) =>
          typeof s === 'string'
            ? resolveStoreDisplayName(s, storeNameMap)
            : resolveStoreDisplayName(s?.storeKey || s?.storeId, storeNameMap, s?.storeName),
        ),
        metrics: metricsOut,
        ...(comparisons ? { comparisons } : {}),
        ...(trend ? { trend } : {}),
        ...(profit ? { profit } : {}),
        ...(posDrilldown ? { posDrilldown } : {}),
        storeComparison: storeComparisonOut,
        channelComposition: channelCompOut,
        settlementComposition: settlementCompOut,
        coverage: summary.coverage,
      }
    },

    async get_daily_inventory_status(user, args = {}, context = null) {
      const today = getShanghaiNow().dateStr
      const date = cleanOptionalDate(args.date, today)
      if (!date) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const storeResolved = resolveStoreFilterDetailed(args.storeKey, storeNameMap)
      if (!storeResolved.ok) return buildStoreResolveError(storeResolved, { label: '门店', storeNameMap })
      const storeKey = storeResolved.value
      const candyOnly = args.candyOnly === true
      const includeStockLedger = args.includeStockLedger === true
      const includeCatalogHealth = args.includeCatalogHealth === true
      const overview = await buildDailyInventoryOverview({
        user,
        date,
        storeKey,
        includeInTransit: true,
      })
      const alerts = (overview.alerts || [])
        .filter((item) => (!candyOnly || item.categoryCode === 'candy_box'))
        .slice(0, 60)
        .map((item) => ({
          storeName: resolveStoreDisplayName(item.storeKey || item.storeId, storeNameMap, item.storeName),
          categoryCode: item.categoryCode,
          categoryName: item.categoryName,
          itemName: item.itemName,
          severity: item.severity,
          valueText: item.valueText,
          suggestionLabel: item.replenishment?.suggestionLabel || '',
          transferable: Boolean(item.replenishment?.transferable),
          inTransitQty: item.inTransitQty || 0,
          inTransitQtyText: item.inTransitQtyText || '',
          inTransitUnit: item.inTransitUnit || '',
          inTransitOrderCount: item.inTransitOrderCount || 0,
        }))

      let extraHealth = {}
      if (includeStockLedger || includeCatalogHealth) {
        try {
          extraHealth = await queryInventoryAndCatalogHealth(user, {
            storeKey,
            includeStockLedger,
            includeCatalogHealth,
            storeNameMap,
          }, db)
        } catch (err) {
          const safeErr = formatSafeToolError(err)
          extraHealth = {
            ...(includeStockLedger ? { stockLedgerSummary: safeErr } : {}),
            ...(includeCatalogHealth ? { catalogHealth: safeErr } : {}),
          }
        }
      }

      const storesOut = (overview.stores || []).map((s) => {
        // 顺手透传非 PII 现金盘点摘要（严禁透传 openingUserName / closingUserName），零额外 SQL。
        const rawCash = s.cash && typeof s.cash === 'object' ? s.cash : null
        const cashOut = rawCash
          ? {
              status: String(rawCash.status || 'none'),
              openingYuan: rawCash.openingCents !== null && rawCash.openingCents !== undefined ? centsToYuanText(rawCash.openingCents) : null,
              closingYuan: rawCash.closingCents !== null && rawCash.closingCents !== undefined ? centsToYuanText(rawCash.closingCents) : null,
              diffYuan: rawCash.diffCents !== null && rawCash.diffCents !== undefined ? centsToYuanText(rawCash.diffCents) : null,
              diffReason: String(rawCash.diffReason || ''),
            }
          : null
        return {
          storeName: resolveStoreDisplayName(s.storeKey || s.storeId, storeNameMap, s.storeName),
          status: s.status,
          counterName: s.counterName,
          submittedAt: s.submittedAt,
          earliestTime: s.earliestTime,
          totalItems: s.totalItems,
          filledCount: s.filledCount,
          outCount: s.outCount,
          lowCount: s.lowCount,
          ...(cashOut ? { cash: cashOut } : {}),
        }
      })
      const invRawStoreKeys = [...new Set((overview.stores || []).map((s) => String(s?.storeKey || s?.storeId || '').trim()).filter(Boolean))]
      pushChartCardsToContext(context, buildDailyInventoryCharts({
        date: overview.date,
        rawStoreKeys: invRawStoreKeys,
        allStores: !storeKey && isSuperUser(user),
        stores: storesOut,
      }))

      const sheets = []
      if (alerts.length > 0) {
        sheets.push({
          name: '盘点缺货偏低',
          columns: ['门店', '分类', '货品名称', '级别', '当前值', '建议动作', '在途说明'],
          rows: alerts.map((a) => [a.storeName, a.categoryName, a.itemName, a.severity, a.valueText, a.suggestionLabel, a.inTransitQtyText]),
        })
      }
      if (extraHealth.stockLedgerSummary?.ok && extraHealth.stockLedgerSummary.byStore?.length > 0) {
        sheets.push({
          name: '库存台账汇总',
          columns: ['门店', '跟踪项数', '零库存数', '低库存预警数'],
          rows: extraHealth.stockLedgerSummary.byStore.map((s) => [s.storeName, s.totalTrackedItems, s.zeroStockCount, s.lowStockCount]),
        })
      }
      if (sheets.length === 0 && storesOut.length > 0) {
        sheets.push({
          name: '盘点进度',
          columns: ['门店', '状态', '已填项', '总项数', '缺货数', '偏低数'],
          rows: storesOut.map((s) => [s.storeName, s.status, s.filledCount, s.totalItems, s.outCount, s.lowCount]),
        })
      }
      const exportDatasetId = registerExportDataset(context, 'inventory', {
        defaultTitle: `${overview.date}每日盘点与库存汇总`,
        sheets,
        summaryRows: [
          ['盘点日期', overview.date],
          ['缺货/偏低条数', alerts.length],
          ...(extraHealth.stockLedgerSummary?.ok
            ? [
                ['台账零库存数', extraHealth.stockLedgerSummary.zeroStockCount],
                ['台账低库存数', extraHealth.stockLedgerSummary.lowStockCount],
                ['近30天报损笔数', extraHealth.stockLedgerSummary.waste30d?.totalWasteRecords ?? 0],
              ]
            : []),
        ],
      })

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        date: overview.date,
        serverTime: overview.serverTime,
        candyBoxRule: '太妃糖在途与盘点均按 2500g = 1 箱 换算',
        stores: storesOut,
        alertsCount: alerts.length,
        alerts,
        candyInTransit: (overview.candyInTransit || []).map((item) => ({
          storeName: resolveStoreDisplayName(item?.storeKey || item?.storeId, storeNameMap, item?.storeName),
          itemName: item?.itemName,
          inTransitQty: item?.inTransitQty || 0,
          inTransitQtyText: item?.inTransitQtyText || '',
          inTransitUnit: item?.inTransitUnit || '',
          inTransitOrderCount: item?.inTransitOrderCount || 0,
        })),
        ...(includeStockLedger ? { stockLedgerSummary: extraHealth.stockLedgerSummary || null } : {}),
        ...(includeCatalogHealth ? { catalogHealth: extraHealth.catalogHealth || null } : {}),
      }
    },

    async get_pending_approvals_and_alerts(user, args = {}, context = null) {
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) return buildStoreResolveError(storeResolved, { label: '门店', storeNameMap })
      const store = storeResolved.value
      const approvalScope = args.approvalScope === 'all' ? 'all' : 'todo'
      const approvalStatus = ['pending', 'approved', 'rejected', 'all'].includes(args.approvalStatus)
        ? args.approvalStatus
        : 'pending'
      const [approvalsRes, stockRes, dailyRes, pendingReceiptsRes] = await Promise.allSettled([
        listApprovalRequests(user, { scope: approvalScope, status: approvalStatus, limit: 50 }),
        listStockAlerts(user, { store }),
        buildDailyInventoryOverview({ user, storeKey: store, includeInTransit: false }),
        db?.procurementReceipt?.findMany
          ? db.procurementReceipt.findMany({
              where: {
                status: 'PENDING',
                ...(isSuperUser(user)
                  ? (store ? { order: { storeKey: store } } : {})
                  : {
                      order: {
                        storeKey: store
                          ? ((user.storeKeys || []).includes(store) ? store : { in: [] })
                          : { in: Array.isArray(user.storeKeys) ? user.storeKeys : [] },
                      },
                    }),
              },
              orderBy: { submittedAt: 'desc' },
              take: 30,
              select: {
                id: true,
                orderId: true,
                receivedDate: true,
                submittedByName: true,
                submittedAt: true,
                order: { select: { storeKey: true } },
              },
            })
          : Promise.resolve(null),
      ])

      const nowMs = Date.now()
      const approvals = approvalsRes.status === 'fulfilled'
        ? (() => {
            const list = Array.isArray(approvalsRes.value) ? approvalsRes.value : []
            let totalAmountCents = 0n
            let overdue48hCount = 0
            let oldestHours = null
            const byTemplateMap = new Map()
            for (const row of list) {
              let amt = 0n
              try {
                if (row.amountCents !== null && row.amountCents !== undefined && row.amountCents !== '') {
                  amt = BigInt(row.amountCents)
                }
              } catch {
                amt = 0n
              }
              totalAmountCents += amt
              if (row.createdAt && approvalStatus === 'pending') {
                const hrs = (nowMs - new Date(row.createdAt).getTime()) / 3600000
                if (Number.isFinite(hrs) && hrs >= 0) {
                  if (hrs > 48) overdue48hCount += 1
                  if (oldestHours === null || hrs > oldestHours) oldestHours = hrs
                }
              }
              const tpl = String(row.templateName || '未分类')
              const prev = byTemplateMap.get(tpl) || { templateName: tpl, count: 0, amountCents: 0n }
              prev.count += 1
              prev.amountCents += amt
              byTemplateMap.set(tpl, prev)
            }
            return {
              ok: true,
              scope: approvalScope,
              status: approvalStatus,
              count: list.length,
              totalAmountYuan: centsToYuanText(totalAmountCents),
              overdue48hCount,
              oldestPendingHours: oldestHours === null ? null : round1(oldestHours),
              byTemplate: [...byTemplateMap.values()]
                .sort((a, b) => b.count - a.count)
                .map((t) => ({ templateName: t.templateName, count: t.count, amountYuan: centsToYuanText(t.amountCents) })),
              rows: list.slice(0, 30).map((row) => ({
                requestNo: row.requestNo,
                templateName: row.templateName,
                title: row.title,
                amountYuan: centsToYuanText(row.amountCents),
                submitterName: row.submitterName,
                createdAt: row.createdAt,
              })),
            }
          })()
        : formatSafeToolError(approvalsRes.reason)

      const stockAlerts = stockRes.status === 'fulfilled'
        ? {
            ok: true,
            count: (stockRes.value?.rows || []).length,
            rows: (stockRes.value?.rows || []).slice(0, 40).map((row) => {
              if (!row || typeof row !== 'object') return row
              const { sku: _sku, storeKey, storeId, storeName, ...rest } = row
              return {
                ...rest,
                storeName: resolveStoreDisplayName(storeKey || storeId, storeNameMap, storeName),
              }
            }),
          }
        : formatSafeToolError(stockRes.reason)

      const dailyInventoryAlerts = dailyRes.status === 'fulfilled'
        ? {
            ok: true,
            date: dailyRes.value.date,
            outCount: (dailyRes.value.alerts || []).filter((a) => a.severity === 'out').length,
            lowCount: (dailyRes.value.alerts || []).filter((a) => a.severity === 'low').length,
            pendingStoreCount: (dailyRes.value.stores || []).filter((s) => s.status !== 'submitted').length,
          }
        : formatSafeToolError(dailyRes.reason)

      const pendingReceipts = pendingReceiptsRes.status === 'fulfilled'
        ? (pendingReceiptsRes.value === null
            ? { ok: true, count: 0, rows: [] }
            : {
                ok: true,
                count: pendingReceiptsRes.value.length,
                rows: pendingReceiptsRes.value.map((r) => ({
                  id: r.id,
                  orderId: r.orderId,
                  storeName: resolveStoreDisplayName(r.order?.storeKey, storeNameMap),
                  receivedDate: r.receivedDate ? new Date(r.receivedDate).toISOString().slice(0, 10) : '',
                  submittedByName: r.submittedByName,
                  submittedAt: r.submittedAt,
                })),
              })
        : formatSafeToolError(pendingReceiptsRes.reason)

      const sheets = []
      if (approvals.ok && approvals.rows?.length > 0) {
        sheets.push({
          name: '审批单据清单',
          columns: ['单号', '模板', '标题', '金额(元)', '提交人', '提交时间'],
          rows: approvals.rows.map((r) => [r.requestNo, r.templateName, r.title, r.amountYuan, r.submitterName, r.createdAt ? String(r.createdAt).slice(0, 19) : '']),
        })
      }
      if (stockAlerts.ok && stockAlerts.rows?.length > 0) {
        sheets.push({
          name: '低库存预警',
          columns: ['门店', '货品名称', '当前库存', '最低阈值'],
          rows: stockAlerts.rows.map((r) => [r.storeName, r.name || '', r.quantity ?? '', r.minQty ?? '']),
        })
      }
      const exportDatasetId = registerExportDataset(context, 'approvals', {
        defaultTitle: '审批待办与库存预警汇总',
        sheets,
        summaryRows: [
          ['审批状态筛选', approvalStatus],
          ['审批单数', approvals.ok ? approvals.count : '无权限'],
          ['审批总金额(元)', approvals.ok ? approvals.totalAmountYuan : ''],
          ['超48h未处理', approvals.ok ? approvals.overdue48hCount : ''],
          ['低库存预警数', stockAlerts.ok ? stockAlerts.count : '无权限'],
        ],
      })

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        approvals,
        pendingProcurementReceipts: pendingReceipts,
        stockLedgerAlerts: stockAlerts,
        dailyInventorySummary: dailyInventoryAlerts,
      }
    },

    async get_top_selling_products(user, args = {}, context = null) {
      const today = getShanghaiNow().dateStr
      const defaultFrom = shiftDateDays(today, -6)
      const from = cleanOptionalDate(args.from, defaultFrom)
      const to = cleanOptionalDate(args.to, today)
      if (!from || !to) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) return buildStoreResolveError(storeResolved, { label: '门店', storeNameMap })
      const store = storeResolved.value
      const sort = ['productRevenue', 'salesQuantity', 'salesCents'].includes(args.sort)
        ? args.sort
        : 'productRevenue'
      const search = String(args.search ?? '').trim().slice(0, 80)
      const rawLimit = Number(args.limit)
      const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 20) : 10
      const result = await reportQueryService.products(user, {
        from,
        to,
        ...(store ? { store } : {}),
        sort,
        search,
        page: 1,
        pageSize: limit,
      })
      const rowsOut = (result.rows || []).map((row) => ({
        productName: row.productName,
        salesQuantity: row.salesQuantity,
        giftQuantity: row.giftQuantity ?? '0',
        productRevenueYuan: centsToYuanText(row.productRevenueCents),
        salesYuan: centsToYuanText(row.salesCents),
        giftYuan: centsToYuanText(row.giftCents),
        discountYuan: centsToYuanText(row.discountCents),
        refundQuantity: row.refundQuantity,
        refundYuan: centsToYuanText(row.refundCents),
        refundSharePct: bpsToPctText(row.refundShareBps),
        productRevenueSharePct: bpsToPctText(row.productRevenueShareBps),
        orderRatePct: bpsToPctText(row.orderRateBps),
      }))
      const exportDatasetId = registerExportDataset(context, 'products', {
        defaultTitle: `${from}至${to}热销单品排行`,
        sheets: rowsOut.length > 0 ? [{
          name: '热销单品排行',
          columns: ['商品名称', '销量', '赠品量', '净销售额(元)', '原价销售额(元)', '赠品金额(元)', '折扣金额(元)', '退款量', '退款额(元)', '净销占比', '点单率'],
          rows: rowsOut.map((r) => [r.productName, r.salesQuantity, r.giftQuantity, r.productRevenueYuan, r.salesYuan, r.giftYuan, r.discountYuan, r.refundQuantity, r.refundYuan, r.productRevenueSharePct, r.orderRatePct]),
        }] : [],
      })
      const productRawStoreKeys = store
        ? store.split(',').map((k) => k.trim()).filter(Boolean)
        : (Array.isArray(user?.storeKeys) ? user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean) : [])
      pushChartCardsToContext(context, buildTopProductsCharts({
        range: result.range || { from, to },
        rawStoreKeys: productRawStoreKeys,
        allStores: !store && hasReportAllStores(user),
        sort,
        rows: rowsOut,
      }))
      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        unit: '元（yuan）',
        range: result.range,
        sort,
        coverage: result.coverage,
        total: result.total,
        rows: rowsOut,
      }
    },

    async get_schedule_shifts(user, args = {}, context = null) {
      const today = getShanghaiNow().dateStr
      const weekStart = cleanOptionalDate(args.weekStart, '')
      if (args.weekStart && !weekStart) return { ok: false, status: 400, error: '周起始日期格式应为 YYYY-MM-DD' }
      const from = weekStart ? '' : cleanOptionalDate(args.from, today)
      const to = weekStart ? '' : cleanOptionalDate(args.to, from || today)
      if (!weekStart && (!from || !to)) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) return buildStoreResolveError(storeResolved, { label: '门店', storeNameMap })
      const store = storeResolved.value
      const staffName = String(args.staffName ?? '').trim().slice(0, 30)
      const includeActual = args.includeActualAttendanceSummary === true

      const result = await listScheduleShifts(
        user,
        { weekStart, from, to, store, staffName, restrictManagerToBoundStores: true },
        db,
      )
      const byStoreMap = new Map()
      const dailyHeadcountMap = new Map()
      const rows = (result.rows || []).slice(0, 120).map((r) => {
        const sName = resolveStoreDisplayName(r.storeKey || r.storeId, storeNameMap)
        const shifts = (Array.isArray(r.shifts) ? r.shifts : []).map((s) => ({
          staff: String(s?.staff || ''),
          time: String(s?.time || ''),
          note: String(s?.note || ''),
        }))
        byStoreMap.set(sName, (byStoreMap.get(sName) || 0) + shifts.length)
        if (r.date) dailyHeadcountMap.set(r.date, (dailyHeadcountMap.get(r.date) || 0) + shifts.length)
        return {
          date: r.date,
          storeName: sName,
          shifts,
        }
      })

      let actualAttendanceSummary = null
      if (includeActual) {
        const attFrom = weekStart || from
        const attTo = weekStart ? shiftDateDays(weekStart, 6) : to
        try {
          actualAttendanceSummary = await queryActualAttendanceAggregate(user, {
            from: attFrom,
            to: attTo,
            store,
            storeNameMap,
          }, db)
        } catch (err) {
          actualAttendanceSummary = formatSafeToolError(err)
        }
      }

      const flatShiftRows = []
      for (const r of rows) {
        for (const s of r.shifts) {
          flatShiftRows.push([r.date, r.storeName, s.staff, s.time, s.note])
        }
      }
      const exportDatasetId = registerExportDataset(context, 'schedule', {
        defaultTitle: `${weekStart || from}门店排班表`,
        sheets: flatShiftRows.length > 0 ? [{
          name: '排班明细',
          columns: ['日期', '门店', '员工', '班次时段', '备注'],
          rows: flatShiftRows.slice(0, 500),
        }] : [],
      })

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        source: 'SCHEDULE_PLAN',
        sourceNote: '来自门店排班计划表（含计划班次时段），区别于日录实际出勤考勤',
        range: weekStart ? { weekStart } : { from, to },
        totalShiftDays: (result.rows || []).length,
        summary: {
          byStore: Object.fromEntries(byStoreMap.entries()),
          dailyHeadcount: [...dailyHeadcountMap.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, headcount]) => ({ date, headcount })),
        },
        ...(includeActual ? { actualAttendanceSummary } : {}),
        rows,
      }
    },

    async get_staff_payroll_and_roi(user, args = {}, context = null) {
      if (!canUseAiPayrollTool(user)) {
        return {
          ok: false,
          status: 403,
          error: '当前账号未开通全员薪酬/人工成本查看权限（仅开发者或同时具备工资条与人工成本查看权限的管理员可查）',
        }
      }
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const canAllStores = hasReportAllStores(user)
      const allowedStores = Array.isArray(user?.storeKeys)
        ? user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean)
        : []
      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) {
        return buildStoreResolveError(storeResolved, {
          label: '门店',
          allowedStores: canAllStores ? null : allowedStores,
          storeNameMap,
        })
      }
      const requestedStore = storeResolved.value
      const allowedSet = new Set(allowedStores)
      if (!canAllStores) {
        if (allowedStores.length === 0) {
          return { ok: false, status: 403, error: '当前账号未绑定可查看门店，无权查看员工薪酬' }
        }
        if (requestedStore && !allowedSet.has(requestedStore)) {
          return { ok: false, status: 403, error: '无权查看所选门店员工薪酬' }
        }
      }

      const today = getShanghaiNow().dateStr
      const hasCustomRange = Boolean(args.from || args.to)
      let periodInput
      if (hasCustomRange) {
        const from = cleanOptionalDate(args.from, args.to ? String(args.to).trim() : today)
        const to = cleanOptionalDate(args.to, from || today)
        if (!from || !to) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
        if (from > to) return { ok: false, status: 400, error: '开始日期不能晚于结束日期' }
        const spanDays = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1
        if (spanDays > 92) return { ok: false, status: 400, error: '薪酬查询范围不能超过 92 天' }
        periodInput = { periodType: 'custom', periodStart: from, periodEnd: to }
      } else {
        const month = String(args.month || today.slice(0, 7)).trim()
        if (!MONTH_RE.test(month)) return { ok: false, status: 400, error: '月份格式应为 YYYY-MM' }
        periodInput = { month }
      }

      const authority = await loadAuthoritativePayrollRange(db, periodInput)
      const period = authority?.period || periodInput
      const result = authority?.result || {}
      const employeeMetaById = new Map((authority?.employees || []).map((e) => [e.id, e]))

      // 可选：工资条发放/签收状态计数（严禁读取 snapshot 快照）
      const noticeStatusByEmpId = new Map()
      const noticeSummary = { pending: 0, confirmed: 0, recalled: 0 }
      if (db?.payrollNotice?.findMany && period?.periodStart && period?.periodEnd) {
        try {
          const notices = await db.payrollNotice.findMany({
            where: {
              status: { not: 'deleted' },
              periodStart: { lte: new Date(`${period.periodEnd}T00:00:00.000Z`) },
              periodEnd: { gte: new Date(`${period.periodStart}T00:00:00.000Z`) },
            },
            select: { employeeId: true, status: true },
          })
          for (const n of notices || []) {
            if (n?.status === 'pending' || n?.status === 'confirmed' || n?.status === 'recalled') {
              noticeSummary[n.status] += 1
            }
            if (n?.employeeId) {
              const prev = noticeStatusByEmpId.get(n.employeeId)
              if (!prev || n.status === 'confirmed' || (prev === 'recalled' && n.status === 'pending')) {
                noticeStatusByEmpId.set(n.employeeId, n.status)
              }
            }
          }
        } catch {
          /* 工资条状态查询失败不阻断薪酬核算返回 */
        }
      }

      const staffFilter = String(args.staffName ?? '').trim().slice(0, 30).toLowerCase()
      const rawEmployees = Array.isArray(result?.payroll?.employees) ? result.payroll.employees : []
      // 严格脱敏白名单：只提取聚合薪酬与人效字段，严禁透传身份证/银行卡/手机号/住址/备注/逐日明细。
      const payrollRawStoreKeysSet = new Set()
      const normalized = rawEmployees
        .map((rec) => {
          const empId = String(rec?.employeeId || '')
          const meta = empId ? employeeMetaById.get(empId) : null
          const rawStoresWorked = (Array.isArray(rec?.storesWorked)
            ? rec.storesWorked
            : Array.isArray(rec?.stores)
              ? rec.stores
              : [])
            .map((k) => String(k || '').trim())
            .filter(Boolean)
          const storeNames = [...new Set(rawStoresWorked.map((k) => resolveStoreDisplayName(k, storeNameMap)))]
          const displayName = String(rec?.displayName || rec?.name || '')
          const days = Number(rec?.days ?? rec?.workedDays ?? 0)
          const payableHours = round2(rec?.payableHours ?? rec?.hours ?? 0)
          const basePay = round2(rec?.basePay ?? 0)
          const commission = round2(rec?.commission ?? 0)
          const transferSubsidy = round2(rec?.transferSubsidy ?? 0)
          const bigBonus = round2(rec?.bigBonus ?? 0)
          const salaryAdjustment = round2(rec?.salaryAdjustment ?? 0)
          const salary = round2(rec?.salary ?? 0)
          const workedRevenue = round2(rec?.workedRevenue ?? 0)
          const orders = round2(rec?.orders ?? 0)
          const revenueToSalaryRoi = salary > 0 ? round2(workedRevenue / salary) : null
          const revenuePerHour = payableHours > 0 ? round2(workedRevenue / payableHours) : null
          return {
            rawStoresWorked,
            output: {
              employeeNo: String(meta?.employeeNo || ''),
              displayName,
              employmentType: String(meta?.type || ''),
              status: String(meta?.status || ''),
              storeNames,
              days,
              payableHours,
              basePay,
              commission,
              transferSubsidy,
              bigBonus,
              salaryAdjustment,
              salary,
              workedRevenue,
              orders,
              revenueToSalaryRoi,
              revenuePerHour,
              noticeStatus: empId ? (noticeStatusByEmpId.get(empId) || 'none') : 'none',
            },
          }
        })
        .filter((item) => {
          if (requestedStore && !item.rawStoresWorked.includes(requestedStore)) return false
          if (!canAllStores && !item.rawStoresWorked.some((k) => allowedSet.has(k))) return false
          if (staffFilter && !item.output.displayName.toLowerCase().includes(staffFilter)) return false
          for (const rk of item.rawStoresWorked) payrollRawStoreKeysSet.add(rk)
          return true
        })
        .map((item) => item.output)

      const sortKey = ['salary', 'workedRevenue', 'roi', 'payableHours'].includes(args.sort) ? args.sort : 'salary'
      normalized.sort((a, b) => {
        if (sortKey === 'roi') return (b.revenueToSalaryRoi ?? -1) - (a.revenueToSalaryRoi ?? -1)
        if (sortKey === 'workedRevenue') return b.workedRevenue - a.workedRevenue
        if (sortKey === 'payableHours') return b.payableHours - a.payableHours
        return b.salary - a.salary
      })

      const rawLimit = Number(args.limit)
      const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 50) : 30
      const totalSalaryYuan = round2(normalized.reduce((sum, e) => sum + e.salary, 0))
      const totalWorkedRevenueYuan = round2(normalized.reduce((sum, e) => sum + e.workedRevenue, 0))
      const totalPayableHours = round2(normalized.reduce((sum, e) => sum + e.payableHours, 0))
      const blockers = (Array.isArray(result?.blockers) ? result.blockers : [])
        .slice(0, 10)
        .map((b) => ({
          reason: String(b?.reason || ''),
          detail: String(b?.detail || '').slice(0, 120),
        }))

      const payrollExportId = normalized.length > 0
        ? registerExportDataset(context, 'payroll', {
            defaultTitle: `${period?.periodKey || period?.periodStart || ''}薪酬与人效汇总`,
            sheets: [{
              name: '薪酬与人效汇总',
              columns: ['员工编号', '姓名', '类型', '门店', '天数', '计薪工时', '底薪(元)', '提成(元)', '大单奖(元)', '应发工资(元)', '均摊营收(元)', '人效ROI', '每小时营收(元)'],
              rows: normalized.slice(0, 200).map((e) => [e.employeeNo, e.displayName, e.employmentType, (e.storeNames || []).join('/'), e.days, e.payableHours, e.basePay, e.commission, e.bigBonus, e.salary, e.workedRevenue, e.revenueToSalaryRoi, e.revenuePerHour]),
            }],
          })
        : ''

      const payrollAllStores = !requestedStore && canAllStores
      let payrollStoreKeys
      if (requestedStore) {
        payrollStoreKeys = [requestedStore]
      } else if (!canAllStores) {
        const intersected = [...payrollRawStoreKeysSet].filter((k) => allowedSet.has(k))
        payrollStoreKeys = intersected.length > 0 ? intersected : allowedStores
      } else {
        payrollStoreKeys = payrollRawStoreKeysSet.size > 0 ? [...payrollRawStoreKeysSet] : allowedStores
      }
      pushChartCardsToContext(context, buildPayrollCharts({
        period: {
          periodType: period?.periodType || '',
          periodKey: period?.periodKey || '',
          periodStart: period?.periodStart || '',
          periodEnd: period?.periodEnd || '',
        },
        rawStoreKeys: payrollStoreKeys,
        allStores: payrollAllStores,
        sort: sortKey,
        employees: normalized,
      }))

      return {
        ok: true,
        ...(payrollExportId ? { exportDatasetId: payrollExportId } : {}),
        unit: '元（yuan）',
        period: {
          periodType: period?.periodType || '',
          periodKey: period?.periodKey || '',
          periodStart: period?.periodStart || '',
          periodEnd: period?.periodEnd || '',
        },
        mode: String(result?.mode || ''),
        calculationReady: Boolean(result?.calculationReady),
        issueReady: Boolean(result?.issueReady),
        blockers,
        roiDefinition: 'revenueToSalaryRoi = 按当日值班人数均摊的门店营业额(workedRevenue) ÷ 个人应发工资(salary)；不含商品成本、房租水电及企业承担社保/公积金，且并非按 POS 收银员下单归属。',
        noticeSummary,
        totals: {
          employeeCount: normalized.length,
          totalSalaryYuan,
          totalWorkedRevenueYuan,
          totalPayableHours,
          overallRevenueToSalaryRoi: totalSalaryYuan > 0 ? round2(totalWorkedRevenueYuan / totalSalaryYuan) : null,
        },
        employees: normalized.slice(0, limit),
      }
    },

    async get_miniprogram_overview_and_orders(user, args = {}, context = null) {
      const privacyNotice = '已按隐私白名单剔除顾客姓名、手机号、收货地址、openid/unionid 及支付凭证'
      const useDrilldown = Boolean(
        args.startDate
        || args.endDate
        || args.groupBy
        || (args.deliveryType && args.deliveryType !== 'all')
        || (args.status && args.status !== 'all')
        || String(args.storeName || '').trim()
        || String(args.carrier || '').trim()
        || args.comparePrev === true
        || args.includeAnomalies === true,
      )

      if (useDrilldown) {
        const rawDays = Number(args.days)
        const days = Number.isInteger(rawDays) ? Math.min(Math.max(rawDays, 1), 90) : 7
        const rawLimit = Number(args.limit)
        const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 30) : 20
        const groupBy = [
          'summary', 'day', 'product', 'status', 'refund', 'delivery', 'store', 'carrier',
          'coupon', 'cancel_reason', 'wechat_shipping', 'gift', 'pickup',
        ].includes(String(args.groupBy || 'summary'))
          ? String(args.groupBy || 'summary')
          : 'summary'
        const deliveryType = ['all', 'pickup', 'delivery', 'unknown'].includes(String(args.deliveryType || 'all'))
          ? String(args.deliveryType || 'all')
          : 'all'
        const statusFilter = String(args.status || 'all').trim() || 'all'
        const storeNameFilter = String(args.storeName || '').trim().slice(0, 40)
        const carrierFilter = String(args.carrier || '').trim().slice(0, 40)

        const data = await buildOnlineCatalogDrilldown(user, {
          startDate: String(args.startDate || '').trim(),
          endDate: String(args.endDate || '').trim(),
          days,
          groupBy,
          deliveryType,
          status: statusFilter,
          storeName: storeNameFilter,
          carrier: carrierFilter,
          comparePrev: args.comparePrev === true,
          includeAnomalies: args.includeAnomalies === true,
          limit,
        }, db)

        const formatDeltaCents = (d) => d ? {
          currentYuan: centsToYuanText(d.current),
          previousYuan: centsToYuanText(d.previous),
          diffYuan: centsToYuanText(d.diff),
          diffPct: d.diffPct != null ? `${d.diffPct}%` : null,
        } : null
        const formatDeltaNum = (d, suffix = '') => d ? {
          current: d.current,
          previous: d.previous,
          diff: d.diff,
          diffPct: d.diffPct != null ? `${d.diffPct}%` : null,
          ...(suffix ? { unit: suffix } : {}),
        } : null

        const formatDeliveryRows = (list) => (Array.isArray(list) ? list : []).map((d) => ({
          deliveryType: d.deliveryType,
          deliveryLabel: d.deliveryLabel,
          orders: d.orders ?? 0,
          paidOrders: d.paidOrders ?? 0,
          paidYuan: centsToYuanText(d.paidCents),
          refundedOrders: d.refundedOrders ?? 0,
          refundYuan: centsToYuanText(d.refundCents),
        }))

        const appliedFilters = data.appliedFilters || {
          storeName: storeNameFilter || '全部门店',
          startDate: data.range?.startDate || '',
          endDate: data.range?.endDate || '',
          deliveryType,
          deliveryLabel: deliveryType === 'pickup' ? '门店自提' : deliveryType === 'delivery' ? '快递配送' : deliveryType === 'unknown' ? '未标记' : '全部配送方式',
          status: statusFilter,
          ...(carrierFilter ? { carrier: carrierFilter } : {}),
        }
        const deliveryTypeCounts = data.deliveryTypeCounts || {
          pickup: { label: '门店自提', orders: 0, paidOrders: 0 },
          delivery: { label: '快递配送', orders: 0, paidOrders: 0 },
          unknown: { label: '未标记', orders: 0, paidOrders: 0 },
        }
        const uoc = data.unpaidOrCancelled || {}
        const unpaidOrCancelled = {
          cancelledOrders: uoc.cancelledOrders ?? (data.totals?.cancelled ?? 0),
          cancelledGoodsYuan: centsToYuanText(uoc.cancelledGoodsCents),
          cancelledShippingYuan: centsToYuanText(uoc.cancelledShippingCents),
          cancelledTotalYuan: centsToYuanText(uoc.cancelledTotalCents),
          pendingPaymentOrders: uoc.pendingPaymentOrders ?? 0,
          pendingPaymentGoodsYuan: centsToYuanText(uoc.pendingPaymentGoodsCents),
          pendingPaymentTotalYuan: centsToYuanText(uoc.pendingPaymentTotalCents),
        }
        const totalsOut = {
          orders: data.totals?.orders ?? 0,
          paidOrders: data.totals?.paidOrders ?? 0,
          cancelled: data.totals?.cancelled ?? 0,
          goodsYuan: centsToYuanText(data.totals?.goodsCents),
          shippingYuan: centsToYuanText(data.totals?.shippingCents),
          discountYuan: centsToYuanText(data.totals?.discountCents),
          promoAdjustYuan: centsToYuanText(data.totals?.promoAdjustCents),
          totalYuan: centsToYuanText(data.totals?.totalCents),
          grossYuan: centsToYuanText(data.totals?.grossCents),
          paidYuan: centsToYuanText(data.totals?.paidCents),
          refundYuan: centsToYuanText(data.totals?.refundCents),
          refundedOrders: data.totals?.refundedOrders ?? 0,
          refundRatePct: data.totals?.refundRate != null ? `${data.totals.refundRate}%` : null,
          avgOrderYuan: centsToYuanText(data.totals?.avgOrderCents),
          freeShippingOrders: data.totals?.freeShippingOrders ?? 0,
          paidShippingOrders: data.totals?.paidShippingOrders ?? 0,
          couponOrders: data.totals?.couponOrders ?? 0,
          couponPaidOrders: data.totals?.couponPaidOrders ?? 0,
          couponDrivenRevenueYuan: centsToYuanText(data.totals?.couponDrivenRevenueCents),
          giftOrders: data.totals?.giftOrders ?? 0,
          giftQtyTotal: data.totals?.giftQtyTotal ?? 0,
        }
        const promoCents = Number(data.totals?.promoAdjustCents || 0)
        const promoPart = promoCents > 0
          ? ` − 活动/其他立减 ${centsToYuanText(promoCents)}`
          : promoCents < 0
            ? ` + 其他调增 ${centsToYuanText(Math.abs(promoCents))}`
            : ''
        const uocNotes = []
        if (unpaidOrCancelled.cancelledOrders > 0) {
          uocNotes.push(`已取消 ${unpaidOrCancelled.cancelledOrders} 笔（原商品额 ${unpaidOrCancelled.cancelledGoodsYuan}，运费 ${unpaidOrCancelled.cancelledShippingYuan}）`)
        }
        if (unpaidOrCancelled.pendingPaymentOrders > 0) {
          uocNotes.push(`待支付 ${unpaidOrCancelled.pendingPaymentOrders} 笔（原商品额 ${unpaidOrCancelled.pendingPaymentGoodsYuan}）`)
        }
        const amountEquation = `已支付 ${totalsOut.paidOrders} 笔：商品原价 ${totalsOut.goodsYuan} − 优惠券抵扣 ${totalsOut.discountYuan}${promoPart} + 运费 ${totalsOut.shippingYuan} = 实付总额 ${totalsOut.grossYuan} − 退款 ${totalsOut.refundYuan} = 净实收 ${totalsOut.paidYuan}（主金额均不含取消/未付单）${uocNotes.length > 0 ? `；另含${uocNotes.join('、')}` : ''}`

        const out = {
          ok: true,
          mode: 'drilldown',
          groupBy: data.groupBy,
          deliveryType: data.deliveryType || deliveryType,
          appliedFilters,
          filters: data.filters || { deliveryType, status: statusFilter },
          deliveryTypeCounts,
          range: data.range,
          unit: '元（yuan）',
          privacyNotice,
          archiveLatestImportedAt: data.archiveLatestImportedAt || null,
          truncated: Boolean(data.truncated),
          freshnessNote: '小程序订单来自本地只读归档镜像（每 5 分钟定时同步，无变化行不刷新 importedAt，故 archiveLatestImportedAt 表示最近一次订单新增/变更写入时间）',
          amountEquation,
          totals: totalsOut,
          unpaidOrCancelled,
          fulfillmentSummary: data.fulfillmentSummary || null,
          deliverySummary: formatDeliveryRows(data.deliverySummary),
          couponOverview: data.couponOverview
            ? {
                couponOrders: data.couponOverview.couponOrders ?? 0,
                couponPaidOrders: data.couponOverview.couponPaidOrders ?? 0,
                discountYuan: centsToYuanText(data.couponOverview.discountCents),
                drivenRevenueYuan: centsToYuanText(data.couponOverview.drivenRevenueCents),
              }
            : null,
          wechatShippingSummary: data.wechatShippingSummary || null,
          giftOverview: data.giftOverview || null,
          pickupSummary: data.pickupSummary || null,
        }

        if (data.previousRange && data.comparison) {
          out.previousRange = data.previousRange
          out.comparison = {
            orders: formatDeltaNum(data.comparison.orders),
            paidOrders: formatDeltaNum(data.comparison.paidOrders),
            paidYuan: formatDeltaCents(data.comparison.paidCents),
            avgOrderYuan: formatDeltaCents(data.comparison.avgOrderCents),
            refundedOrders: formatDeltaNum(data.comparison.refundedOrders),
            refundYuan: formatDeltaCents(data.comparison.refundCents),
            refundRate: formatDeltaNum(data.comparison.refundRate, 'pct_point'),
          }
        }

        const sheets = []
        if (Array.isArray(data.dailySeries)) {
          out.dailySeries = data.dailySeries.map((d) => ({
            date: d.date,
            orders: d.orders,
            paidOrders: d.paidOrders,
            paidYuan: centsToYuanText(d.paidCents),
            grossYuan: centsToYuanText(d.grossCents),
            refundedOrders: d.refundedOrders,
            refundYuan: centsToYuanText(d.refundCents),
            cancelled: d.cancelled,
          }))
          if (out.dailySeries.length > 0) {
            sheets.push({
              name: '按日趋势',
              columns: ['日期', '总订单数', '已付款单数', '实收净额(元)', '付款总额(元)', '退款单数', '退款金额(元)', '取消单数'],
              rows: out.dailySeries.map((d) => [d.date, d.orders, d.paidOrders, d.paidYuan, d.grossYuan, d.refundedOrders, d.refundYuan, d.cancelled]),
            })
          }
        }

        if (Array.isArray(data.topProducts)) {
          out.topProducts = data.topProducts.map((p) => ({
            name: p.name,
            ...(p.spec ? { spec: p.spec } : {}),
            quantity: p.quantity,
            orders: p.orders,
            amountYuan: centsToYuanText(p.amountCents),
          }))
          if (out.topProducts.length > 0) {
            sheets.push({
              name: '商品动销排行',
              columns: ['商品名称', '销量(件)', '涉及订单数', '销售金额(元)'],
              rows: out.topProducts.map((p) => [p.name, p.quantity, p.orders, p.amountYuan]),
            })
          }
        }

        if (Array.isArray(data.statusBreakdown)) {
          out.statusBreakdown = data.statusBreakdown.map((s) => ({
            status: s.status,
            statusLabel: s.statusLabel,
            orders: s.orders,
            paidYuan: centsToYuanText(s.paidCents),
            refundYuan: centsToYuanText(s.refundCents),
          }))
          if (out.statusBreakdown.length > 0) {
            sheets.push({
              name: '订单状态分布',
              columns: ['状态', '订单数', '实收净额(元)', '退款金额(元)'],
              rows: out.statusBreakdown.map((s) => [s.statusLabel, s.orders, s.paidYuan, s.refundYuan]),
            })
          }
        }

        if (Array.isArray(data.deliveryBreakdown)) {
          out.deliveryBreakdown = formatDeliveryRows(data.deliveryBreakdown)
          if (out.deliveryBreakdown.length > 0) {
            sheets.push({
              name: '配送方式分布',
              columns: ['配送方式', '订单数', '已付款单数', '实收净额(元)', '退款单数', '退款金额(元)'],
              rows: out.deliveryBreakdown.map((d) => [d.deliveryLabel, d.orders, d.paidOrders, d.paidYuan, d.refundedOrders, d.refundYuan]),
            })
          }
        }

        if (Array.isArray(data.storeBreakdown)) {
          out.storeBreakdown = data.storeBreakdown.map((s) => ({
            storeName: s.storeName,
            orders: s.orders ?? 0,
            paidOrders: s.paidOrders ?? 0,
            paidYuan: centsToYuanText(s.paidCents),
            refundedOrders: s.refundedOrders ?? 0,
            refundYuan: centsToYuanText(s.refundCents),
          }))
          if (out.storeBreakdown.length > 0) {
            sheets.push({
              name: '自提门店分布',
              columns: ['门店', '订单数', '已付款单数', '实收净额(元)', '退款单数', '退款金额(元)'],
              rows: out.storeBreakdown.map((s) => [s.storeName, s.orders, s.paidOrders, s.paidYuan, s.refundedOrders, s.refundYuan]),
            })
          }
        }

        if (Array.isArray(data.carrierBreakdown)) {
          out.carrierBreakdown = data.carrierBreakdown.map((c) => ({
            carrier: c.carrier,
            orders: c.orders ?? 0,
            paidOrders: c.paidOrders ?? 0,
            paidYuan: centsToYuanText(c.paidCents),
            shippedOrders: c.shippedOrders ?? 0,
          }))
          if (out.carrierBreakdown.length > 0) {
            sheets.push({
              name: '承运商分布',
              columns: ['承运商', '订单数', '已付款单数', '实收净额(元)', '已发货单数'],
              rows: out.carrierBreakdown.map((c) => [c.carrier, c.orders, c.paidOrders, c.paidYuan, c.shippedOrders]),
            })
          }
        }

        if (Array.isArray(data.couponBreakdown)) {
          out.couponBreakdown = data.couponBreakdown.map((c) => ({
            couponName: c.couponName,
            orders: c.orders ?? 0,
            paidOrders: c.paidOrders ?? 0,
            discountYuan: centsToYuanText(c.discountCents),
            drivenRevenueYuan: centsToYuanText(c.drivenRevenueCents),
          }))
          if (out.couponBreakdown.length > 0) {
            sheets.push({
              name: '优惠券使用与带动成交',
              columns: ['券名称', '涉及订单数', '已付款单数', '抵扣金额(元)', '带动成交净额(元)'],
              rows: out.couponBreakdown.map((c) => [c.couponName, c.orders, c.paidOrders, c.discountYuan, c.drivenRevenueYuan]),
            })
          }
        }

        if (Array.isArray(data.cancelReasonBreakdown)) {
          out.cancelReasonBreakdown = data.cancelReasonBreakdown.map((r) => ({
            reason: r.reason,
            orders: r.orders ?? 0,
          }))
          if (out.cancelReasonBreakdown.length > 0) {
            sheets.push({
              name: '取消原因分布',
              columns: ['取消原因', '订单数'],
              rows: out.cancelReasonBreakdown.map((r) => [r.reason, r.orders]),
            })
          }
        }

        if (Array.isArray(data.wechatShippingBreakdown)) {
          out.wechatShippingBreakdown = data.wechatShippingBreakdown.map((w) => ({
            status: w.status,
            orders: w.orders ?? 0,
          }))
          if (out.wechatShippingBreakdown.length > 0) {
            sheets.push({
              name: '微信发货同步状态',
              columns: ['同步状态', '订单数'],
              rows: out.wechatShippingBreakdown.map((w) => [w.status, w.orders]),
            })
          }
        }

        if (Array.isArray(data.giftBreakdown)) {
          out.giftBreakdown = data.giftBreakdown.map((g) => ({
            name: g.name,
            category: g.category || '',
            qty: g.qty ?? 0,
            orders: g.orders ?? 0,
          }))
          if (out.giftBreakdown.length > 0) {
            sheets.push({
              name: '买赠赠品汇总',
              columns: ['赠品名称', '分类', '赠送件数', '涉及订单数'],
              rows: out.giftBreakdown.map((g) => [g.name, g.category, g.qty, g.orders]),
            })
          }
        }

        if (Array.isArray(data.pickupDateBreakdown)) {
          out.pickupDateBreakdown = data.pickupDateBreakdown.map((p) => ({
            pickupDate: p.pickupDate,
            orders: p.orders ?? 0,
            paidOrders: p.paidOrders ?? 0,
            paidYuan: centsToYuanText(p.paidCents),
          }))
          if (out.pickupDateBreakdown.length > 0) {
            sheets.push({
              name: '自提日期分布',
              columns: ['自提日期', '订单数', '已付款单数', '实收净额(元)'],
              rows: out.pickupDateBreakdown.map((p) => [p.pickupDate, p.orders, p.paidOrders, p.paidYuan]),
            })
          }
        }

        if (data.refundBreakdown) {
          out.refundBreakdown = {
            archiveByStatus: (data.refundBreakdown.archiveByStatus || []).map((s) => ({
              status: s.status,
              statusLabel: s.statusLabel,
              orders: s.orders,
              refundYuan: centsToYuanText(s.refundCents),
            })),
            settlementByStatus: (data.refundBreakdown.settlementByStatus || []).map((s) => ({
              status: s.status,
              count: s.count,
              totalYuan: centsToYuanText(s.totalCents),
            })),
            settlementByReason: (data.refundBreakdown.settlementByReason || []).map((r) => ({
              reason: r.reason,
              count: r.count,
              totalYuan: centsToYuanText(r.totalCents),
            })),
          }
          const rfRows = [
            ...out.refundBreakdown.archiveByStatus.map((s) => ['归档订单', s.statusLabel, s.orders, s.refundYuan]),
            ...out.refundBreakdown.settlementByReason.map((r) => ['新结算退款原因', r.reason, r.count, r.totalYuan]),
          ]
          if (rfRows.length > 0) {
            sheets.push({
              name: '退款拆解',
              columns: ['来源', '状态/原因', '笔数', '金额(元)'],
              rows: rfRows,
            })
          }
        }

        if (Array.isArray(data.anomalies)) {
          out.anomalies = data.anomalies
          if (out.anomalies.length > 0) {
            sheets.push({
              name: '异常商品项',
              columns: ['商品名称', '上下架状态', '发布状态', '错误摘要'],
              rows: out.anomalies.map((a) => [a.title, a.status, a.publishState, a.lastError || '待发布']),
            })
          }
        }

        const summaryRows = [
          ['统计范围', `${data.range?.startDate || ''} 至 ${data.range?.endDate || ''}`],
          ['总订单数', out.totals.orders],
          ['已付款订单数', out.totals.paidOrders],
          ['实收净额(元)', out.totals.paidYuan],
          ['客单价(元)', out.totals.avgOrderYuan],
          ['退款单数', out.totals.refundedOrders],
          ['退款金额(元)', out.totals.refundYuan],
          ['退款率', out.totals.refundRatePct || '0%'],
        ]
        if (sheets.length === 0) {
          sheets.push({
            name: '经营汇总',
            columns: ['指标', '数值'],
            rows: summaryRows,
          })
        }

        if (context?.exportDatasets instanceof Map) {
          let seq = 1
          while (context.exportDatasets.has(`mp_drilldown_${seq}`)) seq += 1
          const exportDatasetId = `mp_drilldown_${seq}`
          context.exportDatasets.set(exportDatasetId, {
            defaultTitle: `${data.range?.startDate || ''}至${data.range?.endDate || ''}小程序经营分析`,
            sheets,
            summaryRows,
          })
          out.exportDatasetId = exportDatasetId
        }

        pushChartCardsToContext(context, buildMiniprogramCharts({
          range: data.range,
          groupBy: data.groupBy,
          dailySeries: out.dailySeries,
          couponBreakdown: out.couponBreakdown,
          cancelReasonBreakdown: out.cancelReasonBreakdown,
          deliveryBreakdown: out.deliveryBreakdown,
          statusBreakdown: out.statusBreakdown,
          storeBreakdown: out.storeBreakdown,
          giftBreakdown: out.giftBreakdown,
          topProducts: out.topProducts,
        }))
        return out
      }

      const section = ['overview', 'pending_shipments', 'analytics', 'products', 'refunds'].includes(args.section)
        ? args.section
        : 'overview'
      const rawLimit = Number(args.limit)
      const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 30) : 15
      const search = String(args.search ?? '').trim().slice(0, 50)

      if (section === 'overview') {
        const data = await buildOnlineCatalogOverview(user, db)
        return {
          ok: true,
          section,
          unit: '元（yuan）',
          privacyNotice,
          archiveLatestImportedAt: data.archiveLatestImportedAt || null,
          freshnessNote: '小程序订单来自本地只读归档镜像，如需秒级最新微信订单请先在管理台同步',
          products: data.products,
          orders: {
            todayCount: data.orders?.today ?? 0,
            todayYuan: centsToYuanText(data.orders?.todayCents),
            last7Count: data.orders?.last7 ?? 0,
            last7Yuan: centsToYuanText(data.orders?.last7Cents),
            archiveTodayCount: data.orders?.archiveToday ?? 0,
            archiveTodayYuan: centsToYuanText(data.orders?.archiveTodayCents),
          },
          fulfillment: data.fulfillment,
          refunds: data.refunds,
          archiveByState: data.archiveByState || {},
        }
      }

      if (section === 'pending_shipments') {
        const storeNameMap = await loadStoreDisplayNameMap(db)
        const data = await listOnlineArchiveOrdersSafe(user, { state: 'PENDING_SHIPMENT', search, limit }, db)
        return {
          ok: true,
          section,
          unit: '元（yuan）',
          privacyNotice,
          archiveLatestImportedAt: data.archiveLatestImportedAt || null,
          pendingTotal: data.total,
          byState: data.byState || {},
          orders: (data.orders || []).map((o) => ({
            orderRef: o.orderRef,
            stateLabel: o.stateLabel,
            deliveryLabel: o.deliveryLabel,
            storeName: resolveStoreDisplayName(o.storeKey || o.storeId || o.storeName, storeNameMap, o.storeName, { allowEmpty: true }),
            paidYuan: centsToYuanText(o.paidCents),
            refundYuan: centsToYuanText(o.refundCents),
            carrier: o.carrier,
            createdAt: o.createdAt,
            paidAt: o.paidAt,
            items: o.items,
          })),
        }
      }

      if (section === 'analytics') {
        const rawDays = Number(args.days)
        const days = Number.isInteger(rawDays) ? Math.min(Math.max(rawDays, 7), 90) : 30
        const data = await buildOnlineCatalogAnalytics(user, { days, productLimit: Math.min(limit, 20) }, db)
        const analyticsOut = {
          ok: true,
          section,
          unit: '元（yuan）',
          days: data.days,
          privacyNotice,
          archiveLatestImportedAt: data.archiveLatestImportedAt || null,
          totals: {
            orders: data.totals?.orders ?? 0,
            paidOrders: data.totals?.paidOrders ?? 0,
            cancelled: data.totals?.cancelled ?? 0,
            paidYuan: centsToYuanText(data.totals?.paidCents),
            grossYuan: centsToYuanText(data.totals?.grossCents),
            refundYuan: centsToYuanText(data.totals?.refundCents),
            refundedOrders: data.totals?.refundedOrders ?? 0,
            refundRatePct: data.totals?.refundRate != null ? `${data.totals.refundRate}%` : null,
            avgOrderYuan: centsToYuanText(data.totals?.avgOrderCents),
          },
          topProducts: (data.top || []).map((p) => ({
            name: p.name,
            quantity: p.quantity,
            orders: p.orders,
            amountYuan: centsToYuanText(p.amountCents),
          })),
          recentDailySeries: (data.series || []).slice(-14).map((s) => ({
            date: s.date,
            orders: s.orders,
            paidYuan: centsToYuanText(s.paidCents),
          })),
        }
        pushChartCardsToContext(context, buildMiniprogramCharts({
          section: 'analytics',
          recentDailySeries: analyticsOut.recentDailySeries,
          topProducts: analyticsOut.topProducts,
        }))
        return analyticsOut
      }

      if (section === 'products') {
        const status = String(args.productStatus || '').trim().toUpperCase()
        const data = await listOnlineProductProfilesSummary(user, { status, search, limit }, db)
        return {
          ok: true,
          section,
          unit: '元（yuan）',
          privacyNotice,
          archiveLatestImportedAt: data.archiveLatestImportedAt || null,
          summary: data.summary,
          products: (data.products || []).map((p) => ({
            mpId: p.mpId,
            title: p.title,
            categoryName: p.categoryName,
            status: p.status,
            publishState: p.publishState,
            salePriceYuan: centsToYuanText(p.salePriceCents),
            combo: p.combo,
            publishedAt: p.publishedAt,
          })),
        }
      }

      // refunds
      const data = await listOnlineRefundsSummarySafe(user, { limit }, db)
      return {
        ok: true,
        section: 'refunds',
        unit: '元（yuan）',
        privacyNotice,
        archiveLatestImportedAt: data.archiveLatestImportedAt || null,
        settlementRefunds: {
          total: data.settlementRefunds?.total ?? 0,
          pending: data.settlementRefunds?.pending ?? 0,
          settled: data.settlementRefunds?.settled ?? 0,
          totalYuan: centsToYuanText(data.settlementRefunds?.totalCents),
          recent: (data.settlementRefunds?.recent || []).map((r) => ({
            refundRef: r.refundRef,
            statusLabel: r.statusLabel,
            totalYuan: centsToYuanText(r.totalCents),
            wechatYuan: centsToYuanText(r.wechatCents),
            sweetCardYuan: centsToYuanText(r.sweetCardCents),
            createdAt: r.createdAt,
          })),
        },
        archiveRefunds: {
          count: data.archiveRefunds?.count ?? 0,
          refundYuan: centsToYuanText(data.archiveRefunds?.refundCents),
        },
      }
    },

    async get_sweet_card_and_service_queue(user, args = {}, context = null) {
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) return buildStoreResolveError(storeResolved, { label: '门店', storeNameMap })
      const store = storeResolved.value
      const includeSweetCard = args.includeSweetCard !== false
      const includeBatches = args.includeBatches === true
      const includePolicies = args.includePolicies === true
      const includeServices = args.includeServices !== false
      const privacyNotice = '已按隐私白名单剔除卡号、收件人姓名、手机号、地址、发票抬头与税号等个人/隐私信息'

      const [sweetCardRes, sweetDetailsRes, servicesRes] = await Promise.allSettled([
        includeSweetCard ? buildSweetCardOverview(user, { businessPurpose: 'COMMERCIAL', archived: 'false' }, db) : Promise.resolve(null),
        (includeBatches || includePolicies)
          ? querySweetCardDetailsSafe(user, { includeBatches, includePolicies, storeNameMap }, db)
          : Promise.resolve(null),
        includeServices ? summarizePendingStoreServices(user, { store }, db) : Promise.resolve(null),
      ])

      let sweetDetails = null
      if (includeBatches || includePolicies) {
        if (sweetDetailsRes.status === 'fulfilled' && sweetDetailsRes.value?.ok) {
          const sd = sweetDetailsRes.value
          sweetDetails = {
            ok: true,
            ...(includeBatches && Array.isArray(sd.batches)
              ? {
                  batches: sd.batches.map((b) => ({
                    name: b.name,
                    purpose: b.purpose,
                    faceValueYuan: centsToYuanText(b.faceValueCents),
                    cardCount: b.cardCount,
                    totalInitialAmountYuan: centsToYuanText(b.totalInitialAmountCents),
                    validityType: b.validityType,
                    carrierType: b.carrierType,
                    bindingMode: b.bindingMode,
                    createdAt: b.createdAt,
                  })),
                }
              : {}),
            ...(includePolicies
              ? {
                  blockedCategories: sd.blockedCategories || [],
                  eligibleStores: sd.eligibleStores || [],
                  expiring30d: {
                    count: sd.expiring30d?.count ?? 0,
                    balanceYuan: centsToYuanText(sd.expiring30d?.balanceCents),
                  },
                  ledgerSummary: Object.fromEntries(
                    Object.entries(sd.ledgerSummary || {}).map(([type, v]) => [
                      type,
                      { count: v.count, amountYuan: centsToYuanText(v.amountCents) },
                    ]),
                  ),
                }
              : {}),
          }
        } else if (sweetDetailsRes.status === 'fulfilled') {
          sweetDetails = sweetDetailsRes.value
        } else {
          sweetDetails = formatSafeToolError(sweetDetailsRes.reason)
        }
      }

      const sweetCard = !includeSweetCard
        ? { skipped: true }
        : sweetCardRes.status === 'fulfilled'
          ? {
              ok: true,
              businessPurpose: sweetCardRes.value.businessPurpose,
              count: sweetCardRes.value.count,
              issued: sweetCardRes.value.issued,
              claimed: sweetCardRes.value.claimed,
              statusCounts: sweetCardRes.value.statusCounts,
              initialAmountYuan: centsToYuanText(sweetCardRes.value.initialAmountCents),
              balanceYuan: centsToYuanText(sweetCardRes.value.balanceCents),
            }
          : formatSafeToolError(sweetCardRes.reason)

      let storeServices
      if (!includeServices) {
        storeServices = { skipped: true }
      } else if (servicesRes.status === 'fulfilled') {
        const mailingRaw = servicesRes.value.mailing
        const mailing = mailingRaw?.ok
          ? {
              ...mailingRaw,
              byStore: Object.entries(mailingRaw.byStore || {}).reduce((acc, [k, count]) => {
                const name = resolveStoreDisplayName(k, storeNameMap)
                acc[name] = (acc[name] || 0) + Number(count || 0)
                return acc
              }, {}),
            }
          : mailingRaw
        const inv = servicesRes.value.invoices
        const invoiceByStore = {}
        if (inv?.ok) {
          const merged = new Map()
          for (const [k, v] of Object.entries(inv.byStore || {})) {
            const name = resolveStoreDisplayName(k, storeNameMap)
            const prev = merged.get(name) || { count: 0, amountCents: 0n }
            let delta = 0n
            try {
              if (v?.amountCents !== null && v?.amountCents !== undefined && v?.amountCents !== '') {
                delta = BigInt(v.amountCents)
              }
            } catch {
              delta = 0n
            }
            merged.set(name, {
              count: prev.count + Number(v?.count || 0),
              amountCents: prev.amountCents + delta,
            })
          }
          for (const [name, agg] of merged.entries()) {
            invoiceByStore[name] = {
              count: agg.count,
              amountYuan: centsToYuanText(agg.amountCents),
            }
          }
        }
        storeServices = {
          ok: true,
          mailing,
          invoices: inv?.ok
            ? {
                ok: true,
                pendingCount: inv.pendingCount,
                totalAmountYuan: centsToYuanText(inv.totalAmountCents),
                oldestPendingAt: inv.oldestPendingAt,
                ...(inv.overdue48hCount !== undefined ? { overdue48hCount: inv.overdue48hCount } : {}),
                ...(inv.overdue7dCount !== undefined ? { overdue7dCount: inv.overdue7dCount } : {}),
                ...(inv.maxPendingHours !== undefined ? { maxPendingHours: inv.maxPendingHours } : {}),
                byStore: invoiceByStore,
              }
            : inv,
        }
      } else {
        storeServices = formatSafeToolError(servicesRes.reason)
      }

      const sheets = []
      if (sweetDetails?.ok && sweetDetails.batches?.length > 0) {
        sheets.push({
          name: '甜意卡商业批次',
          columns: ['批次名', '用途', '面值(元)', '张数', '总面值(元)', '有效期类型', '载体', '绑定模式', '创建日期'],
          rows: sweetDetails.batches.map((b) => [b.name, b.purpose, b.faceValueYuan, b.cardCount, b.totalInitialAmountYuan, b.validityType, b.carrierType, b.bindingMode, b.createdAt]),
        })
      }
      if (storeServices?.ok) {
        const svcRows = []
        if (storeServices.mailing?.ok) {
          for (const [s, c] of Object.entries(storeServices.mailing.byStore || {})) {
            svcRows.push(['待邮寄', s, c, ''])
          }
        }
        if (storeServices.invoices?.ok) {
          for (const [s, v] of Object.entries(storeServices.invoices.byStore || {})) {
            svcRows.push(['待开票', s, v.count, v.amountYuan])
          }
        }
        if (svcRows.length > 0) {
          sheets.push({
            name: '门店待处理服务队列',
            columns: ['类型', '门店', '待办笔数', '金额(元)'],
            rows: svcRows,
          })
        }
      }
      const exportDatasetId = registerExportDataset(context, 'services', {
        defaultTitle: '甜意卡与门店服务队列汇总',
        sheets,
      })

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        unit: '元（yuan）',
        privacyNotice,
        sweetCard,
        ...(sweetDetails ? { sweetCardDetails: sweetDetails } : {}),
        storeServices,
      }
    },

    async get_archive_assets_summary(user, args = {}, context = null) {
      const storeNameMap = await loadStoreDisplayNameMap(db)
      const summary = await buildAssetCenterSummarySafe(user, args, db)
      const { matchedFileIds: rawMatchedFileIds, ...publicSummary } = summary || {}
      const matchedFileIds = Array.isArray(rawMatchedFileIds)
        ? rawMatchedFileIds.map((id) => String(id || '')).filter(Boolean)
        : []

      let loadedCards = []
      if (canUseAiAssetCenterTool(user) && matchedFileIds.length > 0 && typeof loadArchiveCardsByIds === 'function') {
        try {
          loadedCards = await loadArchiveCardsByIds(user, matchedFileIds.slice(0, 6), db, {
            expiringWithinDays: args?.expiringWithinDays,
          })
        } catch {
          loadedCards = []
        }
      }

      const cardsById = new Map()
      const sanitizedCards = []
      for (const rawCard of Array.isArray(loadedCards) ? loadedCards : []) {
        if (!rawCard || typeof rawCard !== 'object' || !rawCard.id) continue
        const { storeKey, ...cardRest } = rawCard
        const safeCard = {
          ...cardRest,
          storeName: resolveStoreDisplayName(storeKey, storeNameMap, cardRest.storeName, { allowEmpty: true }),
        }
        cardsById.set(String(safeCard.id), safeCard)
        sanitizedCards.push(safeCard)
      }

      // 侧信道：仅向 HTTP 响应上下文写入卡片，绝不进入返回给 DeepSeek 的 JSON。
      if (context && Array.isArray(context.archiveCards) && sanitizedCards.length > 0) {
        const seenIds = new Set(context.archiveCards.map((c) => String(c?.id || '')).filter(Boolean))
        for (const card of sanitizedCards) {
          if (context.archiveCards.length >= 6) break
          const cid = String(card.id)
          if (seenIds.has(cid)) continue
          seenIds.add(cid)
          context.archiveCards.push(card)
        }
      }

      const safeItems = (publicSummary.items || []).map(({ storeKey, id: _dropId, licenseNo: _dropLic, issuingAuthority: _dropIssuer, description: _dropDesc, invoiceInfo: _dropInv, downloadPath: _dropDl, previewPath: _dropPv, dataUrl: _dropData, storageKey: _dropStorage, ...rest }, idx) => {
        const matchedId = matchedFileIds[idx] || ''
        const card = matchedId ? cardsById.get(matchedId) : null
        const categoryLabel = String(rest.categoryLabel || rest.categoryName || rest.category || '')
        const fileKind = card?.fileKind || rest.fileKind || 'other'
        const hasFile = card ? Boolean(card.hasFile) : Boolean(rest.hasFile)
        const hasLicenseNo = card ? Boolean(card.licenseNo) : Boolean(rest.hasLicenseNo)
        return {
          ...rest,
          categoryLabel,
          storeName: resolveStoreDisplayName(storeKey, storeNameMap, rest.storeName, { allowEmpty: true }),
          fileKind,
          hasFile,
          hasLicenseNo,
        }
      })

      const exportDatasetId = safeItems.length > 0
        ? registerExportDataset(context, 'archive', {
            defaultTitle: 'budu档案馆文件清单',
            sheets: [{
              name: '档案馆元数据清单',
              columns: ['文件名称', '分类', '关联门店', '状态', '到期日', '文件类型'],
              rows: safeItems.map((it) => [it.name || '', it.categoryLabel || '', it.storeName || '', it.status || '', it.expiryDate || '', it.fileKind || '']),
            }],
          })
        : ''

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        ...publicSummary,
        items: safeItems,
        reminders: (publicSummary.reminders || []).map(({ storeKey, ...rest }) => ({
          ...rest,
          storeName: resolveStoreDisplayName(storeKey, storeNameMap, rest.storeName, { allowEmpty: true }),
        })),
      }
    },

    async get_store_transfers(user, args = {}, context = null) {
      if (!user || user.status !== 'active' || user.role === 'manager' || !['developer', 'admin'].includes(user.role)) {
        return { ok: false, status: 403, error: '当前账号无权通过 AI 查询门店调拨记录' }
      }
      if (!hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER)) {
        return { ok: false, status: 403, error: '当前账号未开通库存调拨查看权限' }
      }
      if (!db?.transferRequest?.findMany) {
        return { ok: false, status: 503, error: '调拨查询服务暂不可用' }
      }

      const storeNameMap = await loadStoreDisplayNameMap(db)
      const canAll = user.role === 'developer'
        || user.permissions?.inventoryTransferAll === true
        || (hasInventoryTransferAll(user) && hasReportAllStores(user))
      const allowedStores = Array.isArray(user?.storeKeys)
        ? user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean)
        : []
      const allowedSet = new Set(allowedStores)
      const scopedAllowed = canAll ? null : allowedStores

      const storeResolved = resolveStoreFilterDetailed(args.store, storeNameMap)
      if (!storeResolved.ok) {
        return buildStoreResolveError(storeResolved, { label: '门店', allowedStores: scopedAllowed, storeNameMap })
      }
      const fromStoreResolved = resolveStoreFilterDetailed(args.fromStore, storeNameMap)
      if (!fromStoreResolved.ok) {
        return buildStoreResolveError(fromStoreResolved, { label: '调出门店', allowedStores: scopedAllowed, storeNameMap })
      }
      const toStoreResolved = resolveStoreFilterDetailed(args.toStore, storeNameMap)
      if (!toStoreResolved.ok) {
        return buildStoreResolveError(toStoreResolved, { label: '调入门店', allowedStores: scopedAllowed, storeNameMap })
      }

      const storeKeys = storeResolved.keys
      const fromStoreKeys = fromStoreResolved.keys
      const toStoreKeys = toStoreResolved.keys
      const hasAnyStoreFilter = storeKeys.length > 0 || fromStoreKeys.length > 0 || toStoreKeys.length > 0

      if (!canAll) {
        if (allowedStores.length === 0) {
          return { ok: false, status: 403, error: '当前账号未绑定可查看门店，无权查询调拨记录' }
        }
        if (storeKeys.length > 0 && storeKeys.some((k) => !allowedSet.has(k))) {
          return { ok: false, status: 403, error: '无权查看所选门店调拨记录' }
        }
        if (fromStoreKeys.length > 0 && toStoreKeys.length > 0) {
          const touchesAllowed = fromStoreKeys.some((k) => allowedSet.has(k)) || toStoreKeys.some((k) => allowedSet.has(k))
          if (!touchesAllowed) {
            return { ok: false, status: 403, error: '无权查看所选门店调拨记录' }
          }
        } else if (fromStoreKeys.length > 0 && fromStoreKeys.some((k) => !allowedSet.has(k))) {
          return { ok: false, status: 403, error: '无权查看所选调出门店记录' }
        } else if (toStoreKeys.length > 0 && toStoreKeys.some((k) => !allowedSet.has(k))) {
          return { ok: false, status: 403, error: '无权查看所选调入门店记录' }
        }
      }

      const today = getShanghaiNow().dateStr
      const defaultFrom = `${today.slice(0, 7)}-01`
      const from = cleanOptionalDate(args.from, defaultFrom)
      const to = cleanOptionalDate(args.to, today)
      if (!from || !to) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      if (from > to) return { ok: false, status: 400, error: '开始日期不能晚于结束日期' }
      const spanDays = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1
      if (spanDays > 180) return { ok: false, status: 400, error: '调拨查询时间范围不能超过 180 天' }

      const direction = ['all', 'in', 'out'].includes(args.direction) ? args.direction : 'all'
      const statusFilter = ['pending', 'shipped', 'received', 'withdrawn'].includes(args.status) ? args.status : ''
      const search = String(args.search ?? '').trim().slice(0, 50).toLowerCase()

      const matchStoreField = (keys) => (keys.length === 1 ? keys[0] : { in: keys })
      const where = {
        deletedAt: null,
        purpose: 'REAL',
        createdAt: {
          gte: new Date(`${from}T00:00:00+08:00`),
          lte: new Date(`${to}T23:59:59.999+08:00`),
        },
      }
      if (statusFilter) where.status = statusFilter
      else where.status = { not: 'draft' }

      if (fromStoreKeys.length > 0) where.fromStoreKey = matchStoreField(fromStoreKeys)
      if (toStoreKeys.length > 0) where.toStoreKey = matchStoreField(toStoreKeys)

      if (storeKeys.length > 0) {
        const matcher = matchStoreField(storeKeys)
        if (fromStoreKeys.length === 0 && toStoreKeys.length === 0) {
          if (direction === 'in') where.toStoreKey = matcher
          else if (direction === 'out') where.fromStoreKey = matcher
          else where.OR = [{ fromStoreKey: matcher }, { toStoreKey: matcher }]
        } else {
          const storeCond = direction === 'in'
            ? { toStoreKey: matcher }
            : direction === 'out'
              ? { fromStoreKey: matcher }
              : { OR: [{ fromStoreKey: matcher }, { toStoreKey: matcher }] }
          where.AND = [...(Array.isArray(where.AND) ? where.AND : []), storeCond]
        }
      } else if (!hasAnyStoreFilter && !canAll) {
        if (direction === 'in') where.toStoreKey = { in: allowedStores }
        else if (direction === 'out') where.fromStoreKey = { in: allowedStores }
        else where.OR = [{ fromStoreKey: { in: allowedStores } }, { toStoreKey: { in: allowedStores } }]
      }

      const rawRows = await db.transferRequest.findMany({
        where,
        include: {
          items: { include: { item: { select: { name: true, unit: true } } } },
          fromStore: { select: { key: true, name: true } },
          toStore: { select: { key: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      })

      const STATUS_LABELS = {
        pending: '待备货',
        shipped: '已发出',
        received: '已签收',
        withdrawn: '已撤回',
      }

      const rows = []
      const byStatus = {}
      const byStorePairMap = new Map()
      const itemTotalsMap = new Map()
      let totalItemQuantity = 0
      let shipHoursSum = 0
      let shipHoursCount = 0
      let overduePendingCount = 0
      let inTransitCount = 0
      let shortShippedCount = 0
      const nowMs = Date.now()

      for (const r of rawRows || []) {
        const fromStoreName = resolveStoreDisplayName(
          r.fromStoreKey,
          storeNameMap,
          r.fromLocationName || r.fromStore?.name || '',
        )
        const toStoreName = resolveStoreDisplayName(
          r.toStoreKey,
          storeNameMap,
          r.toLocationName || r.toStore?.name || '',
        )
        const items = (Array.isArray(r.items) ? r.items : []).map((it) => {
          const itemName = String(it?.itemNameSnapshot || it?.item?.name || '未命名货品')
          const unit = String(it?.quantityUnit && it.quantityUnit !== 'legacy' ? it.quantityUnit : (it?.item?.unit || ''))
          const quantity = Number(it?.quantity || 0)
          const shippedQuantity = it?.shippedQuantity !== null && it?.shippedQuantity !== undefined
            ? Number(it.shippedQuantity)
            : null
          return {
            itemName,
            quantity,
            shippedQuantity,
            unit,
            note: String(it?.note || '').slice(0, 80),
          }
        })
        const note = String(r?.note || '').slice(0, 120)
        if (search) {
          const haystack = [
            fromStoreName,
            toStoreName,
            note,
            ...items.map((it) => it.itemName),
          ].join(' ').toLowerCase()
          if (!haystack.includes(search)) continue
        }

        const rowQty = items.reduce((sum, it) => sum + (Number.isFinite(it.quantity) ? it.quantity : 0), 0)
        totalItemQuantity += rowQty
        const st = String(r?.status || 'unknown')
        byStatus[st] = (byStatus[st] || 0) + 1
        if (st === 'shipped') inTransitCount += 1
        if (st === 'pending' && r.createdAt && (nowMs - new Date(r.createdAt).getTime()) > 48 * 3600000) {
          overduePendingCount += 1
        }
        if (r.shippedAt && r.createdAt) {
          const diffHrs = (new Date(r.shippedAt).getTime() - new Date(r.createdAt).getTime()) / 3600000
          if (Number.isFinite(diffHrs) && diffHrs >= 0) {
            shipHoursSum += diffHrs
            shipHoursCount += 1
          }
        }
        const pairKey = `${fromStoreName} → ${toStoreName}`
        const pairPrev = byStorePairMap.get(pairKey) || { pair: pairKey, count: 0, totalQuantity: 0 }
        pairPrev.count += 1
        pairPrev.totalQuantity += rowQty
        byStorePairMap.set(pairKey, pairPrev)

        for (const it of items) {
          if (it.shippedQuantity !== null && it.shippedQuantity < it.quantity) {
            shortShippedCount += 1
          }
          const ik = `${it.itemName}__${it.unit}`
          const ip = itemTotalsMap.get(ik) || { itemName: it.itemName, unit: it.unit, quantity: 0, orders: 0 }
          ip.quantity += it.quantity
          ip.orders += 1
          itemTotalsMap.set(ik, ip)
        }

        rows.push({
          transferNo: String(r?.id || '').slice(0, 20),
          date: r?.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : '',
          fromStoreName,
          toStoreName,
          status: st,
          statusLabel: STATUS_LABELS[st] || st,
          itemCount: items.length,
          totalQuantity: rowQty,
          items,
          note,
        })
      }

      const byStorePair = [...byStorePairMap.values()].sort((a, b) => b.count - a.count || b.totalQuantity - a.totalQuantity).slice(0, 10)
      const topTransferredItems = [...itemTotalsMap.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 15)
      const avgShipHours = shipHoursCount > 0 ? round1(shipHoursSum / shipHoursCount) : null

      let exportDatasetId = ''
      if (context?.exportDatasets instanceof Map && rows.length > 0) {
        let seq = 1
        while (context.exportDatasets.has(`transfers_${seq}`)) seq += 1
        exportDatasetId = `transfers_${seq}`

        const summarySheetRows = rows.map((r) => [
          r.date,
          r.fromStoreName,
          r.toStoreName,
          r.statusLabel,
          r.itemCount,
          r.totalQuantity,
          r.note,
        ])
        const detailSheetRows = []
        for (const r of rows) {
          for (const it of r.items) {
            detailSheetRows.push([
              r.date,
              r.fromStoreName,
              r.toStoreName,
              r.statusLabel,
              it.itemName,
              it.quantity,
              it.shippedQuantity ?? '',
              it.unit,
              it.note || r.note,
            ])
          }
        }
        const sheets = [
          {
            name: '调拨汇总',
            columns: ['日期', '调出门店', '调入门店', '状态', '货品种数', '总数量', '备注'],
            rows: summarySheetRows.slice(0, 500),
          },
        ]
        if (detailSheetRows.length > 0) {
          sheets.push({
            name: '货品明细',
            columns: ['日期', '调出门店', '调入门店', '状态', '货品名称', '申请数量', '实发数量', '单位', '备注'],
            rows: detailSheetRows.slice(0, 500),
          })
        }
        if (byStorePair.length > 0 || topTransferredItems.length > 0) {
          sheets.push({
            name: '货品与流向汇总',
            columns: ['维度', '名称/流向', '单数', '数量/单位'],
            rows: [
              ...byStorePair.map((p) => ['门店流向', p.pair, p.count, p.totalQuantity]),
              ...topTransferredItems.map((it) => ['高频货品', it.itemName, it.orders, `${it.quantity}${it.unit}`]),
            ],
          })
        }
        const overviewSummaryRows = [
          ['查询范围', `${from} 至 ${to}`],
          ['调拨方向', direction === 'in' ? '调入' : direction === 'out' ? '调出' : '全部'],
          ['总调拨单数', rows.length],
          ['货品总申请数量', totalItemQuantity],
          ['平均发货耗时(小时)', avgShipHours ?? '暂无样本'],
          ['超时未发(>48h)', overduePendingCount],
          ['在途单数', inTransitCount],
          ['少发异常明细数', shortShippedCount],
          ...Object.entries(byStatus).map(([k, v]) => [`状态-${STATUS_LABELS[k] || k}`, v]),
        ]
        context.exportDatasets.set(exportDatasetId, {
          defaultTitle: `${from}至${to}门店调拨记录`,
          sheets,
          summaryRows: overviewSummaryRows,
        })
      }

      const resolveDisplayNames = (keys) => keys.map((k) => resolveStoreDisplayName(k, storeNameMap)).filter(Boolean)

      return {
        ok: true,
        ...(exportDatasetId ? { exportDatasetId } : {}),
        range: { from, to },
        direction,
        filters: {
          ...(storeKeys.length > 0 ? { store: resolveDisplayNames(storeKeys).join('、') } : {}),
          ...(fromStoreKeys.length > 0 ? { fromStore: resolveDisplayNames(fromStoreKeys).join('、') } : {}),
          ...(toStoreKeys.length > 0 ? { toStore: resolveDisplayNames(toStoreKeys).join('、') } : {}),
        },
        summary: {
          totalCount: rows.length,
          byStatus,
          totalItemQuantity,
          avgShipHours,
          overduePendingCount,
          inTransitCount,
          shortShippedCount,
          byStorePair,
          topTransferredItems,
          cappedAt100: (rawRows || []).length >= 100,
        },
        rows,
      }
    },

    async generate_export_file(user, args = {}, context = null) {
      const rawFormat = String(args.format || 'xlsx').trim().toLowerCase()
      const formats = rawFormat === 'both' ? ['xlsx', 'pdf'] : (rawFormat === 'xlsx' || rawFormat === 'pdf' ? [rawFormat] : [])
      if (formats.length === 0) {
        return { ok: false, status: 400, error: '仅支持导出 xlsx、pdf 或 both 格式' }
      }
      const existingCount = Array.isArray(context?.generatedFiles) ? context.generatedFiles.length : 0
      if (existingCount + formats.length > 3) {
        return { ok: false, status: 400, error: '单次回复最多生成 3 份导出文件' }
      }

      const datasetId = String(args.exportDatasetId || '').trim()
      let baseSpec
      if (datasetId) {
        const dataset = context?.exportDatasets instanceof Map ? context.exportDatasets.get(datasetId) : null
        if (!dataset) {
          return { ok: false, status: 400, error: `未找到数据集 ${datasetId}，请先调用对应查询工具获取真实数据` }
        }
        baseSpec = {
          title: String(args.title || dataset.defaultTitle || '柚白数据报表').trim(),
          sheets: dataset.sheets,
          summaryRows: dataset.summaryRows || [],
        }
      } else {
        baseSpec = {
          title: args.title,
          sheetName: args.sheetName,
          columns: args.columns,
          rows: args.rows,
          summaryRows: args.summaryRows,
        }
      }

      const createdFiles = []
      for (const format of formats) {
        const meta = await activeExportStore.generate(user, { ...baseSpec, format })
        if (context && Array.isArray(context.generatedFiles)) {
          context.generatedFiles.push(meta)
        }
        createdFiles.push({
          filename: meta.filename,
          format: meta.format,
          rowCount: meta.rowCount,
          sizeBytes: meta.sizeBytes,
        })
      }

      return {
        ok: true,
        message: '文件已生成，系统会自动在回答下方附带可预览与下载的文件卡片。',
        ...(createdFiles.length === 1 ? { file: createdFiles[0] } : {}),
        files: createdFiles,
      }
    },

    async get_mp_coupons(user, args = {}, context = null) {
      if (!hasMpConsoleAccess(user, 'marketing')) {
        return { ok: false, status: 403, error: '当前账号未获授权查看小程序营销/优惠券数据' }
      }
      const statusFilter = ['all', 'on', 'off'].includes(String(args.status || 'all'))
        ? String(args.status || 'all')
        : 'all'
      const sourceFilter = ['all', 'newcomer', 'campaign', 'repurchase', 'share', 'manual', 'repurchase-code'].includes(String(args.source || 'all'))
        ? String(args.source || 'all')
        : 'all'
      const includeReport = args.includeReport === true
      const rawDays = Number(args.days)
      const reportDays = Number.isInteger(rawDays) ? Math.min(Math.max(rawDays, 1), 31) : 7

      const withTimeout = async (fn, label) => {
        let timeoutId = null
        try {
          return await Promise.race([
            fn(),
            new Promise((_, reject) => {
              timeoutId = setTimeout(() => {
                const err = new Error(`查询${label}超时，请稍后重试`)
                err.status = 504
                reject(err)
              }, MP_COUPON_TIMEOUT_MS)
            }),
          ])
        } finally {
          if (timeoutId !== null) clearTimeout(timeoutId)
        }
      }

      let rawRows = []
      try {
        rawRows = await withTimeout(async () => {
          const publisher = await getOnlineCatalogPublisher()
          const rows = await publisher.listCouponTemplates()
          return Array.isArray(rows) ? rows : []
        }, '小程序优惠券')
      } catch (err) {
        const status = Number(err?.status || err?.statusCode || 503)
        if (status === 504) {
          return { ok: false, status: 504, error: '查询小程序优惠券超时（超过 8 秒），请稍后重试' }
        }
        const msg = String(err?.message || '')
        if (/TCB_|CloudBase|未配置|初始化/.test(msg)) {
          return { ok: false, status: 503, error: '小程序云开发尚未完成配置，暂无法读取优惠券模板' }
        }
        return { ok: false, status: 503, error: '暂无法读取小程序优惠券模板，请稍后重试' }
      }

      let report = null
      let reportError = null
      if (includeReport) {
        try {
          const rawReport = await withTimeout(
            () => buildOnlineCouponReport(user, { days: reportDays, minDays: 1, maxDays: 31 }),
            '优惠券效果报表',
          )
          // 从本地归档表聚合券带动成交净额（严禁 select raw 或 pickupCode；DB 不可用时安全回退 null）
          let totalDrivenCents = 0
          let hasArchiveDrivenData = false
          const drivenByKey = new Map()
          if (db?.onlineOrderArchive?.findMany) {
            try {
              const sinceDate = rawReport?.since ? new Date(rawReport.since) : new Date(Date.now() - reportDays * 86400000)
              const couponOrders = await db.onlineOrderArchive.findMany({
                where: {
                  createdAt: { gte: sinceDate },
                  OR: [
                    { discountCents: { gt: 0n } },
                    { couponTemplateId: { not: '' } },
                    { couponName: { not: '' } },
                  ],
                },
                select: {
                  status: true,
                  paidAt: true,
                  paidCents: true,
                  refundCents: true,
                  discountCents: true,
                  couponName: true,
                  couponTemplateId: true,
                },
                take: 3000,
              })
              if (Array.isArray(couponOrders) && couponOrders.length > 0) {
                hasArchiveDrivenData = true
                for (const ord of couponOrders) {
                  const st = String(ord.status || '')
                  const paidAmt = Number(ord.paidCents || 0)
                  const isPaid = Boolean(ord.paidAt) || (st !== 'PENDING_PAYMENT' && st !== 'CANCELLED' && paidAmt > 0)
                  if (!isPaid) continue
                  const refundAmt = Number(ord.refundCents || 0)
                  const net = Math.max(0, paidAmt - (st === 'REFUNDED' && refundAmt === 0 ? paidAmt : refundAmt))
                  totalDrivenCents += net
                  const tplKey = String(ord.couponTemplateId || '').trim()
                  const nameKey = String(ord.couponName || '').trim()
                  if (tplKey) drivenByKey.set(`tpl:${tplKey}`, (drivenByKey.get(`tpl:${tplKey}`) || 0) + net)
                  if (nameKey) drivenByKey.set(`name:${nameKey}`, (drivenByKey.get(`name:${nameKey}`) || 0) + net)
                }
              }
            } catch {
              hasArchiveDrivenData = false
            }
          }

          report = {
            days: rawReport?.days ?? reportDays,
            since: rawReport?.since || null,
            cohort: rawReport?.cohort ?? 0,
            truncated: Boolean(rawReport?.truncated),
            totals: {
              received: rawReport?.totals?.received ?? 0,
              used: rawReport?.totals?.used ?? 0,
              expired: rawReport?.totals?.expired ?? 0,
              locked: rawReport?.totals?.locked ?? 0,
              unused: rawReport?.totals?.unused ?? 0,
              usedYuan: centsToYuanText(rawReport?.totals?.usedCents),
              redeemRatePct: rawReport?.totals?.redeemRate != null ? `${rawReport.totals.redeemRate}%` : '0%',
              drivenRevenueYuan: hasArchiveDrivenData ? centsToYuanText(totalDrivenCents) : null,
            },
            drivenRevenueNote: hasArchiveDrivenData
              ? '带动成交净额基于本地 online_order_archive 归档订单中已付款且用券订单的实收净额汇总。'
              : '当前 user_coupons 集合未记录带动订单实收金额，且归档表暂无可用用券实收数据，仅可提供发放/核销/过期/抵扣金额统计。',
            rows: (rawReport?.rows || []).map((r) => {
              const tplId = String(r.templateId || r.id || '').trim()
              const rowDriven = tplId && drivenByKey.has(`tpl:${tplId}`)
                ? drivenByKey.get(`tpl:${tplId}`)
                : (r.name && drivenByKey.has(`name:${String(r.name).trim()}`)
                    ? drivenByKey.get(`name:${String(r.name).trim()}`)
                    : (hasArchiveDrivenData ? 0 : null))
              return {
                name: r.name,
                sourceLabel: r.sourceLabel,
                statusLabel: r.status === 'on' ? '启用中' : '已停用',
                faceYuan: centsToYuanText(r.faceCent),
                thresholdYuan: centsToYuanText(r.thresholdCent),
                received: r.received,
                used: r.used,
                expired: r.expired,
                locked: r.locked,
                unused: r.unused,
                usedYuan: centsToYuanText(r.usedCents),
                redeemRatePct: r.redeemRate != null ? `${r.redeemRate}%` : '0%',
                drivenRevenueYuan: rowDriven === null ? null : centsToYuanText(rowDriven),
              }
            }),
          }
        } catch (err) {
          const status = Number(err?.status || err?.statusCode || 503)
          if (status === 403) {
            return { ok: false, status: 403, error: '当前账号未获授权查看小程序营销/优惠券数据' }
          }
          if (status === 504) {
            reportError = '查询优惠券效果报表超时（超过 8 秒），已仅返回券模板配置'
          } else {
            const msg = String(err?.message || '')
            reportError = /TCB_|CloudBase|未配置|初始化/.test(msg)
              ? '小程序云开发尚未完成配置，暂无法读取优惠券效果报表'
              : '暂无法读取优惠券效果报表，已仅返回券模板配置'
          }
        }
      }

      const normalized = rawRows
        .map((doc) => serializeCouponTemplate(doc))
        .filter(Boolean)

      const bySource = {}
      let enabledCount = 0
      let disabledCount = 0
      for (const item of normalized) {
        if (item.status === 'on') enabledCount += 1
        else disabledCount += 1
        const label = item.sourceLabel || item.source || '其他'
        bySource[label] = (bySource[label] || 0) + 1
      }

      const filtered = normalized.filter((item) => {
        if (statusFilter !== 'all' && item.status !== statusFilter) return false
        if (sourceFilter !== 'all' && item.source !== sourceFilter) return false
        return true
      })

      const coupons = filtered.map((item) => {
        const remainingQty = item.totalQty === null ? null : Math.max(0, item.totalQty - item.issuedQty)
        return {
          name: item.name,
          source: item.source,
          sourceLabel: item.sourceLabel,
          status: item.status,
          statusLabel: item.status === 'on' ? '启用中' : '已停用',
          faceYuan: centsToYuanText(item.faceCent),
          thresholdYuan: centsToYuanText(item.thresholdCent),
          thresholdLabel: item.thresholdCent > 0 ? `满 ${centsToYuanText(item.thresholdCent)} 元可用` : '无门槛',
          validType: item.validType,
          validDays: item.validDays,
          totalQty: item.totalQty,
          totalQtyLabel: item.totalQty === null ? '不限量' : `${item.totalQty} 张`,
          issuedQty: item.issuedQty,
          remainingQty,
          perUserLimit: item.perUserLimit,
          remark: item.remark,
        }
      })

      if (includeReport && report) {
        pushChartCardsToContext(context, buildMpCouponsCharts({ report }))
      }
      return {
        ok: true,
        sourceAuthority: 'CloudBase coupon_templates（实时只读，不含领取明细与顾客隐私）',
        unit: '元（yuan）',
        privacyNotice: '仅返回优惠券模板元数据与聚合指标、权威排除规则，不含 openid、unionid、手机号或明细订单',
        filters: { status: statusFilter, source: sourceFilter, includeReport, ...(includeReport ? { days: reportDays } : {}) },
        summary: {
          total: normalized.length,
          enabled: enabledCount,
          disabled: disabledCount,
          matched: coupons.length,
          bySource,
        },
        rules: {
          excludedCategories: [...MP_COUPON_EXCLUDED_CATEGORIES],
          excludeRules: [...MP_COUPON_EXCLUDE_RULES],
          note: '排除规则由小程序云函数服务端统一校验，适用于全部券模板；已发出的券在领取时已快照面额/门槛/有效期。',
        },
        coupons,
        ...(includeReport ? { report, ...(reportError ? { reportError } : {}) } : {}),
      }
    },

    async propose_daily_inventory_count(user, args = {}, context = null) {
      if (!hasModuleAccess(user, MODULE_KEYS.INVENTORY_DAILY_COUNT)) {
        return { ok: false, status: 403, code: 'MODULE_FORBIDDEN', error: '当前账号无每日盘点权限' }
      }
      if (!actionStore) {
        return { ok: false, status: 503, error: '提案服务尚未就绪' }
      }

      const storeResolution = await resolveDailyInventoryStoreForProposal({
        user,
        rawStoreName: args.storeName,
        accessibleStoresFor: accessibleDailyInventoryStoresFor,
        listOperatingStores: listDailyInventoryOperatingStores,
        db,
      })
      if (!storeResolution.ok) return storeResolution
      const store = storeResolution.store
      const now = getShanghaiNow()
      let dateStr
      let dateObj
      try {
        const parsed = parseDailyInventoryDateStr(args.date, now.dateStr)
        dateStr = parsed.dateStr
        dateObj = parsed.dateObj
      } catch (err) {
        return { ok: false, status: 400, error: err?.message || '日期格式无效（应为 YYYY-MM-DD）' }
      }
      if (dateStr > now.dateStr) {
        return { ok: false, status: 400, code: 'FUTURE_DATE_FORBIDDEN', error: '不可对未来日期进行盘点' }
      }

      const rawItems = Array.isArray(args.items) ? args.items : []
      if (rawItems.length === 0) {
        return { ok: false, status: 400, error: '请至少提供 1 项待录入的盘点品项' }
      }

      const [enabledItems, existingSheet, prevSheet, storeConfig] = await Promise.all([
        loadEnabledDailyInventoryStoreItems(store.key, db),
        db.dailyInventorySheet.findUnique({
          where: { storeKey_date: { storeKey: store.key, date: dateObj } },
          include: { records: true },
        }),
        db.dailyInventorySheet.findFirst({
          where: { storeKey: store.key, status: 'submitted', date: { lt: dateObj } },
          orderBy: { date: 'desc' },
          include: { records: true },
        }),
        db.dailyInventoryStoreConfig.findUnique({ where: { storeKey: store.key } }),
      ])

      const perms = evaluateDailyInventorySheetPermissions(user, dateStr, existingSheet, now.dateStr)
      const isHistorical = dateStr < now.dateStr
      if (isHistorical) {
        if (!perms.canRevise) {
          return {
            ok: false,
            status: 403,
            code: 'LOCKED_PAST_DATE',
            error: perms.lockReason || '隔天盘点已自动锁定，仅管理员或开发者可修正',
          }
        }
      } else if (!perms.canSubmit && !perms.canEdit) {
        return {
          ok: false,
          status: 403,
          code: 'SUBMIT_FORBIDDEN',
          error: perms.lockReason || '当前盘点单不可修改',
        }
      }

      const resolvedItems = []
      const ambiguousItems = []
      const unmatchedItems = []
      const invalidItems = []
      const seenItemIds = new Set()

      let allTemplateItemsCache = null
      const loadAllTemplateItems = async () => {
        if (allTemplateItemsCache !== null) return allTemplateItemsCache
        if (db?.dailyInventoryItem?.findMany) {
          allTemplateItemsCache = await db.dailyInventoryItem.findMany({
            include: { category: true },
          })
        } else {
          allTemplateItemsCache = []
        }
        return allTemplateItemsCache
      }

      for (const entry of rawItems) {
        const queryName = String(entry?.itemName || '').trim()
        const categoryHint = String(entry?.categoryHint || '').trim()
        const note = String(entry?.note ?? '').trim().slice(0, 200)
        if (!queryName) continue

        let pool = enabledItems
        if (categoryHint) {
          const catToken = normalizeInventoryMatchToken(categoryHint)
          const exactCat = enabledItems.filter((it) => (
            normalizeInventoryMatchToken(it.category?.name) === catToken
            || normalizeInventoryMatchToken(it.category?.code) === catToken
          ))
          const narrowed = exactCat.length > 0
            ? exactCat
            : enabledItems.filter((it) => normalizeInventoryMatchToken(it.category?.name).includes(catToken))
          if (narrowed.length > 0) {
            pool = narrowed
          } else {
            unmatchedItems.push({ queryName, categoryHint, reason: `未找到分类「${categoryHint}」` })
            continue
          }
        }

        const qToken = normalizeInventoryMatchToken(queryName)
        const exactHits = pool.filter((it) => normalizeInventoryMatchToken(it.name) === qToken)
        let matchedItem = null

        if (exactHits.length === 1) {
          matchedItem = exactHits[0]
        } else if (exactHits.length > 1) {
          // 跨分类重名绝不猜测：必须列候选反问用户指明分类
          ambiguousItems.push({
            queryName,
            reason: '存在跨分类同名品项，请指明所属分类',
            candidates: exactHits.map((it) => ({
              categoryName: it.category?.name || '',
              categoryCode: it.category?.code || '',
              itemName: it.name,
              unit: normalizeDailyInventoryUnit(it.category?.code, it.unit),
              inputType: it.inputType,
            })),
          })
          continue
        } else {
          const fuzzyHits = pool.filter((it) => {
            const itToken = normalizeInventoryMatchToken(it.name)
            return itToken.includes(qToken) || (qToken.length >= 2 && qToken.includes(itToken))
          })
          if (fuzzyHits.length === 1) {
            matchedItem = fuzzyHits[0]
          } else if (fuzzyHits.length > 1) {
            ambiguousItems.push({
              queryName,
              reason: `匹配到 ${fuzzyHits.length} 个相近品项，请确认具体哪一项`,
              candidates: fuzzyHits.slice(0, 8).map((it) => ({
                categoryName: it.category?.name || '',
                categoryCode: it.category?.code || '',
                itemName: it.name,
                unit: normalizeDailyInventoryUnit(it.category?.code, it.unit),
                inputType: it.inputType,
              })),
            })
            continue
          } else {
            const allTemplates = await loadAllTemplateItems()
            const disabledHit = allTemplates.find((it) => (
              normalizeInventoryMatchToken(it.name) === qToken
              || normalizeInventoryMatchToken(it.name).includes(qToken)
            ))
            unmatchedItems.push({
              queryName,
              reason: disabledHit
                ? `「${disabledHit.name}」（${disabledHit.category?.name || ''}）在${store.name}未启用，不能录入`
                : `在${store.name}启用清单中未找到该品项`,
            })
            continue
          }
        }

        if (seenItemIds.has(matchedItem.id)) {
          invalidItems.push({
            queryName,
            itemName: matchedItem.name,
            categoryName: matchedItem.category?.name || '',
            reason: '同一提案内品项重复，请合并后重试',
          })
          continue
        }

        const parsedVal = matchedItem.inputType === 'level'
          ? parseInventoryLevelInput(entry.value)
          : parseInventoryIntegerInput(entry.value)

        if (!parsedVal.ok) {
          invalidItems.push({
            queryName,
            itemName: matchedItem.name,
            categoryName: matchedItem.category?.name || '',
            inputType: matchedItem.inputType,
            unit: normalizeDailyInventoryUnit(matchedItem.category?.code, matchedItem.unit),
            rawValue: entry.value,
            reason: parsedVal.error,
          })
          continue
        }

        seenItemIds.add(matchedItem.id)
        resolvedItems.push({
          item: matchedItem,
          intValue: matchedItem.inputType === 'level' ? null : parsedVal.value,
          levelValue: matchedItem.inputType === 'level' ? parsedVal.value : null,
          note,
        })
      }

      if (ambiguousItems.length > 0 || unmatchedItems.length > 0 || invalidItems.length > 0) {
        return {
          ok: false,
          needsClarification: true,
          proposalCreated: false,
          storeName: store.name,
          date: dateStr,
          resolvedCount: resolvedItems.length,
          resolvedItems: resolvedItems.map((r) => ({
            categoryName: r.item.category?.name || '',
            itemName: r.item.name,
            valueText: formatInventoryDisplayValue(r.item, r.intValue, r.levelValue),
          })),
          ambiguousItems,
          unmatchedItems,
          invalidItems,
          message: '存在需澄清、未启用或校验未通过的品项，尚未生成确认卡，请向用户说明并确认后再重新发起。',
        }
      }

      if (resolvedItems.length === 0) {
        return { ok: false, status: 400, error: '未解析出有效盘点品项' }
      }

      const existingRecMap = new Map((existingSheet?.records || []).map((r) => [r.itemId, r]))
      const prevRecMap = new Map((prevSheet?.records || []).map((r) => [r.itemId, r]))

      const totalEnabledCount = enabledItems.length
      const projectedFilledIds = new Set()
      for (const it of enabledItems) {
        const rec = existingRecMap.get(it.id)
        if (rec && (it.inputType === 'level' ? rec.levelValue !== null && rec.levelValue !== undefined : rec.intValue !== null && rec.intValue !== undefined)) {
          projectedFilledIds.add(it.id)
        }
      }
      for (const r of resolvedItems) projectedFilledIds.add(r.item.id)
      const projectedFilledCount = projectedFilledIds.size
      const unfilledCount = Math.max(0, totalEnabledCount - projectedFilledCount)

      const wasSubmitted = existingSheet?.status === 'submitted'
      const earliestTime = storeConfig?.earliestTime || STORE_EARLIEST_TIMES[store.key] || '21:45'
      const requiresEarlyConfirm = !isHistorical && dateStr === now.dateStr && now.timeStr < earliestTime

      let defaultMode = 'draft'
      let allowModeSwitch = true
      if (isHistorical) {
        defaultMode = 'revise'
        allowModeSwitch = false
      } else if (wasSubmitted) {
        defaultMode = 'submit'
        allowModeSwitch = false
      } else {
        // 已拍板决策 2：部分报数默认 draft，全量覆盖时可按 args.mode 或默认 submit
        const isPartial = unfilledCount > 0
        if (isPartial) {
          defaultMode = args.mode === 'submit' ? 'submit' : 'draft'
        } else {
          defaultMode = args.mode === 'draft' ? 'draft' : 'submit'
        }
        allowModeSwitch = true
      }

      const warnings = []
      if (isHistorical) {
        warnings.push('历史日期已锁定，确认时需填写不少于 2 字的修正原因（仅管理员/开发者可操作）。')
      } else if (wasSubmitted) {
        warnings.push(`当日盘点已由 ${existingSheet.counterName || '他人'} 提交，确认将执行当日修改并覆盖所列 ${resolvedItems.length} 项（其余未提及品项保持不变）。`)
      }
      if (unfilledCount > 0 && !isHistorical) {
        warnings.push(`本次更新 ${resolvedItems.length} 项，整单尚有 ${unfilledCount} 项未填。`)
      }
      if (requiresEarlyConfirm) {
        warnings.push(`当前时间 ${now.timeStr} 早于本店规定盘点时间 ${earliestTime}，若直接提交需勾选确认提前提交。`)
      }

      const previewItems = resolvedItems.map((r) => {
        const it = r.item
        const oldRec = existingRecMap.get(it.id) || null
        const prevRec = prevRecMap.get(it.id) || null
        const oldValue = it.inputType === 'level' ? (oldRec?.levelValue ?? null) : (oldRec?.intValue ?? null)
        const newValue = it.inputType === 'level' ? r.levelValue : r.intValue
        const prevValue = it.inputType === 'level' ? (prevRec?.levelValue ?? null) : (prevRec?.intValue ?? null)
        return {
          itemId: it.id,
          categoryName: it.category?.name || '',
          itemName: it.name,
          unit: normalizeDailyInventoryUnit(it.category?.code, it.unit),
          inputType: it.inputType,
          oldValue,
          oldText: formatInventoryDisplayValue(it, oldRec?.intValue ?? null, oldRec?.levelValue ?? null),
          newValue,
          newText: formatInventoryDisplayValue(it, r.intValue, r.levelValue),
          changed: oldValue !== newValue,
          prevText: prevRec ? formatInventoryDisplayValue(it, prevRec.intValue ?? null, prevRec.levelValue ?? null) : '',
          alertSeverity: computeInventoryAlertSeverity(it, r.intValue, r.levelValue),
          note: r.note,
        }
      })

      const payloadJson = {
        storeKey: store.key,
        dateStr,
        defaultMode,
        allowModeSwitch,
        records: resolvedItems.map((r) => ({
          itemId: r.item.id,
          intValue: r.intValue,
          levelValue: r.levelValue,
          note: r.note,
        })),
        reason: String(args.reason || '').trim().slice(0, 200),
      }

      const previewJson = {
        title: isHistorical ? '每日盘点 · 管理员修正' : (wasSubmitted ? '每日盘点 · 当日修改' : '每日盘点录入'),
        defaultMode,
        allowModeSwitch,
        willOverwriteSubmitted: wasSubmitted,
        isHistorical,
        requiresReviseReason: isHistorical,
        earliestTime,
        currentTime: now.timeStr,
        requiresEarlyConfirm,
        totalEnabledCount,
        updateCount: resolvedItems.length,
        projectedFilledCount,
        unfilledCount,
        warnings,
        items: previewItems,
      }

      const proposal = await actionStore.createProposal({
        actionType: ACTION_TYPES.DAILY_INVENTORY_COUNT,
        user,
        storeKey: store.key,
        storeName: store.name,
        businessDate: dateStr,
        baseVersion: existingSheet ? Number(existingSheet.version) || 0 : 0,
        baseSnapshotJson: {
          sheetId: existingSheet?.id || null,
          status: existingSheet?.status || 'none',
          version: existingSheet ? Number(existingSheet.version) || 0 : 0,
        },
        payloadJson,
        previewJson,
        conversationId: context?.conversationId || null,
        messageId: context?.messageId || null,
      })

      const card = serializeActionProposalForClient(proposal)
      if (context && Array.isArray(context.actionProposals) && card) {
        context.actionProposals.push(card)
      }

      return {
        ok: true,
        proposalCreated: true,
        persisted: false,
        actionId: card.id,
        storeName: store.name,
        date: dateStr,
        defaultMode,
        updateCount: resolvedItems.length,
        unfilledCount,
        willOverwriteSubmitted: wasSubmitted,
        requiresEarlyConfirm,
        hint: '仅已生成待确认提案卡，尚未写入数据库。请简洁告知用户核对下方确认卡并点击「确认录入」才会落库，严禁声称已保存或已提交。',
      }
    },

    async propose_daily_cash_count(user, args = {}, context = null) {
      if (!hasModuleAccess(user, MODULE_KEYS.INVENTORY_DAILY_COUNT)) {
        return { ok: false, status: 403, code: 'MODULE_FORBIDDEN', error: '当前账号无每日盘点权限' }
      }
      if (!actionStore) {
        return { ok: false, status: 503, error: '提案服务尚未就绪' }
      }

      const shift = args.shift === 'opening' || args.shift === 'closing' || args.shift === 'revise'
        ? args.shift
        : ''
      if (!shift) {
        return { ok: false, status: 400, error: '请明确现金盘点班次：早班开档（opening）、晚班闭店（closing）或管理员修正（revise）' }
      }

      const storeResolution = await resolveDailyInventoryStoreForProposal({
        user,
        rawStoreName: args.storeName,
        accessibleStoresFor: accessibleDailyInventoryStoresFor,
        listOperatingStores: listDailyInventoryOperatingStores,
        db,
      })
      if (!storeResolution.ok) return storeResolution
      const store = storeResolution.store
      const now = getShanghaiNow()
      let dateStr
      let dateObj
      try {
        const parsed = parseDailyInventoryDateStr(args.date, now.dateStr)
        dateStr = parsed.dateStr
        dateObj = parsed.dateObj
      } catch (err) {
        return { ok: false, status: 400, error: err?.message || '日期格式无效（应为 YYYY-MM-DD）' }
      }
      if (dateStr > now.dateStr) {
        return { ok: false, status: 400, code: 'FUTURE_DATE_FORBIDDEN', error: '不可对未来日期进行现金盘点' }
      }

      // 严格校验面额键与是否完全未报面额
      const rawBd = args.breakdown && typeof args.breakdown === 'object' && !Array.isArray(args.breakdown)
        ? args.breakdown
        : {}
      const allowedKeys = new Set(CASH_DENOMINATIONS.map((d) => String(d)))
      for (const k of Object.keys(rawBd)) {
        if (!allowedKeys.has(String(k))) {
          return {
            ok: false,
            code: 'INVALID_CASH_BREAKDOWN',
            needsClarification: true,
            error: `不支持的现金面额「${k}」，仅支持 100 / 50 / 20 / 10 / 5 / 1 元六档纸币面额`,
          }
        }
      }

      const mentionedSet = new Set()
      for (const denom of CASH_DENOMINATIONS) {
        const key = String(denom)
        const val = Object.prototype.hasOwnProperty.call(rawBd, key) ? rawBd[key] : rawBd[denom]
        if (val !== undefined && val !== null && val !== '') {
          mentionedSet.add(key)
        }
      }

      // 已拍板决策 3：完全没报面额只报总金额时，强制反问明细，严禁 AI 猜测拆分
      if (mentionedSet.size === 0) {
        return {
          ok: false,
          code: 'NEEDS_BREAKDOWN',
          needsClarification: true,
          proposalCreated: false,
          storeName: store.name,
          date: dateStr,
          shift,
          error: '现金盘点需要按 100 / 50 / 20 / 10 / 5 / 1 元六档面额张数录入，不能仅按总金额估算拆分。请告知各面额张数（只需报有的面额，未提及面额将在确认卡中补 0 供核对）。',
        }
      }

      let parsedBd
      try {
        parsedBd = normalizeCashBreakdown(rawBd)
      } catch (err) {
        return {
          ok: false,
          code: err?.code || 'INVALID_CASH_BREAKDOWN',
          needsClarification: true,
          error: err?.message || '现金面额张数格式不正确',
        }
      }

      const [existing, prevClosing] = await Promise.all([
        db.dailyCashCount.findUnique({
          where: { storeKey_date: { storeKey: store.key, date: dateObj } },
        }),
        db.dailyCashCount.findFirst({
          where: { storeKey: store.key, date: { lt: dateObj }, closingCents: { not: null } },
          orderBy: { date: 'desc' },
        }),
      ])

      const perms = evaluateDailyCashPermissions(user, dateStr, existing, now.dateStr)
      const isHistorical = dateStr < now.dateStr
      if (shift === 'revise') {
        if (!perms.canRevise && !['developer', 'admin'].includes(user?.role)) {
          return { ok: false, status: 403, code: 'ADMIN_REQUIRED', error: '仅管理员或开发者可执行现金受控修正' }
        }
      } else if (isHistorical) {
        return {
          ok: false,
          status: 403,
          code: 'LOCKED_PAST_DATE',
          error: perms.lockReason || '隔天已自动锁定，仅管理员或开发者可通过修正模式修改',
        }
      } else if (shift === 'opening' && !perms.canEditOpening) {
        return { ok: false, status: 403, code: 'EDIT_FORBIDDEN', error: perms.openingLockReason || '无权修改早班现金盘点' }
      } else if (shift === 'closing' && !perms.canEditClosing) {
        return { ok: false, status: 403, code: 'EDIT_FORBIDDEN', error: perms.closingLockReason || '无权修改晚班现金盘点' }
      }

      const targetShift = shift === 'revise'
        ? (args.targetShift === 'opening' || args.targetShift === 'closing' ? args.targetShift : '')
        : shift
      if (shift === 'revise' && !targetShift) {
        return {
          ok: false,
          code: 'NEEDS_TARGET_SHIFT',
          needsClarification: true,
          proposalCreated: false,
          storeName: store.name,
          date: dateStr,
          shift: 'revise',
          error: '管理员修正现金盘点需明确修改「早班开档（opening）」还是「晚班闭店（closing）」。请确认要修正的班次（如需同时修正早晚班，请分别告知两个班次的面额张数，系统将分两条确认卡录入）。',
        }
      }

      const effectiveShift = targetShift
      const targetShiftLabel = shift === 'opening'
        ? '早班开档'
        : (shift === 'closing'
            ? '晚班闭店'
            : (effectiveShift === 'closing' ? '管理员修正（晚班）' : '管理员修正（早班）'))
      const oldCents = effectiveShift === 'closing'
        ? (existing?.closingCents ?? null)
        : (existing?.openingCents ?? null)
      const oldBreakdown = effectiveShift === 'closing'
        ? (existing?.closingBreakdownJson ?? null)
        : (existing?.openingBreakdownJson ?? null)

      const newCents = parsedBd.cents
      let expectedDiffCents = null
      if (effectiveShift === 'opening') {
        if (existing?.closingCents !== null && existing?.closingCents !== undefined) {
          expectedDiffCents = existing.closingCents - newCents
        }
      } else if (effectiveShift === 'closing') {
        if (existing?.openingCents !== null && existing?.openingCents !== undefined) {
          expectedDiffCents = newCents - existing.openingCents
        }
      }

      const warnings = []
      const willOverwrite = oldCents !== null && oldCents !== undefined
      if (willOverwrite) {
        const ownerName = effectiveShift === 'closing' ? existing?.closingUserName : existing?.openingUserName
        warnings.push(`${targetShiftLabel}已由 ${ownerName || '他人'} 提交（原总额 ${formatYuanFromCents(oldCents)}），确认将覆盖该班次记录并保留审计留痕。`)
      }

      const autoZeroCount = CASH_DENOMINATIONS.filter((d) => !mentionedSet.has(String(d))).length
      if (autoZeroCount > 0) {
        warnings.push(`有 ${autoZeroCount} 档未提及面额已显式补 0，请在确认卡逐档核对。`)
      }

      if (args.reportedTotalYuan !== undefined && args.reportedTotalYuan !== null && Number.isFinite(Number(args.reportedTotalYuan))) {
        const reportedCents = Math.round(Number(args.reportedTotalYuan) * 100)
        if (reportedCents !== newCents) {
          warnings.push(`口报金额 ${formatYuanFromCents(reportedCents)} 与面额点钞汇总 ${formatYuanFromCents(newCents)} 不一致，系统严格以面额汇总为准。`)
        }
      }

      const requiresDiffReason = expectedDiffCents !== null && expectedDiffCents !== 0
      const requiresReviseReason = shift === 'revise'
      const cleanDiffReason = String(args.diffReason || '').trim().slice(0, 300)
      if (requiresDiffReason && cleanDiffReason.length < 2) {
        warnings.push(`晚班与早班存在差额 ${expectedDiffCents > 0 ? '+' : ''}${formatYuanFromCents(expectedDiffCents)}，确认前需填写不少于 2 字的差额原因。`)
      }

      const denominations = CASH_DENOMINATIONS.map((denom) => {
        const key = String(denom)
        const count = parsedBd.breakdown[key] || 0
        const oldCount = oldBreakdown && typeof oldBreakdown === 'object' ? (Number(oldBreakdown[key]) || 0) : null
        return {
          denom,
          count,
          oldCount,
          subtotalYuan: denom * count,
          mentioned: mentionedSet.has(key),
        }
      })

      const payloadJson = shift === 'revise'
        ? {
            storeKey: store.key,
            dateStr,
            shift: 'revise',
            targetShift: effectiveShift,
            ...(effectiveShift === 'closing'
              ? { closingBreakdown: parsedBd.breakdown }
              : { openingBreakdown: parsedBd.breakdown }),
            diffReason: cleanDiffReason || undefined,
            reason: String(args.reason || '').trim().slice(0, 200),
          }
        : {
            storeKey: store.key,
            dateStr,
            shift,
            breakdown: parsedBd.breakdown,
            diffReason: cleanDiffReason || undefined,
            reason: String(args.reason || '').trim().slice(0, 200),
          }

      const previewJson = {
        title: `现金盘点 · ${targetShiftLabel}`,
        shift,
        targetShift: effectiveShift,
        shiftLabel: targetShiftLabel,
        willOverwrite,
        oldCents,
        oldTotalText: formatYuanFromCents(oldCents),
        newCents,
        newTotalText: formatYuanFromCents(newCents),
        totalCount: parsedBd.totalCount,
        expectedDiffCents,
        expectedDiffText: expectedDiffCents === null ? '' : `${expectedDiffCents > 0 ? '+' : ''}${formatYuanFromCents(expectedDiffCents)}`,
        requiresDiffReason,
        diffReason: cleanDiffReason,
        requiresReviseReason,
        previousClosing: prevClosing
          ? {
              date: formatDailyDateOnly(prevClosing.date),
              closingCents: prevClosing.closingCents,
              closingText: formatYuanFromCents(prevClosing.closingCents),
            }
          : null,
        denominations,
        warnings,
      }

      const proposal = await actionStore.createProposal({
        actionType: ACTION_TYPES.DAILY_CASH_COUNT,
        user,
        storeKey: store.key,
        storeName: store.name,
        businessDate: dateStr,
        baseVersion: existing ? Number(existing.version) || 0 : 0,
        baseSnapshotJson: {
          cashCountId: existing?.id || null,
          version: existing ? Number(existing.version) || 0 : 0,
          openingCents: existing?.openingCents ?? null,
          closingCents: existing?.closingCents ?? null,
        },
        payloadJson,
        previewJson,
        conversationId: context?.conversationId || null,
        messageId: context?.messageId || null,
      })

      const card = serializeActionProposalForClient(proposal)
      if (context && Array.isArray(context.actionProposals) && card) {
        context.actionProposals.push(card)
      }

      return {
        ok: true,
        proposalCreated: true,
        persisted: false,
        actionId: card.id,
        storeName: store.name,
        date: dateStr,
        shift,
        targetShift: effectiveShift,
        totalYuan: formatYuanFromCents(newCents),
        autoZeroCount,
        expectedDiffText: previewJson.expectedDiffText,
        requiresDiffReason,
        hint: '仅已生成现金盘点待确认卡，尚未写入数据库。请提醒用户逐档核对（尤其标「补0」的面额）并点击下方「确认录入」才会落库，严禁声称已录入。',
      }
    },

    async propose_store_waste(user, args = {}, context = null) {
      if (!hasStoreWasteModuleAccess(user)) {
        return { ok: false, status: 403, code: 'MODULE_FORBIDDEN', error: '当前账号无门店库存/报损模块权限' }
      }
      if (!isStoreWasteManager(user)) {
        return { ok: false, status: 403, code: 'MANAGER_REQUIRED', error: '仅店长/管理员/开发者可执行门店报损' }
      }
      if (!actionStore) {
        return { ok: false, status: 503, error: '提案服务尚未就绪' }
      }

      const rawItems = Array.isArray(args.items) ? args.items : []
      if (rawItems.length === 0 || rawItems.length > 50) {
        return { ok: false, status: 400, error: '请提供 1–50 项待报损货品明细' }
      }

      const operatingStores = await listDailyInventoryOperatingStores(db)
      const accessibleStores = operatingStores.filter((s) => canStoreWasteAccessStore(user, s.key))
      if (accessibleStores.length === 0) {
        return { ok: false, status: 403, code: 'STORE_FORBIDDEN', error: '当前账号无权操作任何运营中门店的库存报损' }
      }

      const rawStoreName = String(args.storeName || '').trim()
      let store = null
      if (!rawStoreName) {
        if (accessibleStores.length === 1) {
          store = accessibleStores[0]
        } else {
          return {
            ok: false,
            proposalCreated: false,
            needsClarification: true,
            error: '请先说明要为哪家门店办理报损',
            storeCandidates: accessibleStores.map((s) => ({ key: s.key, name: s.name })),
          }
        }
      } else {
        const sToken = normalizeInventoryMatchToken(rawStoreName)
        const exactAcc = accessibleStores.filter((s) => (
          normalizeInventoryMatchToken(s.key) === sToken
          || normalizeInventoryMatchToken(s.name) === sToken
        ))
        if (exactAcc.length === 1) {
          store = exactAcc[0]
        } else {
          const fuzzyAcc = accessibleStores.filter((s) => (
            normalizeInventoryMatchToken(s.name).includes(sToken)
            || normalizeInventoryMatchToken(s.key).includes(sToken)
            || (sToken.length >= 2 && sToken.includes(normalizeInventoryMatchToken(s.name)))
          ))
          if (fuzzyAcc.length === 1) {
            store = fuzzyAcc[0]
          } else if (fuzzyAcc.length > 1) {
            return {
              ok: false,
              proposalCreated: false,
              needsClarification: true,
              error: `门店「${rawStoreName}」匹配到多家门店，请确认具体门店`,
              storeCandidates: fuzzyAcc.map((s) => ({ key: s.key, name: s.name })),
            }
          } else {
            const matchedOther = operatingStores.find((s) => (
              normalizeInventoryMatchToken(s.key) === sToken
              || normalizeInventoryMatchToken(s.name) === sToken
              || normalizeInventoryMatchToken(s.name).includes(sToken)
            ))
            if (matchedOther) {
              return { ok: false, status: 403, code: 'STORE_FORBIDDEN', error: `当前账号无权操作「${matchedOther.name}」的库存报损` }
            }
            return {
              ok: false,
              proposalCreated: false,
              needsClarification: true,
              error: `未找到门店「${rawStoreName}」，请从以下运营中门店选择`,
              storeCandidates: accessibleStores.map((s) => ({ key: s.key, name: s.name })),
            }
          }
        }
      }

      const allBalances = await db.stockBalance.findMany({
        where: { storeKey: store.key },
        include: { item: true },
      })
      const positiveBalances = allBalances.filter((b) => b?.item && Number(b.quantity) > 0)
      const zeroOrNegBalances = allBalances.filter((b) => b?.item && Number(b.quantity) <= 0)

      const defaultReason = String(args.reason || '').trim()
      const resolvedItems = []
      const ambiguousItems = []
      const unmatchedItems = []
      const invalidItems = []
      const seenItemIds = new Set()

      for (const entry of rawItems) {
        const queryName = String(entry?.itemName || '').trim()
        if (!queryName) {
          invalidItems.push({ queryName: '', reason: '货品名称不能为空' })
          continue
        }

        const quantity = Number(entry?.quantity)
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999999) {
          invalidItems.push({ queryName, reason: '报损数量必须为 1–999999 的正整数' })
          continue
        }

        const rawReason = entry?.reason !== undefined && entry?.reason !== null && String(entry.reason).trim() !== ''
          ? String(entry.reason)
          : defaultReason
        const cleanReason = rawReason.replace(/^\s*\[柚白\]\s*/g, '').trim()
        const auditReason = formatStoreWasteAuditReason(cleanReason)
        if (!auditReason) {
          invalidItems.push({ queryName, code: 'WASTE_REASON_REQUIRED', reason: '报损原因不能为空，请说明损坏/过期/试吃等具体原因' })
          continue
        }

        const qToken = normalizeInventoryMatchToken(queryName)
        const exactHits = positiveBalances.filter((b) => normalizeInventoryMatchToken(b.item.name) === qToken)
        let matched = null
        if (exactHits.length === 1) {
          matched = exactHits[0]
        } else if (exactHits.length > 1) {
          ambiguousItems.push({
            queryName,
            reason: '存在多个同名存量货品，请明确具体名称',
            candidates: exactHits.slice(0, 8).map((b) => ({
              itemId: b.item.id,
              itemName: b.item.name,
              currentQty: Number(b.quantity),
            })),
          })
          continue
        } else {
          const fuzzyHits = positiveBalances.filter((b) => {
            const itToken = normalizeInventoryMatchToken(b.item.name)
            return itToken.includes(qToken) || (qToken.length >= 2 && qToken.includes(itToken))
          })
          if (fuzzyHits.length === 1) {
            matched = fuzzyHits[0]
          } else if (fuzzyHits.length > 1) {
            ambiguousItems.push({
              queryName,
              reason: `匹配到 ${fuzzyHits.length} 个相近存量货品，请确认具体哪一项`,
              candidates: fuzzyHits.slice(0, 8).map((b) => ({
                itemId: b.item.id,
                itemName: b.item.name,
                currentQty: Number(b.quantity),
              })),
            })
            continue
          } else {
            const zeroHit = zeroOrNegBalances.find((b) => {
              const itToken = normalizeInventoryMatchToken(b.item.name)
              return itToken === qToken || itToken.includes(qToken)
            })
            unmatchedItems.push({
              queryName,
              reason: zeroHit
                ? `「${zeroHit.item.name}」在${store.name}当前库存为 ${Number(zeroHit.quantity)}，不可报损`
                : `在${store.name}当前库存 > 0 的存量货品中未找到「${queryName}」（严禁自动新建货品）`,
            })
            continue
          }
        }

        if (seenItemIds.has(matched.item.id)) {
          invalidItems.push({ queryName: matched.item.name, reason: '同一报损提案内重复出现该货品，请合并数量后重试' })
          continue
        }
        seenItemIds.add(matched.item.id)

        const currentQty = Number(matched.quantity)
        if (quantity > currentQty) {
          invalidItems.push({
            queryName: matched.item.name,
            reason: `「${matched.item.name}」当前库存仅 ${currentQty}，无法报损 ${quantity}`,
          })
          continue
        }

        resolvedItems.push({
          item: matched.item,
          currentQty,
          minQty: Number(matched.minQty || 0),
          updatedAt: matched.updatedAt || null,
          quantity,
          cleanReason: cleanReason.slice(0, 95),
          auditReason,
        })
      }

      if (ambiguousItems.length > 0 || unmatchedItems.length > 0 || invalidItems.length > 0) {
        const onlyMissingReason = ambiguousItems.length === 0
          && unmatchedItems.length === 0
          && invalidItems.length > 0
          && invalidItems.every((it) => it.code === 'WASTE_REASON_REQUIRED')
        return {
          ok: false,
          proposalCreated: false,
          needsClarification: true,
          ...(onlyMissingReason ? { code: 'WASTE_REASON_REQUIRED' } : {}),
          storeName: store.name,
          ambiguousItems,
          unmatchedItems,
          invalidItems,
          error: onlyMissingReason
            ? '请先补充报损原因（如损坏、过期、耗损等），报损必须留存原因且不可撤销。'
            : '存在需确认或无法报损的货品明细，请向用户反问澄清后再重新生成报损提案卡。',
        }
      }

      if (resolvedItems.length === 0) {
        return { ok: false, proposalCreated: false, status: 400, error: '未解析出有效报损货品明细' }
      }

      const todayStr = getShanghaiNow().dateStr
      const totalQuantity = resolvedItems.reduce((sum, r) => sum + r.quantity, 0)
      const baseVersion = resolvedItems.reduce((sum, r) => sum + r.currentQty, 0)

      const baseSnapshotJson = {
        storeKey: store.key,
        items: resolvedItems.map((r) => ({
          itemId: r.item.id,
          itemName: r.item.name,
          expectedQuantity: r.currentQty,
          expectedUpdatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
        })),
      }

      const payloadJson = {
        storeKey: store.key,
        items: resolvedItems.map((r) => ({
          itemId: r.item.id,
          itemName: r.item.name,
          quantity: r.quantity,
          reason: r.cleanReason,
          auditReason: r.auditReason,
        })),
      }

      const previewJson = {
        title: '门店报损确认',
        irreversible: true,
        itemCount: resolvedItems.length,
        totalQuantity,
        warnings: ['报损确认后将立即扣减门店库存且不可撤销，请逐项核对货品、扣减前后库存与报损原因。'],
        items: resolvedItems.map((r) => ({
          itemId: r.item.id,
          itemName: r.item.name,
          currentQty: r.currentQty,
          wasteQty: r.quantity,
          projectedQty: r.currentQty - r.quantity,
          reason: r.cleanReason,
          auditReason: r.auditReason,
          lowStockAfter: r.minQty > 0 && (r.currentQty - r.quantity) <= r.minQty,
        })),
      }

      const proposal = await actionStore.createProposal({
        actionType: ACTION_TYPES.STORE_WASTE,
        user,
        storeKey: store.key,
        storeName: store.name,
        businessDate: todayStr,
        baseVersion,
        baseSnapshotJson,
        payloadJson,
        previewJson,
        conversationId: context?.conversationId || null,
        messageId: context?.messageId || null,
      })

      const card = serializeActionProposalForClient(proposal)
      if (context && Array.isArray(context.actionProposals) && card) {
        context.actionProposals.push(card)
      }

      return {
        ok: true,
        proposalCreated: true,
        persisted: false,
        actionId: card.id,
        storeName: store.name,
        date: todayStr,
        itemCount: resolvedItems.length,
        totalQuantity,
        hint: '仅已生成门店报损待确认卡，尚未扣减库存。报损不可撤销，请提醒用户核对下方卡片的「当前库存 → 扣减后库存」与原因并点击「确认报损」才会扣库，严禁声称已报损或已扣库。',
      }
    },

    async propose_transfer_draft(user, args = {}, context = null) {
      if (!hasTransferDraftModuleAccess(user)) {
        return { ok: false, status: 403, code: 'MODULE_FORBIDDEN', error: '当前账号无门店调拨权限' }
      }
      if (!actionStore) {
        return { ok: false, status: 503, error: '提案服务尚未就绪' }
      }

      const rawItems = Array.isArray(args.items) ? args.items : []
      if (rawItems.length === 0 || rawItems.length > 50) {
        return { ok: false, status: 400, error: '请提供 1–50 项调拨货品明细' }
      }

      const operatingStores = await listDailyInventoryOperatingStores(db)
      if (!Array.isArray(operatingStores) || operatingStores.length === 0) {
        return { ok: false, status: 400, error: '当前暂无营业中门店' }
      }

      const accessibleToStores = operatingStores.filter((s) => canCreateTransferDraftForStore(user, s.key))
      if (accessibleToStores.length === 0) {
        return { ok: false, status: 403, code: 'STORE_FORBIDDEN', error: '当前账号无权为任何营业中门店创建调拨草稿' }
      }

      const matchStoreFromPool = (pool, rawName) => {
        const token = normalizeInventoryMatchToken(rawName)
        const exact = pool.filter((s) => (
          normalizeInventoryMatchToken(s.key) === token
          || normalizeInventoryMatchToken(s.name) === token
        ))
        if (exact.length === 1) return { store: exact[0], candidates: [] }
        const fuzzy = pool.filter((s) => (
          normalizeInventoryMatchToken(s.name).includes(token)
          || normalizeInventoryMatchToken(s.key).includes(token)
          || (token.length >= 2 && token.includes(normalizeInventoryMatchToken(s.name)))
        ))
        if (fuzzy.length === 1) return { store: fuzzy[0], candidates: [] }
        return { store: null, candidates: fuzzy }
      }

      const rawToStoreName = String(args.toStoreName || '').trim()
      let toStore = null
      if (!rawToStoreName) {
        if (accessibleToStores.length === 1) {
          toStore = accessibleToStores[0]
        } else {
          return {
            ok: false,
            proposalCreated: false,
            needsClarification: true,
            error: '请先说明要调入哪家门店',
            storeCandidates: accessibleToStores.map((s) => ({ key: s.key, name: s.name })),
          }
        }
      } else {
        const res = matchStoreFromPool(accessibleToStores, rawToStoreName)
        if (res.store) {
          toStore = res.store
        } else if (res.candidates.length > 1) {
          return {
            ok: false,
            proposalCreated: false,
            needsClarification: true,
            error: `调入门店「${rawToStoreName}」匹配到多家门店，请确认具体门店`,
            storeCandidates: res.candidates.map((s) => ({ key: s.key, name: s.name })),
          }
        } else {
          const matchedOther = matchStoreFromPool(operatingStores, rawToStoreName)
          if (matchedOther.store) {
            return { ok: false, status: 403, code: 'STORE_FORBIDDEN', error: `无权为「${matchedOther.store.name}」创建调拨草稿` }
          }
          return {
            ok: false,
            proposalCreated: false,
            needsClarification: true,
            error: `未找到调入门店「${rawToStoreName}」，请从以下可调入门店选择`,
            storeCandidates: accessibleToStores.map((s) => ({ key: s.key, name: s.name })),
          }
        }
      }

      const rawFromStoreName = String(args.fromStoreName || '').trim()
      if (!rawFromStoreName) {
        return {
          ok: false,
          proposalCreated: false,
          needsClarification: true,
          error: '请先说明从哪家门店调出',
          storeCandidates: operatingStores.filter((s) => s.key !== toStore.key).map((s) => ({ key: s.key, name: s.name })),
        }
      }
      const fromRes = matchStoreFromPool(operatingStores, rawFromStoreName)
      if (!fromRes.store) {
        return {
          ok: false,
          proposalCreated: false,
          needsClarification: true,
          error: fromRes.candidates.length > 1
            ? `调出门店「${rawFromStoreName}」匹配到多家门店，请确认具体门店`
            : `未找到营业中的调出门店「${rawFromStoreName}」，请确认门店名称`,
          storeCandidates: (fromRes.candidates.length > 1 ? fromRes.candidates : operatingStores.filter((s) => s.key !== toStore.key))
            .map((s) => ({ key: s.key, name: s.name })),
        }
      }
      const fromStore = fromRes.store

      if (fromStore.key === toStore.key) {
        return {
          ok: false,
          proposalCreated: false,
          status: 400,
          code: 'SAME_STORE_FORBIDDEN',
          error: '调出门店不能与调入门店相同，请确认调拨方向',
        }
      }

      const activeItems = await db.inventoryItem.findMany({
        where: { transferEnabled: true },
        include: { productCategory: true },
      })

      const resolvedItems = []
      const ambiguousItems = []
      const unmatchedItems = []
      const invalidItems = []
      const seenIds = new Set()

      for (const entry of rawItems) {
        const queryName = String(entry?.itemName || '').trim()
        if (!queryName) {
          invalidItems.push({ queryName: '', reason: '货品名称不能为空' })
          continue
        }
        const categoryFilter = entry?.category === 'product' || entry?.category === 'material'
          ? entry.category
          : ''
        const pool = categoryFilter
          ? activeItems.filter((it) => it.category === categoryFilter)
          : activeItems

        const qToken = normalizeInventoryMatchToken(queryName)
        const exactHits = pool.filter((it) => normalizeInventoryMatchToken(it.name) === qToken)
        let matched = null
        if (exactHits.length === 1) {
          matched = exactHits[0]
        } else if (exactHits.length > 1) {
          ambiguousItems.push({
            queryName,
            reason: '存在多个同名可调拨货品，请指明类别或完整名称',
            candidates: exactHits.slice(0, 8).map((it) => ({
              itemId: it.id,
              itemName: it.name,
              category: it.category,
            })),
          })
          continue
        } else {
          const fuzzyHits = pool.filter((it) => {
            const itToken = normalizeInventoryMatchToken(it.name)
            return itToken.includes(qToken) || (qToken.length >= 2 && qToken.includes(itToken))
          })
          if (fuzzyHits.length === 1) {
            matched = fuzzyHits[0]
          } else if (fuzzyHits.length > 1) {
            ambiguousItems.push({
              queryName,
              reason: `匹配到 ${fuzzyHits.length} 个相近可调拨货品，请确认具体哪一项`,
              candidates: fuzzyHits.slice(0, 8).map((it) => ({
                itemId: it.id,
                itemName: it.name,
                category: it.category,
              })),
            })
            continue
          } else {
            unmatchedItems.push({
              queryName,
              reason: `在已启用调拨的货品清单中未找到「${queryName}」（可能已停用或未开启调拨）`,
            })
            continue
          }
        }

        if (seenIds.has(matched.id)) {
          invalidItems.push({ queryName: matched.name, reason: '同一调拨草稿内重复出现该货品，请合并数量后重试' })
          continue
        }
        seenIds.add(matched.id)

        const hasBox = entry?.boxQuantity !== undefined && entry?.boxQuantity !== null
        const hasPiece = entry?.pieceQuantity !== undefined && entry?.pieceQuantity !== null
        const usesUnitQuantities = hasBox || hasPiece
        const boxQuantity = hasBox ? Number(entry.boxQuantity) : 0
        const pieceQuantity = hasPiece ? Number(entry.pieceQuantity) : 0
        const legacyQty = usesUnitQuantities ? null : Number(entry?.quantity)
        const itemNote = entry?.note === undefined || entry?.note === null ? '' : String(entry.note).trim().slice(0, 100)

        if (usesUnitQuantities) {
          if (!Number.isInteger(boxQuantity) || boxQuantity < 0 || boxQuantity > 999999) {
            invalidItems.push({ queryName: matched.name, reason: '箱数应为 0–999999 的整数' })
            continue
          }
          if (!Number.isInteger(pieceQuantity) || pieceQuantity < 0 || pieceQuantity > 999999) {
            invalidItems.push({ queryName: matched.name, reason: '散颗数应为 0–999999 的整数' })
            continue
          }
          if (boxQuantity === 0 && pieceQuantity === 0) {
            invalidItems.push({ queryName: matched.name, reason: '箱数和散颗数不能同时为 0' })
            continue
          }
        } else if (!Number.isInteger(legacyQty) || legacyQty < 1 || legacyQty > 999999) {
          invalidItems.push({ queryName: matched.name, reason: '数量应为 1–999999 的正整数' })
          continue
        }

        const rowInput = {
          itemId: matched.id,
          name: matched.name,
          category: matched.category,
          quantity: legacyQty,
          boxQuantity,
          pieceQuantity,
          usesUnitQuantities,
          note: itemNote,
        }
        try {
          const createRows = transferItemCreates(rowInput, matched)
          const estWeightGrams = createRows.reduce(
            (sum, r) => sum + Number(r.quantity || 0) * Number(r.unitWeightGramsSnapshot || 0),
            0,
          )
          const quantityLabel = usesUnitQuantities
            ? [boxQuantity > 0 ? `${boxQuantity}箱` : '', pieceQuantity > 0 ? `${pieceQuantity}颗` : ''].filter(Boolean).join(' + ')
            : `${legacyQty}件`
          resolvedItems.push({
            item: matched,
            rowInput,
            quantityLabel,
            estWeightGrams,
          })
        } catch (err) {
          const packagingUnits = [
            matched.transferBoxEnabled ? '整箱（boxQuantity）' : '',
            matched.transferPieceEnabled ? '散颗（pieceQuantity）' : '',
          ].filter(Boolean).join(' / ')
          invalidItems.push({
            queryName: matched.name,
            code: !usesUnitQuantities && (matched.transferBoxEnabled || matched.transferPieceEnabled)
              ? 'PACKAGING_UNIT_REQUIRED'
              : 'INVALID_PACKAGING',
            reason: packagingUnits && !usesUnitQuantities
              ? `${err?.message || '请按箱/颗填写调拨数量'}（该货品支持：${packagingUnits}）`
              : (err?.message || '包装规格校验未通过'),
          })
        }
      }

      if (ambiguousItems.length > 0 || unmatchedItems.length > 0 || invalidItems.length > 0) {
        return {
          ok: false,
          proposalCreated: false,
          needsClarification: true,
          fromStoreName: fromStore.name,
          toStoreName: toStore.name,
          ambiguousItems,
          unmatchedItems,
          invalidItems,
          error: '存在需确认或不符合调拨规格的货品明细，请向用户反问澄清后再重新生成调拨草稿确认卡。',
        }
      }

      const todayStr = getShanghaiNow().dateStr
      const auditNote = formatTransferDraftNote(args.note)

      const payloadJson = {
        fromStoreKey: fromStore.key,
        toStoreKey: toStore.key,
        note: auditNote,
        items: resolvedItems.map(({ rowInput }) => ({
          itemId: rowInput.itemId,
          name: rowInput.name,
          category: rowInput.category,
          note: rowInput.note,
          ...(rowInput.usesUnitQuantities
            ? { boxQuantity: rowInput.boxQuantity, pieceQuantity: rowInput.pieceQuantity }
            : { quantity: rowInput.quantity }),
        })),
      }

      const previewJson = {
        title: '调拨草稿确认',
        fromStoreKey: fromStore.key,
        fromStoreName: fromStore.name,
        toStoreKey: toStore.key,
        toStoreName: toStore.name,
        itemCount: resolvedItems.length,
        note: auditNote,
        draftOnly: true,
        warnings: ['仅保存为草稿，不会发送企微备货群提醒。确认后可前往「门店调拨 → 草稿」核对并正式提交。'],
        items: resolvedItems.map(({ item, rowInput, quantityLabel, estWeightGrams }) => ({
          itemId: item.id,
          itemName: item.name,
          category: item.category,
          categoryLabel: item.category === 'product' ? '产品' : '物料',
          quantityLabel,
          estWeightLabel: estWeightGrams > 0 ? `约${(estWeightGrams / 1000).toFixed(2)}kg` : '',
          note: rowInput.note,
        })),
      }

      const proposal = await actionStore.createProposal({
        actionType: ACTION_TYPES.TRANSFER_DRAFT,
        user,
        storeKey: toStore.key,
        storeName: `${fromStore.name} → ${toStore.name}`,
        businessDate: todayStr,
        baseVersion: 0,
        baseSnapshotJson: {
          fromStoreKey: fromStore.key,
          toStoreKey: toStore.key,
          itemIds: resolvedItems.map((r) => r.item.id),
        },
        payloadJson,
        previewJson,
        conversationId: context?.conversationId || null,
        messageId: context?.messageId || null,
      })

      const card = serializeActionProposalForClient(proposal)
      if (context && Array.isArray(context.actionProposals) && card) {
        context.actionProposals.push(card)
      }

      return {
        ok: true,
        proposalCreated: true,
        persisted: false,
        notificationSent: false,
        actionId: card.id,
        fromStoreName: fromStore.name,
        toStoreName: toStore.name,
        itemCount: resolvedItems.length,
        note: auditNote,
        hint: '仅已生成调拨草稿待确认卡，尚未写入数据库，且保存草稿后不会发送企微备货群提醒。请提醒用户核对方向、货品数量单位与备注，点击「保存调拨草稿」落草稿；后续需在门店调拨页手动点击「正式提交」才会推送备货群。',
      }
    },

    async propose_reimbursement_draft(user, args = {}, context = null) {
      if (!hasReimbursementDraftAccess(user)) {
        return {
          ok: false,
          status: 403,
          code: 'APPROVAL_FORBIDDEN',
          error: '当前账号无费用报销创建权限（公开/收银账号或未开通审批中心不可创建报销草稿）',
        }
      }
      if (!actionStore) {
        return { ok: false, status: 503, error: '提案服务尚未就绪' }
      }

      const now = new Date(nowMs())
      const todayStr = getShanghaiNow().dateStr
      const userId = String(user?.id || user?.username || '')
      await cleanupUserExpiredReimbursementAttachments({ db, userId, now, deleteAsset: deleteAssetData }).catch(() => {})

      const uploadedImages = Array.isArray(context?.uploadedImages) ? context.uploadedImages : []
      const latestUserContent = typeof context?.latestUserContent === 'string' ? context.latestUserContent : ''

      // 1) 确定性调用腾讯 OCR，合并首个有效结构化字段
      const mergedOcr = {
        companyName: '',
        taxNo: '',
        amountYuan: null,
        date: '',
        invoiceNo: '',
        invoiceCode: '',
        sellerName: '',
        itemName: '',
      }
      const ocrErrors = []
      for (const dataUrl of uploadedImages) {
        try {
          const res = await extractInvoiceFromBase64(dataUrl)
          const ex = res?.extracted || {}
          if (!mergedOcr.companyName && ex.companyName) mergedOcr.companyName = String(ex.companyName).trim()
          if (!mergedOcr.taxNo && ex.taxNo) mergedOcr.taxNo = String(ex.taxNo).trim()
          if (mergedOcr.amountYuan == null && Number.isFinite(Number(ex.amountYuan)) && Number(ex.amountYuan) > 0) {
            mergedOcr.amountYuan = Number(ex.amountYuan)
          }
          const normalizedDate = normalizeOcrDate(ex.date)
          if (!mergedOcr.date && normalizedDate) mergedOcr.date = normalizedDate
          if (!mergedOcr.invoiceNo && ex.invoiceNo) mergedOcr.invoiceNo = String(ex.invoiceNo).trim()
          if (!mergedOcr.invoiceCode && ex.invoiceCode) mergedOcr.invoiceCode = String(ex.invoiceCode).trim()
          if (!mergedOcr.sellerName && ex.sellerName) mergedOcr.sellerName = String(ex.sellerName).trim()
          if (!mergedOcr.itemName && ex.itemName) mergedOcr.itemName = String(ex.itemName).trim()
        } catch (err) {
          ocrErrors.push(String(err?.message || 'OCR 识别失败').slice(0, 120))
        }
      }

      // 2) 2A 零幻觉校验：OCR 缺金额或日期时，仅接受用户原话可佐证的明确值，严禁视觉模型猜测数字
      const argAmount = Number(args.amountYuan)
      const userMentionedArgAmount = Number.isFinite(argAmount) && argAmount > 0 && argAmount <= 9999999
        && (!latestUserContent || isAmountMentionedInText(latestUserContent, argAmount))

      const rawArgDate = normalizeOcrDate(args.occurredDate)
      const userMentionedArgDate = Boolean(rawArgDate)
        && (!latestUserContent || isDateMentionedInText(latestUserContent, rawArgDate, todayStr))

      const finalAmountYuan = userMentionedArgAmount
        ? Number(argAmount.toFixed(2))
        : (mergedOcr.amountYuan != null ? Number(mergedOcr.amountYuan.toFixed(2)) : null)

      const finalOccurredDate = userMentionedArgDate
        ? rawArgDate
        : (mergedOcr.date || '')

      const missingFields = []
      if (finalAmountYuan == null || !(finalAmountYuan > 0)) missingFields.push('金额（元）')
      if (!finalOccurredDate) missingFields.push('发生日期（YYYY-MM-DD）')
      if (missingFields.length > 0) {
        return {
          ok: false,
          proposalCreated: false,
          needsClarification: true,
          code: 'OCR_MISSING_FIELDS',
          missingFields,
          ocrExtracted: {
            companyName: mergedOcr.companyName,
            sellerName: mergedOcr.sellerName,
            invoiceNo: mergedOcr.invoiceNo,
            amountYuan: mergedOcr.amountYuan,
            occurredDate: mergedOcr.date,
          },
          ocrErrors,
          error: `未能通过腾讯 OCR 确认以下必填字段：${missingFields.join('、')}。请直接向用户反问补充明确${missingFields.join('与')}（以及报销类别），严禁凭图片自行猜测数字。`,
        }
      }

      const expenseType = EXPENSE_TYPES.includes(args.expenseType)
        ? args.expenseType
        : inferExpenseType(mergedOcr.sellerName, mergedOcr.itemName)

      // 3) 1A 法定抬头三态校验（不符/无抬头均允许存草稿，但强标红并写入 [柚白] 备注）
      const titleCheck = evaluateInvoiceTitleMatch(mergedOcr.companyName)

      // 4) 3A 近 30 天本人重复报销核查
      let duplicateWarning = null
      if (db?.approvalRequest?.findMany) {
        const thirtyDaysAgo = new Date(nowMs() - 30 * 24 * 60 * 60 * 1000)
        const recentRequests = await db.approvalRequest.findMany({
          where: {
            submitterUsername: user.username,
            templateKey: 'expense',
            status: { notIn: ['rejected', 'withdrawn'] },
            createdAt: { gte: thirtyDaysAgo },
          },
          select: {
            id: true,
            requestNo: true,
            title: true,
            status: true,
            amountCents: true,
            formData: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 200,
        })

        const targetCents = BigInt(Math.round(finalAmountYuan * 100))
        if (mergedOcr.invoiceNo) {
          const dupInvoiceHit = (recentRequests || []).find((row) => {
            const fd = row?.formData || {}
            return String(fd._invoiceNo || '').trim() === mergedOcr.invoiceNo
              || String(fd.remark || '').includes(mergedOcr.invoiceNo)
          })
          if (dupInvoiceHit) {
            return {
              ok: false,
              proposalCreated: false,
              status: 409,
              code: 'DUPLICATE_INVOICE_NO',
              duplicate: {
                type: 'invoice_no',
                invoiceNo: mergedOcr.invoiceNo,
                matchedRequestNo: dupInvoiceHit.requestNo,
                matchedStatus: dupInvoiceHit.status,
                matchedDate: String(dupInvoiceHit.formData?.occurredDate || ''),
              },
              error: `近 30 天内本人已存在相同发票号（${mergedOcr.invoiceNo}）的报销单（${dupInvoiceHit.requestNo}），已拦截防止一票两报。`,
            }
          }
        }

        const sameAmountDateHit = (recentRequests || []).find((row) => (
          BigInt(row?.amountCents ?? 0) === targetCents
          && String(row?.formData?.occurredDate || '') === finalOccurredDate
        ))
        if (sameAmountDateHit) {
          duplicateWarning = {
            type: 'same_amount_date',
            matchedRequestNo: sameAmountDateHit.requestNo,
            matchedStatus: sameAmountDateHit.status,
            matchedTitle: sameAmountDateHit.title || '',
            message: `近 30 天内存在同日期同金额报销单（${sameAmountDateHit.requestNo}），请核对是否重复报销。`,
          }
        }
      }

      const auditRemark = formatReimbursementDraftRemark({
        userRemark: args.remark,
        sellerName: mergedOcr.sellerName,
        invoiceNo: mergedOcr.invoiceNo,
        titleCheck,
        duplicateWarning,
      })

      // 5) 暂存未绑定附件（AiActionProposal.payloadJson 绝不存 base64）
      const attachmentIds = []
      try {
        for (let i = 0; i < uploadedImages.length; i += 1) {
          const dataUrl = uploadedImages[i]
          const mimeMatch = String(dataUrl).match(/^data:(image\/(?:jpeg|png|webp));base64,/i)
          const fileType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg'
          const ext = fileType === 'image/png' ? 'png' : (fileType === 'image/webp' ? 'webp' : 'jpg')
          const staged = await stageApprovalAttachment({
            db,
            user,
            name: `invoice-${todayStr}-${i + 1}.${ext}`,
            fileType,
            dataUrl,
          })
          if (staged?.id) attachmentIds.push(staged.id)
        }

        const warnings = []
        if (titleCheck.warning) warnings.push(titleCheck.warning)
        if (duplicateWarning?.message) warnings.push(duplicateWarning.message)

        const payloadJson = {
          templateKey: 'expense',
          expenseType,
          amountYuan: finalAmountYuan,
          occurredDate: finalOccurredDate,
          remark: auditRemark,
          attachmentIds,
          invoiceNo: mergedOcr.invoiceNo,
          invoiceCode: mergedOcr.invoiceCode,
          sellerName: mergedOcr.sellerName,
          companyName: mergedOcr.companyName,
          itemName: mergedOcr.itemName,
          titleCheckStatus: titleCheck.status,
        }

        const previewJson = {
          title: '费用报销草稿确认',
          expenseType,
          amountYuan: finalAmountYuan,
          amountText: `¥${finalAmountYuan.toFixed(2)}`,
          occurredDate: finalOccurredDate,
          companyName: mergedOcr.companyName,
          sellerName: mergedOcr.sellerName,
          invoiceNo: mergedOcr.invoiceNo,
          itemName: mergedOcr.itemName,
          remark: auditRemark,
          attachmentCount: attachmentIds.length,
          titleCheck,
          duplicateWarning,
          draftOnly: true,
          warnings,
        }

        const proposal = await actionStore.createProposal({
          actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
          user,
          storeKey: '',
          storeName: '费用报销',
          businessDate: finalOccurredDate,
          baseVersion: 0,
          baseSnapshotJson: { attachmentIds, invoiceNo: mergedOcr.invoiceNo },
          payloadJson,
          previewJson,
          conversationId: context?.conversationId || null,
          messageId: context?.messageId || null,
        })

        const card = serializeActionProposalForClient(proposal)
        if (context && Array.isArray(context.actionProposals) && card) {
          context.actionProposals.push(card)
        }

        return {
          ok: true,
          proposalCreated: true,
          persisted: false,
          notificationSent: false,
          actionId: card.id,
          expenseType,
          amountYuan: finalAmountYuan,
          occurredDate: finalOccurredDate,
          companyName: mergedOcr.companyName,
          sellerName: mergedOcr.sellerName,
          invoiceNo: mergedOcr.invoiceNo,
          titleCheckStatus: titleCheck.status,
          hasDuplicateWarning: Boolean(duplicateWarning),
          attachmentCount: attachmentIds.length,
          hint: '仅已生成费用报销草稿待确认卡，尚未写入数据库，且存草稿后不会自动提交审批或发通知。请提醒用户核对金额、日期、报销类型、抬头校验与重复提示，点击「存为报销草稿」后再前往审批中心手动提交。',
        }
      } catch (err) {
        if (attachmentIds.length > 0) {
          await cleanupOrphanReimbursementAttachments({ db, attachmentIds, deleteAsset: deleteAssetData }).catch(() => {})
        }
        throw err
      }
    },
  }

  return {
    definitions: AI_TOOL_DEFINITIONS,
    async execute(toolName, rawArgs, user, context = null) {
      const handler = handlers[toolName]
      if (!handler) {
        return serializeToolResult({ ok: false, status: 400, error: '未知工具' })
      }
      let args = {}
      if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        args = rawArgs
      } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
        try {
          const parsed = JSON.parse(rawArgs)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
          else return serializeToolResult({ ok: false, status: 400, error: '工具参数格式无效' })
        } catch {
          return serializeToolResult({ ok: false, status: 400, error: '工具参数 JSON 解析失败' })
        }
      }
      try {
        const result = await handler(user, args, context)
        return serializeToolResult(result)
      } catch (err) {
        return serializeToolResult(formatSafeToolError(err))
      }
    },
  }
}
