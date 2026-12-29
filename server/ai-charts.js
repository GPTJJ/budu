// 柚白原生侧信道图表卡片引擎（零 DB 迁移、零额外 SQL、100% 工具实数生成）
// 严禁由 LLM 拼装数值或配置；严禁包含 pickupCode、raw、员工姓名（现金）或任何买家 PII。
import {
  MODULE_KEYS,
  canUseAiPayrollTool,
  hasInventoryTransferAll,
  hasModuleAccess,
  hasMpConsoleAccess,
  hasReportAllStores,
  hasReportCostView,
  hasReportLaborView,
  hasReportSalesView,
  isSuperUser,
} from '../shared/accountPermissions.js'
import { isOverviewRole } from './daily-inventory.js'

export const MAX_CHART_CARDS_PER_MESSAGE = 3
export const MAX_LINE_POINTS = 31
export const MAX_BAR_ITEMS = 8
export const MAX_DONUT_ITEMS = 6

const MAX_TITLE_CHARS = 28
const MAX_LABEL_CHARS = 18

const CHANNEL_LABELS = Object.freeze({
  STORE_POS: '门店收银',
  MEITUAN: '美团外卖',
  TAOBAO_FLASH: '淘宝闪购',
  JD_INSTANT: '京东秒送',
  OTHER: '其他渠道',
  wechat: '微信支付',
  alipay: '支付宝',
  cash: '现金',
  other: '其他',
})

const SETTLEMENT_LABELS = Object.freeze({
  WECHAT: '微信支付',
  ALIPAY: '支付宝',
  CASH: '现金',
  SWEET_CARD: '甜意卡',
  MIXED: '组合支付',
  PLATFORM: '平台结算',
  CUSTOM: '其他结算',
})

const COLOR_KEYS = Object.freeze(['budu', 'budusky', 'grape', 'amber', 'slate', 'muted'])

export function toSafeNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback
  if (typeof value === 'bigint') return Number(value)
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function round1(value) {
  const n = toSafeNumber(value)
  return Math.round(n * 10) / 10
}

function round2(value) {
  const n = toSafeNumber(value)
  return Math.round(n * 100) / 100
}

function clipText(value, maxChars = MAX_LABEL_CHARS) {
  const s = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim()
  if (s.length <= maxChars) return s
  return `${s.slice(0, maxChars - 1)}…`
}

