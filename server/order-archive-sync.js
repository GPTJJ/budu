/**
 * 历史订单同步：CloudBase `orders` → OS `online_order_archive`。
 *
 * 幂等（按 pay_no upsert），可被三处复用：
 * 1. 管理台「历史订单」页面打开时自动同步 + 「同步最新」按钮；
 * 2. 容器内 CLI（scripts/import-mp-orders.mjs）；
 * 3. 服务器 crontab 每日兜底。
 */
import { prisma, dbReady } from './pg.js'
import { httpError } from './pos-core.js'
import { getCloudBaseClient } from './online-catalog-media.js'

function toDate(value) {
  if (!value) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function toInt(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n) : 0
}

/**
 * 归一化买赠赠品列表：兼容新数组 `doc.gifts` 与旧单对象 `doc.gift`。
 * 输出严格固定键序对象数组，避免 PostgreSQL jsonb 重排键序导致判重抖动。
 */
export function normalizeArchiveGifts(rawGifts, rawGift = null) {
  const makeEntry = (item, fallbackQty = 0) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const productId = String(item.productId || '').trim()
    const name = String(item.name || item.productName || item.label || '').trim()
    const category = String(item.category || '').trim()
    const qty = toInt(item.qty ?? item.quantity ?? fallbackQty)
    const label = String(item.label || item.giftLabel || '').trim()
    if (!productId && !name && !label && qty <= 0) return null
    return {
      productId,
      name,
      category,
      qty: qty > 0 ? qty : 0,
      label,
    }
  }

  if (Array.isArray(rawGifts) && rawGifts.length > 0) {
    return rawGifts.map((g) => makeEntry(g, 0)).filter(Boolean)
  }
  if (rawGift && typeof rawGift === 'object' && !Array.isArray(rawGift)) {
    const entry = makeEntry(rawGift, 1)
    return entry ? [entry] : []
  }
  return []
}

/** 固定键序序列化赠品列表，用于增量判重（免疫 PostgreSQL jsonb 对象键序重排）。 */
export function canonicalizeGiftsJson(rawGifts, rawGift = null) {
  const normalized = normalizeArchiveGifts(rawGifts, rawGift)
  return JSON.stringify(
    normalized.map((g) => ({
      productId: g.productId,
      name: g.name,
      category: g.category,
      qty: g.qty,
      label: g.label,
    })),
  )
}

/** 从 CloudBase orders 文档（或本地归档 raw 快照）抽取 C 类结构化字段。 */
export function extractArchiveExtendedFields(doc) {
  const source = doc && typeof doc === 'object' ? doc : {}
  const amount = source.amountCent && typeof source.amountCent === 'object' ? source.amountCent : {}
  const coupon = source.coupon && typeof source.coupon === 'object' ? source.coupon : null
  const rawDiscountCent = amount.discountCent !== undefined && amount.discountCent !== null && amount.discountCent !== ''
    ? toInt(amount.discountCent)
    : Math.round((Number(source.discountTotal) || 0) * 100)
  return {
    discountCents: BigInt(Math.max(0, Number.isFinite(rawDiscountCent) ? rawDiscountCent : 0)),
    couponName: String(coupon?.name || '').trim(),
    couponTemplateId: String(coupon?.templateId || '').trim(),
    cancelReason: String(source.cancelReason || '').trim(),
    wechatShippingStatus: String(source.wechatShippingStatus || '').trim(),
    giftsJson: normalizeArchiveGifts(source.gifts, source.gift),
    pickupCode: String(source.pickupCode || '').trim(),
    pickupDate: String(source.pickupDate || '').trim(),
  }
}

/** 判断归档行与新拉取 payload 是否完全一致（含 C 类扩展字段与 jsonb 归一化判重）。 */
export function isArchiveRowUnchanged(existing, payload) {
  if (!existing || !payload) return false
  return existing.status === payload.status
    && BigInt(existing.paidCents ?? 0) === BigInt(payload.paidCents ?? 0)
    && String(existing.shippedAt || '') === String(payload.shippedAt || '')
    && String(existing.receivedAt || '') === String(payload.receivedAt || '')
    && String(existing.cancelledAt || '') === String(payload.cancelledAt || '')
    && String(existing.trackingNo || '') === String(payload.trackingNo || '')
    && BigInt(existing.discountCents ?? 0) === BigInt(payload.discountCents ?? 0)
    && String(existing.couponName || '') === String(payload.couponName || '')
    && String(existing.couponTemplateId || '') === String(payload.couponTemplateId || '')
    && String(existing.cancelReason || '') === String(payload.cancelReason || '')
    && String(existing.wechatShippingStatus || '') === String(payload.wechatShippingStatus || '')
    && canonicalizeGiftsJson(existing.giftsJson) === canonicalizeGiftsJson(payload.giftsJson)
    && String(existing.pickupCode || '') === String(payload.pickupCode || '')
    && String(existing.pickupDate || '') === String(payload.pickupDate || '')
}

