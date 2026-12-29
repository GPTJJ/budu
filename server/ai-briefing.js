// 柚白零幻觉经营晨报（Daily Briefing）确定性聚合服务
// 原则：100% 复用既有权威服务端函数，零 LLM 参与数字计算，零 AI 提问配额消耗，零重复 SQL。
// 纵深防御：严禁输出 openingUserName/closingUserName/counterName/submitterName/pickupCode/raw 或任何买家 PII。
import { reportQueryService as defaultReportQueryService } from './report-center.js'
import {
  buildDailyInventoryOverview as defaultBuildDailyInventoryOverview,
  getShanghaiNow as defaultGetShanghaiNow,
  isOverviewRole,
} from './daily-inventory.js'
import { listStockAlerts as defaultListStockAlerts } from './v2.js'
import { buildOnlineCatalogDrilldown as defaultBuildOnlineCatalogDrilldown } from './online-catalog.js'
import { listApprovalRequests as defaultListApprovalRequests } from './approvals.js'
import { loadStoreDisplayNameMap, resolveStoreDisplayName } from './ai-tools.js'
import { prisma } from './pg.js'
import {
  MODULE_KEYS,
  hasModuleAccess,
  hasMpConsoleAccess,
  hasReportAllStores,
  hasReportSalesView,
} from '../shared/accountPermissions.js'

export const BRIEFING_TTL_MS = {
  t1: 10 * 60 * 1000, // 昨日已完成营业日：10 分钟
  t0: 2 * 60 * 1000,  // 今日实时：2 分钟
}
export const MAX_BRIEFING_CACHE_ENTRIES = 100
export const MAX_BRIEFING_ANOMALIES = 4
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HOUR_48_MS = 48 * 60 * 60 * 1000
const SEVERITY_ORDER = { high: 0, medium: 1, info: 2 }

function round2(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return 0
  return Math.round(num * 100) / 100
}

function centsToYuan(cents) {
  if (cents === null || cents === undefined || cents === '') return null
  const num = Number(cents)
  if (!Number.isFinite(num)) return null
  return round2(num / 100)
}

function isValidIsoDate(str) {
  if (!ISO_DATE_RE.test(str)) return false
  const [y, m, d] = str.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return (
    dt.getUTCFullYear() === y
    && dt.getUTCMonth() === m - 1
    && dt.getUTCDate() === d
  )
}

function shiftDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  const yy = String(dt.getUTCFullYear())
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(dt.getUTCDate()).padStart(2, '0')
  return `${yy}-${mm}-${dd}`
}

function normalizeStoreKeys(user) {
  if (!Array.isArray(user?.storeKeys)) return []
  return [...new Set(user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean))].sort()
}

/**
 * 权限指纹缓存键：严格包含 userId + role + 排序后 storeKeys + 5 项权限布尔位 + mode + date，
 * 彻底杜绝跨账号、门店解绑或权限变更后串读缓存。
 */
export function buildBriefingCacheKey(user, { mode = 't1', date = '' } = {}) {
  const userId = String(user?.id || user?.username || '')
  const role = String(user?.role || '')
  const storeKeys = normalizeStoreKeys(user).join(',')
  const flags = [
    hasReportSalesView(user) ? 1 : 0,
    hasReportAllStores(user) ? 1 : 0,
    isOverviewRole(user) ? 1 : 0,
    hasMpConsoleAccess(user, 'data') ? 1 : 0,
    hasModuleAccess(user, MODULE_KEYS.APPROVAL) ? 1 : 0,
  ].join('')
  return `${userId}|${role}|${storeKeys}|${flags}|${mode}|${date}`
}

