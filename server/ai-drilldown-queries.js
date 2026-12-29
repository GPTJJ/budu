/**
 * 「柚白」全版块零 DB 迁移 B 类只读聚合查询模块
 *
 * 严格约束：
 * - 所有查询显式 select，严禁读取/返回任何 PII（姓名、手机号、地址、openid、身份证、银行卡、税号、邮箱、薪资明细、raw JSON）。
 * - 所有函数严格 fail-closed 校验角色与门店权限，绝不因 AI 助手放宽任何边界。
 * - 所有函数接收 (user, options, db) 方便单元测试注入 mock db。
 */
import { prisma } from './pg.js'
import { httpError } from './pos-core.js'
import {
  MODULE_KEYS,
  SWEET_CARD_CAPABILITIES,
  hasModuleAccess,
  hasReportAllStores,
  hasReportCostView,
  hasReportSalesView,
  hasSweetCardCapability,
  isSuperUser,
} from '../shared/accountPermissions.js'
import { fixedStoreName } from '../shared/storeDirectory.js'

const SETTLED_POS_STATUSES = ['completed', 'partially_refunded', 'refunded']
const VALID_ORDER_SOURCES = new Set(['STORE_POS', 'MEITUAN', 'TAOBAO_FLASH', 'JD_INSTANT', 'OTHER'])
const VALID_SETTLEMENT_TYPES = new Set(['WECHAT', 'ALIPAY', 'CASH', 'SWEET_CARD', 'MIXED', 'PLATFORM', 'CUSTOM'])
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HAN_RE = /[\u4e00-\u9fff]/
const STORE_INTERNAL_ID_RE = /^store-[a-z0-9_-]+$/i

function resolveStoreLabel(rawKey, storeNameMap) {
  const key = String(rawKey ?? '').trim()
  if (!key || key.toLowerCase() === 'unknown') return '未知门店'
  if (storeNameMap instanceof Map) {
    const hit = storeNameMap.get(key) || storeNameMap.get(key.toLowerCase())
    if (hit) return hit
  }
  const fixed = fixedStoreName(key)
  if (fixed && fixed !== key) return fixed
  if (HAN_RE.test(key) && !STORE_INTERNAL_ID_RE.test(key)) return key
  return '未知门店'
}

function toBigInt(value) {
  if (typeof value === 'bigint') return value
  if (value === null || value === undefined || value === '') return 0n
  try {
    return BigInt(value)
  } catch {
    return 0n
  }
}

function round1(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 10) / 10
}

function round2(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) / 100
}

function shanghaiHourStr(dateValue) {
  if (!dateValue) return ''
  const ms = new Date(dateValue).getTime()
  if (!Number.isFinite(ms)) return ''
  const dt = new Date(ms + SHANGHAI_OFFSET_MS)
  return String(dt.getUTCHours()).padStart(2, '0')
}

function parseStoreKeysFilter(rawStore) {
  const text = String(rawStore ?? '').trim()
  if (!text) return []
  return [...new Set(text.split(',').map((s) => s.trim()).filter(Boolean))]
}

function resolveAllowedStoreScope(user, rawStore) {
  if (!user || user.status === 'disabled' || user.role === 'public' || user.role === 'cashier') {
    throw httpError('无权限', 403)
  }
  const requested = parseStoreKeysFilter(rawStore)
  const canAll = hasReportAllStores(user)
  const allowedList = Array.isArray(user?.storeKeys)
    ? user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean)
    : []
  const allowedSet = new Set(allowedList)

  if (!canAll) {
    if (allowedList.length === 0) throw httpError('当前账号未绑定可查看门店', 403)
    if (requested.some((k) => !allowedSet.has(k))) throw httpError('无权查看所选门店数据', 403)
    return { canAll: false, storeKeys: requested.length > 0 ? requested : allowedList }
  }
  return { canAll: true, storeKeys: requested }
}

function resolveOrderSettlementType(order) {
  if (order.settlementAuthority === 'EXTERNAL') {
    return String(order.externalSettlement?.settlementType || 'PLATFORM').toUpperCase()
  }
  const sweet = toBigInt(order.sweetCardAmount)
  const payment = Array.isArray(order.payments) && order.payments.length > 0 ? order.payments[0] : null
  const channel = payment ? String(payment.channel || '').trim().toLowerCase() : ''
  if (sweet > 0n && payment) return 'MIXED'
  if (sweet > 0n) return 'SWEET_CARD'
  if (channel === 'wechat') return 'WECHAT'
  if (channel === 'alipay') return 'ALIPAY'
  if (channel === 'cash') return 'CASH'
  return ''
}

