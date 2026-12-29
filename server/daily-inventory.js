// 每日库存盘点 API（Phase 1 独立快照，不写入/覆盖 StockBalance 与 StockLedger）
// 严格执行：账号门店隔离、北京时间（Asia/Shanghai）隔天锁定、门店最早盘点时间软提醒、完整前后快照审计
import { Router } from 'express'
import crypto from 'node:crypto'
import * as XLSX from 'xlsx'
import { prisma, dbReady } from './pg.js'
import { httpError } from './pos-core.js'
import { FIXED_STORES, fixedStoreName } from '../shared/storeDirectory.js'
import {
  ensureDailyInventoryTemplates,
  ensureStoreDailyInventoryInitialized,
  STORE_EARLIEST_TIMES,
} from './daily-inventory-seed.js'

export const dailyInventoryRouter = Router()

// 进程内一次性模板初始化守卫（Promise 单例，失败时清空以便后续请求重试）
let templatesInitPromise = null
function ensureTemplatesReady() {
  if (!templatesInitPromise) {
    templatesInitPromise = ensureDailyInventoryTemplates().catch((err) => {
      templatesInitPromise = null
      throw err
    })
  }
  return templatesInitPromise
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res)
  } catch (err) {
    const status = err.status || 500
    if (status >= 500) console.error('[daily-inventory]', err)
    const body = { error: err.message || '服务器错误' }
    if (err.code) body.code = err.code
    if (err.extra && typeof err.extra === 'object') Object.assign(body, err.extra)
    res.status(status).json(body)
  }
}

function makeError(message, status = 400, code = '', extra = null) {
  const err = httpError(message, status)
  if (code) err.code = code
  if (extra) err.extra = extra
  return err
}

/** 获取北京时间（Asia/Shanghai）当前日期与时分 */
export function getShanghaiNow(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]))
  const hh = parts.hour === '24' ? '00' : parts.hour
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeStr: `${hh}:${parts.minute}`,
  }
}

function parseDateStr(raw, fallbackDateStr = '') {
  const str = String(raw || fallbackDateStr || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) throw makeError('日期格式应为 YYYY-MM-DD', 400)
  const d = new Date(`${str}T00:00:00.000Z`)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== str) {
    throw makeError('无效日期', 400)
  }
  return { dateStr: str, dateObj: d }
}

function formatDateOnly(value) {
  if (!value) return ''
  return new Date(value).toISOString().slice(0, 10)
}

function isAdminOrDev(user) {
  return Boolean(user && ['developer', 'admin'].includes(user.role))
}

function isSuperScope(user) {
  return Boolean(user && ['developer', 'admin', 'finance'].includes(user.role))
}

export function isOverviewRole(user) {
  return Boolean(user && ['developer', 'admin', 'finance', 'manager'].includes(user.role))
}

function userDisplayName(user) {
  return String(user?.displayName || user?.username || '').trim()
}

async function listOperatingStores(db = prisma) {
  const rows = await db.store.findMany({
    where: { active: true },
    orderBy: { createdAt: 'asc' },
    select: { key: true, name: true },
  })
  if (rows.length > 0) return rows
  return FIXED_STORES.map((s) => ({ key: s.key, name: s.name }))
}

async function accessibleStoresFor(user, db = prisma) {
  const all = await listOperatingStores(db)
  if (isSuperScope(user)) return all
  const bound = new Set(Array.isArray(user?.storeKeys) ? user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean) : [])
  const filtered = all.filter((s) => bound.has(s.key))
  // 若本地库尚未建 Store 行但用户绑定了已知门店 key，仍保留名称回退
  for (const key of bound) {
    if (!filtered.some((s) => s.key === key)) {
      filtered.push({ key, name: fixedStoreName(key, key) })
    }
  }
  return filtered
}

function assertStoreAccess(user, storeKey) {
  const key = String(storeKey || '').trim()
  if (!key) throw makeError('请指定门店', 400)
  if (isSuperScope(user)) return key
  const bound = Array.isArray(user?.storeKeys) ? user.storeKeys : []
  if (!bound.includes(key)) throw makeError('无权访问该门店的每日盘点', 403, 'STORE_FORBIDDEN')
  return key
}

const NON_TRANSFER_PARTNER_CATEGORIES = new Set(['senxing', 'shop_12'])

const INVENTORY_ITEM_SELECT = {
  id: true,
  name: true,
  sku: true,
  category: true,
  unit: true,
  isActive: true,
  transferEnabled: true,
  transferBoxEnabled: true,
  transferPieceEnabled: true,
  transferBoxWeightGrams: true,
  transferPieceWeightGrams: true,
  productCategoryId: true,
  productCategory: { select: { id: true, name: true } },
}

export function serializeInventoryItemSummary(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    sku: row.sku || '',
    category: row.category,
    unit: row.unit || '',
    isActive: Boolean(row.isActive),
    transferEnabled: Boolean(row.transferEnabled),
    transferBoxEnabled: Boolean(row.transferBoxEnabled),
    transferPieceEnabled: Boolean(row.transferPieceEnabled),
    transferBoxWeightGrams: row.transferBoxWeightGrams ?? null,
    transferPieceWeightGrams: row.transferPieceWeightGrams ?? null,
    productCategoryName: row.productCategory?.name || '',
  }
}

/** 判定盘点项是否满足门店调拨（POST /v2/transfer-requests）的真实校验口径 */
export function evaluateTransferability(item) {
  const inv = item?.inventoryItem || null
  const catCode = item?.category?.code || item?.categoryCode || ''
  if (!inv) {
    if (NON_TRANSFER_PARTNER_CATEGORIES.has(catCode)) {
      return { transferable: false, nonTransferReason: '非调拨合作品' }
    }
    return { transferable: false, nonTransferReason: '未关联商品中心 SKU' }
  }
  if (!['product', 'material'].includes(inv.category)) {
    return { transferable: false, nonTransferReason: '该 SKU 分类不支持门店调拨' }
  }
  if (!inv.transferEnabled) {
    return { transferable: false, nonTransferReason: '该 SKU 未开启调拨' }
  }
  const packaged = Boolean(inv.transferBoxEnabled || inv.transferPieceEnabled)
  if (packaged) {
    const boxReady = Boolean(inv.transferBoxEnabled && Number(inv.transferBoxWeightGrams) > 0)
    const pieceReady = Boolean(inv.transferPieceEnabled && Number(inv.transferPieceWeightGrams) > 0)
    if (!boxReady && !pieceReady) {
      return { transferable: false, nonTransferReason: '该 SKU 未配置箱/颗调拨规格' }
    }
  }
  return { transferable: true, nonTransferReason: '' }
}

const CANDY_OLD_HINT_TEXT = '整箱重量在2500g以上都视作1盒，盒子上会以✅标记'
const CANDY_NEW_HINT_TEXT = '整箱重量在2500g以上都视作1箱，箱子上会以✅标记'

export function normalizeDailyInventoryUnit(categoryCode, unit) {
  const raw = String(unit || '').trim()
  if (categoryCode === 'candy_box' && (!raw || raw === '盒')) return '箱'
  return raw
}

export function normalizeDailyInventoryHintText(categoryCode, hintText) {
  const raw = String(hintText || '')
  if (categoryCode === 'candy_box' && raw === CANDY_OLD_HINT_TEXT) return CANDY_NEW_HINT_TEXT
  return raw
}

const QTY_SCALE = 1000n
const CANDY_GRAMS_PER_BOX = 2500n
const CANDY_BOX_ACCUM_SCALE = CANDY_GRAMS_PER_BOX * QTY_SCALE // 1 箱 = 2,500,000（g * 1000）

function decimalToScaledBigInt(val) {
  if (val === null || val === undefined || val === '') return 0n
  const s = typeof val === 'object' && typeof val.toString === 'function' ? val.toString().trim() : String(val).trim()
  if (!s) return 0n
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s)
  if (!match) {
    const num = Number(s)
    if (!Number.isFinite(num) || num <= 0) return 0n
    return BigInt(Math.round(num * 1000))
  }
  const [, sign, whole, frac = ''] = match
  if (sign === '-') return 0n
  const paddedFrac = frac.slice(0, 3).padEnd(3, '0')
  const scaled = BigInt(whole) * QTY_SCALE + BigInt(paddedFrac)
  return scaled > 0n ? scaled : 0n
}