function buildSalesSection(curr, prevSummary, canAllStores) {
  const revCents = curr?.metrics?.revenue?.valueCents ?? curr?.metrics?.revenueCents ?? null
  const ordCount = curr?.metrics?.orderCount?.value ?? curr?.metrics?.orderCount ?? null
  const aovCents = curr?.metrics?.aov?.valueCents ?? curr?.metrics?.aovCents ?? null

  const dailyCov = curr?.coverage?.dailySummary || curr?.coverage || null
  const coverage = dailyCov
    ? {
        state: String(dailyCov.state || 'UNKNOWN'),
        coveredDays: Number(dailyCov.coveredDays ?? 0),
        totalDays: Number(dailyCov.totalDays ?? 0),
      }
    : null

  let compareRevenuePct = null
  const directBps = curr?.comparisons?.revenue?.changeBps
  if (directBps !== null && directBps !== undefined && Number.isFinite(Number(directBps))) {
    compareRevenuePct = round2(Number(directBps) / 100)
  } else {
    const prevRevCents = prevSummary?.metrics?.revenue?.valueCents ?? prevSummary?.metrics?.revenueCents ?? null
    if (revCents !== null && prevRevCents !== null) {
      const cNum = Number(revCents)
      const pNum = Number(prevRevCents)
      if (Number.isFinite(cNum) && Number.isFinite(pNum) && pNum > 0) {
        compareRevenuePct = round2(((cNum - pNum) / pNum) * 100)
      }
    }
  }

  const section = {
    available: true,
    revenueYuan: centsToYuan(revCents),
    orderCount: ordCount !== null && Number.isFinite(Number(ordCount)) ? Number(ordCount) : null,
    aovYuan: centsToYuan(aovCents),
    compareRevenuePct,
    coverage,
    scopeLabel: canAllStores ? '全店口径' : '本人绑定门店',
  }

  // 严格权限门控：仅全店权限且多店时才输出 topStore 与 activeStoreCount。
  if (canAllStores && Array.isArray(curr?.storeComparison) && curr.storeComparison.length >= 2) {
    const ranked = curr.storeComparison
      .map((s) => ({
        storeName: String(s?.storeName || '').trim() || '未知门店',
        revenueCents: s?.revenueCents !== null && s?.revenueCents !== undefined ? Number(s.revenueCents) : null,
      }))
      .filter((s) => s.revenueCents !== null && Number.isFinite(s.revenueCents))
      .sort((a, b) => b.revenueCents - a.revenueCents)
    const activeStores = ranked.filter((s) => s.revenueCents > 0)
    section.activeStoreCount = activeStores.length
    if (activeStores.length > 0) {
      section.topStore = {
        storeName: activeStores[0].storeName,
        revenueYuan: centsToYuan(activeStores[0].revenueCents),
      }
    }
  }

  return section
}

function buildInventoryCashSection(overview, storeNameMap) {
  const stores = Array.isArray(overview?.stores) ? overview.stores : []
  let submittedCount = 0
  let pendingCount = 0
  let outCount = 0
  let lowCount = 0
  let cashPendingStores = 0
  let cashDiffStores = 0
  let cashTotalDiffCents = 0
  const storeIssues = []

  for (const s of stores) {
    const stStatus = String(s?.status || 'none')
    if (stStatus === 'submitted') submittedCount += 1
    else pendingCount += 1

    const sOut = Number(s?.outCount || 0) || 0
    const sLow = Number(s?.lowCount || 0) || 0
    outCount += sOut
    lowCount += sLow

    const rawCash = s?.cash && typeof s.cash === 'object' ? s.cash : null
    const cashStatus = String(rawCash?.status || 'none')
    const cashDiffCents = rawCash?.diffCents !== null && rawCash?.diffCents !== undefined
      ? Number(rawCash.diffCents)
      : null
    const hasCashDiff = cashDiffCents !== null && Number.isFinite(cashDiffCents) && cashDiffCents !== 0
    const isCashPending = cashStatus !== 'completed'

    if (isCashPending) cashPendingStores += 1
    if (hasCashDiff) {
      cashDiffStores += 1
      cashTotalDiffCents += cashDiffCents
    }

    if (sOut > 0 || sLow > 0 || stStatus !== 'submitted' || hasCashDiff || isCashPending) {
      const storeName = resolveStoreDisplayName(s?.storeKey || s?.storeId, storeNameMap, s?.storeName)
      storeIssues.push({
        storeName,
        status: stStatus,
        outCount: sOut,
        lowCount: sLow,
        cashStatus,
        cashDiffYuan: hasCashDiff ? centsToYuan(cashDiffCents) : 0,
        _priority: (hasCashDiff ? 100 : 0) + (sOut > 0 ? 50 : 0) + (isCashPending ? 20 : 0) + (sLow > 0 ? 10 : 0),
      })
    }
  }

  storeIssues.sort((a, b) => b._priority - a._priority || b.outCount - a.outCount)
  const sanitizedIssues = storeIssues.slice(0, 6).map(({ _priority, ...safe }) => safe)

  return {
    available: true,
    totalStores: stores.length,
    submittedCount,
    pendingCount,
    outCount,
    lowCount,
    cashPendingStores,
    cashDiffStores,
    cashTotalDiffYuan: centsToYuan(cashTotalDiffCents) ?? 0,
    storeIssues: sanitizedIssues,
  }
}