function isOrderSettledWithProof(order) {
  if (!SETTLED_POS_STATUSES.includes(String(order.status || ''))) return false
  if (order.settlementAuthority === 'EXTERNAL') {
    const esStatus = String(order.externalSettlement?.status || '')
    return ['CONFIRMED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(esStatus)
  }
  return Array.isArray(order.payments) && order.payments.length > 0
}

/**
 * 1. POS 订单深度下钻（定额减免、百分比折扣、赠品减免、时段分布、退款原因、甜意卡与平台单、大单奖门店汇总）
 *    定额减免反算公式 100% 对齐 server/pos-core.js 与 src/components/OrderDetailSheet.jsx。
 */
export async function queryPosOrdersDrilldown(user, {
  from = '',
  to = '',
  store = '',
  orderSource = '',
  settlementType = '',
  storeNameMap = null,
} = {}, db = prisma) {
  if (!hasReportSalesView(user)) throw httpError('无销售报表查看权限', 403)
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw httpError('日期格式应为 YYYY-MM-DD')
  if (from > to) throw httpError('开始日期不能晚于结束日期')

  const scope = resolveAllowedStoreScope(user, store)
  const sourceFilter = String(orderSource || '').trim().toUpperCase()
  const settleFilter = String(settlementType || '').trim().toUpperCase()
  if (sourceFilter && !VALID_ORDER_SOURCES.has(sourceFilter)) throw httpError('订单来源筛选不正确')
  if (settleFilter && !VALID_SETTLEMENT_TYPES.has(settleFilter)) throw httpError('结算方式筛选不正确')

  const startDate = new Date(`${from}T00:00:00.000Z`)
  const endDate = new Date(`${to}T00:00:00.000Z`)
  const where = {
    businessDate: { gte: startDate, lte: endDate },
    status: { in: SETTLED_POS_STATUSES },
    ...(scope.storeKeys.length > 0 ? { storeId: { in: scope.storeKeys } } : {}),
    ...(sourceFilter ? { orderSource: sourceFilter } : {}),
  }

  const rawOrders = db?.order?.findMany
    ? await db.order.findMany({
        where,
        take: 5000,
        orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          storeId: true,
          businessDate: true,
          subtotal: true,
          discountAmount: true,
          payableAmount: true,
          sweetCardAmount: true,
          discountPercent: true,
          reductionCents: true,
          reductionCode: true,
          status: true,
          paymentStatus: true,
          orderSource: true,
          settlementAuthority: true,
          createdAt: true,
          completedAt: true,
          items: {
            select: {
              unitPrice: true,
              quantity: true,
              isGift: true,
              discountAmount: true,
              actualAmount: true,
              sweetCardRedeemedAmount: true,
            },
          },
          payments: {
            where: { status: { in: ['success', 'partially_refunded', 'refunded'] } },
            orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
            take: 1,
            select: { channel: true, amount: true },
          },
          externalSettlement: {
            select: { settlementType: true, amountCents: true, status: true },
          },
          refunds: {
            where: { status: 'completed' },
            select: {
              refundAmount: true,
              providerRefundAmount: true,
              sweetCardRefundAmount: true,
              reason: true,
            },
          },
        },
      })
    : []

  const truncated = rawOrders.length >= 5000
  let settledOrderCount = 0
  let giftOrderCount = 0
  let giftDiscountCents = 0n
  let percentDiscountOrderCount = 0
  let percentDiscountCents = 0n
  let reductionOrderCount = 0
  let reductionCents = 0n
  let full100Minus6OrderCount = 0
  let full100Minus6Cents = 0n
  let customReductionOrderCount = 0
  let customReductionCents = 0n
  let legacyUnclassifiedReductionOrderCount = 0
  let legacyUnclassifiedReductionCents = 0n
  let totalDiscountCents = 0n
  let sweetCardOrderCount = 0
  let sweetCardCents = 0n
  let platformOrderCount = 0
  let platformRevenueCents = 0n

  let refundedOrderCount = 0
  let refundCount = 0
  let refundCents = 0n
  let providerRefundCents = 0n
  let sweetCardRefundCents = 0n

  const hourlyMap = new Map()
  const reasonMap = new Map()

  for (const order of rawOrders) {
    if (!isOrderSettledWithProof(order)) continue
    const stype = resolveOrderSettlementType(order)
    if (settleFilter && stype !== settleFilter) continue

    settledOrderCount += 1
    const items = Array.isArray(order.items) ? order.items : []
    const subtotal = toBigInt(order.subtotal)
    const payable = toBigInt(order.payableAmount)
    const chargeableSubtotal = items.length > 0
      ? items.reduce((sum, it) => (it.isGift ? sum : sum + toBigInt(it.unitPrice) * BigInt(Number(it.quantity) || 0)), 0n)
      : subtotal

    const hasGift = items.some((it) => it.isGift === true)
    const giftDiscount = subtotal > chargeableSubtotal ? subtotal - chargeableSubtotal : 0n
    if (hasGift || giftDiscount > 0n) {
      giftOrderCount += 1
      giftDiscountCents += giftDiscount
    }

    const discountPercentRaw = order.discountPercent === undefined || order.discountPercent === null
      ? 100
      : Number(order.discountPercent)
    const discountPercent = Number.isInteger(discountPercentRaw) && discountPercentRaw >= 1 && discountPercentRaw <= 100
      ? discountPercentRaw
      : 100
    const afterPercent = (chargeableSubtotal * BigInt(discountPercent) + 50n) / 100n
    const percentDiscount = chargeableSubtotal > afterPercent ? chargeableSubtotal - afterPercent : 0n
    const storedReduction = toBigInt(order.reductionCents)
    const orderReduction = storedReduction > 0n
      ? storedReduction
      : (afterPercent > payable ? afterPercent - payable : 0n)
    if (percentDiscount > 0n) {
      percentDiscountOrderCount += 1
      percentDiscountCents += percentDiscount
    }
    if (orderReduction > 0n) {
      reductionOrderCount += 1
      reductionCents += orderReduction
      const rCode = String(order.reductionCode || '').trim().toUpperCase()
      if (rCode === 'FULL_100_MINUS_6') {
        full100Minus6OrderCount += 1
        full100Minus6Cents += orderReduction
      } else if (rCode === 'CUSTOM') {
        customReductionOrderCount += 1
        customReductionCents += orderReduction
      } else {
        legacyUnclassifiedReductionOrderCount += 1
        legacyUnclassifiedReductionCents += orderReduction
      }
    }
    totalDiscountCents += giftDiscount + percentDiscount + orderReduction

    const sweetAmt = toBigInt(order.sweetCardAmount)
    if (sweetAmt > 0n) {
      sweetCardOrderCount += 1
      sweetCardCents += sweetAmt
    }

    const orderRefunds = Array.isArray(order.refunds) ? order.refunds : []
    let orderRefundSum = 0n
    if (orderRefunds.length > 0) {
      refundedOrderCount += 1
      for (const rf of orderRefunds) {
        refundCount += 1
        const rfAmt = toBigInt(rf.refundAmount)
        orderRefundSum += rfAmt
        refundCents += rfAmt
        const swRf = rf.sweetCardRefundAmount != null ? toBigInt(rf.sweetCardRefundAmount) : 0n
        const pvRf = rf.providerRefundAmount != null
          ? toBigInt(rf.providerRefundAmount)
          : (rfAmt > swRf ? rfAmt - swRf : 0n)
        providerRefundCents += pvRf
        sweetCardRefundCents += swRf
        const reason = String(rf.reason || '').trim().slice(0, 40) || '未填写原因'
        const prevR = reasonMap.get(reason) || { reason, count: 0, amountCents: 0n }
        prevR.count += 1
        prevR.amountCents += rfAmt
        reasonMap.set(reason, prevR)
      }
    }

    const netRevenue = payable > orderRefundSum ? payable - orderRefundSum : 0n
    const source = String(order.orderSource || 'STORE_POS')
    if (source !== 'STORE_POS') {
      platformOrderCount += 1
      platformRevenueCents += netRevenue
    }

    const hourKey = shanghaiHourStr(order.completedAt || order.createdAt)
    if (hourKey) {
      const hBucket = hourlyMap.get(hourKey) || { hour: hourKey, orders: 0, revenueCents: 0n }
      hBucket.orders += 1
      hBucket.revenueCents += netRevenue
      hourlyMap.set(hourKey, hBucket)
    }
  }

  let bigOrderBonusSummary = null
  if (db?.bigOrderBonus?.findMany) {
    try {
      const bonusRows = await db.bigOrderBonus.findMany({
        where: {
          date: { gte: startDate, lte: endDate },
          ...(scope.storeKeys.length > 0 ? { storeKey: { in: scope.storeKeys } } : {}),
        },
        select: { storeKey: true, amountCents: true, bonusCents: true },
        take: 1000,
      })
      let totalOrderAmountCents = 0n
      let totalBonusCents = 0n
      const byStoreMap = new Map()
      for (const b of bonusRows || []) {
        const amt = toBigInt(b.amountCents)
        const bon = toBigInt(b.bonusCents)
        totalOrderAmountCents += amt
        totalBonusCents += bon
        const sName = resolveStoreLabel(b.storeKey, storeNameMap)
        const prev = byStoreMap.get(sName) || { storeName: sName, count: 0, totalOrderAmountCents: 0n, totalBonusCents: 0n }
        prev.count += 1
        prev.totalOrderAmountCents += amt
        prev.totalBonusCents += bon
        byStoreMap.set(sName, prev)
      }
      bigOrderBonusSummary = {
        count: (bonusRows || []).length,
        totalOrderAmountCents: totalOrderAmountCents.toString(),
        totalBonusCents: totalBonusCents.toString(),
        byStore: [...byStoreMap.values()].map((s) => ({
          storeName: s.storeName,
          count: s.count,
          totalOrderAmountCents: s.totalOrderAmountCents.toString(),
          totalBonusCents: s.totalBonusCents.toString(),
        })),
      }
    } catch {
      bigOrderBonusSummary = null
    }
  }

  return {
    ok: true,
    truncated,
    filters: {
      ...(sourceFilter ? { orderSource: sourceFilter } : {}),
      ...(settleFilter ? { settlementType: settleFilter } : {}),
    },
    settledOrderCount,
    giftOrderCount,
    giftDiscountCents: giftDiscountCents.toString(),
    percentDiscountOrderCount,
    percentDiscountCents: percentDiscountCents.toString(),
    reductionOrderCount,
    reductionCents: reductionCents.toString(),
    full100Minus6OrderCount,
    full100Minus6Cents: full100Minus6Cents.toString(),
    customReductionOrderCount,
    customReductionCents: customReductionCents.toString(),
    legacyUnclassifiedReductionOrderCount,
    legacyUnclassifiedReductionCents: legacyUnclassifiedReductionCents.toString(),
    totalDiscountCents: totalDiscountCents.toString(),
    sweetCardOrderCount,
    sweetCardCents: sweetCardCents.toString(),
    platformOrderCount,
    platformRevenueCents: platformRevenueCents.toString(),
    hourlySeries: [...hourlyMap.values()]
      .sort((a, b) => a.hour.localeCompare(b.hour))
      .map((h) => ({ hour: `${h.hour}:00`, orders: h.orders, revenueCents: h.revenueCents.toString() })),
    refundSummary: {
      refundedOrderCount,
      refundCount,
      refundCents: refundCents.toString(),
      providerRefundCents: providerRefundCents.toString(),
      sweetCardRefundCents: sweetCardRefundCents.toString(),
      byReason: [...reasonMap.values()]
        .sort((a, b) => b.count - a.count || (b.amountCents > a.amountCents ? 1 : -1))
        .slice(0, 10)
        .map((r) => ({ reason: r.reason, count: r.count, amountCents: r.amountCents.toString() })),
    },
    bigOrderBonusSummary,
  }
}