function formatScaledBigInt(scaled) {
  if (scaled <= 0n) return '0'
  const whole = scaled / QTY_SCALE
  const frac = (scaled % QTY_SCALE).toString().padStart(3, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

function classifyCandyProcurementUnit(unitSnapshot) {
  const normalized = String(unitSnapshot || '').trim().toLowerCase()
  if (normalized === 'g' || normalized === '克') return 'g'
  if (normalized === 'kg' || normalized === '千克' || normalized === '公斤') return 'kg'
  if (normalized === '' || normalized === '箱' || normalized === '盒') return 'box'
  return 'other'
}

/** 将高精度箱累计值（1 箱 = 2,500,000）格式化为整数或最多 2 位去尾零小数 */
function formatCandyBoxAccum(totalBoxUnits) {
  if (totalBoxUnits <= 0n) return '0'
  let centi = (totalBoxUnits * 100n + (CANDY_BOX_ACCUM_SCALE / 2n)) / CANDY_BOX_ACCUM_SCALE
  if (centi <= 0n) centi = 1n
  const whole = centi / 100n
  const frac = (centi % 100n).toString().padStart(2, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

function resolveCategoryCode(categoryCodeByItemId, itemId) {
  if (!categoryCodeByItemId || !itemId) return ''
  if (categoryCodeByItemId instanceof Map) return categoryCodeByItemId.get(itemId) || ''
  return categoryCodeByItemId[itemId] || ''
}

const IN_TRANSIT_ORDER_STATUSES = Object.freeze(['ORDERED', 'RECEIVING'])

/**
 * 纯函数：按工厂采购单计算某门店各 SKU 的在途数量。
 * 仅计入 status IN ('ORDERED', 'RECEIVING') 且 storeKey 匹配的 ProcurementOrder；
 * 仅扣减 receipt.status === 'APPROVED' 的已核准收货量；
 * 按每条明细行 max(0, orderedQty - approvedReceivedQty) 独立扣减，不跨单冲抵。
 * 仅针对 candy_box（太妃糖）分类：将 g/kg（含大小写与空格）按 2500g = 1 箱 换算，
 * 并可与原「箱」单位精确汇总。其他分类严格保持原值与原单位。
 */
export function computeProcurementInTransitByItem(
  orders,
  { storeKey = '', categoryCodeByItemId = null } = {},
) {
  const agg = new Map()
  for (const order of orders || []) {
    if (!order || !IN_TRANSIT_ORDER_STATUSES.includes(order.status)) continue
    if (storeKey && order.storeKey !== storeKey) continue

    const approvedByLineId = new Map()
    for (const receipt of order.receipts || []) {
      if (!receipt || receipt.status !== 'APPROVED') continue
      for (const rl of receipt.lines || []) {
        if (!rl?.orderLineId) continue
        const qty = decimalToScaledBigInt(rl.receivedQty)
        if (qty <= 0n) continue
        approvedByLineId.set(rl.orderLineId, (approvedByLineId.get(rl.orderLineId) || 0n) + qty)
      }
    }

    for (const line of order.lines || []) {
      if (!line?.inventoryItemId) continue
      const orderedScaled = decimalToScaledBigInt(line.orderedQty)
      const receivedScaled = approvedByLineId.get(line.id) || 0n
      const remainingScaled = orderedScaled > receivedScaled ? orderedScaled - receivedScaled : 0n
      if (remainingScaled <= 0n) continue

      let entry = agg.get(line.inventoryItemId)
      if (!entry) {
        entry = {
          totalScaled: 0n,
          candyBoxUnits: 0n,
          isCandyBox: false,
          hasOtherUnit: false,
          orderIds: new Set(),
          units: new Set(),
        }
        agg.set(line.inventoryItemId, entry)
      }
      entry.totalScaled += remainingScaled
      if (order.id) entry.orderIds.add(order.id)
      const u = String(line.unitSnapshot || '').trim()
      if (u) entry.units.add(u)

      if (resolveCategoryCode(categoryCodeByItemId, line.inventoryItemId) === 'candy_box') {
        entry.isCandyBox = true
        const unitKind = classifyCandyProcurementUnit(line.unitSnapshot)
        if (unitKind === 'g') {
          entry.candyBoxUnits += remainingScaled
        } else if (unitKind === 'kg') {
          entry.candyBoxUnits += remainingScaled * 1000n
        } else if (unitKind === 'box') {
          entry.candyBoxUnits += remainingScaled * CANDY_GRAMS_PER_BOX
        } else {
          entry.hasOtherUnit = true
        }
      }
    }
  }

  const out = new Map()
  for (const [inventoryItemId, entry] of agg.entries()) {
    if (entry.isCandyBox && !entry.hasOtherUnit) {
      if (entry.candyBoxUnits <= 0n) continue
      const quantityText = formatCandyBoxAccum(entry.candyBoxUnits)
      out.set(inventoryItemId, {
        quantity: Number(quantityText),
        quantityText,
        unit: '箱',
        orderCount: entry.orderIds.size,
      })
      continue
    }
    if (entry.totalScaled <= 0n) continue
    const quantityText = formatScaledBigInt(entry.totalScaled)
    out.set(inventoryItemId, {
      quantity: Number(quantityText),
      quantityText,
      unit: entry.units.size === 1 ? [...entry.units][0] : '',
      orderCount: entry.orderIds.size,
    })
  }
  return out
}

export async function loadStoreProcurementInTransit(
  storeKey,
  inventoryItemIds,
  db = prisma,
  { categoryCodeByItemId = null } = {},
) {
  const key = String(storeKey || '').trim()
  const uniqueIds = [...new Set((inventoryItemIds || []).map((id) => String(id || '').trim()).filter(Boolean))]
  if (!key || uniqueIds.length === 0) return new Map()
  const orders = await db.procurementOrder.findMany({
    where: {
      storeKey: key,
      status: { in: [...IN_TRANSIT_ORDER_STATUSES] },
      lines: { some: { inventoryItemId: { in: uniqueIds } } },
    },
    select: {
      id: true,
      storeKey: true,
      status: true,
      lines: {
        select: {
          id: true,
          inventoryItemId: true,
          unitSnapshot: true,
          orderedQty: true,
        },
      },
      receipts: {
        where: { status: 'APPROVED' },
        select: {
          id: true,
          status: true,
          lines: {
            select: {
              orderLineId: true,
              receivedQty: true,
            },
          },
        },
      },
    },
  })
  return computeProcurementInTransitByItem(orders, { storeKey: key, categoryCodeByItemId })
}

/** 计算缺货/偏低记录的统一补货建议与可调拨状态 */
export function computeReplenishment(item, record) {
  const flag = isLowOrOut(item, record)
  if (!flag.isOut && !flag.isLow) return null
  const urgency = flag.isOut ? 'out' : 'low'
  let suggestedQty = null
  if (
    item.inputType === 'integer'
    && Number.isInteger(item.targetStock)
    && item.targetStock > 0
    && record?.intValue !== null
    && record?.intValue !== undefined
  ) {
    suggestedQty = Math.max(1, item.targetStock - record.intValue)
  }
  const effectiveUnit = normalizeDailyInventoryUnit(item?.category?.code || item?.categoryCode, item.unit)
  const prefix = urgency === 'out' ? '缺货' : '偏低'
  const unitSuffix = effectiveUnit ? ` ${effectiveUnit}` : ''
  const suggestionLabel = suggestedQty !== null
    ? `${prefix} · 建议补 ${suggestedQty}${unitSuffix}`
    : (urgency === 'out' ? '缺货 · 急补' : '偏低 · 建议补')
  const { transferable, nonTransferReason } = evaluateTransferability(item)
  return {
    urgency,
    suggestedQty,
    suggestionLabel,
    transferable,
    nonTransferReason,
  }
}

export function levelLabel(val) {
  if (val === 2) return '充足'
  if (val === 1) return '偏低需补'
  if (val === 0) return '缺货'
  return ''
}

function isLowOrOut(item, record) {
  if (!record) return { isOut: false, isLow: false }
  if (item.inputType === 'level') {
    if (record.levelValue === 0) return { isOut: true, isLow: false }
    if (record.levelValue === 1) return { isOut: false, isLow: true }
    return { isOut: false, isLow: false }
  }
  if (record.intValue === null || record.intValue === undefined) return { isOut: false, isLow: false }
  const thr = item.lowThreshold ?? 0
  if (record.intValue === 0) return { isOut: true, isLow: false }
  if (record.intValue <= thr) return { isOut: false, isLow: true }
  return { isOut: false, isLow: false }
}

export const CASH_DENOMINATIONS = [100, 50, 20, 10, 5, 1]

/** 校验并规范化 6 档人民币面额张数，严格由服务端重算总金额（分） */
export function normalizeCashBreakdown(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('现金面额张数格式不正确', 400, 'INVALID_CASH_BREAKDOWN')
  }
  const allowedKeys = new Set(CASH_DENOMINATIONS.map((d) => String(d)))
  for (const k of Object.keys(raw)) {
    if (!allowedKeys.has(String(k))) {
      throw makeError(`不支持的现金面额：${k}`, 400, 'INVALID_CASH_BREAKDOWN')
    }
  }
  const breakdown = {}
  let cents = 0
  let totalCount = 0
  for (const denom of CASH_DENOMINATIONS) {
    const key = String(denom)
    const val = Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : raw[denom]
    let count = 0
    if (val === undefined || val === null || val === '') {
      count = 0
    } else if (typeof val === 'number') {
      if (!Number.isInteger(val)) {
        throw makeError(`面额 ¥${denom} 张数必须为 0–9999 的非负整数`, 400, 'INVALID_CASH_BREAKDOWN')
      }
      count = val
    } else if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed === '') {
        count = 0
      } else if (!/^\d+$/.test(trimmed)) {
        throw makeError(`面额 ¥${denom} 张数必须为 0–9999 的非负整数`, 400, 'INVALID_CASH_BREAKDOWN')
      } else {
        count = Number(trimmed)
      }
    } else {
      throw makeError(`面额 ¥${denom} 张数必须为 0–9999 的非负整数`, 400, 'INVALID_CASH_BREAKDOWN')
    }
    if (!Number.isInteger(count) || count < 0 || count > 9999) {
      throw makeError(`面额 ¥${denom} 张数必须为 0–9999 的非负整数`, 400, 'INVALID_CASH_BREAKDOWN')
    }
    breakdown[key] = count
    totalCount += count
    cents += denom * count * 100
  }
  return { breakdown, cents, totalCount }
}

function normalizeStoredBreakdown(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const denom of CASH_DENOMINATIONS) {
    const key = String(denom)
    const n = Number(raw[key] ?? 0)
    out[key] = Number.isInteger(n) && n >= 0 ? n : 0
  }
  return out
}

export function formatCashBreakdownText(raw) {
  const bd = normalizeStoredBreakdown(raw)
  if (!bd) return ''
  const parts = []
  for (const denom of CASH_DENOMINATIONS) {
    const count = bd[String(denom)] || 0
    if (count > 0) parts.push(`${denom}元×${count}`)
  }
  return parts.length > 0 ? parts.join(' / ') : '全零(0张)'
}

function getCashStatus(row) {
  const hasOpening = row?.openingCents !== null && row?.openingCents !== undefined
  const hasClosing = row?.closingCents !== null && row?.closingCents !== undefined
  if (hasOpening && hasClosing) return 'completed'
  if (hasOpening) return 'opening_only'
  if (hasClosing) return 'closing_only'
  return 'none'
}

function serializeCashCount(row) {
  if (!row) return null
  return {
    id: row.id,
    storeKey: row.storeKey,
    date: formatDateOnly(row.date),
    status: getCashStatus(row),
    openingCents: row.openingCents ?? null,
    openingBreakdown: normalizeStoredBreakdown(row.openingBreakdownJson),
    openingUserId: row.openingUserId || '',
    openingUserName: row.openingUserName || '',
    openingSubmittedAt: row.openingSubmittedAt ? row.openingSubmittedAt.toISOString() : null,
    closingCents: row.closingCents ?? null,
    closingBreakdown: normalizeStoredBreakdown(row.closingBreakdownJson),
    closingUserId: row.closingUserId || '',
    closingUserName: row.closingUserName || '',
    closingSubmittedAt: row.closingSubmittedAt ? row.closingSubmittedAt.toISOString() : null,
    diffCents: row.diffCents ?? null,
    diffReason: row.diffReason || '',
    version: row.version || 0,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  }
}

function serializeCashSummary(row) {
  return {
    status: getCashStatus(row),
    openingCents: row?.openingCents ?? null,
    closingCents: row?.closingCents ?? null,
    diffCents: row?.diffCents ?? null,
    diffReason: row?.diffReason || '',
    openingUserName: row?.openingUserName || '',
    closingUserName: row?.closingUserName || '',
  }
}

function snapshotCashCount(row) {
  if (!row) return null
  return {
    openingCents: row.openingCents ?? null,
    openingBreakdown: normalizeStoredBreakdown(row.openingBreakdownJson),
    closingCents: row.closingCents ?? null,
    closingBreakdown: normalizeStoredBreakdown(row.closingBreakdownJson),
    diffCents: row.diffCents ?? null,
    diffReason: row.diffReason || '',
  }
}

function evaluateCashPermissions(user, dateStr, row, todayStr) {
  const isFutureDate = dateStr > todayStr
  const isLockedByDate = dateStr < todayStr
  const adminDev = isAdminOrDev(user)
  const isStoreManager = user?.role === 'manager'
  const hasOpening = row?.openingCents !== null && row?.openingCents !== undefined
  const hasClosing = row?.closingCents !== null && row?.closingCents !== undefined

  let canEditOpening = false
  let canEditClosing = false
  let canRevise = false
  let lockReason = ''
  let openingLockReason = ''
  let closingLockReason = ''

  if (isFutureDate) {
    lockReason = '不可对未来日期进行盘点'
    openingLockReason = lockReason
    closingLockReason = lockReason
  } else if (isLockedByDate) {
    canRevise = adminDev
    lockReason = adminDev
      ? '已跨日自动锁定，需使用管理员受控修正并填写原因'
      : '已跨日自动锁定，仅管理员或开发者可修正'
    openingLockReason = lockReason
    closingLockReason = lockReason
  } else {
    if (!hasOpening) {
      canEditOpening = true
    } else {
      const isOrig = Boolean(row.openingUserId && row.openingUserId === user?.id)
      canEditOpening = adminDev || isStoreManager || isOrig
      if (!canEditOpening) {
        openingLockReason = `早班已由 ${row.openingUserName || '他人'} 提交，仅原盘点人、本店店长或管理员可修改`
      }
    }
    if (!hasClosing) {
      canEditClosing = true
    } else {
      const isOrig = Boolean(row.closingUserId && row.closingUserId === user?.id)
      canEditClosing = adminDev || isStoreManager || isOrig
      if (!canEditClosing) {
        closingLockReason = `晚班已由 ${row.closingUserName || '他人'} 提交，仅原盘点人、本店店长或管理员可修改`
      }
    }
  }

  return {
    canEditOpening,
    canEditClosing,
    canRevise,
    isFutureDate,
    isLockedByDate,
    lockReason,
    openingLockReason,
    closingLockReason,
    canViewOverview: isOverviewRole(user),
    canManageConfig: adminDev,
  }
}

function formatShanghaiDateTime(value) {
  if (!value) return ''
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(fmt.formatToParts(new Date(value)).map((p) => [p.type, p.value]))
  const hh = parts.hour === '24' ? '00' : parts.hour
  return `${parts.year}-${parts.month}-${parts.day} ${hh}:${parts.minute}`
}

function assertNotFutureDate(dateStr, todayStr) {
  if (dateStr > todayStr) {
    throw makeError('不可对未来日期进行盘点', 400, 'FUTURE_DATE_FORBIDDEN')
  }
}

