import crypto from 'node:crypto'
import { assertOperatingStore } from './store-operation-policy.js'
import { assertClosedStoreAftercare } from './closed-store-aftercare.js'
import { Router } from 'express'
import { Prisma } from '@prisma/client'
import { prisma, dbReady } from './pg.js'
import { productListSelect, serializeProduct } from './products.js'
import { assertOrderCancelable, assertOrderDeletable, buildOrderSnapshot, buildRecognizedRevenueWhere, canCancelOrder, hashCart, httpError, normalizeCartItems, normalizeOrderCancelReason, parseReductionCents } from './pos-core.js'
import { paymentService } from './payments/index.js'
import { paymentMode, serializePayment } from './payments/payment-service.js'
import { wechatPayFrontendStatus } from './payments/wechat-config.js'
import { WECHAT_AUTH_CODE_RE } from './payments/providers/wechat-pay.js'
import { alipayFrontendStatus } from './payments/alipay-config.js'
import { ALIPAY_AUTH_CODE_RE } from './payments/providers/alipay.js'
import { assertOrderTransition } from './order-state.js'
import { resolveStoreName } from './store-names.js'
import { sendStoredImage } from './product-images.js'
import {
  MODULE_KEYS,
  canManageAccounts,
  hasExternalOrderCreate,
  hasExternalSettlementConfirm,
  hasManualExternalRefundConfirm,
  hasManualExternalRefundRecord,
  hasModuleAccess,
  isSuperUser,
} from '../shared/accountPermissions.js'
import { externalSettlementService } from './settlements/index.js'
import { assertNoClientSettlementState, serializeExternalSettlement } from './settlements/settlement-contract.js'
import { manualExternalRefundService } from './refunds/index.js'
import { resolveEffectiveProductCosts } from './product-cost-authority.js'
import { buduBusinessDate } from '../shared/businessDate.js'
import { availabilityFor, hasNormalPosForStore } from './sweet-card-availability.js'
import { reverseSweetCardRedemption } from './sweet-card-refunds.js'

export const posRouter = Router()

const wrap = (handler) => async (req, res) => {
  try { await handler(req, res) } catch (error) {
    const status = error.status || 500
    if (status >= 500 && error.reported !== true) console.error('[pos]', error)
    const message = status >= 500 && error.publicSafe !== true
      ? '服务器暂时无法处理，请稍后重试'
      : error.message || '服务器错误'
    res.status(status).json({ error: message, ...(error.code === 'STORE_CLOSED' ? { code: error.code } : {}) })
  }
}

function rethrowSafeCommandError(error, publicMessage, context) {
  if ((error.status || 500) < 500) throw error
  console.error(`[pos.${context}]`, error)
  const safe = httpError(publicMessage, 500)
  safe.reported = true
  safe.publicSafe = true
  throw safe
}

function requirePosUser(user) {
  if (!user || !hasModuleAccess(user, MODULE_KEYS.STORE_POS)) throw httpError('无权限', 403)
}

function canStore(user, storeId) {
  if (!user || user.status === 'disabled' || user.role === 'public') return false
  if (isSuperUser(user)) return true
  return Array.isArray(user.storeKeys) && user.storeKeys.includes(storeId)
}

export function canReadOrder(user, order) {
  if (!order) return false
  return canStore(user, order.storeId)
}

// 支付发起/查单同步/关单/完单等敏感写操作仍严格限定：超管或订单创建人本人（且需具备门店权限）。
export function canOperateOrderPayment(user, order) {
  if (!order || !canStore(user, order.storeId)) return false
  return isSuperUser(user) || order.cashierId === user.id
}

// Existing tender settlement, cancellation and historical refunds use normal POS
// authority. Availability controls only new redemption, never these recovery paths.
async function requireSweetCardOrderAccess(user, order) {
  if (BigInt(order?.sweetCardAmount || 0) > 0n && !hasNormalPosForStore(user, order.storeId)) throw httpError('无该门店 POS 权限', 403)
}