function buildStockAlertsSection(alertsRes, storeNameMap) {
  const rows = Array.isArray(alertsRes?.rows) ? alertsRes.rows : (Array.isArray(alertsRes) ? alertsRes : [])
  const items = rows.slice(0, 5).map((r) => ({
    itemName: String(r?.name || r?.itemName || '未命名品项').slice(0, 40),
    storeName: resolveStoreDisplayName(r?.storeKey || r?.storeId, storeNameMap, r?.storeName),
    quantity: Number(r?.quantity ?? 0),
    minQty: Number(r?.minQty ?? 0),
  }))
  return {
    available: true,
    count: rows.length,
    items,
  }
}

function buildMiniprogramSection(drilldown) {
  const totals = drilldown?.totals || {}
  const coupon = drilldown?.couponOverview || {}
  const wx = drilldown?.wechatShippingSummary || {}
  const wechatShippingIssueCount = (Number(wx.pending || 0) || 0)
    + (Number(wx.unsupported || 0) || 0)
    + (Number(wx.unrecorded || 0) || 0)
  return {
    available: true,
    paidYuan: centsToYuan(totals.paidCents) ?? 0,
    paidOrders: Number(totals.paidOrders || 0) || 0,
    couponDiscountYuan: centsToYuan(coupon.discountCents ?? totals.discountCents) ?? 0,
    couponDrivenYuan: centsToYuan(coupon.drivenRevenueCents ?? totals.couponDrivenRevenueCents) ?? 0,
    cancelCount: Number(totals.cancelled || 0) || 0,
    wechatShippingIssueCount,
  }
}

function buildApprovalsSection(approvalsRes, currentNowMs) {
  const list = Array.isArray(approvalsRes)
    ? approvalsRes
    : (Array.isArray(approvalsRes?.rows) ? approvalsRes.rows : [])
  let overdue48hCount = 0
  for (const row of list) {
    if (!row?.createdAt) continue
    const createdMs = new Date(row.createdAt).getTime()
    if (Number.isFinite(createdMs) && currentNowMs - createdMs >= HOUR_48_MS) {
      overdue48hCount += 1
    }
  }
  return {
    available: true,
    pendingCount: list.length,
    overdue48hCount,
  }
}

function buildAnomalies({ targetDate, sales, inventoryCash, stockAlerts, miniprogram, approvals, canAllStores }) {
  const scopePrefix = canAllStores ? '' : '本店'
  const items = []

  if (inventoryCash?.available && inventoryCash.cashDiffStores > 0) {
    items.push({
      id: 'cash_diff',
      severity: 'high',
      domain: 'inventoryCash',
      title: `现金盘点差额（${inventoryCash.cashDiffStores} 店）`,
      detail: `合计差额 ¥${Number(inventoryCash.cashTotalDiffYuan || 0).toFixed(2)}`,
      deepDivePrompt: `请调用每日盘点工具核查 ${targetDate} 存在现金盘点差额的门店情况（不含员工姓名）。`,
    })
  }
  if (inventoryCash?.available && inventoryCash.outCount > 0) {
    items.push({
      id: 'daily_inv_out',
      severity: 'high',
      domain: 'inventoryCash',
      title: `每日盘点缺货 ${inventoryCash.outCount} 项`,
      detail: inventoryCash.lowCount > 0 ? `另有偏低 ${inventoryCash.lowCount} 项` : '请优先核查缺货品项补货安排',
      deepDivePrompt: `请调用每日盘点工具核查 ${targetDate} 的缺货与偏低品项明细。`,
    })
  }
  if (inventoryCash?.available && inventoryCash.cashPendingStores > 0) {
    items.push({
      id: 'cash_pending',
      severity: 'medium',
      domain: 'inventoryCash',
      title: `现金班次未完成（${inventoryCash.cashPendingStores} 店）`,
      detail: '早晚班点钞尚未全部收口',
      deepDivePrompt: `请调用每日盘点工具核查 ${targetDate} 尚未完成现金早晚班盘点的门店。`,
    })
  }
  if (
    sales?.available
    && sales.coverage?.state === 'COMPLETE'
    && typeof sales.compareRevenuePct === 'number'
    && sales.compareRevenuePct <= -25
  ) {
    items.push({
      id: 'sales_drop',
      severity: 'medium',
      domain: 'sales',
      title: `${scopePrefix}营收环比下滑 ${Math.abs(sales.compareRevenuePct).toFixed(1)}%`,
      detail: `较前一日大幅波动（实收 ¥${Number(sales.revenueYuan || 0).toFixed(2)}）`,
      deepDivePrompt: `请调用实时营收工具拆解 ${targetDate} ${scopePrefix}营业额下滑原因及渠道/商品变化。`,
    })
  }
  if (miniprogram?.available && miniprogram.wechatShippingIssueCount > 0) {
    items.push({
      id: 'mp_shipping_issue',
      severity: 'medium',
      domain: 'miniprogram',
      title: `小程序发货待同步/异常 ${miniprogram.wechatShippingIssueCount} 单`,
      detail: '包含待同步、不支持或未记录状态的微信发货单',
      deepDivePrompt: `请调用小程序下钻工具查看 ${targetDate} 的微信发货状态分布与待同步汇总。`,
    })
  }
  if (approvals?.available && approvals.overdue48hCount > 0) {
    items.push({
      id: 'approvals_overdue',
      severity: 'medium',
      domain: 'approvals',
      title: `待审批超 48 小时滞留 ${approvals.overdue48hCount} 笔`,
      detail: `当前共 ${approvals.pendingCount} 笔待办审批`,
      deepDivePrompt: `请调用待审批与库存预警工具汇总当前超 48 小时未处理的待审批单据。`,
    })
  }
  if (stockAlerts?.available && stockAlerts.count > 0) {
    items.push({
      id: 'stock_alerts',
      severity: 'medium',
      domain: 'stockAlerts',
      title: `台账低库存预警 ${stockAlerts.count} 项`,
      detail: stockAlerts.items[0] ? `如 ${stockAlerts.items[0].storeName}·${stockAlerts.items[0].itemName}` : '库存已触及安全阈值',
      deepDivePrompt: `请调用待审批与库存预警工具列出当前触及安全阈值的低库存台账清单。`,
    })
  }
  if (inventoryCash?.available && inventoryCash.outCount === 0 && inventoryCash.lowCount > 0) {
    items.push({
      id: 'daily_inv_low',
      severity: 'info',
      domain: 'inventoryCash',
      title: `每日盘点偏低 ${inventoryCash.lowCount} 项`,
      detail: '暂无缺货，建议留意补货节奏',
      deepDivePrompt: `请调用每日盘点工具查看 ${targetDate} 偏低库存品项。`,
    })
  }

  items.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
  return items.slice(0, MAX_BRIEFING_ANOMALIES)
}