/** 评估当前用户对该门店指定日期盘点单的读写权限 */
function evaluateSheetPermissions(user, dateStr, sheet, todayStr) {
  const isFutureDate = dateStr > todayStr
  const isLockedByDate = dateStr < todayStr
  const isSubmitted = sheet?.status === 'submitted'
  const adminDev = isAdminOrDev(user)
  let canEdit = false
  let canSubmit = false
  let canRevise = false
  let lockReason = ''

  if (isFutureDate) {
    lockReason = '不可对未来日期进行盘点'
  } else if (isLockedByDate) {
    // 隔天起自动锁定：仅 developer/admin 可通过 /revise 填原因修正
    canRevise = adminDev
    lockReason = adminDev
      ? '已跨日自动锁定，需使用管理员受控修正并填写原因'
      : '已跨日自动锁定，仅管理员或开发者可修正'
  } else if (!isSubmitted) {
    canEdit = true
    canSubmit = true
  } else {
    // 当天已提交：原盘点人、本店店长、admin/developer 可修改（需走 submit 留痕）
    const isOriginalCounter = Boolean(sheet.counterUserId && sheet.counterUserId === user?.id)
    const isStoreManager = user?.role === 'manager'
    const canSameDayModify = adminDev || isStoreManager || isOriginalCounter
    canEdit = canSameDayModify
    canSubmit = canSameDayModify
    if (!canSameDayModify) {
      lockReason = `当日已由 ${sheet.counterName || '他人'} 提交，仅原盘点人、本店店长或管理员可修改`
    }
  }

  return {
    canEdit,
    canSubmit,
    canRevise,
    isFutureDate,
    isLockedByDate,
    isSubmitted,
    lockReason,
    canViewOverview: isOverviewRole(user),
    canManageConfig: adminDev,
  }
}

/** 加载门店启用分类与品项 */
async function loadEnabledStoreItems(storeKey, db = prisma) {
  await ensureStoreDailyInventoryInitialized(storeKey, db)
  const links = await db.dailyInventoryStoreItem.findMany({
    where: {
      storeKey,
      enabled: true,
      item: {
        isActive: true,
        category: { isActive: true },
      },
    },
    include: {
      item: {
        include: {
          category: true,
          inventoryItem: { select: INVENTORY_ITEM_SELECT },
        },
      },
    },
  })
  links.sort((a, b) => {
    const catDiff = (a.item.category.sortOrder || 0) - (b.item.category.sortOrder || 0)
    if (catDiff !== 0) return catDiff
    const orderA = a.sortOrderOverride ?? a.item.sortOrder ?? 0
    const orderB = b.sortOrderOverride ?? b.item.sortOrder ?? 0
    if (orderA !== orderB) return orderA - orderB
    return a.item.name.localeCompare(b.item.name, 'zh-CN')
  })
  return links.map((l) => ({
    ...l.item,
    effectiveSortOrder: l.sortOrderOverride ?? l.item.sortOrder,
  }))
}

/** 校验并规整前端提交的明细数组 */
function validateAndNormalizeRecords(rawRecords, enabledItemsById) {
  if (!Array.isArray(rawRecords)) throw makeError('盘点明细格式不正确', 400)
  const out = []
  const seen = new Set()
  for (const row of rawRecords) {
    const itemId = String(row?.itemId || '').trim()
    if (!itemId || seen.has(itemId)) continue
    const item = enabledItemsById.get(itemId)
    if (!item) continue // 忽略该门店未启用的品项
    seen.add(itemId)
    const note = String(row?.note ?? '').trim().slice(0, 200)
    if (item.inputType === 'level') {
      const rawVal = row?.levelValue
      if (rawVal === null || rawVal === undefined || rawVal === '') {
        out.push({ itemId, intValue: null, levelValue: null, note })
        continue
      }
      const lv = Number(rawVal)
      if (!Number.isInteger(lv) || ![0, 1, 2].includes(lv)) {
        throw makeError(`「${item.name}」档位仅支持 0（缺货）/ 1（偏低）/ 2（充足）`, 400)
      }
      out.push({ itemId, intValue: null, levelValue: lv, note })
    } else {
      const rawVal = row?.intValue
      if (rawVal === null || rawVal === undefined || rawVal === '') {
        out.push({ itemId, intValue: null, levelValue: null, note })
        continue
      }
      const n = Number(rawVal)
      if (!Number.isInteger(n) || n < 0 || n > 999999) {
        throw makeError(`「${item.name}」数量必须为 0–999999 的非负整数`, 400)
      }
      out.push({ itemId, intValue: n, levelValue: null, note })
    }
  }
  return out
}

function snapshotRecords(records, itemsById) {
  const snap = {}
  for (const r of records || []) {
    const it = itemsById.get(r.itemId)
    const val = it?.inputType === 'level' ? r.levelValue : r.intValue
    if (val === null || val === undefined) continue
    snap[r.itemId] = {
      name: it?.name || r.itemId,
      value: val,
      inputType: it?.inputType || 'integer',
    }
  }
  return snap
}

// ---------------- 1. 轻量今日状态（首页快捷卡片用，所有有权限员工可调） ----------------
dailyInventoryRouter.get('/daily-inventory/status', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  await ensureTemplatesReady()
  const now = getShanghaiNow()
  const { dateStr, dateObj } = parseDateStr(req.query.date, now.dateStr)
  const stores = await accessibleStoresFor(req.user)
  const storeKeys = stores.map((s) => s.key)
  const [sheets, configs] = await Promise.all([
    storeKeys.length
      ? prisma.dailyInventorySheet.findMany({
          where: { storeKey: { in: storeKeys }, date: dateObj },
          select: { storeKey: true, status: true, counterName: true, submittedAt: true },
        })
      : [],
    storeKeys.length
      ? prisma.dailyInventoryStoreConfig.findMany({
          where: { storeKey: { in: storeKeys } },
        })
      : [],
  ])
  const sheetMap = new Map(sheets.map((s) => [s.storeKey, s]))
  const cfgMap = new Map(configs.map((c) => [c.storeKey, c.earliestTime]))
  const rows = stores.map((s) => {
    const sh = sheetMap.get(s.key)
    return {
      storeKey: s.key,
      storeName: s.name,
      earliestTime: cfgMap.get(s.key) || STORE_EARLIEST_TIMES[s.key] || '21:45',
      status: sh?.status || 'none',
      counterName: sh?.counterName || '',
      submittedAt: sh?.submittedAt ? sh.submittedAt.toISOString() : null,
    }
  })
  res.json({ ok: true, date: dateStr, serverTime: now, rows })
}))

// ---------------- 2. 获取门店盘点单与品项清单 ----------------
export async function buildDailyInventorySheetPayload({
  user,
  storeKey,
  dateStr,
  dateObj,
  now = getShanghaiNow(),
  stores = null,
  db = prisma,
}) {
  const [resolvedStores, enabledItems, storeConfig, sheet, prevSheet] = await Promise.all([
    stores ? Promise.resolve(stores) : accessibleStoresFor(user, db),
    loadEnabledStoreItems(storeKey, db),
    db.dailyInventoryStoreConfig.findUnique({ where: { storeKey } }),
    db.dailyInventorySheet.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
      include: {
        records: true,
        audits: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    }),
    db.dailyInventorySheet.findFirst({
      where: { storeKey, status: 'submitted', date: { lt: dateObj } },
      orderBy: { date: 'desc' },
      include: { records: true },
    }),
  ])

  const inventoryItemIds = enabledItems.map((it) => it.inventoryItemId).filter(Boolean)
  const categoryCodeByItemId = new Map()
  for (const it of enabledItems) {
    if (it.inventoryItemId && it.category?.code) {
      categoryCodeByItemId.set(it.inventoryItemId, it.category.code)
    }
  }
  const inTransitMap = await loadStoreProcurementInTransit(storeKey, inventoryItemIds, db, {
    categoryCodeByItemId,
  })

  const recordMap = new Map((sheet?.records || []).map((r) => [r.itemId, r]))
  const prevMap = new Map((prevSheet?.records || []).map((r) => [r.itemId, r]))

  const catGroups = new Map()
  for (const it of enabledItems) {
    const cat = it.category
    if (!catGroups.has(cat.id)) {
      catGroups.set(cat.id, {
        id: cat.id,
        code: cat.code,
        name: cat.name,
        sortOrder: cat.sortOrder,
        showSum: cat.showSum,
        hintText: normalizeDailyInventoryHintText(cat.code, cat.hintText),
        items: [],
      })
    }
    const rec = recordMap.get(it.id) || null
    const prev = prevMap.get(it.id) || null
    const effectiveUnit = normalizeDailyInventoryUnit(cat.code, it.unit)
    const transferMeta = evaluateTransferability(it)
    const replenishment = computeReplenishment({ ...it, unit: effectiveUnit }, rec)
    const inTransit = it.inventoryItemId ? inTransitMap.get(it.inventoryItemId) : null
    const hasInTransit = Boolean(inTransit && inTransit.quantity > 0)
    const inTransitUnit = hasInTransit
      ? normalizeDailyInventoryUnit(cat.code, inTransit.unit || effectiveUnit)
      : ''
    catGroups.get(cat.id).items.push({
      id: it.id,
      categoryId: it.categoryId,
      categoryCode: cat.code,
      name: it.name,
      unit: effectiveUnit,
      inputType: it.inputType,
      lowThreshold: it.lowThreshold,
      targetStock: it.targetStock ?? null,
      inventoryItemId: it.inventoryItemId || null,
      inventoryItem: serializeInventoryItemSummary(it.inventoryItem),
      transferable: transferMeta.transferable,
      nonTransferReason: transferMeta.nonTransferReason,
      replenishment,
      inTransitQty: hasInTransit ? inTransit.quantity : 0,
      inTransitQtyText: hasInTransit ? inTransit.quantityText : '',
      inTransitUnit,
      inTransitOrderCount: hasInTransit ? inTransit.orderCount : 0,
      sortOrder: it.effectiveSortOrder,
      intValue: rec ? rec.intValue : null,
      levelValue: rec ? rec.levelValue : null,
      note: rec ? rec.note : '',
      prevIntValue: prev ? prev.intValue : null,
      prevLevelValue: prev ? prev.levelValue : null,
    })
  }

  const permissions = evaluateSheetPermissions(user, dateStr, sheet, now.dateStr)
  return {
    ok: true,
    storeKey,
    storeName: resolvedStores.find((s) => s.key === storeKey)?.name || fixedStoreName(storeKey, storeKey),
    date: dateStr,
    serverTime: now,
    earliestTime: storeConfig?.earliestTime || STORE_EARLIEST_TIMES[storeKey] || '21:45',
    previousDate: prevSheet ? formatDateOnly(prevSheet.date) : null,
    stores: resolvedStores,
    permissions,
    sheet: sheet
      ? {
          id: sheet.id,
          storeKey: sheet.storeKey,
          date: formatDateOnly(sheet.date),
          status: sheet.status,
          counterUserId: sheet.counterUserId,
          counterName: sheet.counterName,
          submittedAt: sheet.submittedAt ? sheet.submittedAt.toISOString() : null,
          version: sheet.version,
          updatedAt: sheet.updatedAt.toISOString(),
        }
      : null,
    categories: [...catGroups.values()],
    audits: (sheet?.audits || []).map((a) => ({
      id: a.id,
      action: a.action,
      operatorName: a.operatorName,
      reason: a.reason,
      beforeJson: a.beforeJson,
      afterJson: a.afterJson,
      createdAt: a.createdAt.toISOString(),
    })),
  }
}

dailyInventoryRouter.get('/daily-inventory/sheet', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  await ensureTemplatesReady()
  const now = getShanghaiNow()
  const stores = await accessibleStoresFor(req.user)
  const defaultStore = stores[0]?.key || ''
  const storeKey = assertStoreAccess(req.user, req.query.storeKey || defaultStore)
  const { dateStr, dateObj } = parseDateStr(req.query.date, now.dateStr)
  const payload = await buildDailyInventorySheetPayload({
    user: req.user,
    storeKey,
    dateStr,
    dateObj,
    now,
    stores,
  })
  res.json(payload)
}))