function paymentAuthCode(body, channel) {
  if (!['wechat', 'alipay'].includes(channel)) return ''
  const authCode = String(body?.authCode ?? '').trim()
  if (channel === 'wechat' && paymentMode() === 'live') {
    // 真实微信付款码：18 位纯数字，官方允许前缀 10-15（仅真实支付模式）
    if (!WECHAT_AUTH_CODE_RE.test(authCode)) {
      throw httpError('请扫描有效的微信付款码（18 位数字）')
    }
    return authCode
  }
  if (channel === 'alipay' && paymentMode() === 'live') {
    if (!ALIPAY_AUTH_CODE_RE.test(authCode)) throw httpError('请扫描有效的支付宝付款码（纯数字）')
    return authCode
  }
  if (authCode.length < 6 || authCode.length > 512 || /[\u0000-\u001f\u007f]/.test(authCode)) {
    throw httpError('请扫描有效的顾客付款码')
  }
  return authCode
}

const orderInclude = () => ({
  store: true,
  items: { orderBy: { id: 'asc' } },
  payments: { orderBy: { createdAt: 'desc' } },
  externalSettlement: true,
  refunds: { orderBy: { createdAt: 'desc' }, include: { items: { include: { orderItem: true } } } },
  sweetCardRedemption: true,
})

function serializeRefund(refund) {
  return {
    id: refund.id,
    refundNo: refund.refundNo,
    orderId: refund.orderId,
    paymentId: refund.paymentId,
    externalSettlementId: refund.externalSettlementId,
    refundMode: refund.refundMode,
    amount: refund.refundAmount.toString(),
    providerRefundAmount: String(refund.providerRefundAmount == null && refund.sweetCardRefundAmount == null && refund.refundMode === 'PAYMENT' ? refund.refundAmount : refund.providerRefundAmount || 0),
    sweetCardRefundAmount: String(refund.sweetCardRefundAmount || 0),
    reason: refund.reason,
    status: refund.status,
    providerRefundNo: refund.providerRefundNo,
    externalCompletedAt: refund.externalCompletedAt,
    externalRefundReference: refund.externalRefundReference,
    requestedBy: refund.requestedBy,
    approvedBy: refund.approvedBy,
    createdAt: refund.createdAt,
    completedAt: refund.completedAt,
    items: (refund.items || []).map((item) => ({
      id: item.id,
      orderItemId: item.orderItemId,
      productName: item.orderItem?.productNameSnapshot || '',
      quantity: item.quantity,
      amountCents: item.amountCents.toString(),
    })),
  }
}

function serializeOrder(order) {
  return {
    id: order.id,
    orderNo: order.orderNo,
    storeId: order.storeId,
    storeName: order.store ? resolveStoreName(order.store.key, order.store.name) : order.storeId,
    cashierId: order.cashierId,
    cashierNameSnapshot: order.cashierNameSnapshot,
    subtotal: order.subtotal.toString(),
    discountAmount: order.discountAmount.toString(),
    payableAmount: order.payableAmount.toString(),
    sweetCardAmount: String(order.sweetCardAmount || 0),
    businessDate: order.businessDate ? order.businessDate.toISOString().slice(0, 10) : null,
    discountPercent: order.discountPercent ?? 100,
    reductionCents: String(order.reductionCents || 0),
    reductionCode: order.reductionCode || '',
    remark: order.remark || '',
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    paymentMode: order.paymentMode,
    orderSource: order.orderSource,
    entryMode: order.entryMode,
    settlementAuthority: order.settlementAuthority,
    sourceOrderRef: order.sourceOrderRef,
    checkoutKey: order.checkoutKey,
    version: order.version,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    completedAt: order.completedAt,
    cancelledAt: order.cancelledAt,
    cancelledBy: order.cancelledBy || '',
    cancelReason: order.cancelReason || '',
    payments: (order.payments || []).map(serializePayment),
    externalSettlement: serializeExternalSettlement(order.externalSettlement),
    refunds: (order.refunds || []).map(serializeRefund),
    sweetCardRedemption: order.sweetCardRedemption ? { id: order.sweetCardRedemption.id, publicCardNo: undefined, amountCents: order.sweetCardRedemption.amountCents.toString() } : null,
    items: order.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      productNameSnapshot: item.productNameSnapshot,
      skuSnapshot: item.skuSnapshot,
      unitSnapshot: item.unitSnapshot,
      unitPrice: item.unitPrice.toString(),
      costPriceSnapshot: item.costPriceSnapshot.toString(),
      quantity: item.quantity,
      lineAmount: item.lineAmount.toString(),
      discountAmount: item.discountAmount.toString(),
      actualAmount: item.actualAmount.toString(),
      isGift: item.isGift === true,
      sweetCardEligibleSnapshot: item.sweetCardEligibleSnapshot,
      sweetCardCategoryIdSnapshot: item.sweetCardCategoryIdSnapshot,
      sweetCardRedeemedAmount: String(item.sweetCardRedeemedAmount || 0),
    })),
  }
}