export function formatYuan(value) {
  const n = round2(value)
  const sign = n < 0 ? '-' : ''
  const abs = Math.abs(n)
  const text = Number.isInteger(abs)
    ? abs.toLocaleString('zh-CN')
    : abs.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${sign}¥${text}`
}

export function formatCount(value, suffix = '') {
  const n = Math.round(toSafeNumber(value))
  return `${n.toLocaleString('zh-CN')}${suffix}`
}

export function formatPct(value) {
  return `${round1(value).toFixed(1)}%`
}

export function formatRatio(value) {
  return `${round2(value).toFixed(2)}x`
}

function formatByUnit(value, unit, valueKind) {
  if (valueKind === 'ratio') return formatRatio(value)
  if (unit === 'yuan' || valueKind === 'currency') return formatYuan(value)
  if (unit === 'pct' || valueKind === 'percent') return formatPct(value)
  return formatCount(value)
}

function sampleLinePoints(points, maxPoints = MAX_LINE_POINTS) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points || []
  const out = []
  const lastIdx = points.length - 1
  for (let i = 0; i < maxPoints; i += 1) {
    const idx = Math.round((i / (maxPoints - 1)) * lastIdx)
    out.push(points[idx])
  }
  return out
}

function shortDateLabel(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/^\d{4}-(\d{2})-(\d{2})$/)
  if (m) return `${Number(m[1])}/${Number(m[2])}`
  return clipText(s, 10)
}

function normalizeAcl(acl) {
  const domain = String(acl?.domain || '').trim()
  const storeKeys = Array.isArray(acl?.storeKeys)
    ? [...new Set(acl.storeKeys.map((k) => String(k || '').trim()).filter(Boolean))]
    : []
  const allStores = Boolean(acl?.allStores)
  return { domain, storeKeys, allStores }
}

function makeChartCard({
  id,
  chartType,
  title,
  subtitle = '',
  unit = 'count',
  valueKind = 'quantity',
  summaryMetric = null,
  points = undefined,
  items = undefined,
  footnote = '',
  acl,
}) {
  const card = {
    id: String(id || '').trim(),
    chartType,
    title: clipText(title, MAX_TITLE_CHARS),
    ...(subtitle ? { subtitle: clipText(subtitle, 60) } : {}),
    unit,
    valueKind,
    ...(summaryMetric ? { summaryMetric } : {}),
    ...(Array.isArray(points) ? { points } : {}),
    ...(Array.isArray(items) ? { items } : {}),
    ...(footnote ? { footnote: clipText(footnote, 90) } : {}),
    acl: normalizeAcl(acl),
  }
  return card
}

function collapseDonutItems(rawItems, unit, valueKind) {
  const valid = rawItems
    .map((it) => ({
      label: clipText(it.label || '未分类', MAX_LABEL_CHARS),
      value: Math.max(0, round2(it.value)),
    }))
    .filter((it) => it.value > 0)
    .sort((a, b) => b.value - a.value)

  if (valid.length < 2) return []

  let grouped = valid
  if (valid.length > MAX_DONUT_ITEMS) {
    const head = valid.slice(0, MAX_DONUT_ITEMS - 1)
    const restSum = round2(valid.slice(MAX_DONUT_ITEMS - 1).reduce((s, x) => s + x.value, 0))
    grouped = restSum > 0 ? [...head, { label: '其他', value: restSum }] : head
  }
  const total = grouped.reduce((s, x) => s + x.value, 0)
  if (total <= 0) return []

  return grouped.map((it, idx) => ({
    label: it.label,
    value: it.value,
    pct: round1((it.value / total) * 100),
    formatted: formatByUnit(it.value, unit, valueKind),
    colorKey: COLOR_KEYS[idx % COLOR_KEYS.length],
  }))
}

function formatRangeSubtitle(range, extra = '') {
  const from = range?.from || range?.startDate || ''
  const to = range?.to || range?.endDate || ''
  const datePart = from && to ? (from === to ? from : `${from} 至 ${to}`) : (from || to || '')
  return [datePart, extra].filter(Boolean).join(' · ')
}

export function buildSalesSummaryCharts({
  range,
  rawStoreKeys = [],
  allStores = false,
  metrics = null,
  storeComparison = [],
  trend = null,
  channelComposition = [],
  settlementComposition = [],
  posDrilldown = null,
  profit = null,
} = {}) {
  const cards = []
  const salesAcl = { domain: 'sales_report', storeKeys: rawStoreKeys, allStores }

  // 优先级顺序（防 MAX_CHART_CARDS_PER_MESSAGE=3 截断显式请求专项图）：
  // 1) 经营利润（显式 includeProfit，独立强权限域 profit_report）
  // 2) POS 下钻（显式 includePosDrilldown）
  // 3) 营业额趋势（显式 includeTrend）
  // 4) 门店营收对比
  // 5) 渠道 / 结算占比环形图

  // 1. 门店经营利润对比（独立强权限域 profit_report）
  if (profit?.available && Array.isArray(profit.stores) && profit.stores.length >= 2) {
    const profitItems = profit.stores
      .map((st) => ({
        label: clipText(st.storeName || '未知门店', MAX_LABEL_CHARS),
        value: round2(st.operatingProfitYuan),
        margin: st.profitMarginPct || '',
      }))
      .sort((a, b) => b.value - a.value)
      .slice(0, MAX_BAR_ITEMS)
    const totalProfit = round2(toSafeNumber(profit.operatingProfitYuan))
    cards.push(makeChartCard({
      id: 'chart_sales_profit',
      chartType: 'bar',
      title: '门店经营利润',
      subtitle: formatRangeSubtitle(range, '含成本与人工'),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '合计利润', value: totalProfit, formatted: formatYuan(totalProfit) },
      items: profitItems.map((it) => ({
        label: it.label,
        value: it.value,
        formatted: formatYuan(it.value),
        subLabel: it.margin ? `利润率 ${it.margin}` : '',
      })),
      acl: { domain: 'profit_report', storeKeys: rawStoreKeys, allStores },
    }))
  }

  // 2. POS 下钻：减免三桶 + 折扣赠品 或 时段分布
  if (posDrilldown?.ok) {
    const discountBuckets = [
      { label: '满100减6', value: round2(posDrilldown.full100Minus6Yuan), orders: toSafeNumber(posDrilldown.full100Minus6OrderCount), colorKey: 'budu' },
      { label: '自定义减免', value: round2(posDrilldown.customReductionYuan), orders: toSafeNumber(posDrilldown.customReductionOrderCount), colorKey: 'budusky' },
      { label: '历史未分类', value: round2(posDrilldown.legacyUnclassifiedReductionYuan), orders: toSafeNumber(posDrilldown.legacyUnclassifiedReductionOrderCount), colorKey: 'slate' },
      { label: '百分比折扣', value: round2(posDrilldown.percentDiscountYuan), orders: toSafeNumber(posDrilldown.percentDiscountOrderCount), colorKey: 'grape' },
      { label: '赠品减免', value: round2(posDrilldown.giftDiscountYuan), orders: toSafeNumber(posDrilldown.giftOrderCount), colorKey: 'amber' },
    ].filter((b) => b.value > 0)

    if (discountBuckets.length >= 2) {
      const totalDisc = round2(discountBuckets.reduce((s, b) => s + b.value, 0))
      cards.push(makeChartCard({
        id: 'chart_pos_discounts',
        chartType: 'stacked_bar',
        title: 'POS 优惠与减免拆解',
        subtitle: formatRangeSubtitle(range),
        unit: 'yuan',
        valueKind: 'currency',
        summaryMetric: { label: '优惠合计', value: totalDisc, formatted: formatYuan(totalDisc) },
        items: [{
          label: '减免构成',
          value: totalDisc,
          formatted: formatYuan(totalDisc),
          segments: discountBuckets.map((b) => ({
            key: b.label,
            label: b.label,
            value: b.value,
            colorKey: b.colorKey,
          })),
        }],
        footnote: posDrilldown.legacyUnclassifiedReductionOrderCount > 0
          ? '「历史未分类」为 Sprint 1 启用 reduction_code 之前的存量定额减免单。'
          : '',
        acl: salesAcl,
      }))
    } else if (Array.isArray(posDrilldown.hourlySeries)) {
      const activeHours = posDrilldown.hourlySeries
        .map((h) => ({
          label: `${String(h.hour).padStart(2, '0')}时`,
          value: round2(h.revenueYuan),
          orders: Math.round(toSafeNumber(h.orders)),
        }))
        .filter((h) => h.value > 0)
      if (activeHours.length >= 2) {
        const totalHr = round2(activeHours.reduce((s, h) => s + h.value, 0))
        cards.push(makeChartCard({
          id: 'chart_pos_hourly',
          chartType: 'line',
          title: 'POS 时段营收分布',
          subtitle: formatRangeSubtitle(range, '北京时间'),
          unit: 'yuan',
          valueKind: 'currency',
          summaryMetric: { label: '合计营收', value: totalHr, formatted: formatYuan(totalHr) },
          points: sampleLinePoints(activeHours.map((h) => ({
            label: h.label,
            value: h.value,
            formatted: formatYuan(h.value),
            secondaryValue: h.orders,
          })), MAX_LINE_POINTS),
          acl: salesAcl,
        }))
      }
    }
  }

  // 3. 营收趋势折线图
  const trendPoints = Array.isArray(trend?.points) ? trend.points : []
  if (trendPoints.length >= 2) {
    const mapped = trendPoints.map((pt) => {
      const val = round2(pt.revenueYuan)
      return {
        label: shortDateLabel(pt.from || pt.key),
        value: val,
        formatted: formatYuan(val),
        secondaryValue: Math.round(toSafeNumber(pt.orderCount)),
      }
    })
    const totalRev = mapped.reduce((s, p) => s + p.value, 0)
    cards.push(makeChartCard({
      id: 'chart_sales_trend',
      chartType: 'line',
      title: '营业额趋势',
      subtitle: formatRangeSubtitle(range, trendPoints.length > MAX_LINE_POINTS ? `采样 ${MAX_LINE_POINTS} 点` : ''),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '区间营收', value: round2(totalRev), formatted: formatYuan(totalRev) },
      points: sampleLinePoints(mapped, MAX_LINE_POINTS),
      acl: salesAcl,
    }))
  }

  // 4. 门店营收对比
  const stores = (Array.isArray(storeComparison) ? storeComparison : [])
    .map((r) => ({
      label: clipText(r.storeName || '未知门店', MAX_LABEL_CHARS),
      value: round2(r.revenueYuan),
      orders: Math.round(toSafeNumber(r.orderCount)),
    }))
    .filter((r) => r.value > 0 || r.orders > 0)
    .sort((a, b) => b.value - a.value)

  if (stores.length >= 2) {
    const top = stores.slice(0, MAX_BAR_ITEMS)
    const totalRev = toSafeNumber(metrics?.revenueYuan, stores.reduce((s, x) => s + x.value, 0))
    cards.push(makeChartCard({
      id: 'chart_sales_stores',
      chartType: 'bar',
      title: '门店营收对比',
      subtitle: formatRangeSubtitle(range, '含已确认外部单，不含纯甜意卡'),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '合计营收', value: round2(totalRev), formatted: formatYuan(totalRev) },
      items: top.map((r) => ({
        label: r.label,
        value: r.value,
        formatted: formatYuan(r.value),
        subLabel: `${r.orders} 单`,
      })),
      acl: salesAcl,
    }))
  }

  // 5. 渠道/结算构成环形图
  const channelItems = collapseDonutItems(
    (Array.isArray(channelComposition) ? channelComposition : []).map((row) => ({
      label: CHANNEL_LABELS[row.key] || row.key || '其他',
      value: toSafeNumber(row.revenueYuan),
    })),
    'yuan',
    'currency',
  )
  const settlementItems = collapseDonutItems(
    (Array.isArray(settlementComposition) ? settlementComposition : []).map((row) => ({
      label: SETTLEMENT_LABELS[row.key] || row.key || '其他',
      value: toSafeNumber(row.revenueYuan),
    })),
    'yuan',
    'currency',
  )
  if (channelItems.length >= 2 || settlementItems.length >= 2) {
    const useChannel = channelItems.length >= 2
    const chosen = useChannel ? channelItems : settlementItems
    const totalVal = round2(chosen.reduce((s, x) => s + x.value, 0))
    cards.push(makeChartCard({
      id: 'chart_sales_composition',
      chartType: 'donut',
      title: useChannel ? '渠道营收占比' : '结算方式占比',
      subtitle: formatRangeSubtitle(range),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '合计', value: totalVal, formatted: formatYuan(totalVal) },
      items: chosen,
      acl: salesAcl,
    }))
  }

  return cards
}

export function buildTopProductsCharts({
  range,
  rawStoreKeys = [],
  allStores = false,
  sort = 'productRevenue',
  rows = [],
} = {}) {
  if (!Array.isArray(rows) || rows.length < 2) return []
  const byQty = sort === 'salesQuantity'
  const unit = byQty ? 'count' : 'yuan'
  const valueKind = byQty ? 'quantity' : 'currency'
  const sliced = rows.slice(0, MAX_BAR_ITEMS)
  const items = sliced.map((r) => {
    const val = byQty
      ? Math.round(toSafeNumber(r.salesQuantity))
      : round2(sort === 'salesCents' ? r.salesYuan : r.productRevenueYuan)
    return {
      label: clipText(r.productName || '未命名商品', MAX_LABEL_CHARS),
      value: val,
      formatted: byQty ? formatCount(val, ' 件') : formatYuan(val),
      subLabel: byQty
        ? (r.productRevenueYuan ? formatYuan(r.productRevenueYuan) : '')
        : (r.productRevenueSharePct || `${formatCount(r.salesQuantity, ' 件')}`),
    }
  })
  const totalVal = round2(items.reduce((s, x) => s + x.value, 0))
  return [makeChartCard({
    id: 'chart_top_products',
    chartType: 'bar',
    title: rows.length > MAX_BAR_ITEMS ? '热销单品 TOP 8' : `热销单品 TOP ${rows.length}`,
    subtitle: formatRangeSubtitle(range, byQty ? '按销量排序' : '按净销售额排序'),
    unit,
    valueKind,
    summaryMetric: {
      label: byQty ? '榜单销量' : '榜单净销',
      value: totalVal,
      formatted: byQty ? formatCount(totalVal, ' 件') : formatYuan(totalVal),
    },
    items,
    acl: { domain: 'sales_report', storeKeys: rawStoreKeys, allStores },
  })]
}

export function buildMiniprogramCharts({
  range = null,
  section = '',
  groupBy = '',
  dailySeries = null,
  recentDailySeries = null,
  couponBreakdown = null,
  cancelReasonBreakdown = null,
  deliveryBreakdown = null,
  statusBreakdown = null,
  storeBreakdown = null,
  giftBreakdown = null,
  topProducts = null,
} = {}) {
  const cards = []
  const mpAcl = { domain: 'mp_data', storeKeys: [], allStores: false }

  const series = Array.isArray(dailySeries) && dailySeries.length >= 2
    ? dailySeries
    : (Array.isArray(recentDailySeries) && recentDailySeries.length >= 2 ? recentDailySeries : [])
  if (series.length >= 2) {
    const mapped = series.map((d) => {
      const val = round2(d.paidYuan)
      return {
        label: shortDateLabel(d.date),
        value: val,
        formatted: formatYuan(val),
        secondaryValue: Math.round(toSafeNumber(d.orders)),
      }
    })
    const totalPaid = round2(mapped.reduce((s, p) => s + p.value, 0))
    cards.push(makeChartCard({
      id: 'chart_mp_daily',
      chartType: 'line',
      title: '小程序成交趋势',
      subtitle: formatRangeSubtitle(range, section === 'analytics' ? '近周期实收净额' : ''),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '区间实收', value: totalPaid, formatted: formatYuan(totalPaid) },
      points: sampleLinePoints(mapped, MAX_LINE_POINTS),
      footnote: '数据来自本地只读订单归档镜像',
      acl: mpAcl,
    }))
  }

  // 分组维度优先根据本轮显式 groupBy 选择
  if (Array.isArray(couponBreakdown) && couponBreakdown.length >= 2) {
    const items = couponBreakdown.slice(0, MAX_BAR_ITEMS).map((c) => {
      const driven = round2(c.drivenRevenueYuan)
      const disc = round2(c.discountYuan)
      const val = driven > 0 ? driven : disc
      return {
        label: clipText(c.couponName || '未命名券', MAX_LABEL_CHARS),
        value: val,
        formatted: formatYuan(val),
        subLabel: `${toSafeNumber(c.paidOrders || c.orders)} 单 · 抵 ${formatYuan(disc)}`,
      }
    })
    const sumVal = round2(items.reduce((s, x) => s + x.value, 0))
    cards.push(makeChartCard({
      id: 'chart_mp_coupons_drill',
      chartType: 'bar',
      title: '小程序用券带动成交',
      subtitle: formatRangeSubtitle(range),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '带动净额', value: sumVal, formatted: formatYuan(sumVal) },
      items,
      acl: mpAcl,
    }))
  } else if (Array.isArray(cancelReasonBreakdown) && cancelReasonBreakdown.length >= 2) {
    const items = cancelReasonBreakdown.slice(0, MAX_BAR_ITEMS).map((r) => {
      const cnt = Math.round(toSafeNumber(r.orders))
      return { label: clipText(r.reason || '未记录原因', MAX_LABEL_CHARS), value: cnt, formatted: formatCount(cnt, ' 单') }
    })
    const total = items.reduce((s, x) => s + x.value, 0)
    cards.push(makeChartCard({
      id: 'chart_mp_cancel_reasons',
      chartType: 'bar',
      title: '小程序取消原因分布',
      subtitle: formatRangeSubtitle(range),
      unit: 'count',
      valueKind: 'quantity',
      summaryMetric: { label: '取消合计', value: total, formatted: formatCount(total, ' 单') },
      items,
      acl: mpAcl,
    }))
  } else if (Array.isArray(deliveryBreakdown) && deliveryBreakdown.length >= 2) {
    const items = collapseDonutItems(deliveryBreakdown.map((d) => ({
      label: d.deliveryLabel || d.deliveryType || '未知',
      value: toSafeNumber(d.paidOrders || d.orders),
    })), 'count', 'quantity')
    if (items.length >= 2) {
      const total = items.reduce((s, x) => s + x.value, 0)
      cards.push(makeChartCard({
        id: 'chart_mp_delivery',
        chartType: 'donut',
        title: '小程序配送方式占比',
        subtitle: formatRangeSubtitle(range),
        unit: 'count',
        valueKind: 'quantity',
        summaryMetric: { label: '订单数', value: total, formatted: formatCount(total, ' 单') },
        items,
        acl: mpAcl,
      }))
    }
  } else if (Array.isArray(statusBreakdown) && statusBreakdown.length >= 2) {
    const items = collapseDonutItems(statusBreakdown.map((s) => ({
      label: s.statusLabel || s.status || '其他',
      value: toSafeNumber(s.orders),
    })), 'count', 'quantity')
    if (items.length >= 2) {
      const total = items.reduce((s, x) => s + x.value, 0)
      cards.push(makeChartCard({
        id: 'chart_mp_status',
        chartType: 'donut',
        title: '小程序订单状态分布',
        subtitle: formatRangeSubtitle(range),
        unit: 'count',
        valueKind: 'quantity',
        summaryMetric: { label: '总单数', value: total, formatted: formatCount(total, ' 单') },
        items,
        acl: mpAcl,
      }))
    }
  } else if (Array.isArray(storeBreakdown) && storeBreakdown.length >= 2) {
    const items = storeBreakdown.slice(0, MAX_BAR_ITEMS).map((s) => {
      const val = round2(s.paidYuan)
      return {
        label: clipText(s.storeName || '未知门店', MAX_LABEL_CHARS),
        value: val,
        formatted: formatYuan(val),
        subLabel: `${toSafeNumber(s.paidOrders || s.orders)} 单`,
      }
    })
    const sumVal = round2(items.reduce((s, x) => s + x.value, 0))
    cards.push(makeChartCard({
      id: 'chart_mp_stores',
      chartType: 'bar',
      title: '小程序自提门店分布',
      subtitle: formatRangeSubtitle(range),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '实收合计', value: sumVal, formatted: formatYuan(sumVal) },
      items,
      footnote: '仅展示脱敏汇总，不含自提码原码',
      acl: mpAcl,
    }))
  } else if (Array.isArray(giftBreakdown) && giftBreakdown.length >= 2) {
    const items = giftBreakdown.slice(0, MAX_BAR_ITEMS).map((g) => {
      const cnt = Math.round(toSafeNumber(g.qty))
      return {
        label: clipText(g.name || '未命名赠品', MAX_LABEL_CHARS),
        value: cnt,
        formatted: formatCount(cnt, ' 件'),
        subLabel: `${toSafeNumber(g.orders)} 单`,
      }
    })
    const total = items.reduce((s, x) => s + x.value, 0)
    cards.push(makeChartCard({
      id: 'chart_mp_gifts',
      chartType: 'bar',
      title: '小程序买赠赠品汇总',
      subtitle: formatRangeSubtitle(range),
      unit: 'count',
      valueKind: 'quantity',
      summaryMetric: { label: '赠出件数', value: total, formatted: formatCount(total, ' 件') },
      items,
      acl: mpAcl,
    }))
  } else if (Array.isArray(topProducts) && topProducts.length >= 2 && (groupBy === 'product' || section === 'analytics')) {
    const items = topProducts.slice(0, MAX_BAR_ITEMS).map((p) => {
      const val = round2(p.amountYuan)
      return {
        label: clipText(p.name || '未命名商品', MAX_LABEL_CHARS),
        value: val,
        formatted: formatYuan(val),
        subLabel: `${toSafeNumber(p.quantity)} 件`,
      }
    })
    const sumVal = round2(items.reduce((s, x) => s + x.value, 0))
    cards.push(makeChartCard({
      id: 'chart_mp_top_products',
      chartType: 'bar',
      title: '小程序商品动销排行',
      subtitle: formatRangeSubtitle(range),
      unit: 'yuan',
      valueKind: 'currency',
      summaryMetric: { label: '榜单金额', value: sumVal, formatted: formatYuan(sumVal) },
      items,
      acl: mpAcl,
    }))
  }

  return cards
}

export function buildMpCouponsCharts({ report = null } = {}) {
  const rows = Array.isArray(report?.rows) ? report.rows : []
  if (rows.length < 2) return []
  const hasDriven = rows.some((r) => toSafeNumber(r.drivenRevenueYuan) > 0)
  const unit = hasDriven ? 'yuan' : 'count'
  const valueKind = hasDriven ? 'currency' : 'quantity'
  const sorted = [...rows]
    .sort((a, b) => hasDriven
      ? toSafeNumber(b.drivenRevenueYuan) - toSafeNumber(a.drivenRevenueYuan)
      : toSafeNumber(b.used) - toSafeNumber(a.used))
    .slice(0, MAX_BAR_ITEMS)

  const items = sorted.map((r) => {
    const val = hasDriven ? round2(r.drivenRevenueYuan) : Math.round(toSafeNumber(r.used))
    return {
      label: clipText(r.name || '未命名券', MAX_LABEL_CHARS),
      value: val,
      formatted: hasDriven ? formatYuan(val) : formatCount(val, ' 张'),
      subLabel: `核销 ${toSafeNumber(r.used)} · ${r.redeemRatePct || '0%'}`,
    }
  })
  const total = round2(items.reduce((s, x) => s + x.value, 0))
  return [makeChartCard({
    id: 'chart_mp_coupons',
    chartType: 'bar',
    title: hasDriven ? '优惠券带动成交对比' : '优惠券核销对比',
    subtitle: report?.days ? `近 ${report.days} 天` : '',
    unit,
    valueKind,
    summaryMetric: {
      label: hasDriven ? '带动净额' : '核销总数',
      value: total,
      formatted: hasDriven ? formatYuan(total) : formatCount(total, ' 张'),
    },
    items,
    acl: { domain: 'mp_marketing', storeKeys: [], allStores: false },
  })]
}

export function buildDailyInventoryCharts({
  date = '',
  rawStoreKeys = [],
  allStores = false,
  stores = [],
} = {}) {
  if (!Array.isArray(stores) || stores.length < 1) return []
  const sliced = stores.slice(0, MAX_BAR_ITEMS)
  let totalOut = 0
  let totalLow = 0
  let cashPending = 0
  let cashDiff = 0
  const items = sliced.map((s) => {
    const total = Math.max(0, Math.round(toSafeNumber(s.totalItems)))
    const filled = Math.max(0, Math.round(toSafeNumber(s.filledCount)))
    const out = Math.max(0, Math.round(toSafeNumber(s.outCount)))
    const low = Math.max(0, Math.round(toSafeNumber(s.lowCount)))
    const normal = Math.max(0, filled - out - low)
    const missing = Math.max(0, total - filled)
    totalOut += out
    totalLow += low
    if (s.cash && s.cash.status !== 'completed') cashPending += 1
    if (s.cash && s.cash.diffYuan !== null && s.cash.diffYuan !== undefined && toSafeNumber(s.cash.diffYuan) !== 0) cashDiff += 1
    return {
      label: clipText(s.storeName || '未知门店', MAX_LABEL_CHARS),
      value: total || filled,
      formatted: `${filled}/${total || filled}`,
      subLabel: out > 0 || low > 0 ? `缺${out} 偏低${low}` : (s.status === 'submitted' ? '已提交' : '待完成'),
      segments: [
        ...(normal > 0 ? [{ key: 'normal', label: '正常', value: normal, colorKey: 'budusky' }] : []),
        ...(low > 0 ? [{ key: 'low', label: '偏低', value: low, colorKey: 'amber' }] : []),
        ...(out > 0 ? [{ key: 'out', label: '缺货', value: out, colorKey: 'budu' }] : []),
        ...(missing > 0 ? [{ key: 'missing', label: '未填', value: missing, colorKey: 'muted' }] : []),
      ],
    }
  })

  const cashParts = []
  if (cashPending > 0) cashParts.push(`现金班次未完成 ${cashPending} 店`)
  if (cashDiff > 0) cashParts.push(`现金有差额 ${cashDiff} 店`)

  return [makeChartCard({
    id: 'chart_daily_inventory',
    chartType: 'stacked_bar',
    title: '门店盘点进度与预警',
    subtitle: date || '',
    unit: 'count',
    valueKind: 'quantity',
    summaryMetric: {
      label: '缺货/偏低',
      value: totalOut + totalLow,
      formatted: `${totalOut} 缺 / ${totalLow} 低`,
    },
    items,
    footnote: cashParts.join(' · '),
    acl: { domain: 'daily_inventory', storeKeys: rawStoreKeys, allStores },
  })]
}

export function buildPayrollCharts({
  period = null,
  rawStoreKeys = [],
  allStores = false,
  sort = 'salary',
  employees = [],
} = {}) {
  if (!Array.isArray(employees) || employees.length < 2) return []
  const byRoi = sort === 'roi'
  const sorted = [...employees]
    .sort((a, b) => byRoi
      ? toSafeNumber(b.revenueToSalaryRoi, -1) - toSafeNumber(a.revenueToSalaryRoi, -1)
      : toSafeNumber(b.salary) - toSafeNumber(a.salary))
    .slice(0, MAX_BAR_ITEMS)

  const unit = byRoi ? 'count' : 'yuan'
  const valueKind = byRoi ? 'ratio' : 'currency'
  const items = sorted.map((e) => {
    const val = byRoi ? round2(e.revenueToSalaryRoi) : round2(e.salary)
    return {
      label: clipText(e.displayName || e.employeeNo || '员工', MAX_LABEL_CHARS),
      value: val,
      formatted: byRoi ? formatRatio(val) : formatYuan(val),
      subLabel: byRoi
        ? `应发 ${formatYuan(e.salary)}`
        : (e.revenueToSalaryRoi != null ? `ROI ${formatRatio(e.revenueToSalaryRoi)}` : ''),
    }
  })
  const summaryVal = byRoi
    ? round2(items.reduce((s, x) => s + x.value, 0) / items.length)
    : round2(employees.reduce((s, e) => s + toSafeNumber(e.salary), 0))

  return [makeChartCard({
    id: 'chart_staff_payroll',
    chartType: 'bar',
    title: byRoi ? '员工人效 ROI 排行' : '员工应发薪酬排行',
    subtitle: period?.periodKey || (period?.periodStart && period?.periodEnd ? `${period.periodStart} 至 ${period.periodEnd}` : ''),
    unit,
    valueKind,
    summaryMetric: {
      label: byRoi ? '榜单均值' : '合计应发',
      value: summaryVal,
      formatted: byRoi ? formatRatio(summaryVal) : formatYuan(summaryVal),
    },
    items,
    acl: { domain: 'payroll', storeKeys: rawStoreKeys, allStores },
  })]
}

export function pushChartCardsToContext(context, cards) {
  if (!context || !Array.isArray(context.chartCards) || !Array.isArray(cards) || cards.length === 0) return
  const seen = new Set(context.chartCards.map((c) => String(c?.id || '')).filter(Boolean))
  for (const card of cards) {
    if (!card || typeof card !== 'object' || !card.id) continue
    const cid = String(card.id)
    if (seen.has(cid)) continue
    seen.add(cid)
    context.chartCards.push(card)
  }
}

function isWithinUserStores(user, storeKeys, allStores, canAllStores) {
  if (canAllStores) return true
  if (allStores) return false
  if (!Array.isArray(storeKeys) || storeKeys.length === 0) return false
  const allowed = new Set(
    (Array.isArray(user?.storeKeys) ? user.storeKeys : [])
      .map((k) => String(k || '').trim())
      .filter(Boolean),
  )
  if (allowed.size === 0) return false
  return storeKeys.every((k) => allowed.has(String(k || '').trim()))
}

export function canUserAccessChartCard(card, user) {
  if (!user || user.status !== 'active') return false
  if (!card || typeof card !== 'object') return false
  const acl = card.acl
  if (!acl || typeof acl !== 'object') return false
  const domain = String(acl.domain || '').trim()
  if (!domain) return false
  const storeKeys = Array.isArray(acl.storeKeys) ? acl.storeKeys.map((k) => String(k || '').trim()).filter(Boolean) : []
  const allStores = Boolean(acl.allStores)

  switch (domain) {
    case 'sales_report':
      return hasReportSalesView(user) && isWithinUserStores(user, storeKeys, allStores, hasReportAllStores(user))
    case 'profit_report':
      return hasReportSalesView(user)
        && hasReportCostView(user)
        && hasReportLaborView(user)
        && isWithinUserStores(user, storeKeys, allStores, hasReportAllStores(user))
    case 'payroll':
      return canUseAiPayrollTool(user) && isWithinUserStores(user, storeKeys, allStores, hasReportAllStores(user))
    case 'daily_inventory':
      // 严格复用 buildDailyInventoryOverview 同源规则：isOverviewRole + isSuperUser / 绑定门店
      return isOverviewRole(user) && isWithinUserStores(user, storeKeys, allStores, isSuperUser(user))
    case 'mp_data':
      return hasMpConsoleAccess(user, 'data')
    case 'mp_marketing':
      return hasMpConsoleAccess(user, 'marketing')
    case 'store_transfers': {
      const roleOk = ['developer', 'admin'].includes(user.role) && hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER)
      if (!roleOk) return false
      const canAll = user.role === 'developer'
        || user.permissions?.inventoryTransferAll === true
        || (hasInventoryTransferAll(user) && hasReportAllStores(user))
      return isWithinUserStores(user, storeKeys, allStores, canAll)
    }
    default:
      // 未知 domain 一律 fail-closed 剥离
      return false
  }
}

export function filterChartCardsForUser(cards, user, { stripAcl = true, maxCards = MAX_CHART_CARDS_PER_MESSAGE } = {}) {
  if (!Array.isArray(cards) || cards.length === 0) return []
  const out = []
  const seen = new Set()
  const safeMax = Math.max(0, Math.floor(Number(maxCards) || MAX_CHART_CARDS_PER_MESSAGE))
  for (const card of cards) {
    if (out.length >= safeMax) break
    if (!canUserAccessChartCard(card, user)) continue
    const cid = String(card.id || '')
    if (!cid || seen.has(cid)) continue
    seen.add(cid)
    if (stripAcl) {
      const { acl: _dropAcl, ...publicCard } = card
      out.push(publicCard)
    } else {
      out.push(card)
    }
  }
  return out
}
