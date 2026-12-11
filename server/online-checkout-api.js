import crypto from 'node:crypto'
import express from 'express'
import { authenticateCustomerSession, bearerToken } from './customer-auth.js'
import { verifyProductionGatewayRequest } from './production-cloudbase-gateway.js'
import { createOnlineCheckout } from './online-checkout.js'
import { createOnlinePaymentFinalizer } from './online-payment-finalizer.js'
import { httpError } from './pos-core.js'
import { onlinePaymentAllowed } from './online-checkout-policy.js'
import { sweetCardAvailableBalance } from './sweet-card-available-balance.js'
import { createOnlineRefundFinalizer } from './online-refund-finalizer.js'
import { onlineFinancialEnvelope } from './online-financial-transaction.js'
import { assertOnlinePickupOperatingStore } from './online-store-operation.js'

const hash = value => crypto.createHash('sha256').update(value).digest('hex')
export function onlineQuotePresentation(quote) {
  const q=quote.snapshot
  return {quoteId:quote.id,userId:quote.userId,version:q.version,expiresAt:quote.expiresAt.toISOString(),
    currency:q.currency,items:q.lines,merchandiseCents:q.merchandiseCents,eligibleMerchandiseCents:q.eligibleMerchandiseCents,
    shippingCents:q.shippingCents,availableSweetCardCents:q.availableSweetCardCents,requestedSweetCardCents:q.requestedSweetCardCents,
    sweetCardCents:q.sweetCardCents,wechatCents:q.wechatCents,totalCents:q.totalCents,commerceRef:q.commerceRef}
}