/** 拉取全部订单文档（分页 100，最多 2 万条防御） */
async function scanOrders(db) {
  const docs = []
  let skip = 0
  while (true) {
    const res = await db.collection('orders').orderBy('createdAt', 'asc').skip(skip).limit(100).get()
    const batch = res.data || []
    docs.push(...batch)
    if (batch.length < 100) break
    skip += 100
    if (skip > 20000) break
  }
  return docs
}

export function mapOrderDoc(doc) {
  const amount = doc.amountCent && typeof doc.amountCent === 'object' ? doc.amountCent : {}
  const recipient = doc.recipient && typeof doc.recipient === 'object' ? doc.recipient : {}
  const refund = doc.refund && typeof doc.refund === 'object' ? doc.refund : {}
  const totalCents = toInt(amount.totalCent ?? toInt(doc.total) * 100)
  return {
    orderNo: String(doc.orderNo || ''),
    status: String(doc.status || 'UNKNOWN'),
    deliveryType: String(doc.deliveryType || ''),
    storeName: String(doc.storeName || ''),
    goodsCents: BigInt(toInt(amount.goodsCent ?? toInt(doc.goodsTotal) * 100)),
    shippingCents: BigInt(toInt(amount.shippingFeeCent ?? toInt(doc.shippingFee) * 100)),
    totalCents: BigInt(totalCents),
    paidCents: BigInt(toInt(doc.paidAmountCent ?? (doc.paidAt ? totalCents : 0))),
    refundCents: BigInt(toInt(refund.refundAmountCent)),
    items: Array.isArray(doc.items) ? doc.items : [],
    recipientName: String(recipient.name || ''),
    recipientPhone: String(recipient.contact || ''),
    recipientAddress: String(recipient.address || ''),
    carrier: String(doc.carrier || ''),
    trackingNo: String(doc.trackingNo || ''),
    transactionId: String(doc.transactionId || ''),
    paidAt: toDate(doc.paidAt),
    shippedAt: toDate(doc.shippedAt),
    receivedAt: toDate(doc.receivedAt),
    cancelledAt: toDate(doc.cancelledAt),
    ...extractArchiveExtendedFields(doc),
    raw: doc,
  }
}

export async function syncOrderArchive({ client = null } = {}) {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const app = client || await getCloudBaseClient()
  if (!app) throw httpError('CloudBase 未配置，无法同步历史订单', 503)
  const db = typeof app.database === 'function' ? app.database() : app

  const docs = await scanOrders(db)
  const existingRows = await prisma.onlineOrderArchive.findMany({
    select: {
      payNo: true,
      status: true,
      paidCents: true,
      shippedAt: true,
      receivedAt: true,
      cancelledAt: true,
      trackingNo: true,
      discountCents: true,
      couponName: true,
      couponTemplateId: true,
      cancelReason: true,
      wechatShippingStatus: true,
      giftsJson: true,
      pickupCode: true,
      pickupDate: true,
    },
  })
  const known = new Map(existingRows.map((row) => [row.payNo, row]))

  let created = 0
  let updated = 0
  let unchanged = 0
  let skipped = 0

  for (const doc of docs) {
    const payNo = String(doc.payNo || doc._id || '').trim()
    const createdAt = toDate(doc.createdAt)
    if (!payNo || !createdAt) { skipped += 1; continue }

    const payload = { ...mapOrderDoc(doc), createdAt, importedAt: new Date() }
    const existing = known.get(payNo)
    if (!existing) {
      await prisma.onlineOrderArchive.create({ data: { id: String(doc._id || `mp-${payNo}`), payNo, ...payload } })
      created += 1
      continue
    }
    // 只写真正变化的行：页面每次打开都会同步，避免无谓的全量写库（giftsJson 经固定键序归一化）
    if (isArchiveRowUnchanged(existing, payload)) { unchanged += 1; continue }
    await prisma.onlineOrderArchive.update({ where: { payNo }, data: payload })
    updated += 1
  }

  const total = await prisma.onlineOrderArchive.count()
  return { scanned: docs.length, created, updated, unchanged, skipped, total, syncedAt: new Date().toISOString() }
}
