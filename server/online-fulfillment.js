import crypto from 'node:crypto'
import {httpError} from './pos-core.js'
import {onlineFinancialTransaction} from './online-financial-transaction.js'
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
const deny=()=>{throw httpError('订单当前不可履约',409)}
// Authorize is a mandatory DB-only canonical merchant permission check; it is
// re-run on replay and inside the settlement lock. Customer ownership is NOT it.
export function createOnlineFulfillment(prisma,{authorize}={}) {
 if(typeof authorize!=='function')throw Error('ONLINE_FULFILLMENT_AUTHORITY_REQUIRED')
 return {
  async authorize(input) {
   const rawType=typeof input?.fulfillmentType==='string'?input.fulfillmentType.trim():''
   if(rawType&&!['express','city','pickup'].includes(rawType))throw httpError('履约参数无效',400)
   const resolvedMethod=rawType?(rawType==='pickup'?'PICKUP':'DELIVERY'):input?.method
   if(!input || typeof input.requestKey!=='string' || !/^[A-Za-z0-9:_-]{8,128}$/.test(input.requestKey)
     || !['DELIVERY','PICKUP'].includes(resolvedMethod))throw httpError('履约参数无效',400)
   const fulfillmentType=rawType||(resolvedMethod==='PICKUP'?'pickup':'express')
   const cleanProvider=typeof input.deliveryProvider==='string'&&input.deliveryProvider.trim()?input.deliveryProvider.trim():null
   const cleanTracking=typeof input.trackingNo==='string'&&input.trackingNo.trim()?input.trackingNo.trim():null
   const intent={
    method:resolvedMethod,
    carrierCode:fulfillmentType==='express'?(input.carrierCode??null):null,
    trackingNo:fulfillmentType==='pickup'?null:cleanTracking,
    ...(rawType?{fulfillmentType}:{}),
    ...(fulfillmentType==='city'||(fulfillmentType==='express'&&cleanProvider)?{deliveryProvider:cleanProvider}:{}),
   }
   if(fulfillmentType==='pickup'){
    if(intent.carrierCode!==null || intent.trackingNo!==null || cleanProvider!==null)throw httpError('物流参数无效',400)
   }else if(fulfillmentType==='city'){
    if(!cleanProvider || cleanProvider.length>80 || /[\x00-\x1f\x7f]/.test(cleanProvider))throw httpError('同城配送渠道无效',400)
    if(cleanTracking && (cleanTracking.length>80 || /[\x00-\x1f\x7f]/.test(cleanTracking)))throw httpError('跑腿单号格式无效',400)
   }else{
    if(!/^[A-Za-z0-9_-]{1,40}$/.test(intent.carrierCode||'') || !/^[A-Za-z0-9_-]{1,80}$/.test(intent.trackingNo||''))throw httpError('物流参数无效',400)
    if(cleanProvider && (cleanProvider.length>80 || /[\x00-\x1f\x7f]/.test(cleanProvider)))throw httpError('物流参数无效',400)
   }
   const fingerprint=hash(intent)
   return onlineFinancialTransaction(prisma,input.settlementId,async(tx,settlement)=>{
    if(!settlement)throw httpError('订单不存在',404)
    // Fulfillment uses ReadCommitted below so a waiter obtains a fresh snapshot
    // after the shared settlement advisory lock. Serializable would retain the
    // pre-wait snapshot and miss a rival's authorization in this separate table.
    await tx.$queryRaw`SELECT id FROM online_settlements WHERE id = ${settlement.id} FOR UPDATE`
    const prior=await tx.onlineFulfillmentAuthorization.findUnique({where:{settlementId:settlement.id}})
    const replay=Boolean(prior && prior.settlementId===settlement.id
      && prior.requestKey===input.requestKey && prior.requestFingerprint===fingerprint)
    const authority=await authorize(tx,{settlement,actor:input.actor,input:{...input},replay})
    if(typeof authority?.actorId!=='string'||!authority.actorId.trim()||authority.actorId.length>160)throw httpError('无履约权限',403)
    if(prior){
     if(prior.requestKey!==input.requestKey || prior.requestFingerprint!==fingerprint)deny()
     // Historical authorization survives later refunds; replay never creates a
     // second shipment or pretends that the current financial state is PAID.
     return {...prior,authorizedAt:prior.createdAt}
    }
    if(settlement.status!=='PAID'||!settlement.paidAt||settlement.cancelledAt
      ||settlement.refunds.length||settlement.compensations.length
      ||!settlement.tenders.length||settlement.tenders.some(t=>t.status!=='SUCCEEDED'))deny()
    const quote=await tx.onlineCheckoutQuote.findUnique({where:{id:settlement.quoteId}})
    if(!rawType && quote?.snapshot.fulfillment!==intent.method)deny()
    const authorization=await tx.onlineFulfillmentAuthorization.create({data:{id:'ofa-'+hash(settlement.id),settlementId:settlement.id,
     requestKey:input.requestKey,requestFingerprint:fingerprint,method:intent.method,
     ...(rawType?{fulfillmentType:intent.fulfillmentType}:{}),
     carrierCode:intent.carrierCode,
     ...(intent.deliveryProvider!==undefined?{deliveryProvider:intent.deliveryProvider}:{}),
     trackingNo:intent.trackingNo,actorId:authority.actorId,settlementVersion:settlement.version}})
    return {...authorization,authorizedAt:authorization.createdAt}
   }, {isolationLevel:'ReadCommitted'})
  }
 }
}