function replayOrder(existing, user, storeId, cartHash) {
  if (existing.cashierId !== user.id || existing.storeId !== storeId || existing.cartHash !== cartHash) {
    throw httpError('结算标识已用于另一笔订单，请重新发起结算', 409)
  }
  return existing
}

export function buildOrderWhere(user, query = {}) {
  const where = {}
  const allowed = Array.isArray(user?.storeKeys) ? user.storeKeys : []
  const storeId = String(query.store || '').trim()
  if (!user || user.status === 'disabled' || user.role === 'public') {
    where.storeId = { in: [] }
  } else if (!isSuperUser(user)) {
    // 门店绑定角色（manager / staff / cashier）均可查看本人绑定门店的全部订单，严禁跨店查看未绑定门店
    if (storeId && storeId !== 'all') {
      where.storeId = allowed.includes(storeId) ? storeId : { in: [] }
    } else {
      where.storeId = { in: allowed }
    }
  } else if (storeId && storeId !== 'all') {
    where.storeId = storeId
  }
  const from = String(query.from || '').trim()
  const to = String(query.to || '').trim()
  const range = {}
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) range.gte = new Date(`${from}T00:00:00+08:00`)
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    const end = new Date(`${to}T00:00:00+08:00`)
    end.setDate(end.getDate() + 1)
    range.lt = end
  }
  if (range.gte || range.lt) where.createdAt = range
  const paymentMethod = String(query.paymentMethod || '').trim()
  if (['wechat', 'alipay', 'cash'].includes(paymentMethod)) where.paymentMethod = paymentMethod
  const status = String(query.status || '').trim()
  if (['draft', 'pending_payment', 'paid', 'completed', 'cancelled', 'partially_refunded', 'refunded'].includes(status)) {
    where.status = status
  } else {
    // 正常视图默认隐藏已作废订单；仍可通过 status=cancelled 查询完整审计记录。
    where.status = { not: 'cancelled' }
  }
  const q = String(query.q || '').trim()
  if (q) where.orderNo = { contains: q, mode: 'insensitive' }
  return where
}

export function composeOrderSummary(total, paidStats, refundStats, itemStats) {
  const paidOrderCount = Number(paidStats?._count?._all || 0)
  const grossAmount = BigInt(paidStats?._sum?.payableAmount || 0)
  const discountAmount = BigInt(paidStats?._sum?.discountAmount || 0)
  const refundAmount = BigInt(refundStats?._sum?.refundAmount || 0)
  const soldQuantity = Number(itemStats?._sum?.quantity || 0)
  return {
    recordCount: Number(total || 0),
    paidOrderCount,
    collectedAmount: grossAmount.toString(),
    grossAmount: grossAmount.toString(),
    refundAmount: refundAmount.toString(),
    discountAmount: discountAmount.toString(),
    itemQuantity: soldQuantity,
    averageAmount: (paidOrderCount > 0 ? grossAmount / BigInt(paidOrderCount) : 0n).toString(),
  }
}