// ---------------- 3. 一键沿用最近一次已提交数据（仅预填/存草稿，不自动提交） ----------------
dailyInventoryRouter.post('/daily-inventory/copy-previous', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  await ensureTemplatesReady()
  const now = getShanghaiNow()
  const storeKey = assertStoreAccess(req.user, req.body?.storeKey)
  const { dateStr, dateObj } = parseDateStr(req.body?.date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)

  const existing = await prisma.dailyInventorySheet.findUnique({
    where: { storeKey_date: { storeKey, date: dateObj } },
  })
  const perms = evaluateSheetPermissions(req.user, dateStr, existing, now.dateStr)
  if (!perms.canEdit) throw makeError(perms.lockReason || '当前盘点单不可编辑', 403, 'EDIT_FORBIDDEN')

  const prevSheet = await prisma.dailyInventorySheet.findFirst({
    where: { storeKey, status: 'submitted', date: { lt: dateObj } },
    orderBy: { date: 'desc' },
    include: { records: true },
  })
  if (!prevSheet) {
    throw makeError('暂无可沿用的历史已提交盘点记录', 404, 'NO_PREVIOUS_SHEET')
  }

  const enabledItems = await loadEnabledStoreItems(storeKey)
  const enabledMap = new Map(enabledItems.map((it) => [it.id, it]))
  const copied = []
  for (const r of prevSheet.records) {
    const it = enabledMap.get(r.itemId)
    if (!it) continue
    if (it.inputType === 'level' && r.levelValue !== null && r.levelValue !== undefined) {
      copied.push({ itemId: it.id, intValue: null, levelValue: r.levelValue, note: '' })
    } else if (it.inputType !== 'level' && r.intValue !== null && r.intValue !== undefined) {
      copied.push({ itemId: it.id, intValue: r.intValue, levelValue: null, note: '' })
    }
  }

  // 若当日尚未提交，直接落草稿；若当日已提交（同日修改场景），仅返回预填数组由前端核对后再提交
  let sheetId = existing?.id || ''
  if (!existing || existing.status !== 'submitted') {
    const result = await prisma.$transaction(async (tx) => {
      const sheet = existing
        ? await tx.dailyInventorySheet.update({
            where: { id: existing.id },
            data: { updatedAt: new Date() },
          })
        : await tx.dailyInventorySheet.create({
            data: {
              id: `dis-${crypto.randomUUID()}`,
              storeKey,
              date: dateObj,
              status: 'draft',
              counterUserId: req.user.id || '',
              counterName: userDisplayName(req.user),
            },
          })
      for (const row of copied) {
        await tx.dailyInventoryRecord.upsert({
          where: { sheetId_itemId: { sheetId: sheet.id, itemId: row.itemId } },
          update: { intValue: row.intValue, levelValue: row.levelValue },
          create: {
            id: `dir-${crypto.randomUUID()}`,
            sheetId: sheet.id,
            itemId: row.itemId,
            intValue: row.intValue,
            levelValue: row.levelValue,
            note: '',
          },
        })
      }
      return sheet
    })
    sheetId = result.id
  }

  res.json({
    ok: true,
    sheetId,
    sourceDate: formatDateOnly(prevSheet.date),
    copiedCount: copied.length,
    records: copied,
  })
}))

export function formatDailyDateOnly(value) {
  return formatDateOnly(value)
}

export function parseDailyInventoryDateStr(raw, fallbackDateStr = '') {
  return parseDateStr(raw, fallbackDateStr)
}

export function assertDailyInventoryStoreAccess(user, storeKey) {
  return assertStoreAccess(user, storeKey)
}

export async function accessibleDailyInventoryStoresFor(user, db = prisma) {
  return accessibleStoresFor(user, db)
}

export async function listDailyInventoryOperatingStores(db = prisma) {
  return listOperatingStores(db)
}

export function evaluateDailyInventorySheetPermissions(user, dateStr, sheet, todayStr) {
  return evaluateSheetPermissions(user, dateStr, sheet, todayStr)
}

export function evaluateDailyCashPermissions(user, dateStr, row, todayStr) {
  return evaluateCashPermissions(user, dateStr, row, todayStr)
}

export async function loadEnabledDailyInventoryStoreItems(storeKey, db = prisma, { ensureTemplates = ensureTemplatesReady } = {}) {
  if (typeof ensureTemplates === 'function') {
    await ensureTemplates()
  }
  return loadEnabledStoreItems(storeKey, db)
}

function withAuditSource(sourcePrefix, rawReason, fallbackReason, maxLen = 200) {
  const prefix = String(sourcePrefix || '')
  const body = String(rawReason || '').trim()
  if (!prefix) return body.slice(0, maxLen)
  const text = body ? `${prefix}${body}` : `${prefix}${fallbackReason}`
  return text.slice(0, maxLen)
}

function assertExpectedVersion(existing, expectedVersion, label = '盘点单') {
  if (expectedVersion === undefined || expectedVersion === null) return
  const currentVersion = existing ? (Number(existing.version) || 0) : 0
  if (currentVersion !== Number(expectedVersion)) {
    throw makeError(`${label}已被他人修改，请重新核对后再确认录入`, 409, 'CONFLICT_STALE_DATA')
  }
}

async function runInTx(db, tx, fn) {
  if (tx) return fn(tx)
  return db.$transaction(fn)
}

export async function commitDailyInventoryDraft({
  db = prisma,
  tx = null,
  user,
  storeKey: rawStoreKey,
  date,
  records = [],
  expectedVersion = undefined,
  now = getShanghaiNow(),
  ensureTemplates = ensureTemplatesReady,
} = {}) {
  if (typeof ensureTemplates === 'function') await ensureTemplates()
  const storeKey = assertStoreAccess(user, rawStoreKey)
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)

  if (dateStr < now.dateStr) {
    throw makeError('隔天盘点已自动锁定，不可保存草稿', 403, 'LOCKED_PAST_DATE')
  }

  return runInTx(db, tx, async (client) => {
    const existing = await client.dailyInventorySheet.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
    })
    assertExpectedVersion(existing, expectedVersion, '盘点单')
    if (existing?.status === 'submitted') {
      throw makeError('当日盘点已提交，请直接核对后重新提交以保留修改留痕', 409, 'ALREADY_SUBMITTED')
    }

    const enabledItems = await loadEnabledStoreItems(storeKey, client)
    const enabledMap = new Map(enabledItems.map((it) => [it.id, it]))
    const normalized = validateAndNormalizeRecords(records, enabledMap)

    const sh = existing
      ? await client.dailyInventorySheet.update({
          where: { id: existing.id },
          data: {
            counterUserId: user.id || existing.counterUserId,
            counterName: userDisplayName(user) || existing.counterName,
            updatedAt: new Date(),
          },
        })
      : await client.dailyInventorySheet.create({
          data: {
            id: `dis-${crypto.randomUUID()}`,
            storeKey,
            date: dateObj,
            status: 'draft',
            counterUserId: user.id || '',
            counterName: userDisplayName(user),
          },
        })
    for (const row of normalized) {
      await client.dailyInventoryRecord.upsert({
        where: { sheetId_itemId: { sheetId: sh.id, itemId: row.itemId } },
        update: { intValue: row.intValue, levelValue: row.levelValue, note: row.note },
        create: {
          id: `dir-${crypto.randomUUID()}`,
          sheetId: sh.id,
          itemId: row.itemId,
          intValue: row.intValue,
          levelValue: row.levelValue,
          note: row.note,
        },
      })
    }
    return { savedCount: normalized.length, sheet: sh }
  })
}

export async function commitDailyInventorySubmit({
  db = prisma,
  tx = null,
  user,
  storeKey: rawStoreKey,
  date,
  records = [],
  earlyConfirmed = false,
  reason: rawReason = '',
  expectedVersion = undefined,
  sourcePrefix = '',
  now = getShanghaiNow(),
  ensureTemplates = ensureTemplatesReady,
} = {}) {
  if (typeof ensureTemplates === 'function') await ensureTemplates()
  const storeKey = assertStoreAccess(user, rawStoreKey)
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)

  if (dateStr < now.dateStr) {
    throw makeError('隔天起已自动锁定，仅管理员或开发者可通过受控修正修改', 403, 'LOCKED_PAST_DATE')
  }

  return runInTx(db, tx, async (client) => {
    const existing = await client.dailyInventorySheet.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
      include: { records: true },
    })
    assertExpectedVersion(existing, expectedVersion, '盘点单')
    const perms = evaluateSheetPermissions(user, dateStr, existing, now.dateStr)
    if (!perms.canSubmit) {
      throw makeError(perms.lockReason || '无权提交或修改该盘点单', 403, 'SUBMIT_FORBIDDEN')
    }

    const storeConfig = await client.dailyInventoryStoreConfig.findUnique({ where: { storeKey } })
    const earliestTime = storeConfig?.earliestTime || STORE_EARLIEST_TIMES[storeKey] || '21:45'
    const isEarlyConfirmed = earlyConfirmed === true
    if (dateStr === now.dateStr && now.timeStr < earliestTime && !isEarlyConfirmed) {
      throw makeError(
        `当前早于本店规定盘点时间（${earliestTime}），确认提前提交？`,
        409,
        'EARLY_CONFIRM_REQUIRED',
        { earliestTime, currentTime: now.timeStr },
      )
    }

    const enabledItems = await loadEnabledStoreItems(storeKey, client)
    const enabledMap = new Map(enabledItems.map((it) => [it.id, it]))
    const normalized = validateAndNormalizeRecords(records, enabledMap)
    const filledCount = normalized.filter((r) => r.intValue !== null || r.levelValue !== null).length
    if (filledCount === 0) {
      throw makeError('请至少填写 1 项盘点数据后再提交', 400, 'EMPTY_RECORDS')
    }

    const wasSubmitted = existing?.status === 'submitted'
    const beforeSnap = wasSubmitted ? snapshotRecords(existing.records, enabledMap) : null
    const operatorId = user.id || ''
    const operatorName = userDisplayName(user)
    const action = wasSubmitted ? 'same_day_edit' : 'submit'
    const baseReason = String(rawReason || '').trim().slice(0, 200)
      || (isEarlyConfirmed && now.timeStr < earliestTime ? `提前提交（当前 ${now.timeStr} < ${earliestTime}）` : '')
    const fallbackLabel = wasSubmitted ? '当日盘点修改' : '每日盘点录入'
    const auditReason = withAuditSource(sourcePrefix, baseReason, fallbackLabel, 200)

    const submittedAt = new Date()
    const sh = existing
      ? await client.dailyInventorySheet.update({
          where: { id: existing.id },
          data: {
            status: 'submitted',
            // 首次提交绑定原盘点人；当天修改保留原盘点人，修改人记入审计日志
            counterUserId: wasSubmitted && existing.counterUserId ? existing.counterUserId : operatorId,
            counterName: wasSubmitted && existing.counterName ? existing.counterName : operatorName,
            submittedAt: wasSubmitted && existing.submittedAt ? existing.submittedAt : submittedAt,
            version: { increment: 1 },
          },
        })
      : await client.dailyInventorySheet.create({
          data: {
            id: `dis-${crypto.randomUUID()}`,
            storeKey,
            date: dateObj,
            status: 'submitted',
            counterUserId: operatorId,
            counterName: operatorName,
            submittedAt,
            version: 1,
          },
        })

    for (const row of normalized) {
      await client.dailyInventoryRecord.upsert({
        where: { sheetId_itemId: { sheetId: sh.id, itemId: row.itemId } },
        update: { intValue: row.intValue, levelValue: row.levelValue, note: row.note },
        create: {
          id: `dir-${crypto.randomUUID()}`,
          sheetId: sh.id,
          itemId: row.itemId,
          intValue: row.intValue,
          levelValue: row.levelValue,
          note: row.note,
        },
      })
    }

    const latestRecords = await client.dailyInventoryRecord.findMany({ where: { sheetId: sh.id } })
    const afterSnap = snapshotRecords(latestRecords, enabledMap)
    const au = await client.dailyInventoryAudit.create({
      data: {
        id: `dia-${crypto.randomUUID()}`,
        sheetId: sh.id,
        action,
        operatorUserId: operatorId,
        operatorName,
        reason: auditReason,
        beforeJson: beforeSnap,
        afterJson: afterSnap,
      },
    })
    return { action, sheet: sh, audit: au }
  })
}