/**
 * 2. 分店库存台账、零库存/低库存、近 30 天报损及 SKU 健康检查（缺售价/缺成本/无分类/30 天零销量）
 *    严格剥离 SKU、barcode 与报损操作人姓名；成本缺口受 hasReportCostView 严格门控。
 */
export async function queryInventoryAndCatalogHealth(user, {
  storeKey = '',
  includeStockLedger = false,
  includeCatalogHealth = false,
  storeNameMap = null,
} = {}, db = prisma) {
  if (!user || user.status === 'disabled' || user.role === 'public' || user.role === 'cashier') {
    throw httpError('无权限', 403)
  }
  const output = {}

  if (includeStockLedger) {
    const scope = resolveAllowedStoreScope(user, storeKey)
    const storeWhere = scope.storeKeys.length > 0 ? { storeKey: { in: scope.storeKeys } } : {}
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)

    const [balances, wastes] = await Promise.all([
      db?.stockBalance?.findMany
        ? db.stockBalance.findMany({
            where: storeWhere,
            select: {
              storeKey: true,
              quantity: true,
              minQty: true,
              item: { select: { name: true, unit: true, category: true } },
            },
            take: 3000,
          })
        : Promise.resolve([]),
      db?.wasteRecord?.findMany
        ? db.wasteRecord.findMany({
            where: { ...storeWhere, createdAt: { gte: since30d } },
            select: {
              storeKey: true,
              quantity: true,
              reason: true,
              createdAt: true,
              item: { select: { name: true, unit: true } },
            },
            take: 1000,
          })
        : Promise.resolve([]),
    ])

    const byStoreMap = new Map()
    const zeroStockSamples = []
    let zeroStockCount = 0
    let lowStockCount = 0
    for (const row of balances || []) {
      const sName = resolveStoreLabel(row.storeKey, storeNameMap)
      const st = byStoreMap.get(sName) || { storeName: sName, totalTrackedItems: 0, zeroStockCount: 0, lowStockCount: 0 }
      st.totalTrackedItems += 1
      const qty = Number(row.quantity || 0)
      const minQty = Number(row.minQty || 0)
      if (qty <= 0) {
        st.zeroStockCount += 1
        zeroStockCount += 1
        if (zeroStockSamples.length < 20) {
          zeroStockSamples.push({
            storeName: sName,
            itemName: String(row.item?.name || '未命名货品'),
            unit: String(row.item?.unit || ''),
            quantity: qty,
            minQty,
          })
        }
      }
      if (minQty > 0 && qty <= minQty) {
        st.lowStockCount += 1
        lowStockCount += 1
      }
      byStoreMap.set(sName, st)
    }

    const wasteByStoreMap = new Map()
    const wasteByReasonMap = new Map()
    let totalWasteQty = 0
    for (const w of wastes || []) {
      const q = Number(w.quantity || 0)
      totalWasteQty += q
      const sName = resolveStoreLabel(w.storeKey, storeNameMap)
      const ws = wasteByStoreMap.get(sName) || { storeName: sName, records: 0, quantity: 0 }
      ws.records += 1
      ws.quantity += q
      wasteByStoreMap.set(sName, ws)

      const reason = String(w.reason || '').trim().slice(0, 40) || '未填写原因'
      const wr = wasteByReasonMap.get(reason) || { reason, records: 0, quantity: 0 }
      wr.records += 1
      wr.quantity += q
      wasteByReasonMap.set(reason, wr)
    }

    output.stockLedgerSummary = {
      ok: true,
      totalTrackedItems: (balances || []).length,
      zeroStockCount,
      lowStockCount,
      byStore: [...byStoreMap.values()].sort((a, b) => b.lowStockCount - a.lowStockCount || b.zeroStockCount - a.zeroStockCount),
      zeroStockSamples,
      waste30d: {
        totalWasteRecords: (wastes || []).length,
        totalWasteQty,
        byStore: [...wasteByStoreMap.values()].sort((a, b) => b.quantity - a.quantity),
        byReason: [...wasteByReasonMap.values()].sort((a, b) => b.quantity - a.quantity).slice(0, 10),
      },
    }
  }

  if (includeCatalogHealth) {
    if (!isSuperUser(user) && !hasModuleAccess(user, MODULE_KEYS.PRODUCT_CENTER)) {
      output.catalogHealth = { ok: false, status: 403, error: '当前账号未开通商品中心查看权限' }
    } else if (!db?.inventoryItem?.findMany) {
      output.catalogHealth = { ok: false, status: 503, error: '商品主数据查询暂不可用' }
    } else {
      const canCost = hasReportCostView(user)
      const items = await db.inventoryItem.findMany({
        select: {
          id: true,
          name: true,
          category: true,
          posCategory: true,
          productCategoryId: true,
          isActive: true,
          salePriceCents: true,
          costPriceCents: true,
        },
        take: 3000,
      })

      let activeItems = 0
      let inactiveItems = 0
      const missingSalePriceNames = []
      const uncategorizedNames = []
      const missingCostNames = []
      const activeProducts = []

      for (const it of items || []) {
        if (it.isActive) activeItems += 1
        else inactiveItems += 1
        if (it.isActive && it.salePriceCents == null) missingSalePriceNames.push(it.name)
        if (!it.productCategoryId && !String(it.posCategory || '').trim()) uncategorizedNames.push(it.name)
        if (canCost && it.isActive && it.costPriceCents == null) missingCostNames.push(it.name)
        if (it.isActive && it.category === 'product') activeProducts.push(it)
      }

      let zeroSales30dCount = null
      let zeroSales30dSamples = []
      if (db?.orderItem?.groupBy && activeProducts.length > 0) {
        try {
          const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
          const soldGroups = await db.orderItem.groupBy({
            by: ['productId'],
            where: {
              order: {
                status: { in: SETTLED_POS_STATUSES },
                businessDate: { gte: since30d },
              },
            },
          })
          const soldSet = new Set((soldGroups || []).map((g) => String(g.productId || '')))
          const zeroSales = activeProducts.filter((p) => !soldSet.has(String(p.id)))
          zeroSales30dCount = zeroSales.length
          zeroSales30dSamples = zeroSales.slice(0, 15).map((p) => p.name)
        } catch {
          zeroSales30dCount = null
        }
      }

      output.catalogHealth = {
        ok: true,
        totalItems: (items || []).length,
        activeItems,
        inactiveItems,
        missingSalePriceCount: missingSalePriceNames.length,
        missingSalePriceSamples: missingSalePriceNames.slice(0, 15),
        uncategorizedCount: uncategorizedNames.length,
        uncategorizedSamples: uncategorizedNames.slice(0, 15),
        ...(canCost
          ? {
              missingCostRestricted: false,
              missingCostPriceCount: missingCostNames.length,
              missingCostPriceSamples: missingCostNames.slice(0, 15),
            }
          : {
              missingCostRestricted: true,
              missingCostPriceCount: null,
              missingCostPriceSamples: [],
            }),
        zeroSales30dCount,
        zeroSales30dSamples,
        note: '本库暂无商品级批次效期（expiryDate）字段，效期提醒目前仅覆盖 budu 档案馆证照与甜意卡。',
      }
    }
  }

  return output
}