posRouter.get('/pos/config', wrap(async (req, res) => {
  requirePosUser(req.user)
  const mode = paymentMode()
  const channels = ['cash']
  // 按「当前所选/请求的门店」返回微信可用性；未传门店时回退账号首个门店。
  // 请求了门店但无权访问时按不可用处理（fail closed），绝不把 UI 当安全边界。
  const requestedStore = String(req.query?.storeId || '').trim()
  let storeKey = ''
  if (requestedStore) {
    if (!canStore(req.user, requestedStore)) {
      return res.json({ mode, mock: mode === 'mock', channels, wechatPay: { enabled: false }, alipay: { enabled: false }, sweetCard: { enabled: false } })
    }
    storeKey = requestedStore
  } else {
    storeKey = String(req.user?.storeKeys?.[0] || '')
  }
  const wechat = wechatPayFrontendStatus(storeKey, mode)
  const alipay = alipayFrontendStatus(storeKey, mode)
  const sweetCard = dbReady() && storeKey ? await availabilityFor(prisma, storeKey, req.user) : { enabled: false, reason: '当前门店暂未开启甜意卡' }
  if (wechat.enabled) channels.push('wechat')
  if (alipay.enabled) channels.push('alipay')
  res.json({ mode, mock: mode === 'mock', channels, wechatPay: { enabled: wechat.enabled }, alipay: { enabled: alipay.enabled }, sweetCard })
}))

posRouter.get('/pos/orders', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const where = buildOrderWhere(req.user, req.query)
  const paidWhere = buildRecognizedRevenueWhere(where)
  const [rows, total, paidStats, refundStats, itemStats] = await Promise.all([
    prisma.order.findMany({ where, include: orderInclude(), orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.order.count({ where }),
    prisma.order.aggregate({
      where: paidWhere,
      _count: { _all: true },
      _sum: { payableAmount: true, discountAmount: true },
    }),
    prisma.refund.aggregate({
      where: { status: 'completed', order: { is: where } },
      _sum: { refundAmount: true },
    }),
    prisma.orderItem.aggregate({
      where: { order: paidWhere },
      _sum: { quantity: true },
    }),
  ])
  res.json({
    ok: true,
    total,
    summary: composeOrderSummary(total, paidStats, refundStats, itemStats),
    rows: rows.map(serializeOrder),
  })
}))

posRouter.delete('/pos/orders/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  if (!canManageAccounts(req.user)) throw httpError('仅开发者可删除订单', 403)
  const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: { payments: true } })
  if (!order) throw httpError('订单不存在', 404)
  // 真实支付审计要求：已完成或存在支付记录的订单禁止删除；
  // PaymentLog / 支付历史不得被订单删除级联清除。
  assertOrderDeletable(order)
  await prisma.$transaction(async (tx) => {
    await tx.orderItem.deleteMany({ where: { orderId: order.id } })
    await tx.order.delete({ where: { id: order.id } })
  })
  res.json({ ok: true })
}))

posRouter.post('/pos/orders/:id/refunds', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const current = await prisma.order.findUnique({ where: { id: req.params.id } })
  if (!current) throw httpError('订单不存在', 404)
  const allowed = req.user.role !== 'public' && canStore(req.user, current.storeId)
  if (!allowed) throw httpError('无退款权限', 403)
  await requireSweetCardOrderAccess(req.user, current)
  const result = await paymentService.createRefund({
    orderId: current.id,
    items: req.body?.items,
    reason: req.body?.reason,
    requestKey: req.body?.requestKey,
    operator: req.user.username,
    actorId: req.user.id,
  })
  const order = await prisma.order.findUnique({ where: { id: current.id }, include: orderInclude() })
  res.status(201).json({ ok: true, refund: serializeRefund(result.refund), order: serializeOrder(order) })
}))

// RC-2B internal authority API only. It records a refund that has already
// completed on an external platform and never invokes a Payment provider.
posRouter.post('/pos/orders/:id/manual-external-refunds', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  if (!hasManualExternalRefundRecord(req.user) || !hasManualExternalRefundConfirm(req.user)) {
    throw httpError('无人工外部退款记录及确认权限', 403)
  }
  const current = await prisma.order.findUnique({ where: { id: req.params.id } })
  if (!current) throw httpError('订单不存在', 404)
  if (!canStore(req.user, current.storeId)) throw httpError('无权记录该门店外部退款', 403)
  await requireSweetCardOrderAccess(req.user, current)
  let result
  try {
    result = await manualExternalRefundService.createCompletedRefund({
      ...(req.body || {}),
      orderId: current.id,
      actor: req.user.username,
    })
  } catch (error) {
    rethrowSafeCommandError(error, '平台退款记录失败，未写入 budu，请重新确认。', 'manual-external-refund')
  }
  const order = await prisma.order.findUnique({ where: { id: current.id }, include: orderInclude() })
  const refund = order.refunds.find((item) => item.id === result.refundId)
  res.status(result.reused ? 200 : 201).json({ ok: true, reused: result.reused, refund: serializeRefund(refund), order: serializeOrder(order) })
}))