export async function commitDailyInventoryRevise({
  db = prisma,
  tx = null,
  user,
  storeKey: rawStoreKey,
  date,
  records = [],
  reason: rawReason = '',
  expectedVersion = undefined,
  sourcePrefix = '',
  now = getShanghaiNow(),
  ensureTemplates = ensureTemplatesReady,
} = {}) {
  if (!isAdminOrDev(user)) {
    throw makeError('仅管理员或开发者可执行受控修正', 403, 'ADMIN_REQUIRED')
  }
  if (typeof ensureTemplates === 'function') await ensureTemplates()
  const storeKey = assertStoreAccess(user, rawStoreKey)
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)
  const cleanReason = String(rawReason || '').trim()
  if (cleanReason.length < 2) {
    throw makeError('受控修正必须填写不少于 2 个字的修正原因', 400, 'REASON_REQUIRED')
  }

  return runInTx(db, tx, async (client) => {
    const enabledItems = await loadEnabledStoreItems(storeKey, client)
    const enabledMap = new Map(enabledItems.map((it) => [it.id, it]))
    const normalized = validateAndNormalizeRecords(records, enabledMap)

    const existing = await client.dailyInventorySheet.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
      include: { records: true },
    })
    assertExpectedVersion(existing, expectedVersion, '盘点单')
    const beforeSnap = existing ? snapshotRecords(existing.records, enabledMap) : null
    const operatorId = user.id || ''
    const operatorName = userDisplayName(user)
    const auditReason = withAuditSource(sourcePrefix, cleanReason, '管理员受控修正', 300)

    const sh = existing
      ? await client.dailyInventorySheet.update({
          where: { id: existing.id },
          data: {
            status: 'submitted',
            submittedAt: existing.submittedAt || new Date(),
            counterUserId: existing.counterUserId || operatorId,
            counterName: existing.counterName || operatorName,
            version: { increment: 1 },
          },
        })
      : await client.dailyInventorySheet.create({
          data: {
            id: `dis-${crypto.randomUUID()}`,
            storeKey,
            date: dateObj,
            status: 'submitted',
            counterUserId: operatorId,
            counterName: operatorName,
            submittedAt: new Date(),
            version: 1,
          },
        })

    for (const row of normalized) {
      await client.dailyInventoryRecord.upsert({
        where: { sheetId_itemId: { sheetId: sh.id, itemId: row.itemId } },
        update: { intValue: row.intValue, levelValue: row.levelValue, note: row.note },
        create: {
          id: `dir-${crypto.randomUUID()}`,
          sheetId: sh.id,
          itemId: row.itemId,
          intValue: row.intValue,
          levelValue: row.levelValue,
          note: row.note,
        },
      })
    }

    const latestRecords = await client.dailyInventoryRecord.findMany({ where: { sheetId: sh.id } })
    const afterSnap = snapshotRecords(latestRecords, enabledMap)
    const au = await client.dailyInventoryAudit.create({
      data: {
        id: `dia-${crypto.randomUUID()}`,
        sheetId: sh.id,
        action: 'admin_revise',
        operatorUserId: operatorId,
        operatorName,
        reason: auditReason,
        beforeJson: beforeSnap,
        afterJson: afterSnap,
      },
    })
    return { sheet: sh, audit: au }
  })
}

export async function commitDailyCashOpening({
  db = prisma,
  tx = null,
  user,
  storeKey: rawStoreKey,
  date,
  breakdown: rawBreakdown,
  diffReason: rawDiffReason = undefined,
  reason: rawReason = '',
  expectedVersion = undefined,
  sourcePrefix = '',
  now = getShanghaiNow(),
} = {}) {
  const storeKey = assertStoreAccess(user, rawStoreKey)
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)

  if (dateStr < now.dateStr) {
    throw makeError('隔天起已自动锁定，仅管理员或开发者可通过受控修正修改', 403, 'LOCKED_PAST_DATE')
  }

  const { breakdown, cents } = normalizeCashBreakdown(rawBreakdown)

  return runInTx(db, tx, async (client) => {
    const existing = await client.dailyCashCount.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
    })
    assertExpectedVersion(existing, expectedVersion, '现金盘点单')
    const perms = evaluateCashPermissions(user, dateStr, existing, now.dateStr)
    if (!perms.canEditOpening) {
      throw makeError(perms.openingLockReason || '无权提交或修改早班现金盘点', 403, 'EDIT_FORBIDDEN')
    }

    const hasExistingClosing = existing?.closingCents !== null && existing?.closingCents !== undefined
    const nextDiffCents = hasExistingClosing ? existing.closingCents - cents : null
    const incomingDiffReason = rawDiffReason !== undefined
      ? String(rawDiffReason || '').trim().slice(0, 300)
      : (existing?.diffReason || '')

    if (nextDiffCents !== null && nextDiffCents !== 0 && incomingDiffReason.length < 2) {
      throw makeError('晚班与早班存在差额，请填写不少于 2 个字的差额原因', 400, 'DIFF_REASON_REQUIRED')
    }

    const wasSubmitted = existing?.openingCents !== null && existing?.openingCents !== undefined
    const action = wasSubmitted ? 'opening_edit' : 'opening_submit'
    const operatorId = user.id || ''
    const operatorName = userDisplayName(user)
    const beforeSnap = snapshotCashCount(existing)
    const editReason = String(rawReason || '').trim().slice(0, 200)
    const fallbackLabel = wasSubmitted ? '早班现金修改' : '早班现金点钞录入'
    const auditReason = withAuditSource(sourcePrefix, editReason, fallbackLabel, 200)

    const submittedAt = new Date()
    const saved = existing
      ? await client.dailyCashCount.update({
          where: { id: existing.id },
          data: {
            openingCents: cents,
            openingBreakdownJson: breakdown,
            openingUserId: wasSubmitted && existing.openingUserId ? existing.openingUserId : operatorId,
            openingUserName: wasSubmitted && existing.openingUserName ? existing.openingUserName : operatorName,
            openingSubmittedAt: wasSubmitted && existing.openingSubmittedAt ? existing.openingSubmittedAt : submittedAt,
            diffCents: nextDiffCents,
            diffReason: incomingDiffReason,
            version: { increment: 1 },
          },
        })
      : await client.dailyCashCount.create({
          data: {
            id: `dcc-${crypto.randomUUID()}`,
            storeKey,
            date: dateObj,
            openingCents: cents,
            openingBreakdownJson: breakdown,
            openingUserId: operatorId,
            openingUserName: operatorName,
            openingSubmittedAt: submittedAt,
            diffCents: null,
            diffReason: incomingDiffReason,
            version: 1,
          },
        })

    const au = await client.dailyCashCountAudit.create({
      data: {
        id: `dcca-${crypto.randomUUID()}`,
        cashCountId: saved.id,
        action,
        operatorUserId: operatorId,
        operatorName,
        reason: auditReason,
        beforeJson: beforeSnap,
        afterJson: snapshotCashCount(saved),
      },
    })
    return { action, row: saved, audit: au }
  })
}

export async function commitDailyCashClosing({
  db = prisma,
  tx = null,
  user,
  storeKey: rawStoreKey,
  date,
  breakdown: rawBreakdown,
  diffReason: rawDiffReason = '',
  reason: rawReason = '',
  expectedVersion = undefined,
  sourcePrefix = '',
  now = getShanghaiNow(),
} = {}) {
  const storeKey = assertStoreAccess(user, rawStoreKey)
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)

  if (dateStr < now.dateStr) {
    throw makeError('隔天起已自动锁定，仅管理员或开发者可通过受控修正修改', 403, 'LOCKED_PAST_DATE')
  }

  const { breakdown, cents } = normalizeCashBreakdown(rawBreakdown)

  return runInTx(db, tx, async (client) => {
    const existing = await client.dailyCashCount.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
    })
    assertExpectedVersion(existing, expectedVersion, '现金盘点单')
    const perms = evaluateCashPermissions(user, dateStr, existing, now.dateStr)
    if (!perms.canEditClosing) {
      throw makeError(perms.closingLockReason || '无权提交或修改晚班现金盘点', 403, 'EDIT_FORBIDDEN')
    }

    const hasExistingOpening = existing?.openingCents !== null && existing?.openingCents !== undefined
    const nextDiffCents = hasExistingOpening ? cents - existing.openingCents : null
    const nextDiffReason = String(rawDiffReason ?? '').trim().slice(0, 300)

    if (nextDiffCents !== null && nextDiffCents !== 0 && nextDiffReason.length < 2) {
      throw makeError('晚班与早班存在差额，请填写不少于 2 个字的差额原因', 400, 'DIFF_REASON_REQUIRED')
    }

    const wasSubmitted = existing?.closingCents !== null && existing?.closingCents !== undefined
    const action = wasSubmitted ? 'closing_edit' : 'closing_submit'
    const operatorId = user.id || ''
    const operatorName = userDisplayName(user)
    const beforeSnap = snapshotCashCount(existing)
    const editReason = String(rawReason || '').trim().slice(0, 200)
    const baseReason = editReason || (nextDiffCents !== null && nextDiffCents !== 0 ? `差额说明：${nextDiffReason}` : '')
    const fallbackLabel = wasSubmitted ? '晚班现金修改' : '晚班现金点钞录入'
    const auditReason = withAuditSource(sourcePrefix, baseReason, fallbackLabel, 200)

    const submittedAt = new Date()
    const saved = existing
      ? await client.dailyCashCount.update({
          where: { id: existing.id },
          data: {
            closingCents: cents,
            closingBreakdownJson: breakdown,
            closingUserId: wasSubmitted && existing.closingUserId ? existing.closingUserId : operatorId,
            closingUserName: wasSubmitted && existing.closingUserName ? existing.closingUserName : operatorName,
            closingSubmittedAt: wasSubmitted && existing.closingSubmittedAt ? existing.closingSubmittedAt : submittedAt,
            diffCents: nextDiffCents,
            diffReason: nextDiffReason,
            version: { increment: 1 },
          },
        })
      : await client.dailyCashCount.create({
          data: {
            id: `dcc-${crypto.randomUUID()}`,
            storeKey,
            date: dateObj,
            closingCents: cents,
            closingBreakdownJson: breakdown,
            closingUserId: operatorId,
            closingUserName: operatorName,
            closingSubmittedAt: submittedAt,
            diffCents: null,
            diffReason: nextDiffReason,
            version: 1,
          },
        })

    const au = await client.dailyCashCountAudit.create({
      data: {
        id: `dcca-${crypto.randomUUID()}`,
        cashCountId: saved.id,
        action,
        operatorUserId: operatorId,
        operatorName,
        reason: auditReason,
        beforeJson: beforeSnap,
        afterJson: snapshotCashCount(saved),
      },
    })
    return { action, row: saved, audit: au }
  })
}

export async function commitDailyCashRevise({
  db = prisma,
  tx = null,
  user,
  storeKey: rawStoreKey,
  date,
  openingBreakdown = undefined,
  closingBreakdown = undefined,
  diffReason: rawDiffReason = undefined,
  reviseReason: rawReviseReason = '',
  expectedVersion = undefined,
  sourcePrefix = '',
  now = getShanghaiNow(),
} = {}) {
  if (!isAdminOrDev(user)) {
    throw makeError('仅管理员或开发者可执行受控修正', 403, 'ADMIN_REQUIRED')
  }
  const storeKey = assertStoreAccess(user, rawStoreKey)
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  assertNotFutureDate(dateStr, now.dateStr)

  const reviseReason = String(rawReviseReason || '').trim()
  if (reviseReason.length < 2) {
    throw makeError('受控修正必须填写不少于 2 个字的修正原因', 400, 'REASON_REQUIRED')
  }

  const hasOpeningInput = openingBreakdown !== undefined && openingBreakdown !== null
  const hasClosingInput = closingBreakdown !== undefined && closingBreakdown !== null
  const openingParsed = hasOpeningInput ? normalizeCashBreakdown(openingBreakdown) : null
  const closingParsed = hasClosingInput ? normalizeCashBreakdown(closingBreakdown) : null

  return runInTx(db, tx, async (client) => {
    const existing = await client.dailyCashCount.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
    })
    assertExpectedVersion(existing, expectedVersion, '现金盘点单')
    if (!hasOpeningInput && !hasClosingInput && !existing) {
      throw makeError('请至少填写早班或晚班点钞张数', 400, 'EMPTY_CASH_REVISE')
    }

    const nextOpeningCents = openingParsed ? openingParsed.cents : (existing?.openingCents ?? null)
    const nextOpeningBreakdown = openingParsed ? openingParsed.breakdown : (existing?.openingBreakdownJson ?? null)
    const nextClosingCents = closingParsed ? closingParsed.cents : (existing?.closingCents ?? null)
    const nextClosingBreakdown = closingParsed ? closingParsed.breakdown : (existing?.closingBreakdownJson ?? null)

    const nextDiffCents = nextOpeningCents !== null && nextClosingCents !== null
      ? nextClosingCents - nextOpeningCents
      : null
    const nextDiffReason = rawDiffReason !== undefined
      ? String(rawDiffReason || '').trim().slice(0, 300)
      : (existing?.diffReason || '')

    if (nextDiffCents !== null && nextDiffCents !== 0 && nextDiffReason.length < 2) {
      throw makeError('晚班与早班存在差额，请填写不少于 2 个字的差额原因', 400, 'DIFF_REASON_REQUIRED')
    }

    const operatorId = user.id || ''
    const operatorName = userDisplayName(user)
    const beforeSnap = snapshotCashCount(existing)
    const auditReason = withAuditSource(sourcePrefix, reviseReason, '现金管理员受控修正', 300)

    const nowTime = new Date()
    const saved = existing
      ? await client.dailyCashCount.update({
          where: { id: existing.id },
          data: {
            openingCents: nextOpeningCents,
            openingBreakdownJson: nextOpeningBreakdown,
            openingUserId: openingParsed && !existing.openingUserId ? operatorId : existing.openingUserId,
            openingUserName: openingParsed && !existing.openingUserName ? operatorName : existing.openingUserName,
            openingSubmittedAt: openingParsed && !existing.openingSubmittedAt ? nowTime : existing.openingSubmittedAt,
            closingCents: nextClosingCents,
            closingBreakdownJson: nextClosingBreakdown,
            closingUserId: closingParsed && !existing.closingUserId ? operatorId : existing.closingUserId,
            closingUserName: closingParsed && !existing.closingUserName ? operatorName : existing.closingUserName,
            closingSubmittedAt: closingParsed && !existing.closingSubmittedAt ? nowTime : existing.closingSubmittedAt,
            diffCents: nextDiffCents,
            diffReason: nextDiffReason,
            version: { increment: 1 },
          },
        })
      : await client.dailyCashCount.create({
          data: {
            id: `dcc-${crypto.randomUUID()}`,
            storeKey,
            date: dateObj,
            openingCents: nextOpeningCents,
            openingBreakdownJson: nextOpeningBreakdown,
            openingUserId: openingParsed ? operatorId : '',
            openingUserName: openingParsed ? operatorName : '',
            openingSubmittedAt: openingParsed ? nowTime : null,
            closingCents: nextClosingCents,
            closingBreakdownJson: nextClosingBreakdown,
            closingUserId: closingParsed ? operatorId : '',
            closingUserName: closingParsed ? operatorName : '',
            closingSubmittedAt: closingParsed ? nowTime : null,
            diffCents: nextDiffCents,
            diffReason: nextDiffReason,
            version: 1,
          },
        })

    const au = await client.dailyCashCountAudit.create({
      data: {
        id: `dcca-${crypto.randomUUID()}`,
        cashCountId: saved.id,
        action: 'admin_revise',
        operatorUserId: operatorId,
        operatorName,
        reason: auditReason,
        beforeJson: beforeSnap,
        afterJson: snapshotCashCount(saved),
      },
    })
    return { row: saved, audit: au }
  })
}