function buildTopDeepDivePrompt({ targetDate, sales, inventoryCash, stockAlerts, miniprogram, approvals, canAllStores }) {
  const labels = []
  if (sales) labels.push(canAllStores ? '各门店营收与环比' : '本店营收与环比')
  if (inventoryCash) labels.push('每日盘点与现金班次')
  if (stockAlerts) labels.push('台账低库存预警')
  if (miniprogram) labels.push('小程序成交与微信发货')
  if (approvals) labels.push('待审批滞留')
  if (labels.length === 0) return ''
  return `请调用实时只读工具对 ${targetDate} 做一次完整的经营晨报复盘与异常诊断，重点覆盖：${labels.join('、')}，并给出简洁的今日优先处理建议。`
}

export function createAiBriefingService({
  reportQueryService = defaultReportQueryService,
  buildDailyInventoryOverview = defaultBuildDailyInventoryOverview,
  listStockAlerts = defaultListStockAlerts,
  buildOnlineCatalogDrilldown = defaultBuildOnlineCatalogDrilldown,
  listApprovalRequests = defaultListApprovalRequests,
  db = prisma,
  getShanghaiNow = defaultGetShanghaiNow,
  nowMs = () => Date.now(),
  cache = new Map(),
  maxCacheEntries = MAX_BRIEFING_CACHE_ENTRIES,
  ttlMs = BRIEFING_TTL_MS,
} = {}) {
  async function getDailyBriefing(user, { mode = 't1', date = '', refresh = false } = {}) {
    const normalizedMode = String(mode || 't1').trim().toLowerCase() || 't1'
    if (normalizedMode !== 't1' && normalizedMode !== 't0') {
      return { ok: false, status: 400, error: 'mode 参数仅支持 t1 或 t0' }
    }

    const currentNow = nowMs()
    const shanghaiToday = getShanghaiNow(new Date(currentNow)).dateStr
    const shanghaiYesterday = shiftDateStr(shanghaiToday, -1)
    const rawDate = String(date || '').trim()
    let targetDate = normalizedMode === 't0' ? shanghaiToday : shanghaiYesterday

    if (rawDate) {
      if (!isValidIsoDate(rawDate)) {
        return { ok: false, status: 400, error: '日期格式应为合法的 YYYY-MM-DD' }
      }
      if (rawDate > shanghaiToday) {
        return { ok: false, status: 400, error: '查询日期不能晚于今日' }
      }
      targetDate = rawDate
    }

    const cacheKey = buildBriefingCacheKey(user, { mode: normalizedMode, date: targetDate })
    if (!refresh && cache.has(cacheKey)) {
      const entry = cache.get(cacheKey)
      if (entry && currentNow < entry.expiresAt) {
        return { ...entry.payload, cached: true }
      }
      cache.delete(cacheKey)
    }

    const canSales = hasReportSalesView(user)
    const canAllStores = hasReportAllStores(user)
    const canInvCash = isOverviewRole(user)
    const canStockAlerts = isOverviewRole(user)
    const canMp = hasMpConsoleAccess(user, 'data')
    const canApprovals = hasModuleAccess(user, MODULE_KEYS.APPROVAL)

    const needsStoreNames = canInvCash || canStockAlerts
    const storeNameMap = needsStoreNames ? await loadStoreDisplayNameMap(db) : new Map()
    const prevDate = shiftDateStr(targetDate, -1)

    const tasks = {
      sales: canSales
        ? (async () => {
            const curr = await reportQueryService.summary(user, {
              from: targetDate,
              to: targetDate,
              compare: 'previous',
            })
            let prevSummary = null
            if (curr?.comparisons?.revenue?.changeBps === undefined || curr?.comparisons?.revenue?.changeBps === null) {
              try {
                prevSummary = await reportQueryService.summary(
                  user,
                  { from: prevDate, to: prevDate },
                  null,
                  { includeCompositions: false },
                )
              } catch {
                prevSummary = null
              }
            }
            return buildSalesSection(curr, prevSummary, canAllStores)
          })()
        : null,
      inventoryCash: canInvCash
        ? buildDailyInventoryOverview({ user, date: targetDate, includeInTransit: false, db })
            .then((ov) => buildInventoryCashSection(ov, storeNameMap))
        : null,
      stockAlerts: canStockAlerts
        ? listStockAlerts(user, {}, db)
            .then((res) => buildStockAlertsSection(res, storeNameMap))
        : null,
      miniprogram: canMp
        ? buildOnlineCatalogDrilldown(
            user,
            { startDate: targetDate, endDate: targetDate, groupBy: 'wechat_shipping' },
            db,
          ).then((res) => buildMiniprogramSection(res))
        : null,
      approvals: canApprovals
        ? listApprovalRequests(user, { scope: 'todo', status: 'pending', limit: 200 }, { db })
            .then((res) => buildApprovalsSection(res, currentNow))
        : null,
    }

    const keys = Object.keys(tasks).filter((k) => tasks[k] !== null)
    const settled = await Promise.allSettled(keys.map((k) => tasks[k]))

    const sections = {
      sales: null,
      inventoryCash: null,
      stockAlerts: null,
      miniprogram: null,
      approvals: null,
    }
    let successCount = 0
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]
      const out = settled[i]
      if (out.status === 'fulfilled') {
        sections[k] = out.value
        successCount += 1
      } else {
        sections[k] = { available: false }
      }
    }

    const hasAnySection = keys.length > 0
    const anomalies = buildAnomalies({ targetDate, ...sections, canAllStores })
    const deepDivePrompt = buildTopDeepDivePrompt({ targetDate, ...sections, canAllStores })

    const payload = {
      ok: true,
      mode: normalizedMode,
      date: targetDate,
      dateLabel: targetDate === shanghaiToday ? '今日实时' : (targetDate === shanghaiYesterday ? '昨日复盘' : targetDate),
      generatedAt: new Date(currentNow).toISOString(),
      cached: false,
      hasAnySection,
      sections,
      anomalies,
      deepDivePrompt,
    }

    // 仅在零授权版块或全部授权版块均成功时写入缓存，避免局部降级残缺晨报被缓存。
    if (!hasAnySection || successCount === keys.length) {
      const ttl = normalizedMode === 't0'
        ? (Number(ttlMs?.t0) || BRIEFING_TTL_MS.t0)
        : (Number(ttlMs?.t1) || BRIEFING_TTL_MS.t1)
      if (cache.has(cacheKey)) cache.delete(cacheKey)
      while (cache.size >= maxCacheEntries) {
        const oldestKey = cache.keys().next().value
        if (oldestKey === undefined) break
        cache.delete(oldestKey)
      }
      cache.set(cacheKey, { expiresAt: currentNow + ttl, payload })
    }

    return payload
  }

  return { getDailyBriefing }
}