posRouter.post('/pos/refunds/:id/query', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const refund = await prisma.refund.findUnique({ where: { id: req.params.id }, include: { order: true } })
  if (!refund) throw httpError('退款记录不存在', 404)
  if (!canStore(req.user, refund.order.storeId)) throw httpError('无权限', 403)
  await requireSweetCardOrderAccess(req.user, refund.order)
  await paymentService.reconcileRefund(refund.id)
  const order = await prisma.order.findUnique({ where: { id: refund.orderId }, include: orderInclude() })
  const current = order.refunds.find((item) => item.id === refund.id)
  res.json({ ok: true, refund: serializeRefund(current), order: serializeOrder(order) })
}))

posRouter.get('/pos/products', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const [rows, imageRows, groupCoverRows] = await Promise.all([prisma.inventoryItem.findMany({
    where: { category: 'product', isActive: true, sku: { not: null }, salePriceCents: { not: null }, costPriceCents: { not: null } },
    select: productListSelect,
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    take: 1000,
  }), prisma.inventoryItem.findMany({
    where: { category: 'product', isActive: true, sku: { not: null }, salePriceCents: { not: null }, costPriceCents: { not: null }, image: { not: '' } },
    select: { id: true },
  }), prisma.productGroup.findMany({
    where: { coverImage: { not: '' } },
    select: { id: true },
  })])
  const imageIds = new Set(imageRows.map((row) => row.id))
  const groupCoverIds = new Set(groupCoverRows.map((row) => row.id))
  res.json({
    rows: rows.map((product) => ({
      ...serializeProduct({
        ...product,
        hasImage: imageIds.has(product.id),
        productGroup: product.productGroup ? { ...product.productGroup, hasCoverImage: groupCoverIds.has(product.productGroup.id) } : null,
      }),
      // ProductCategory is canonical. posCategory remains display-only legacy fallback
      // until administrators classify every historical POS product.
      posCategory: product.productCategory?.name || product.posCategory || '其他',
      image: '',
      hasImage: imageIds.has(product.id),
    })),
  })
}))

posRouter.get('/pos/products/:productId/image', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const product = await prisma.inventoryItem.findUnique({ where: { id: req.params.productId }, select: { id: true, image: true, updatedAt: true } })
  if (!product || !product.image) throw httpError('商品图片不存在', 404)
  await sendStoredImage(req, res, { dataUrl: product.image, updatedAt: product.updatedAt, identity: `product:${product.id}` })
}))

posRouter.get('/pos/products/:productId/thumbnail', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const product = await prisma.inventoryItem.findUnique({ where: { id: req.params.productId }, select: { id: true, image: true, updatedAt: true } })
  if (!product || !product.image) throw httpError('商品图片不存在', 404)
  await sendStoredImage(req, res, { dataUrl: product.image, updatedAt: product.updatedAt, identity: `product:${product.id}`, thumbnail: true })
}))

posRouter.get('/pos/product-groups/:groupId/image', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const group = await prisma.productGroup.findUnique({ where: { id: req.params.groupId }, select: { id: true, coverImage: true, updatedAt: true } })
  if (!group?.coverImage) throw httpError('商品组主图不存在', 404)
  await sendStoredImage(req, res, { dataUrl: group.coverImage, updatedAt: group.updatedAt, identity: `product-group:${group.id}` })
}))

posRouter.get('/pos/product-groups/:groupId/thumbnail', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const group = await prisma.productGroup.findUnique({ where: { id: req.params.groupId }, select: { id: true, coverImage: true, updatedAt: true } })
  if (!group?.coverImage) throw httpError('商品组主图不存在', 404)
  await sendStoredImage(req, res, { dataUrl: group.coverImage, updatedAt: group.updatedAt, identity: `product-group:${group.id}`, thumbnail: true })
}))