// ---------------- 4. 保存草稿 ----------------
dailyInventoryRouter.post('/daily-inventory/draft', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const { savedCount, sheet } = await commitDailyInventoryDraft({
    user: req.user,
    storeKey: req.body?.storeKey,
    date: req.body?.date,
    records: req.body?.records || [],
  })

  res.json({
    ok: true,
    savedCount,
    sheet: {
      id: sheet.id,
      storeKey: sheet.storeKey,
      date: formatDateOnly(sheet.date),
      status: sheet.status,
      counterName: sheet.counterName,
      updatedAt: sheet.updatedAt.toISOString(),
    },
  })
}))

// ---------------- 5. 提交盘点（含当天修改留痕 + 最早时间软提醒） ----------------
dailyInventoryRouter.post('/daily-inventory/submit', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const { action, sheet, audit } = await commitDailyInventorySubmit({
    user: req.user,
    storeKey: req.body?.storeKey,
    date: req.body?.date,
    records: req.body?.records || [],
    earlyConfirmed: req.body?.earlyConfirmed === true,
    reason: req.body?.reason,
  })

  res.json({
    ok: true,
    action,
    sheet: {
      id: sheet.id,
      storeKey: sheet.storeKey,
      date: formatDateOnly(sheet.date),
      status: sheet.status,
      counterUserId: sheet.counterUserId,
      counterName: sheet.counterName,
      submittedAt: sheet.submittedAt ? sheet.submittedAt.toISOString() : null,
      version: sheet.version,
    },
    audit: {
      id: audit.id,
      action: audit.action,
      operatorName: audit.operatorName,
      reason: audit.reason,
      createdAt: audit.createdAt.toISOString(),
    },
  })
}))

// ---------------- 6. 隔天受控修正（仅 developer / admin，必填修正原因 >= 2 字） ----------------
dailyInventoryRouter.post('/daily-inventory/revise', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const { sheet, audit } = await commitDailyInventoryRevise({
    user: req.user,
    storeKey: req.body?.storeKey,
    date: req.body?.date,
    records: req.body?.records || [],
    reason: req.body?.reason,
  })

  res.json({
    ok: true,
    sheet: {
      id: sheet.id,
      storeKey: sheet.storeKey,
      date: formatDateOnly(sheet.date),
      status: sheet.status,
      counterName: sheet.counterName,
      submittedAt: sheet.submittedAt ? sheet.submittedAt.toISOString() : null,
      version: sheet.version,
    },
    audit: {
      id: audit.id,
      action: audit.action,
      operatorName: audit.operatorName,
      reason: audit.reason,
      createdAt: audit.createdAt.toISOString(),
    },
  })
}))

// ---------------- 7. 盘点总览（多店状态 + 缺货/偏低红榜） ----------------
export async function buildDailyInventoryOverview({
  user,
  date = '',
  storeKey = '',
  includeInTransit = false,
  now = getShanghaiNow(),
  db = prisma,
  ensureTemplates = ensureTemplatesReady,
} = {}) {
  if (!isOverviewRole(user)) {
    throw makeError('无权查看盘点总览', 403, 'OVERVIEW_FORBIDDEN')
  }
  await ensureTemplates()
  const { dateStr, dateObj } = parseDateStr(date, now.dateStr)
  let stores = await accessibleStoresFor(user, db)
  const requestedStoreKey = String(storeKey || '').trim()
  if (requestedStoreKey) {
    assertStoreAccess(user, requestedStoreKey)
    stores = stores.filter((s) => s.key === requestedStoreKey)
  }

  const storeSummaries = []
  const alerts = []
  const candyInTransit = []

  for (const s of stores) {
    const [enabledItems, cfg, sheet, cashRow] = await Promise.all([
      loadEnabledStoreItems(s.key, db),
      db.dailyInventoryStoreConfig.findUnique({ where: { storeKey: s.key } }),
      db.dailyInventorySheet.findUnique({
        where: { storeKey_date: { storeKey: s.key, date: dateObj } },
        include: { records: true },
      }),
      db.dailyCashCount.findUnique({
        where: { storeKey_date: { storeKey: s.key, date: dateObj } },
      }),
    ])

    let inTransitMap = new Map()
    if (includeInTransit) {
      const inventoryItemIds = enabledItems.map((it) => it.inventoryItemId).filter(Boolean)
      const categoryCodeByItemId = new Map()
      for (const it of enabledItems) {
        if (it.inventoryItemId && it.category?.code) {
          categoryCodeByItemId.set(it.inventoryItemId, it.category.code)
        }
      }
      inTransitMap = await loadStoreProcurementInTransit(s.key, inventoryItemIds, db, {
        categoryCodeByItemId,
      })
    }

    const recMap = new Map((sheet?.records || []).map((r) => [r.itemId, r]))
    let filledCount = 0
    let outCount = 0
    let lowCount = 0
    let transferableAlertCount = 0
    let nonTransferableAlertCount = 0
    const catSums = {}

    for (const it of enabledItems) {
      const rec = recMap.get(it.id)
      const hasValue = rec && (it.inputType === 'level' ? rec.levelValue !== null : rec.intValue !== null)
      if (hasValue) filledCount += 1
      if (it.category.showSum && it.inputType === 'integer') {
        catSums[it.category.name] = (catSums[it.category.name] || 0) + (rec?.intValue || 0)
      }
      const inTransit = includeInTransit && it.inventoryItemId ? inTransitMap.get(it.inventoryItemId) : null
      const hasInTransit = Boolean(inTransit && inTransit.quantity > 0)
      const inTransitUnit = hasInTransit
        ? normalizeDailyInventoryUnit(it.category.code, inTransit.unit || it.unit)
        : ''
      if (includeInTransit && it.category.code === 'candy_box' && hasInTransit) {
        candyInTransit.push({
          storeKey: s.key,
          storeName: s.name,
          itemId: it.id,
          itemName: it.name,
          inTransitQty: inTransit.quantity,
          inTransitQtyText: inTransit.quantityText,
          inTransitUnit: '箱',
          inTransitOrderCount: inTransit.orderCount,
        })
      }
      if (hasValue) {
        const flag = isLowOrOut(it, rec)
        if (flag.isOut) outCount += 1
        if (flag.isLow) lowCount += 1
        if (flag.isOut || flag.isLow) {
          const effectiveUnit = normalizeDailyInventoryUnit(it.category.code, it.unit)
          const replenishment = computeReplenishment({ ...it, unit: effectiveUnit }, rec)
          if (replenishment?.transferable) transferableAlertCount += 1
          else nonTransferableAlertCount += 1
          alerts.push({
            storeKey: s.key,
            storeName: s.name,
            categoryCode: it.category.code,
            categoryName: it.category.name,
            itemId: it.id,
            itemName: it.name,
            unit: effectiveUnit,
            inputType: it.inputType,
            targetStock: it.targetStock ?? null,
            inventoryItemId: it.inventoryItemId || null,
            inventoryItem: serializeInventoryItemSummary(it.inventoryItem),
            value: it.inputType === 'level' ? rec.levelValue : rec.intValue,
            valueText: it.inputType === 'level' ? levelLabel(rec.levelValue) : `${rec.intValue}${effectiveUnit}`,
            severity: flag.isOut ? 'out' : 'low',
            replenishment,
            ...(includeInTransit
              ? {
                  inTransitQty: hasInTransit ? inTransit.quantity : 0,
                  inTransitQtyText: hasInTransit ? inTransit.quantityText : '',
                  inTransitUnit,
                  inTransitOrderCount: hasInTransit ? inTransit.orderCount : 0,
                }
              : {}),
          })
        }
      }
    }

    storeSummaries.push({
      storeKey: s.key,
      storeName: s.name,
      earliestTime: cfg?.earliestTime || STORE_EARLIEST_TIMES[s.key] || '21:45',
      status: sheet?.status || 'none',
      counterName: sheet?.counterName || '',
      submittedAt: sheet?.submittedAt ? sheet.submittedAt.toISOString() : null,
      totalItems: enabledItems.length,
      filledCount,
      outCount,
      lowCount,
      transferableAlertCount,
      nonTransferableAlertCount,
      catSums,
      cash: serializeCashSummary(cashRow),
    })
  }

  alerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'out' ? -1 : 1
    return a.storeName.localeCompare(b.storeName, 'zh-CN') || a.categoryName.localeCompare(b.categoryName, 'zh-CN')
  })

  return {
    ok: true,
    date: dateStr,
    serverTime: now,
    stores: storeSummaries,
    alerts,
    ...(includeInTransit ? { candyInTransit } : {}),
  }
}

dailyInventoryRouter.get('/daily-inventory/overview', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const payload = await buildDailyInventoryOverview({
    user: req.user,
    date: req.query.date,
    includeInTransit: false,
  })
  res.json(payload)
}))