// Candidate router, not mounted by production startup. Gateway signature alone
// is not customer authority: session AND runtime WeChat identity must agree.
export function createOnlineCheckoutRouter({db,gatewayConfig,paymentService,wechat,env=process.env,logistics=null}) {
  const router=express.Router()
  async function fulfillment(tx,intent){
    if(intent.fulfillment==='PICKUP'){
      await assertOnlinePickupOperatingStore(tx,intent)
    }
  }
  const service=catalog=>createOnlineCheckout(db,{wechat,env,validateFulfillment:fulfillment,resolveCatalog:async()=>catalog})
  const handle=fn=>async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    try{
      verifyProductionGatewayRequest(req,gatewayConfig)
      const token=bearerToken(req.get('authorization'))
      if(req.body?.sessionHash!==hash(token))throw httpError('登录身份核对失败',401)
      const customer=await authenticateCustomerSession({rawToken:token,markerKey:gatewayConfig.markerKey,db})
      if(typeof req.body.openId!=='string' || !req.body.openId || req.body.openId.length>128)throw httpError('微信身份核对失败',401)
      const identity=await db.weChatAuthIdentity.findUnique({where:{provider_appId_openId:{provider:'WECHAT_MINIPROGRAM',appId:gatewayConfig.appId,openId:req.body.openId}}})
      if(identity?.userId!==customer.userId)throw httpError('微信身份核对失败',403)
      return res.json({ok:true,result:await fn(req.body,customer)})
    }catch(error){
      const status=Number(error?.status)
      if (error?.code === 'STORE_CLOSED') return res.status(409).json({ok:false,error:'STORE_CLOSED',code:'STORE_CLOSED',message:error.message})
      return res.status([400,401,403,404,409,429].includes(status)?status:503).json({ok:false,error:status===409 && ['ONLINE_QUOTE_EXPIRED','CATALOG_MAPPING_REQUIRED','SWEET_CARD_NO_ELIGIBLE_ITEMS'].includes(error?.code)?error.code:'ONLINE_CHECKOUT_REQUEST_FAILED'})
    }
  }
  router.post('/capabilities',handle(async(body,customer)=>{
    if(!onlinePaymentAllowed(customer.userId,env))return {enabled:false,stores:[],cards:[]}
    const stores=await db.store.findMany({where:{active:true,pickupEnabled:true},select:{key:true,name:true},orderBy:{key:'asc'}})
    const claims=await db.sweetCardClaim.findMany({where:{userId:customer.userId},include:{account:{include:{binding:true,onlinePolicy:true}}}})
    const now=new Date(),cards=[]
    for(const claim of claims){
      const a=claim.account
      if(!a || a.status!=='ACTIVE' || !a.onlinePolicy?.enabled || (a.validFrom && a.validFrom>now) || (a.expiresAt && a.expiresAt<=now)
        || (a.binding && a.binding.userId!==customer.userId) || (a.bindingMode==='REQUIRED' && a.binding?.userId!==customer.userId))continue
      const available=await sweetCardAvailableBalance(db,a)
      if(available.availableCents>0n)cards.push({walletRef:claim.id,label:`甜意卡 · ${a.publicCardNo.slice(-4)}`,availableCents:String(available.availableCents)})
    }
    let blockedProductIds=[]
    if(db.sweetCardCategoryPolicy && db.onlineProductPolicy){
      const [blockedPolicies,productPolicies]=await Promise.all([
        db.sweetCardCategoryPolicy.findMany({where:{blocked:true},select:{categoryId:true}}),
        db.onlineProductPolicy.findMany({where:{namespace:'cloudbase-miniprogram'},select:{externalProductId:true,enabled:true,product:{select:{productCategoryId:true}}}}),
      ])
      const blockedCategoryIds=new Set(blockedPolicies.map(p=>p.categoryId))
      const allowedByProduct=new Map()
      for(const p of productPolicies){
        const allowed=Boolean(p.enabled) && !blockedCategoryIds.has(p.product?.productCategoryId)
        allowedByProduct.set(p.externalProductId,(allowedByProduct.get(p.externalProductId)||false)||allowed)
      }
      blockedProductIds=[...allowedByProduct.entries()].filter(([,allowed])=>!allowed).map(([id])=>id).sort()
    }
    return {enabled:true,userId:customer.userId,stores,cards,blockedProductIds}
  }))
  router.post('/quote',handle(async(body,customer)=>{
    const c=body.catalog,i=body.intent
    if(!c || typeof c.commerceRef!=='string' || !/^ocd-[0-9a-f]{64}$/.test(c.commerceRef)
      || !Number.isFinite(Date.parse(c.expiresAt)) || Date.parse(c.expiresAt)<=Date.now()
      || Date.parse(c.expiresAt)>Date.now()+15*60000+5000
      || (i?.fulfillment==='DELIVERY' && i.addressRef!==c.commerceRef))throw httpError('商品报价无效',400)
    return onlineQuotePresentation(await service(c).quote(customer.userId,i))
  }))
  router.post('/submit',handle(async(body,customer)=>{
    const s=await service(null).submit(customer.userId,{quoteId:body.quoteId,requestKey:body.requestKey})
    return {settlementId:s.id,status:s.status,totalCents:String(s.totalCents),sweetCardCents:String(s.sweetCardCents),wechatCents:String(s.wechatCents)}
  }))
  router.post('/plan-order',handle(async(body,customer)=>{
    const plan=await service(null).plan(customer.userId,{quoteId:body.quoteId,requestKey:body.requestKey})
    return {...plan,quote:onlineQuotePresentation(plan.quote)}
  }))
  async function owned(body,customer){
    if(typeof body.settlementId!=='string' || body.settlementId.length>160)throw httpError('订单无效',400)
    const s=await db.onlineSettlement.findUnique({where:{id:body.settlementId}})
    if(!s || s.userId!==customer.userId)throw httpError('订单不存在',404)
    return s
  }
  // Read-only logistics state for the order's own owner. It never triggers a
  // WeChat call: a missing or still-pending token is reported as such so the
  // customer keeps the carrier and waybill number instead of a spinner.
  router.post('/logistics',handle(async(body,customer)=>{
    const s=await owned(body,customer)
    if(!logistics)return {status:'UNREGISTERED',waybillToken:null,officialTracking:'UNAVAILABLE'}
    return (await logistics.status(s.id)) || {status:'UNREGISTERED',waybillToken:null,officialTracking:'UNAVAILABLE'}
  }))
  for(const action of ['prepare','cancel','status'])router.post('/'+action,handle(async(body,customer)=>{
    const s=await owned(body,customer)
    if(!paymentService)throw httpError('支付服务暂不可用',503)
    if(action==='status'){
      await paymentService.recover(s.id)
      const current=await db.onlineSettlement.findUnique({where:{id:s.id},include:{tenders:true,refunds:true,compensations:true}})
      return onlineFinancialEnvelope(current)
    }
    return paymentService[action](s.id,customer.userId)
  }))
  return router
}

// Mount BEFORE JSON parsing. Only provider-signed raw bytes can settle payment;
// the customer API deliberately has no client-success/finalize operation.
export function createOnlineWechatNotifyRouter({db,configuration}) {
  const router=express.Router(),finalize=createOnlinePaymentFinalizer(db,configuration)
  const refundFinalize=createOnlineRefundFinalizer(db,configuration)
  router.post('/refund-notify',express.raw({type:'application/json',limit:'1mb'}),async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    try {
      if(!Buffer.isBuffer(req.body))throw httpError('回调格式无效',400)
      await refundFinalize({source:'NOTIFY',rawBody:req.body,headers:req.headers})
      return res.status(204).end()
    }catch(error){return res.status([400,401,403,404,409].includes(error?.status)?error.status:503)
      .json({code:'FAIL',message:'REFUND_NOTIFICATION_NOT_ACCEPTED'})}
  })
  router.post('/notify',express.raw({type:'application/json',limit:'1mb'}),async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    try {
      if(!Buffer.isBuffer(req.body))throw httpError('回调格式无效',400)
      await finalize({source:'NOTIFY',rawBody:req.body,headers:req.headers})
      return res.status(204).end()
    } catch(error) {
      const status=Number(error?.status)
      return res.status([400,401,403,404,409].includes(status)?status:503)
        .json({code:'FAIL',message:'PAYMENT_NOTIFICATION_NOT_ACCEPTED'})
    }
  })
  return router
}