posRouter.post('/pos/orders', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const storeId = String(req.body?.storeId ?? '').trim()
  const checkoutKey = String(req.body?.checkoutKey ?? '').trim()
  if (!canStore(req.user, storeId)) throw httpError('无权在该门店点单', 403)
  if (checkoutKey.length < 8 || checkoutKey.length > 100) throw httpError('结算标识不正确')
  const normalizedItems = normalizeCartItems(req.body?.items)
  const discountPercent = Number(req.body?.discountPercent ?? 100)
  const reductionCents = parseReductionCents(req.body?.reductionCents ?? 0)
  const rawReductionCode = String(req.body?.reductionCode ?? '').trim().toUpperCase()
  const remark = String(req.body?.remark ?? '').slice(0, 200)
  const cartHash = hashCart({
    items: normalizedItems,
    discountPercent,
    ...(reductionCents > 0n ? { reductionCents: reductionCents.toString() } : {}),
    ...(reductionCents > 0n && rawReductionCode ? { reductionCode: rawReductionCode } : {}),
    remark,
  })
  const previous = await prisma.order.findUnique({ where: { checkoutKey }, include: orderInclude() })
  if (previous) return res.json({ ok: true, reused: true, order: serializeOrder(replayOrder(previous, req.user, storeId, cartHash)) })

  await assertOperatingStore(prisma, storeId)
  // 查询商品 + combo 口味商品（口味名解析需要）
  const needIds = new Set(normalizedItems.map((item) => item.productId))
  for (const item of normalizedItems) {
    if (Array.isArray(item.comboFlavorIds)) for (const id of item.comboFlavorIds) needIds.add(id)
  }
  const businessDateText = buduBusinessDate()
  const rawProducts = await prisma.inventoryItem.findMany({ where: { id: { in: [...needIds] } } })
  const products = await resolveEffectiveProductCosts(prisma, rawProducts, businessDateText)
  const snapshot = buildOrderSnapshot(products, normalizedItems, { discountPercent, reductionCents, reductionCode: rawReductionCode, remark })
  const now = new Date()
  const businessDate = new Date(`${businessDateText}T00:00:00.000Z`)
  const id = `ord-${crypto.randomUUID()}`
  const orderNo = `POS${now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}${crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`

  try {
    const order = await prisma.$transaction(async tx => {
      await assertOperatingStore(tx, storeId, { lock: true })
      return tx.order.create({
      data: {
        id, orderNo, storeId, cashierId: req.user.id, cashierNameSnapshot: req.user.username,
        subtotal: snapshot.subtotal, discountAmount: snapshot.discountAmount, payableAmount: snapshot.payableAmount,
        businessDate,
        discountPercent: snapshot.discountPercent,
        reductionCents: snapshot.reductionCents,
        reductionCode: snapshot.reductionCode,
        remark: snapshot.remark,
        orderSource: 'STORE_POS', entryMode: 'POS_CHECKOUT', settlementAuthority: 'PAYMENT', sourceOrderRef: null,
        checkoutKey, cartHash, status: 'pending_payment', paymentStatus: 'unpaid',
        items: { create: snapshot.lines.map((line) => ({ id: `oi-${crypto.randomUUID()}`, ...line })) },
      },
      include: orderInclude(),
      })
    })
    return res.status(201).json({ ok: true, reused: false, order: serializeOrder(order) })
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error
    const existing = await prisma.order.findUnique({ where: { checkoutKey }, include: orderInclude() })
    if (!existing) throw httpError('订单号冲突，请重新结算', 409)
    return res.json({ ok: true, reused: true, order: serializeOrder(replayOrder(existing, req.user, storeId, cartHash)) })
  }
}))

