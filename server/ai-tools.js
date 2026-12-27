// 管理层 AI 助手只读 Function Calling 工具层
// 严格 fail-closed：原样透传 req.user 给现有权威只读服务，不重复写 SQL、不借 AI 提权。
import { prisma } from './pg.js'
import { reportQueryService as defaultReportQueryService } from './report-center.js'
import {
  buildDailyInventoryOverview as defaultBuildDailyInventoryOverview,
  getShanghaiNow as defaultGetShanghaiNow,
} from './daily-inventory.js'
import { listApprovalRequests as defaultListApprovalRequests } from './approvals.js'
import { listStockAlerts as defaultListStockAlerts } from './v2.js'
import { isSuperUser } from '../shared/accountPermissions.js'

const MAX_TOOL_OUTPUT_CHARS = 16000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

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
      description: '查询指定日期区间与门店的营业收入、订单量、客单价、退款/折扣及渠道与结算构成（单位：元）。自带 POS/手工日录权威与完整性标记。',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '开始日期 YYYY-MM-DD，默认北京时间今日' },
          to: { type: 'string', description: '结束日期 YYYY-MM-DD，默认等于 from，最长 92 天' },
          store: { type: 'string', description: '可选，门店 key 或逗号分隔多个门店 key，留空查权限内全部门店' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_daily_inventory_status',
      description: '查询每日盘点进度、缺货/偏低明细及太妃糖工厂采购在途箱数（糖果口径：2500g = 1 箱）。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '盘点日期 YYYY-MM-DD，默认北京时间今日' },
          storeKey: { type: 'string', description: '可选，单个门店 key，留空查权限内全部门店' },
          candyOnly: { type: 'boolean', description: '是否仅返回太妃糖（candy_box）相关缺货/偏低项，默认 false' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_pending_approvals_and_alerts',
      description: '汇总当前待审批单据、待核准采购收货单、库存台账低库存预警以及今日盘点缺货/偏低摘要。',
      parameters: {
        type: 'object',
        properties: {
          store: { type: 'string', description: '可选，门店 key 过滤库存预警与盘点摘要' },
          approvalScope: {
            type: 'string',
            enum: ['todo', 'all'],
            description: '待审批查询范围：todo 为待本人审批（默认），all 为全部待审（仅超管有效）',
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
      description: '查询指定日期区间与门店的热销单品排行（基于 POS 权威门店日），支持按净销售额、销量或原价销售额排序。',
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
          search: { type: 'string', description: '可选，商品名称或 SKU 关键词' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回条数上限 1–20，默认 10' },
        },
        additionalProperties: false,
      },
    },
  },
])