/**
 * 3. 甜意卡商业批次、排除品类、可用门店、30 天临期与台账汇总（严格剔除卡号/持卡人/创建人 PII）
 */
export async function querySweetCardDetailsSafe(user, {
  includeBatches = false,
  includePolicies = false,
  storeNameMap = null,
} = {}, db = prisma) {
  if (!hasModuleAccess(user, MODULE_KEYS.SWEET_CARD) || !hasSweetCardCapability(user, SWEET_CARD_CAPABILITIES.VIEW)) {
    return { ok: false, status: 403, error: '无甜意卡权限' }
  }
  const out = { ok: true }
  const now = new Date()
  const in30d = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)

  if (includeBatches && db?.sweetCardBatch?.findMany) {
    const batches = await db.sweetCardBatch.findMany({
      where: { businessPurpose: 'COMMERCIAL', archivedAt: null },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        name: true,
        purpose: true,
        faceValueCents: true,
        cardCount: true,
        totalInitialAmountCents: true,
        validityType: true,
        carrierType: true,
        bindingMode: true,
        createdAt: true,
      },
    })
    out.batches = (batches || []).map((b) => ({
      name: b.name,
      purpose: b.purpose,
      faceValueCents: toBigInt(b.faceValueCents).toString(),
      cardCount: Number(b.cardCount || 0),
      totalInitialAmountCents: toBigInt(b.totalInitialAmountCents).toString(),
      validityType: b.validityType,
      carrierType: b.carrierType,
      bindingMode: b.bindingMode,
      createdAt: b.createdAt ? new Date(b.createdAt).toISOString().slice(0, 10) : '',
    }))
  }

  if (includePolicies) {
    const [catPolicies, storePolicies, expiringAgg, ledgerGroups] = await Promise.all([
      db?.sweetCardCategoryPolicy?.findMany
        ? db.sweetCardCategoryPolicy.findMany({
            where: { blocked: true },
            select: { category: { select: { name: true } } },
          })
        : Promise.resolve([]),
      db?.sweetCardStorePolicy?.findMany
        ? db.sweetCardStorePolicy.findMany({
            where: { eligible: true },
            select: { storeId: true },
          })
        : Promise.resolve([]),
      db?.sweetCardAccount?.aggregate
        ? db.sweetCardAccount.aggregate({
            where: {
              status: 'ACTIVE',
              expiresAt: { gt: now, lte: in30d },
              batch: { businessPurpose: 'COMMERCIAL', archivedAt: null },
            },
            _count: { _all: true },
            _sum: { balanceCents: true },
          })
        : Promise.resolve(null),
      db?.sweetCardLedger?.groupBy
        ? db.sweetCardLedger.groupBy({
            by: ['type'],
            where: { account: { batch: { businessPurpose: 'COMMERCIAL', archivedAt: null } } },
            _count: { _all: true },
            _sum: { amountCents: true },
          })
        : Promise.resolve([]),
    ])

    out.blockedCategories = (catPolicies || []).map((p) => String(p.category?.name || '')).filter(Boolean)
    out.eligibleStores = [...new Set((storePolicies || []).map((p) => resolveStoreLabel(p.storeId, storeNameMap)))]
    out.expiring30d = {
      count: Number(expiringAgg?._count?._all || 0),
      balanceCents: toBigInt(expiringAgg?._sum?.balanceCents).toString(),
    }
    const ledgerSummary = {}
    for (const g of ledgerGroups || []) {
      ledgerSummary[String(g.type)] = {
        count: Number(g._count?._all || 0),
        amountCents: toBigInt(g._sum?.amountCents).toString(),
      }
    }
    out.ledgerSummary = ledgerSummary
  }

  return out
}