// ---------------- 8. 导出 Excel / CSV（宽表：行=分类+品项+小计，列=日期） ----------------
dailyInventoryRouter.get('/daily-inventory/export', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  if (!isOverviewRole(req.user)) throw makeError('无权导出盘点数据', 403)
  await ensureTemplatesReady()
  const now = getShanghaiNow()
  const storeKey = assertStoreAccess(req.user, req.query.storeKey)
  const { dateStr: fromStr, dateObj: fromObj } = parseDateStr(req.query.from, now.dateStr)
  const { dateStr: toStr, dateObj: toObj } = parseDateStr(req.query.to, now.dateStr)
  if (fromStr > toStr) throw makeError('开始日期不能晚于结束日期', 400)
  const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx'

  const [enabledItems, sheets, storeRow] = await Promise.all([
    loadEnabledStoreItems(storeKey),
    prisma.dailyInventorySheet.findMany({
      where: { storeKey, date: { gte: fromObj, lte: toObj } },
      orderBy: { date: 'asc' },
      include: { records: true },
    }),
    prisma.store.findUnique({ where: { key: storeKey }, select: { name: true } }),
  ])
  const sName = storeRow?.name || fixedStoreName(storeKey, storeKey)

  const dates = []
  const cur = new Date(fromObj)
  while (cur <= toObj && dates.length < 93) {
    dates.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }

  const sheetByDate = new Map(sheets.map((sh) => [formatDateOnly(sh.date), sh]))
  const header = ['分类', '品项', '单位', ...dates]
  const matrix = [header]
  matrix.push([
    '盘点人',
    '',
    '',
    ...dates.map((d) => {
      const sh = sheetByDate.get(d)
      if (!sh) return ''
      return sh.status === 'submitted' ? (sh.counterName || '已提交') : `${sh.counterName || ''}(草稿)`
    }),
  ])

  const catGroups = new Map()
  for (const it of enabledItems) {
    if (!catGroups.has(it.categoryId)) catGroups.set(it.categoryId, { cat: it.category, items: [] })
    catGroups.get(it.categoryId).items.push(it)
  }

  for (const { cat, items } of catGroups.values()) {
    for (const it of items) {
      matrix.push([
        cat.name,
        it.name,
        it.inputType === 'level' ? '三档' : normalizeDailyInventoryUnit(cat.code, it.unit),
        ...dates.map((d) => {
          const sh = sheetByDate.get(d)
          const rec = sh?.records?.find((r) => r.itemId === it.id)
          if (!rec) return ''
          if (it.inputType === 'level') return rec.levelValue !== null ? `${levelLabel(rec.levelValue)}(${rec.levelValue})` : ''
          return rec.intValue !== null ? rec.intValue : ''
        }),
      ])
    }
    if (cat.showSum) {
      matrix.push([
        cat.name,
        '合计',
        '',
        ...dates.map((d) => {
          const sh = sheetByDate.get(d)
          if (!sh) return ''
          let sum = 0
          let any = false
          for (const it of items) {
            if (it.inputType !== 'integer') continue
            const rec = sh.records.find((r) => r.itemId === it.id)
            if (rec && rec.intValue !== null) {
              sum += rec.intValue
              any = true
            }
          }
          return any ? sum : ''
        }),
      ])
    }
  }

  const filenameBase = `每日盘点-${sName}-${fromStr}_${toStr}`
  if (format === 'csv') {
    const csvBody = matrix
      .map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n')
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.csv')}`)
    return res.send('\uFEFF' + csvBody)
  }

  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet(matrix)
  XLSX.utils.book_append_sheet(wb, ws, sName.slice(0, 31))
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.xlsx')}`)
  return res.send(buf)
}))

// ---------------- 8.5 单店周期在线预览（库存矩阵 + 现金按日明细，上限 62 天） ----------------
dailyInventoryRouter.get('/daily-inventory/history-preview', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  if (!isOverviewRole(req.user)) throw makeError('无权查看盘点周期预览', 403, 'OVERVIEW_FORBIDDEN')

  const now = getShanghaiNow()
  const storeKey = assertStoreAccess(req.user, req.query.storeKey)
  const { dateStr: fromStr, dateObj: fromObj } = parseDateStr(req.query.from, now.dateStr)
  const { dateStr: toStr, dateObj: toObj } = parseDateStr(req.query.to, now.dateStr)
  if (fromStr > toStr) throw makeError('开始日期不能晚于结束日期', 400)
  const daySpan = Math.floor((toObj.getTime() - fromObj.getTime()) / 86400000) + 1
  if (daySpan > 62) {
    throw makeError('在线预览单次最多查看 62 天，更长周期请导出 Excel', 400, 'RANGE_TOO_LARGE')
  }

  const type = String(req.query.type || 'inventory').toLowerCase() === 'cash' ? 'cash' : 'inventory'
  const storeRow = await prisma.store.findUnique({ where: { key: storeKey }, select: { name: true } })
  const storeName = storeRow?.name || fixedStoreName(storeKey, storeKey)

  if (type === 'cash') {
    const rawRows = await prisma.dailyCashCount.findMany({
      where: { storeKey, date: { gte: fromObj, lte: toObj } },
      orderBy: { date: 'desc' },
    })
    const rows = rawRows
      .map(serializeCashCount)
      .filter((r) => r && r.status !== 'none')

    let completedDays = 0
    let totalDiffCents = 0
    let diffDays = 0
    for (const r of rows) {
      if (r.status === 'completed') completedDays += 1
      if (r.diffCents !== null && r.diffCents !== undefined) {
        totalDiffCents += r.diffCents
        if (r.diffCents !== 0) diffDays += 1
      }
    }

    return res.json({
      ok: true,
      type: 'cash',
      storeKey,
      storeName,
      from: fromStr,
      to: toStr,
      summary: {
        recordedDays: rows.length,
        completedDays,
        totalDiffCents,
        diffDays,
      },
      rows,
    })
  }

  await ensureTemplatesReady()
  const [enabledItems, sheets] = await Promise.all([
    loadEnabledStoreItems(storeKey),
    prisma.dailyInventorySheet.findMany({
      where: { storeKey, date: { gte: fromObj, lte: toObj } },
      orderBy: { date: 'asc' },
      include: { records: true },
    }),
  ])

  const dates = []
  const cur = new Date(fromObj)
  while (cur <= toObj && dates.length < 62) {
    dates.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }

  const sheetByDate = new Map()
  const sheetsByDate = {}
  for (const sh of sheets) {
    const dStr = formatDateOnly(sh.date)
    const recMap = new Map((sh.records || []).map((r) => [r.itemId, r]))
    sheetByDate.set(dStr, { sheet: sh, recMap })
  }
  for (const d of dates) {
    const entry = sheetByDate.get(d)
    sheetsByDate[d] = {
      status: entry?.sheet?.status || 'none',
      counterName: entry?.sheet?.counterName || '',
    }
  }

  const catGroups = new Map()
  for (const it of enabledItems) {
    const cat = it.category
    if (!catGroups.has(cat.id)) {
      catGroups.set(cat.id, {
        id: cat.id,
        code: cat.code,
        name: cat.name,
        sortOrder: cat.sortOrder,
        showSum: Boolean(cat.showSum),
        hintText: normalizeDailyInventoryHintText(cat.code, cat.hintText),
        items: [],
        sumsByDate: cat.showSum ? {} : undefined,
      })
    }
    const valuesByDate = {}
    let hasAlertInRange = false
    for (const d of dates) {
      const rec = sheetByDate.get(d)?.recMap?.get(it.id) || null
      const hasVal = rec && (it.inputType === 'level' ? rec.levelValue !== null && rec.levelValue !== undefined : rec.intValue !== null && rec.intValue !== undefined)
      if (!hasVal) {
        valuesByDate[d] = { value: null, text: '—', severity: 'empty' }
        continue
      }
      const flag = isLowOrOut(it, rec)
      const severity = flag.isOut ? 'out' : flag.isLow ? 'low' : 'ok'
      if (flag.isOut || flag.isLow) hasAlertInRange = true
      const value = it.inputType === 'level' ? rec.levelValue : rec.intValue
      const text = it.inputType === 'level'
        ? (rec.levelValue === 2 ? '充足' : rec.levelValue === 1 ? '偏低' : '缺货')
        : String(rec.intValue)
      valuesByDate[d] = { value, text, severity }
    }

    catGroups.get(cat.id).items.push({
      id: it.id,
      name: it.name,
      unit: normalizeDailyInventoryUnit(cat.code, it.unit),
      inputType: it.inputType,
      lowThreshold: it.lowThreshold ?? null,
      hasAlertInRange,
      valuesByDate,
    })
  }

  for (const cat of catGroups.values()) {
    if (!cat.showSum) continue
    for (const d of dates) {
      let sum = 0
      let any = false
      for (const it of cat.items) {
        if (it.inputType !== 'integer') continue
        const cell = it.valuesByDate[d]
        if (cell && cell.value !== null && cell.value !== undefined) {
          sum += Number(cell.value)
          any = true
        }
      }
      cat.sumsByDate[d] = any ? sum : null
    }
  }

  return res.json({
    ok: true,
    type: 'inventory',
    storeKey,
    storeName,
    from: fromStr,
    to: toStr,
    dates,
    sheetsByDate,
    categories: [...catGroups.values()],
  })
}))

async function listSelectableMasterItems(db = prisma) {
  const rows = await db.inventoryItem.findMany({
    where: {
      category: { in: ['product', 'material'] },
      // 默认过滤掉未分类且停用的僵尸 SKU（保留已开启调拨或仍在用的商品/物料）
      NOT: {
        productCategoryId: null,
        isActive: false,
        transferEnabled: false,
      },
    },
    select: INVENTORY_ITEM_SELECT,
    orderBy: [
      { transferEnabled: 'desc' },
      { category: 'asc' },
      { name: 'asc' },
    ],
    take: 1000,
  })
  return rows.map(serializeInventoryItemSummary)
}

// ---------------- 9. 模板配置（仅 developer / admin） ----------------
dailyInventoryRouter.get('/daily-inventory/master-items', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  if (!isAdminOrDev(req.user)) throw makeError('仅管理员或开发者可查看可选商品主档', 403, 'ADMIN_REQUIRED')
  const rows = await listSelectableMasterItems()
  res.json({ ok: true, rows })
}))