// RC-2A internal API only: no production POS control invokes this route.
// Source, entry mode, settlement authority, amount, and order state are all derived server-side.
posRouter.post('/pos/external-orders', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  if (!hasExternalOrderCreate(req.user)) throw httpError('无外部订单创建权限', 403)
  const storeId = String(req.body?.storeId || '').trim()
  if (!canStore(req.user, storeId)) throw httpError('无权在该门店录入外部订单', 403)
  const confirm = req.body?.confirm === true
  if (confirm && !hasExternalSettlementConfirm(req.user)) throw httpError('无外部结算确认权限', 403)
  let result
  try {
    result = await externalSettlementService.createExternalOrder({
      ...req.body,
      storeId,
      confirm,
      actorId: req.user.id,
      actorName: req.user.username,
    })
  } catch (error) {
    rethrowSafeCommandError(error, '平台订单记录失败，未写入 budu，请重新确认。', 'external-order')
  }
  const [order, settlement] = await Promise.all([
    prisma.order.findUnique({ where: { id: result.orderId }, include: orderInclude() }),
    prisma.externalSettlement.findUnique({ where: { id: result.settlementId } }),
  ])
  res.status(result.reused ? 200 : 201).json({
    ok: true,
    reused: result.reused,
    order: serializeOrder(order),
    externalSettlement: serializeExternalSettlement(settlement),
  })
}))

posRouter.post('/pos/external-settlements/:id/confirm', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  if (!hasExternalSettlementConfirm(req.user)) throw httpError('无外部结算确认权限', 403)
  assertNoClientSettlementState(req.body || {})
  const current = await prisma.externalSettlement.findUnique({ where: { id: req.params.id }, include: { order: true } })
  if (!current) throw httpError('外部结算不存在', 404)
  if (!canStore(req.user, current.order.storeId)) throw httpError('无权确认该门店外部结算', 403)
  await externalSettlementService.confirmSettlement({
    settlementId: current.id,
    amountCents: req.body?.amountCents,
    actorId: req.user.id,
  })
  const [order, settlement] = await Promise.all([
    prisma.order.findUnique({ where: { id: current.orderId }, include: orderInclude() }),
    prisma.externalSettlement.findUnique({ where: { id: current.id } }),
  ])
  res.json({ ok: true, order: serializeOrder(order), externalSettlement: serializeExternalSettlement(settlement) })
}))

posRouter.get('/pos/orders/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const order = await prisma.order.findUnique({ where: { id: req.params.id }, include: orderInclude() })
  if (!order) throw httpError('订单不存在', 404)
  if (!canReadOrder(req.user, order)) throw httpError('无权限', 403)
  res.json({ order: serializeOrder(order) })
}))

posRouter.post('/pos/orders/:id/payments', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const current = await prisma.order.findUnique({ where: { id: req.params.id } })
  if (!current) throw httpError('订单不存在', 404)
  if (!canOperateOrderPayment(req.user, current)) throw httpError('无权限', 403)
  await requireSweetCardOrderAccess(req.user, current)
  const channel = String(req.body?.channel || '')
  const result = await paymentService.createPayment({
    orderId: current.id,
    channel,
    requestKey: req.body?.requestKey,
    paymentMethod: req.body?.paymentMethod,
    ...(paymentMode() === 'mock'
      ? { scenario: req.body?.mockScenario || 'success', callbackDelayMs: req.body?.callbackDelayMs }
      : {}),
    authCode: paymentAuthCode(req.body, channel),
  })
  res.status(result.reused ? 200 : 201).json({
    ok: true,
    reused: result.reused,
    payment: serializePayment(result.payment),
    order: serializeOrder(result.order),
  })
}))

posRouter.get('/pos/payments/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const result = await paymentService.result(req.params.id)
  if (!canReadOrder(req.user, result.order)) throw httpError('无权限', 403)
  res.json({ payment: serializePayment(result.payment), order: serializeOrder(result.order) })
}))

posRouter.post('/pos/payments/:id/query', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const before = await paymentService.result(req.params.id)
  if (!canOperateOrderPayment(req.user, before.order)) throw httpError('无权限', 403)
  await requireSweetCardOrderAccess(req.user, before.order)
  const result = await paymentService.queryPayment(req.params.id)
  res.json({ payment: serializePayment(result.payment), order: serializeOrder(result.order) })
}))