/**
 * 4. 实际出勤汇总（仅聚合人数、计划/实际工时与出勤状态计数，严禁读取个人姓名/工价/薪资明细）
 */
export async function queryActualAttendanceAggregate(user, {
  from = '',
  to = '',
  store = '',
  storeNameMap = null,
} = {}, db = prisma) {
  if (!user || user.status === 'disabled' || user.role === 'public' || user.role === 'cashier') {
    throw httpError('无权限', 403)
  }
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw httpError('日期格式应为 YYYY-MM-DD')
  const scope = resolveAllowedStoreScope(user, store)
  if (!db?.dailyStoreStaff?.findMany) {
    return { ok: false, status: 503, error: '实际出勤查询暂不可用' }
  }

  const rows = await db.dailyStoreStaff.findMany({
    where: {
      date: { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T00:00:00.000Z`) },
      ...(scope.storeKeys.length > 0 ? { storeId: { in: scope.storeKeys } } : {}),
    },
    select: {
      storeId: true,
      date: true,
      scheduledHours: true,
      actualHours: true,
      attendanceStatus: true,
    },
    take: 3000,
  })

  const byStoreMap = new Map()
  const byDateMap = new Map()
  const byAttendanceStatus = {}
  let totalScheduledHours = 0
  let totalActualHours = 0

  for (const r of rows || []) {
    const sName = resolveStoreLabel(r.storeId, storeNameMap)
    const dStr = r.date ? new Date(r.date).toISOString().slice(0, 10) : ''
    const sHrs = Number(r.scheduledHours || 0)
    const aHrs = r.actualHours == null ? 0 : Number(r.actualHours)
    const st = String(r.attendanceStatus || 'normal')
    totalScheduledHours += sHrs
    totalActualHours += aHrs
    byAttendanceStatus[st] = (byAttendanceStatus[st] || 0) + 1

    const sb = byStoreMap.get(sName) || { storeName: sName, headcount: 0, scheduledHours: 0, actualHours: 0 }
    sb.headcount += 1
    sb.scheduledHours += sHrs
    sb.actualHours += aHrs
    byStoreMap.set(sName, sb)

    if (dStr) {
      const dbkt = byDateMap.get(dStr) || { date: dStr, headcount: 0, actualHours: 0 }
      dbkt.headcount += 1
      dbkt.actualHours += aHrs
      byDateMap.set(dStr, dbkt)
    }
  }

  return {
    ok: true,
    totalRecords: (rows || []).length,
    totalScheduledHours: round2(totalScheduledHours),
    totalActualHours: round2(totalActualHours),
    byAttendanceStatus,
    byStore: [...byStoreMap.values()].map((s) => ({
      storeName: s.storeName,
      headcount: s.headcount,
      scheduledHours: round2(s.scheduledHours),
      actualHours: round2(s.actualHours),
    })),
    byDate: [...byDateMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({ date: d.date, headcount: d.headcount, actualHours: round2(d.actualHours) })),
    privacyNote: '仅返回脱敏聚合人数与工时，不含个人出勤明细或薪资数据',
  }
}

export { round1, round2 }