dailyInventoryRouter.get('/daily-inventory/config', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  if (!isAdminOrDev(req.user)) throw makeError('仅管理员或开发者可查看模板配置', 403, 'ADMIN_REQUIRED')
  await ensureTemplatesReady()

  const [stores, categories, items, storeConfigs, masterItems] = await Promise.all([
    listOperatingStores(),
    prisma.dailyInventoryCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    prisma.dailyInventoryItem.findMany({
      include: {
        category: { select: { code: true } },
        inventoryItem: { select: INVENTORY_ITEM_SELECT },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.dailyInventoryStoreConfig.findMany(),
    listSelectableMasterItems(),
  ])

  for (const s of stores) {
    if (!storeConfigs.some((c) => c.storeKey === s.key)) {
      await ensureStoreDailyInventoryInitialized(s.key)
    }
  }
  const freshStoreConfigs = await prisma.dailyInventoryStoreConfig.findMany()
  const freshStoreItems = await prisma.dailyInventoryStoreItem.findMany()

  const serializedItems = items.map((it) => {
    const transferMeta = evaluateTransferability(it)
    return {
      id: it.id,
      categoryId: it.categoryId,
      name: it.name,
      unit: normalizeDailyInventoryUnit(it.category?.code, it.unit),
      inputType: it.inputType,
      lowThreshold: it.lowThreshold,
      targetStock: it.targetStock ?? null,
      inventoryItemId: it.inventoryItemId || null,
      inventoryItem: serializeInventoryItemSummary(it.inventoryItem),
      transferable: transferMeta.transferable,
      nonTransferReason: transferMeta.nonTransferReason,
      sortOrder: it.sortOrder,
      isActive: it.isActive,
      createdAt: it.createdAt,
      updatedAt: it.updatedAt,
    }
  })

  res.json({
    ok: true,
    stores,
    categories: categories.map((cat) => ({
      ...cat,
      hintText: normalizeDailyInventoryHintText(cat.code, cat.hintText),
    })),
    items: serializedItems,
    masterItems,
    storeConfigs: freshStoreConfigs,
    storeItems: freshStoreItems,
  })
}))

dailyInventoryRouter.put('/daily-inventory/config', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  if (!isAdminOrDev(req.user)) throw makeError('仅管理员或开发者可修改模板配置', 403, 'ADMIN_REQUIRED')
  await ensureTemplatesReady()

  const body = req.body || {}
  const action = String(body.action || '').trim()

  if (action === 'upsert_category') {
    const id = String(body.id || '').trim()
    const name = String(body.name || '').trim().slice(0, 40)
    if (!name) throw makeError('分类名称不能为空', 400)
    const sortOrder = Number.isFinite(Number(body.sortOrder)) ? Math.round(Number(body.sortOrder)) : 100
    const showSum = Boolean(body.showSum)
    const hintText = String(body.hintText || '').trim().slice(0, 200)
    const isActive = body.isActive !== false
    if (id) {
      const updated = await prisma.dailyInventoryCategory.update({
        where: { id },
        data: { name, sortOrder, showSum, hintText, isActive },
      })
      return res.json({ ok: true, category: updated })
    }
    const code = String(body.code || `cat_${Date.now().toString(36)}`).trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)
    const created = await prisma.dailyInventoryCategory.create({
      data: { id: `dic-${crypto.randomUUID().slice(0, 12)}`, code, name, sortOrder, showSum, hintText, isActive },
    })
    return res.json({ ok: true, category: created })
  }

  if (action === 'upsert_item') {
    const id = String(body.id || '').trim()
    const categoryId = String(body.categoryId || '').trim()
    const name = String(body.name || '').trim().slice(0, 60)
    if (!categoryId || !name) throw makeError('分类与品项名称不能为空', 400)
    const unit = String(body.unit || '').trim().slice(0, 20)
    const inputType = body.inputType === 'level' ? 'level' : 'integer'
    const lowThreshold = body.lowThreshold === '' || body.lowThreshold === null || body.lowThreshold === undefined
      ? null
      : Math.max(0, Math.round(Number(body.lowThreshold) || 0))
    let targetStock = null
    if (inputType === 'integer' && body.targetStock !== '' && body.targetStock !== null && body.targetStock !== undefined) {
      const parsedTarget = Number(body.targetStock)
      if (!Number.isInteger(parsedTarget) || parsedTarget < 1 || parsedTarget > 999999) {
        throw makeError('建议安全库存必须为 1–999999 的正整数', 400)
      }
      targetStock = parsedTarget
    }
    const rawInventoryItemId = body.inventoryItemId === null || body.inventoryItemId === undefined
      ? ''
      : String(body.inventoryItemId).trim()
    let inventoryItemId = null
    if (rawInventoryItemId) {
      const master = await prisma.inventoryItem.findUnique({
        where: { id: rawInventoryItemId },
        select: { id: true, category: true },
      })
      if (!master) throw makeError('关联的商品中心 SKU 不存在', 404)
      inventoryItemId = master.id
    }
    const sortOrder = Number.isFinite(Number(body.sortOrder)) ? Math.round(Number(body.sortOrder)) : 100
    const isActive = body.isActive !== false
    if (id) {
      const updated = await prisma.dailyInventoryItem.update({
        where: { id },
        data: { categoryId, name, unit, inputType, lowThreshold, targetStock, inventoryItemId, sortOrder, isActive },
        include: { category: { select: { code: true } }, inventoryItem: { select: INVENTORY_ITEM_SELECT } },
      })
      const transferMeta = evaluateTransferability(updated)
      return res.json({
        ok: true,
        item: {
          ...updated,
          inventoryItem: serializeInventoryItemSummary(updated.inventoryItem),
          transferable: transferMeta.transferable,
          nonTransferReason: transferMeta.nonTransferReason,
        },
      })
    }
    const created = await prisma.dailyInventoryItem.create({
      data: {
        id: `dii-${crypto.randomUUID().slice(0, 12)}`,
        categoryId,
        name,
        unit,
        inputType,
        lowThreshold,
        targetStock,
        inventoryItemId,
        sortOrder,
        isActive,
      },
      include: { category: { select: { code: true } }, inventoryItem: { select: INVENTORY_ITEM_SELECT } },
    })
    const transferMeta = evaluateTransferability(created)
    return res.json({
      ok: true,
      item: {
        ...created,
        inventoryItem: serializeInventoryItemSummary(created.inventoryItem),
        transferable: transferMeta.transferable,
        nonTransferReason: transferMeta.nonTransferReason,
      },
    })
  }

  if (action === 'update_store_config') {
    const storeKey = String(body.storeKey || '').trim()
    const earliestTime = String(body.earliestTime || '').trim()
    if (!storeKey) throw makeError('门店不能为空', 400)
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(earliestTime)) {
      throw makeError('最早盘点时间格式应为 HH:mm（如 20:45）', 400)
    }
    const cfg = await prisma.dailyInventoryStoreConfig.upsert({
      where: { storeKey },
      update: { earliestTime },
      create: { id: `disc-${storeKey}`, storeKey, earliestTime },
    })
    return res.json({ ok: true, storeConfig: cfg })
  }

  if (action === 'update_store_items') {
    const storeKey = String(body.storeKey || '').trim()
    const items = Array.isArray(body.items) ? body.items : []
    if (!storeKey) throw makeError('门店不能为空', 400)
    await prisma.$transaction(async (tx) => {
      for (const row of items) {
        const itemId = String(row?.itemId || '').trim()
        if (!itemId) continue
        const enabled = Boolean(row.enabled)
        const sortOrderOverride = row.sortOrderOverride === '' || row.sortOrderOverride === null || row.sortOrderOverride === undefined
          ? null
          : Math.round(Number(row.sortOrderOverride))
        await tx.dailyInventoryStoreItem.upsert({
          where: { storeKey_itemId: { storeKey, itemId } },
          update: { enabled, sortOrderOverride },
          create: {
            id: `disi-${storeKey}-${itemId}`,
            storeKey,
            itemId,
            enabled,
            sortOrderOverride,
          },
        })
      }
    })
    return res.json({ ok: true, updatedCount: items.length })
  }

  throw makeError('不支持的配置操作类型', 400)
}))

// ---------------- 10. 每日现金盘点（早班开档 + 晚班闭店 · 面额点钞） ----------------

dailyInventoryRouter.get('/daily-inventory/cash', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const now = getShanghaiNow()
  const stores = await accessibleStoresFor(req.user)
  const defaultStore = stores[0]?.key || ''
  const storeKey = assertStoreAccess(req.user, req.query.storeKey || defaultStore)
  const { dateStr, dateObj } = parseDateStr(req.query.date, now.dateStr)

  const [cashRow, prevClosingRow] = await Promise.all([
    prisma.dailyCashCount.findUnique({
      where: { storeKey_date: { storeKey, date: dateObj } },
      include: {
        audits: { orderBy: { createdAt: 'desc' }, take: 20 },
      },
    }),
    prisma.dailyCashCount.findFirst({
      where: { storeKey, date: { lt: dateObj }, closingCents: { not: null } },
      orderBy: { date: 'desc' },
    }),
  ])

  const permissions = evaluateCashPermissions(req.user, dateStr, cashRow, now.dateStr)
  res.json({
    ok: true,
    storeKey,
    storeName: stores.find((s) => s.key === storeKey)?.name || fixedStoreName(storeKey, storeKey),
    date: dateStr,
    serverTime: now,
    stores,
    denominations: CASH_DENOMINATIONS,
    permissions,
    cashCount: serializeCashCount(cashRow),
    previousClosing: prevClosingRow
      ? {
          date: formatDateOnly(prevClosingRow.date),
          closingCents: prevClosingRow.closingCents,
          closingBreakdown: normalizeStoredBreakdown(prevClosingRow.closingBreakdownJson),
          closingUserName: prevClosingRow.closingUserName || '',
        }
      : null,
    audits: (cashRow?.audits || []).map((a) => ({
      id: a.id,
      action: a.action,
      operatorName: a.operatorName,
      reason: a.reason,
      beforeJson: a.beforeJson,
      afterJson: a.afterJson,
      createdAt: a.createdAt.toISOString(),
    })),
  })
}))

dailyInventoryRouter.post('/daily-inventory/cash/opening', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const { action, row, audit } = await commitDailyCashOpening({
    user: req.user,
    storeKey: req.body?.storeKey,
    date: req.body?.date,
    breakdown: req.body?.breakdown,
    diffReason: req.body?.diffReason,
    reason: req.body?.reason,
  })

  res.json({
    ok: true,
    action,
    cashCount: serializeCashCount(row),
    audit: {
      id: audit.id,
      action: audit.action,
      operatorName: audit.operatorName,
      reason: audit.reason,
      createdAt: audit.createdAt.toISOString(),
    },
  })
}))

dailyInventoryRouter.post('/daily-inventory/cash/closing', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const { action, row, audit } = await commitDailyCashClosing({
    user: req.user,
    storeKey: req.body?.storeKey,
    date: req.body?.date,
    breakdown: req.body?.breakdown,
    diffReason: req.body?.diffReason,
    reason: req.body?.reason,
  })

  res.json({
    ok: true,
    action,
    cashCount: serializeCashCount(row),
    audit: {
      id: audit.id,
      action: audit.action,
      operatorName: audit.operatorName,
      reason: audit.reason,
      createdAt: audit.createdAt.toISOString(),
    },
  })
}))

dailyInventoryRouter.post('/daily-inventory/cash/revise', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  const { row, audit } = await commitDailyCashRevise({
    user: req.user,
    storeKey: req.body?.storeKey,
    date: req.body?.date,
    openingBreakdown: req.body?.openingBreakdown,
    closingBreakdown: req.body?.closingBreakdown,
    diffReason: req.body?.diffReason,
    reviseReason: req.body?.reviseReason ?? req.body?.reason ?? '',
  })

  res.json({
    ok: true,
    cashCount: serializeCashCount(row),
    audit: {
      id: audit.id,
      action: audit.action,
      operatorName: audit.operatorName,
      reason: audit.reason,
      createdAt: audit.createdAt.toISOString(),
    },
  })
}))

dailyInventoryRouter.get('/daily-inventory/cash/export', wrap(async (req, res) => {
  if (!dbReady()) throw makeError('数据库未配置', 503)
  if (!isOverviewRole(req.user)) throw makeError('无权导出现金盘点数据', 403)
  const now = getShanghaiNow()
  const storeKey = assertStoreAccess(req.user, req.query.storeKey)
  const { dateStr: fromStr, dateObj: fromObj } = parseDateStr(req.query.from, now.dateStr)
  const { dateStr: toStr, dateObj: toObj } = parseDateStr(req.query.to, now.dateStr)
  if (fromStr > toStr) throw makeError('开始日期不能晚于结束日期', 400)
  const daySpan = Math.floor((toObj.getTime() - fromObj.getTime()) / 86400000) + 1
  if (daySpan > 93) throw makeError('单次最多导出 93 天现金盘点记录', 400)
  const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx'

  const [rows, storeRow] = await Promise.all([
    prisma.dailyCashCount.findMany({
      where: { storeKey, date: { gte: fromObj, lte: toObj } },
      orderBy: { date: 'asc' },
    }),
    prisma.store.findUnique({ where: { key: storeKey }, select: { name: true } }),
  ])
  const sName = storeRow?.name || fixedStoreName(storeKey, storeKey)
  const rowByDate = new Map(rows.map((r) => [formatDateOnly(r.date), r]))

  const dates = []
  const cur = new Date(fromObj)
  while (cur <= toObj && dates.length < 93) {
    dates.push(cur.toISOString().slice(0, 10))
    cur.setUTCDate(cur.getUTCDate() + 1)
  }

  const header = [
    '日期',
    '早班总额(元)',
    '早班面额明细',
    '早班盘点人',
    '早班时间',
    '晚班总额(元)',
    '晚班面额明细',
    '晚班盘点人',
    '晚班时间',
    '差额(晚-早)',
    '差额原因',
  ]
  const matrix = [header]
  for (const d of dates) {
    const r = rowByDate.get(d)
    if (!r) {
      matrix.push([d, '', '', '', '', '', '', '', '', '', ''])
      continue
    }
    const openingYuan = r.openingCents !== null && r.openingCents !== undefined ? Number((r.openingCents / 100).toFixed(2)) : ''
    const closingYuan = r.closingCents !== null && r.closingCents !== undefined ? Number((r.closingCents / 100).toFixed(2)) : ''
    const diffYuan = r.diffCents !== null && r.diffCents !== undefined ? Number((r.diffCents / 100).toFixed(2)) : ''
    matrix.push([
      d,
      openingYuan,
      r.openingCents !== null && r.openingCents !== undefined ? formatCashBreakdownText(r.openingBreakdownJson) : '',
      r.openingUserName || '',
      formatShanghaiDateTime(r.openingSubmittedAt),
      closingYuan,
      r.closingCents !== null && r.closingCents !== undefined ? formatCashBreakdownText(r.closingBreakdownJson) : '',
      r.closingUserName || '',
      formatShanghaiDateTime(r.closingSubmittedAt),
      diffYuan,
      r.diffReason || '',
    ])
  }

  const filenameBase = `每日现金盘点-${sName}-${fromStr}_${toStr}`
  if (format === 'csv') {
    const csvBody = matrix
      .map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n')
    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.csv')}`)
    return res.send('\uFEFF' + csvBody)
  }

  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet(matrix)
  XLSX.utils.book_append_sheet(wb, ws, `${sName}-现金`.slice(0, 31))
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filenameBase + '.xlsx')}`)
  return res.send(buf)
}))
