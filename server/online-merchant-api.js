import express from 'express'
import { verifyProductionGatewayRequest } from './production-cloudbase-gateway.js'
import { createOnlineRefund } from './online-refund.js'
import { createOnlineFulfillment } from './online-fulfillment.js'
import { onlineFinancialEnvelope } from './online-financial-transaction.js'
import { createLegacyWaybillRegister } from './legacy-waybill-register.js'
import { httpError } from './pos-core.js'

// Dedicated merchant-function key, never the customer gateway key. The
// CloudBase merchant function authenticates its runtime OPENID against its
// canonical merchant allowlist before it signs this narrowly scoped request.
export function createOnlineMerchantRouter({ db, gatewayConfig, logistics = null, wechatLogistics = null, shippingSync = null }) {
  const router = express.Router()
  async function activeActor(tx, actor, { settlement, replay = false } = {}){
    if(!actor?.id)throw httpError('商家身份已停用',403)
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`
    const current=actor?.id && await tx.user.findUnique({where:{id:actor.id},select:{id:true,role:true,status:true}})
    if(!current || current.status!=='active')throw httpError('商家身份已停用',403)
    // Existing durable authorizations keep their original result/replay path.
    // Only a new command needs the closed-store aftercare authority check.
    if (settlement && !replay) {
      const quote = await tx.onlineCheckoutQuote.findUnique({ where: { id: settlement.quoteId } })
      if (!quote || quote.userId !== settlement.userId || quote.snapshot?.namespace !== settlement.namespace
        || !['PICKUP', 'DELIVERY'].includes(quote.snapshot.fulfillment)) throw httpError('原订单履约归属需核对', 409)
      if (quote.snapshot.fulfillment === 'PICKUP') {
        const storeRef = quote.snapshot.commerceIntent?.storeRef
        if (typeof storeRef !== 'string' || !storeRef.trim()) throw httpError('原自提门店需核对', 409)
        await tx.$queryRawUnsafe('SELECT key FROM "Store" WHERE key = $1 FOR SHARE', storeRef)
        const store = await tx.store.findUnique({ where: { key: storeRef }, select: { key: true, active: true } })
        if (!store) throw httpError('原自提门店需核对', 409)
        if (store.active !== true && current.role !== 'developer') throw httpError('闭店后的订单善后仅开发者可办理', 403)
      }
    }
    return current.id
  }
  const refund = createOnlineRefund(db, { authorize: async (tx, settlement, actor, { replay }) => activeActor(tx,actor,{settlement,replay}) })
  const fulfillment = createOnlineFulfillment(db, { authorize: async (tx, { settlement, actor, replay }) => ({ actorId: await activeActor(tx,actor,{settlement,replay}) }) })
  const handle = fn => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      verifyProductionGatewayRequest(req, gatewayConfig)
      const openId = req.body?.actorOpenId
      if (typeof openId !== 'string' || !openId || openId.length > 128) throw httpError('商家身份无效', 403)
      const identity = await db.weChatAuthIdentity.findUnique({ where: { provider_appId_openId: {
        provider: 'WECHAT_MINIPROGRAM', appId: gatewayConfig.appId, openId,
      } }, include: { user: true } })
      if (!identity?.user || identity.user.status !== 'active') throw httpError('商家身份尚未关联', 403)
      const settlementId = req.body.settlementId
      if (typeof settlementId !== 'string' || settlementId.length > 160) throw httpError('订单无效', 400)
      const s = await db.onlineSettlement.findUnique({ where: { id: settlementId }, include: { tenders: true, refunds: true, compensations: true } })
      if (!s || s.namespace !== 'cloudbase-miniprogram') throw httpError('订单不存在', 404)
      res.json({ ok: true, result: await fn(req.body, identity.user, s) })
    } catch (error) {
      res.status([400,401,403,404,409,429].includes(error?.status) ? error.status : 503)
        .json({ ok: false, error: 'ONLINE_MERCHANT_REQUEST_FAILED' })
    }
  }
  router.post('/status', handle(async (body, actor, s) => onlineFinancialEnvelope(s)))
  router.post('/refund', handle(async (body, actor, s) => {
    if (typeof body.refundShipping !== 'boolean') throw httpError('退款运费意向无效', 400)
    if(typeof body.reason!=='string' || !body.reason.trim())throw httpError('请填写退款原因',400)
    const r = await refund({ settlementId: s.id, actor, requestKey: body.requestKey,
      items: body.items, reason: body.reason, shippingCents: body.refundShipping ? String(s.shippingCents) : '0' })
    return { refundId: r.id, settlementId: s.id, status: r.status,
      totalCents: String(r.totalCents), sweetCardCents: String(r.sweetCardCents), wechatCents: String(r.wechatCents) }
  }))
  router.post('/fulfill', handle(async (body, actor, s) => {
    const receipt = await fulfillment.authorize({ settlementId: s.id, actor, requestKey: body.requestKey,
      fulfillmentType: body.fulfillmentType, method: body.method,
      carrierCode: body.carrierCode ?? body.expressCompany, deliveryProvider: body.deliveryProvider, trackingNo: body.trackingNo })
    // 微信「发货信息管理」同步的接入点：履约事实已经 durable，这里只做一次幂等
    // 登记（一行 INSERT），真正的微信调用交给后台 worker。
    // DELIVERY（express=1 / city=2）与 PICKUP（4）均登记。
    // 绝不 gate、绝不抛出、绝不改返回：微信同步失败不得变成商家眼里的「发货/取货失败」。
    if (shippingSync) {
      try {
        await shippingSync.register({ settlementId: s.id })
      } catch (error) {
        // 只记录安全分类，不打印任何密钥/隐私字段。
        console.error('[wechat-shipping-sync] SHIPPING_REGISTER_FAILED', receipt.id,
          String((error && error.message) || error).slice(0, 80))
      }
    }
    return {
      authorizationId: receipt.id,
      settlementId: s.id,
      requestKey: receipt.requestKey,
      status: receipt.method === 'DELIVERY' ? 'SHIPPED' : 'PICKED_UP',
      fulfillmentType: receipt.fulfillmentType || (receipt.method === 'PICKUP' ? 'pickup' : 'express'),
      carrier: receipt.carrierCode,
      deliveryProvider: receipt.deliveryProvider ?? null,
      trackingNo: receipt.trackingNo,
      shippedAt: receipt.authorizedAt.toISOString(),
    }
  }))
  // WeChat logistics reporting, deliberately separate from /fulfill: the
  // shipment is already committed before this is called, and a failure here is
  // recorded for background retry instead of surfacing as a shipping error.
  router.post('/logistics', handle(async (body, actor, s) => {
    if (!logistics) throw httpError('物流服务暂不可用', 503)
    return logistics.register({ settlementId: s.id, receiverPhone: body.receiverPhone,
      goodsName: body.goodsName, goodsImgUrl: body.goodsImgUrl, orderDetailPath: body.orderDetailPath })
  }))
  // Legacy payOrder-chain waybill registration. Stateless: order facts arrive
  // from the merchant function's guarded order document, nothing is persisted
  // here, and WeChat's own trans_id+waybill_id identity makes repeats safe.
  if (wechatLogistics) router.post('/legacy-waybill', createLegacyWaybillRegister({ db, gatewayConfig, wechatLogistics }))
  return router
}