export function createAiToolRegistry({
  reportQueryService = defaultReportQueryService,
  buildDailyInventoryOverview = defaultBuildDailyInventoryOverview,
  listApprovalRequests = defaultListApprovalRequests,
  listStockAlerts = defaultListStockAlerts,
  getShanghaiNow = defaultGetShanghaiNow,
  db = prisma,
} = {}) {
  const handlers = {
    async get_sales_summary(user, args = {}) {
      const today = getShanghaiNow().dateStr
      const from = cleanOptionalDate(args.from, today)
      const to = cleanOptionalDate(args.to, from || today)
      if (!from || !to) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const store = cleanOptionalStore(args.store)
      const summary = await reportQueryService.summary(user, { from, to, ...(store ? { store } : {}) })
      return {
        ok: true,
        unit: '元（yuan）',
        range: summary.range,
        businessDate: summary.businessDate,
        stores: summary.stores,
        metrics: {
          revenueYuan: centsToYuanText(summary.metrics?.revenue?.valueCents),
          orderCount: summary.metrics?.orderCount?.value ?? null,
          aovYuan: centsToYuanText(summary.metrics?.aov?.valueCents),
          grossSalesYuan: centsToYuanText(summary.metrics?.grossSales?.valueCents),
          discountYuan: centsToYuanText(summary.metrics?.discount?.valueCents),
          refundYuan: centsToYuanText(summary.metrics?.refund?.valueCents),
        },
        storeComparison: (summary.storeComparison || []).map((row) => ({
          storeKey: row.storeKey,
          storeName: row.storeName,
          revenueYuan: centsToYuanText(row.revenueCents),
          orderCount: row.orderCount,
          aovYuan: centsToYuanText(row.aovCents),
          coverageState: row.coverageState,
          coveredDays: row.coveredDays,
          uncoveredDays: row.uncoveredDays,
        })),
        channelComposition: (summary.channelComposition?.rows || []).map((row) => ({
          key: row.key,
          revenueYuan: centsToYuanText(row.revenueCents),
          settledOrders: row.settledOrders,
        })),
        settlementComposition: (summary.settlementComposition?.rows || []).map((row) => ({
          key: row.key,
          revenueYuan: centsToYuanText(row.revenueCents),
          settledOrders: row.settledOrders,
        })),
        coverage: summary.coverage,
      }
    },

    async get_daily_inventory_status(user, args = {}) {
      const today = getShanghaiNow().dateStr
      const date = cleanOptionalDate(args.date, today)
      if (!date) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const storeKey = cleanOptionalStore(args.storeKey)
      const candyOnly = args.candyOnly === true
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
          storeKey: item.storeKey,
          storeName: item.storeName,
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
      return {
        ok: true,
        date: overview.date,
        serverTime: overview.serverTime,
        candyBoxRule: '太妃糖在途与盘点均按 2500g = 1 箱 换算',
        stores: (overview.stores || []).map((s) => ({
          storeKey: s.storeKey,
          storeName: s.storeName,
          status: s.status,
          counterName: s.counterName,
          submittedAt: s.submittedAt,
          earliestTime: s.earliestTime,
          totalItems: s.totalItems,
          filledCount: s.filledCount,
          outCount: s.outCount,
          lowCount: s.lowCount,
        })),
        alertsCount: alerts.length,
        alerts,
        candyInTransit: overview.candyInTransit || [],
      }
    },

    async get_pending_approvals_and_alerts(user, args = {}) {
      const store = cleanOptionalStore(args.store)
      const approvalScope = args.approvalScope === 'all' ? 'all' : 'todo'
      const [approvalsRes, stockRes, dailyRes, pendingReceiptsRes] = await Promise.allSettled([
        listApprovalRequests(user, { scope: approvalScope, status: 'pending', limit: 50 }),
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

      const approvals = approvalsRes.status === 'fulfilled'
        ? {
            ok: true,
            scope: approvalScope,
            count: approvalsRes.value.length,
            rows: approvalsRes.value.slice(0, 30).map((row) => ({
              requestNo: row.requestNo,
              templateName: row.templateName,
              title: row.title,
              amountYuan: centsToYuanText(row.amountCents),
              submitterName: row.submitterName,
              createdAt: row.createdAt,
            })),
          }
        : formatSafeToolError(approvalsRes.reason)

      const stockAlerts = stockRes.status === 'fulfilled'
        ? {
            ok: true,
            count: (stockRes.value?.rows || []).length,
            rows: (stockRes.value?.rows || []).slice(0, 40),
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
                  storeKey: r.order?.storeKey || '',
                  receivedDate: r.receivedDate ? new Date(r.receivedDate).toISOString().slice(0, 10) : '',
                  submittedByName: r.submittedByName,
                  submittedAt: r.submittedAt,
                })),
              })
        : formatSafeToolError(pendingReceiptsRes.reason)

      return {
        ok: true,
        approvals,
        pendingProcurementReceipts: pendingReceipts,
        stockLedgerAlerts: stockAlerts,
        dailyInventorySummary: dailyInventoryAlerts,
      }
    },

    async get_top_selling_products(user, args = {}) {
      const today = getShanghaiNow().dateStr
      const defaultFrom = shiftDateDays(today, -6)
      const from = cleanOptionalDate(args.from, defaultFrom)
      const to = cleanOptionalDate(args.to, today)
      if (!from || !to) return { ok: false, status: 400, error: '日期格式应为 YYYY-MM-DD' }
      const store = cleanOptionalStore(args.store)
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
      return {
        ok: true,
        unit: '元（yuan）',
        range: result.range,
        sort,
        coverage: result.coverage,
        total: result.total,
        rows: (result.rows || []).map((row) => ({
          productName: row.productName,
          sku: row.sku,
          salesQuantity: row.salesQuantity,
          productRevenueYuan: centsToYuanText(row.productRevenueCents),
          salesYuan: centsToYuanText(row.salesCents),
          refundQuantity: row.refundQuantity,
          refundYuan: centsToYuanText(row.refundCents),
          productRevenueSharePct: bpsToPctText(row.productRevenueShareBps),
          orderRatePct: bpsToPctText(row.orderRateBps),
        })),
      }
    },
  }

  return {
    definitions: AI_TOOL_DEFINITIONS,
    async execute(toolName, rawArgs, user) {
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
        const result = await handler(user, args)
        return serializeToolResult(result)
      } catch (err) {
        return serializeToolResult(formatSafeToolError(err))
      }
    },
  }
}