posRouter.post('/pos/payments/:id/close', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const before = await paymentService.result(req.params.id)
  if (!canOperateOrderPayment(req.user, before.order)) throw httpError('无权限', 403)
  await requireSweetCardOrderAccess(req.user, before.order)
  if (before.payment.status === 'success') throw httpError('已支付成功的支付单不能关闭', 409)
  if (before.payment.status === 'closed') {
    return res.json({ ok: true, payment: serializePayment(before.payment), order: serializeOrder(before.order) })
  }
  await prisma.$transaction(tx => assertClosedStoreAftercare(tx, before.order.storeId, req.user.id))
  const result = await paymentService.closePayment(req.params.id)
  res.json({ ok: true, payment: serializePayment(result.payment), order: serializeOrder(result.order) })
}))

posRouter.post('/pos/orders/:id/cancel', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  let current = await prisma.order.findUnique({ where: { id: req.params.id } })
  if (!current) throw httpError('订单不存在', 404)
  if (!canCancelOrder(req.user, current)) throw httpError('无权作废该订单', 403)
  await requireSweetCardOrderAccess(req.user, current)
  if (current.status === 'cancelled') {
    const order = await prisma.order.findUnique({ where: { id: current.id }, include: orderInclude() })
    return res.json({ ok: true, order: serializeOrder(order) })
  }
  const cancelReason = normalizeOrderCancelReason(req.body?.reason)
  assertOrderTransition(current.status, 'cancelled')
  const active = await paymentService.activePayment(current.id)
  if (active?.status === 'success') throw httpError('订单已支付成功，不能取消', 409)
  // E：存在未解决的外部支付时禁止取消（可能已扣款，必须先行核对/撤销到终态）
  const unresolvedPayment = await paymentService.unresolvedPayment(current.id)
  assertOrderCancelable(current, unresolvedPayment)
  await prisma.$transaction(tx => assertClosedStoreAftercare(tx, current.storeId, req.user.id))
  if (active) await paymentService.closePayment(active.id)
  current = await prisma.order.findUnique({ where: { id: current.id } })
  const changed = await prisma.$transaction(async (tx) => {
    const savedOrder = await tx.order.findUnique({ where: { id: current.id } })
    if (!savedOrder || savedOrder.storeId !== current.storeId) throw httpError('订单归属已变化，请刷新后重试', 409)
    if (!canCancelOrder(req.user, savedOrder)) throw httpError('无权作废该订单', 403)
    await assertClosedStoreAftercare(tx, savedOrder.storeId, req.user.id)
    await reverseSweetCardRedemption(tx, current.id, { id: req.user.id, name: req.user.username })
    return tx.order.updateMany({
      where: { id: current.id, status: current.status },
      data: {
        status: 'cancelled',
        cancelledAt: new Date(),
        cancelledBy: req.user.username,
        cancelReason,
        version: { increment: 1 },
      },
    })
  })
  if (changed.count !== 1) throw httpError('订单状态已变化，请刷新后重试', 409)
  const order = await prisma.order.findUnique({ where: { id: current.id }, include: orderInclude() })
  res.json({ ok: true, order: serializeOrder(order) })
}))

// V1 compatibility: old clients still complete through the PaymentService.
posRouter.post('/pos/orders/:id/complete', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requirePosUser(req.user)
  const paymentMethod = String(req.body?.paymentMethod ?? '')
  if (!['wechat', 'alipay', 'cash'].includes(paymentMethod)) throw httpError('支付方式不正确')
  const current = await prisma.order.findUnique({ where: { id: req.params.id } })
  if (!current) throw httpError('订单不存在', 404)
  if (!canOperateOrderPayment(req.user, current)) throw httpError('无权限', 403)
  await requireSweetCardOrderAccess(req.user, current)
  if (current.status === 'completed' && current.paymentStatus === 'paid') {
    const order = await prisma.order.findUnique({ where: { id: current.id }, include: orderInclude() })
    return res.json({ ok: true, order: serializeOrder(order) })
  }
  const result = await paymentService.createPayment({
    orderId: current.id,
    channel: paymentMethod,
    requestKey: `v1:${current.id}:${paymentMethod}`,
    paymentMethod: 'cashier-confirm',
  })
  res.json({ ok: true, payment: serializePayment(result.payment), order: serializeOrder(result.order) })
}))
