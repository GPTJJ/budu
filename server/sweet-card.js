import { createOfficialClaimCode, claimEnvVersion } from './sweet-card-wechat-code.js'
import { createClaimShareLink } from './sweet-card-url-link.js'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Router } from 'express'
import JSZip from 'jszip'
import QRCode from 'qrcode'
import { prisma, dbReady } from './pg.js'
import { httpError } from './pos-core.js'
import { settlementCoordinator } from './settlements/settlement-coordinator.js'
import {
  ACCOUNT_PERMISSION_KEYS,
  canManageAccounts,
  hasModuleAccess,
  hasSweetCardCapability,
  hasSweetCardPosRedeem,
  hasSweetCardProductionTestAccess,
  MODULE_KEYS,
  normalizeAccountPermissions,
  SWEET_CARD_CAPABILITIES,
} from '../shared/accountPermissions.js'
import {
  SWEET_CARD_PRESENTATION_CONTRACT,
  allocateCents,
  assertDeliveryActivationAllowed,
  assertSweetCardEnabled,
  decryptToken,
  expiryFor,
  isSweetCardToken,
  newCredential,
  parseAmount,
  sweetCardEnabled,
  sweetCardCommercialEnabled,
  tokenHash,
} from './sweet-card-core.js'
import {
  buildSweetCardPresentation,
  buildSweetCardDeliveryState,
  buildClaimAssetEligibility,
  maskedSweetCardNo,
  renderPhysicalClaimAsset,
  renderSweetCardPresentation,
} from './sweet-card-presentation.js'
import { issueSweetCardClaimCredential, revokeSweetCardClaimCredential, claimSceneReference } from './sweet-card-claim.js'
import { assertNewRedemptionAccess, hasNormalPosForStore, rejectSpoof } from './sweet-card-availability.js'
import { mirrorUsersToKv } from './user-store.js'
import { lockSweetCardAccount } from './sweet-card-account-lock.js'
import { sweetCardAvailableBalance } from './sweet-card-available-balance.js'
import {
  createLegacySweetCardIssueRequestKey,
  issueSweetCardBatch,
  logSweetCardIssueObservation,
  normalizeSweetCardIssueRequestKey,
} from './sweet-card-issue.js'

export const sweetCardRouter = Router()
const wrap = (handler) => async (req, res) => {
  try { await handler(req, res) } catch (error) {
    const status = error.status || 500
    if (status >= 500 && error.reported !== true) console.error('[sweet-card]', error)
    res.status(status).json({
      error: status >= 500 && error.publicSafe !== true ? '服务器暂时无法处理，请稍后重试' : error.message || '服务器错误',
      ...(error.publicCode || error.code === 'STORE_CLOSED' ? { code: error.publicCode || error.code } : {}),
      // 微信侧拒绝时带上原始 errcode（纯错误码，不含 token/secret），否则前端只能显示笼统文案。
      ...(Number.isInteger(error.wechatErrcode) ? { wechatErrcode: error.wechatErrcode } : {}),
    })
  }
}
const who = (user) => ({ id: String(user?.id || ''), name: String(user?.displayName || user?.username || '') })
const safeText = (value, max = 200) => String(value || '').trim().slice(0, max)
const BATCH_PURPOSES = new Set(['ACCEPTANCE_TEST', 'COMMERCIAL'])
const reportPurpose = (value, fallback = 'COMMERCIAL') => {
  const purpose = String(value || fallback).trim().toUpperCase()
  if (purpose !== 'ALL' && !BATCH_PURPOSES.has(purpose)) throw httpError('批次用途筛选不正确')
  return purpose
}
const archiveScope = (value) => {
  const normalized = String(value == null ? 'false' : value).trim().toLowerCase()
  if (normalized === 'false') return false
  if (normalized === 'true') return true
  throw httpError('归档筛选不正确')
}
const batchOperationalWhere = (purpose, archived) => ({
  ...(purpose === 'ALL' ? {} : { businessPurpose: purpose }),
  archivedAt: archived ? { not: null } : null,
})
const accountOperationalWhere = (purpose, archived) => ({ batch: { is: batchOperationalWhere(purpose, archived) } })
const requireDb = () => { if (!dbReady()) throw httpError('数据库未配置', 503) }
export const sweetCardClaimPresentationEnabled = (env = process.env) => {
  const appEnv = String(env.APP_ENV || '').trim().toLowerCase()
  if (String(env.SWEET_CARD_MINIPROGRAM_CLAIM_ENABLED || '') !== '1') return false
  if (appEnv === 'test') return true
  if (appEnv !== 'production' && appEnv !== 'prod') return false
  const allowlistedUserIds = String(env.SWEET_CARD_MINIPROGRAM_CLAIM_USER_IDS || '')
    .split(',').map(value => value.trim()).filter(Boolean)
  const publicClaim = String(env.SWEET_CARD_MINIPROGRAM_CLAIM_ALLOWLIST_ONLY ?? '1') === '0'
  return String(env.SWEET_CARD_PRODUCTION_GATEWAY_ENABLED || '') === '1'
    && (publicClaim || (String(env.SWEET_CARD_MINIPROGRAM_CLAIM_ALLOWLIST_ONLY ?? '1') === '1'
      && allowlistedUserIds.length > 0))
}
const requireControlledClaimPresentation = (req) => {
  const appEnv = String(process.env.APP_ENV || '').trim().toLowerCase()
  if (!sweetCardClaimPresentationEnabled()
      || (appEnv === 'test' && req.get('x-budu-test-gateway') !== '1')) {
    throw httpError('NOT_FOUND', 404)
  }
}
export async function retrySweetCardTransaction(operation, {
  maxAttempts = 3,
  wait = (attempt) => delay(20 * attempt + crypto.randomInt(0, 21)),
} = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt)
    } catch (error) {
      if (error?.code !== 'P2034') throw error
      if (attempt === maxAttempts) throw httpError('核销并发冲突，请刷新后重试', 409)
      await wait(attempt)
    }
  }
}
const requireAdmin = (req, capability = SWEET_CARD_CAPABILITIES.VIEW) => {
  if (!hasModuleAccess(req.user, MODULE_KEYS.SWEET_CARD) || !hasSweetCardCapability(req.user, capability)) throw httpError('无甜意卡权限', 403)
}
const requirePos = (req) => {
  if (!hasModuleAccess(req.user, MODULE_KEYS.STORE_POS)) throw httpError('无 POS 权限', 403)
}
const audit = (tx, actor, action, refs = {}, metadata = {}) => tx.sweetCardAuditLog.create({ data: {
  id: `sca-${crypto.randomUUID()}`, action, actorId: actor.id, actorName: actor.name,
  batchId: refs.batchId || null, accountId: refs.accountId || null, credentialId: refs.credentialId || null, metadata,
} })
const effectiveStatus = (row) => row.status === 'ACTIVE' && row.expiresAt && row.expiresAt <= new Date() ? 'EXPIRED' : row.status
const serializeCard = (row, detail = false, viewer = null) => ({
  id: row.id, publicCardNo: row.publicCardNo, batchId: row.batchId,
  initialAmountCents: row.initialAmountCents.toString(), balanceCents: row.balanceCents.toString(),
  validityType: row.validityType, validFrom: row.validFrom, expiresAt: row.expiresAt, status: effectiveStatus(row),
  carrierType: row.carrierType, bindingMode: row.bindingMode,
  recipientType: row.recipientType, recipientLabel: row.recipientLabel, recipientCompany: row.recipientCompany,
  recipientNote: row.recipientNote, giftingScenario: row.giftingScenario, issuedByName: row.issuedByName,
  issuedAt: row.issuedAt, activatedAt: row.activatedAt, createdAt: row.createdAt,
  claimedAt: row.claim?.claimedAt || null,
  binding: row.binding ? { memberId: row.binding.memberId, boundAt: row.binding.boundAt, verificationMethod: row.binding.verificationMethod } : null,
  credentials: (row.credentials || []).map((credential) => ({ id: credential.id, status: credential.status, carrierType: credential.carrierType, activatedAt: credential.activatedAt, revokedAt: credential.revokedAt })),
  ...(detail ? {
    batch: row.batch ? { name: row.batch.name, businessPurpose: row.batch.businessPurpose, presentationTemplateKey: row.batch.presentationTemplateKey } : null,
    delivery: {
      ...buildSweetCardDeliveryState(row),
      activeClaimCredentialId: (row.claimTokens || []).find((token) => !token.revokedAt && !token.consumedAt && token.expiresAt > new Date())?.id || '',
      ...buildClaimAssetEligibility(row, {
        claimPresentationEnabled: sweetCardClaimPresentationEnabled(),
        canIssue: hasModuleAccess(viewer, MODULE_KEYS.SWEET_CARD) && hasSweetCardCapability(viewer, SWEET_CARD_CAPABILITIES.ISSUE),
      }),
    },
    ledger: (row.ledger || []).map((entry) => ({ ...entry, amountCents: entry.amountCents.toString(), balanceAfterCents: entry.balanceAfterCents.toString() })),
  } : {}),
})

async function accountByCredential(tx, token) {
  if (!isSweetCardToken(token) || token.length > 180) throw httpError('不是有效的 budu 甜意卡二维码')
  return tx.sweetCardCredential.findUnique({
    where: { tokenHash: tokenHash(token) },
    include: { account: { include: { binding: true } } },
  })
}

async function loadEligibility(tx, order) {
  const policy = await tx.sweetCardStorePolicy.findUnique({ where: { storeId: order.storeId } })
  if (!policy?.eligible) throw httpError('当前门店未开放甜意卡核销', 403)
  const blocked = new Set((await tx.sweetCardCategoryPolicy.findMany({ where: { blocked: true }, select: { categoryId: true } })).map((row) => row.categoryId))
  const lines = order.items.map((item) => {
    const categoryId = item.product?.productCategoryId || null
    const eligible = item.isGift !== true && !blocked.has(categoryId)
    return { id: item.id, item, categoryId, eligible, eligibleAmountCents: eligible ? BigInt(item.actualAmount) : 0n }
  })
  const eligibleSubtotal = lines.reduce((sum, line) => sum + line.eligibleAmountCents, 0n)
  return { lines, eligibleSubtotal, ineligibleSubtotal: BigInt(order.payableAmount) - eligibleSubtotal }
}

export async function inspectSweetCard({ orderId, token, actor }) {
  assertSweetCardEnabled()
  const [order, credential] = await Promise.all([
    prisma.order.findUnique({ where: { id: orderId }, include: { items: { include: { product: true } }, sweetCardRedemption: true } }),
    accountByCredential(prisma, token),
  ])
  if (!order) throw httpError('订单不存在', 404)
  if (!credential) throw httpError('甜意卡 credential 无效', 404)
  const account = credential.account
  await assertNewRedemptionAccess(prisma, order.storeId, actor.id)
  const eligibility = await loadEligibility(prisma, order)
  const usable = credential.status === 'ACTIVE' && account.status === 'ACTIVE'
    && (!account.expiresAt || account.expiresAt > new Date())
    && (account.bindingMode !== 'REQUIRED' || Boolean(account.binding))
    && !order.sweetCardRedemption
  const spending = await sweetCardAvailableBalance(prisma, account)
  const maximum = usable ? [spending.availableCents, eligibility.eligibleSubtotal, BigInt(order.payableAmount)].reduce((a, b) => a < b ? a : b) : 0n
  return {
    publicCardNo: account.publicCardNo, status: account.status, credentialStatus: credential.status,
    balanceCents: account.balanceCents.toString(), expiresAt: account.expiresAt, bindingMode: account.bindingMode,
    bound: Boolean(account.binding), eligibleSubtotalCents: eligibility.eligibleSubtotal.toString(),
    ineligibleSubtotalCents: eligibility.ineligibleSubtotal.toString(), maximumRedeemableCents: maximum.toString(),
    remainingPayableCents: (BigInt(order.payableAmount) - maximum).toString(), usable,
  }
}

export async function redeemSweetCard({ orderId, token, amountCents, requestKey, actor }) {
  assertSweetCardEnabled()
  if (String(requestKey || '').length < 8 || String(requestKey || '').length > 160) throw httpError('核销幂等键不正确')
  const runTransaction = () => prisma.$transaction(async (tx) => {
    await settlementCoordinator.lockOrder(tx, orderId)
    const accessOrder = await tx.order.findUnique({ where: { id: orderId }, select: { storeId: true } })
    if (!accessOrder) throw httpError('订单不存在', 404)
    // Re-read the same economic identity in every fresh transaction snapshot.
    const replay = await tx.sweetCardRedemption.findUnique({ where: { requestKey: String(requestKey) } })
    if (replay) {
      const user = await tx.user.findUnique({ where: { id: actor.id } })
      if (!hasNormalPosForStore(user, accessOrder.storeId)) throw httpError('无该门店 POS 权限', 403)
      if (replay.orderId !== orderId) throw httpError('核销幂等键已用于其他订单', 409)
      return { reused: true, redemption: replay, order: await tx.order.findUnique({ where: { id: orderId } }) }
    }
    const authorization = await assertNewRedemptionAccess(tx, accessOrder.storeId, actor.id, { lock: true })
    const credential = await accountByCredential(tx, token)
    if (!credential) throw httpError('甜意卡 credential 无效', 404)
    await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS locked', credential.accountId)
    const account = await tx.sweetCardAccount.findUnique({ where: { id: credential.accountId }, include: { binding: true } })
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: { include: { product: true } }, sweetCardRedemption: true } })
    if (!order) throw httpError('订单不存在', 404)
    if (order.status !== 'pending_payment' || !['unpaid', 'failed'].includes(order.paymentStatus)) throw httpError('当前订单不可核销甜意卡', 409)
    if (order.sweetCardRedemption || order.sweetCardAmount > 0n) throw httpError('一笔订单最多使用一张甜意卡', 409)
    if (credential.status === 'ACTIVE' && account.status === 'EXHAUSTED') throw httpError('甜意卡余额不足', 409)
    if (credential.status !== 'ACTIVE' || account.status !== 'ACTIVE') throw httpError('甜意卡未激活或不可用', 409)
    if (account.expiresAt && account.expiresAt <= new Date()) throw httpError('甜意卡已过期', 409)
    if (account.bindingMode === 'REQUIRED' && !account.binding) throw httpError('该甜意卡需先完成身份绑定', 409)
    const eligibility = await loadEligibility(tx, order)
    const spending = await sweetCardAvailableBalance(tx, account)
    if (spending.availableCents <= 0n) throw httpError('甜意卡当前可用余额不足', 409)
    const maximum = [spending.availableCents, eligibility.eligibleSubtotal, BigInt(order.payableAmount)].reduce((a, b) => a < b ? a : b)
    if (maximum <= 0n) throw httpError('当前订单没有甜意卡可用商品', 409)
    const amount = amountCents == null ? maximum : parseAmount(amountCents, '核销金额')
    if (amount > maximum) throw httpError('核销金额超过本单可用额度', 409)
    const allocated = allocateCents(amount, eligibility.lines)
    const redemptionId = `scr-${crypto.randomUUID()}`
    const redemptionNo = `SCR${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(5).toString('hex').toUpperCase()}`
    const balanceAfter = account.balanceCents - amount
    const redemption = await tx.sweetCardRedemption.create({ data: {
      id: redemptionId, redemptionNo, orderId, accountId: account.id, credentialId: credential.id,
      amountCents: amount, eligibleSubtotalCents: eligibility.eligibleSubtotal, ineligibleSubtotalCents: eligibility.ineligibleSubtotal,
      requestKey: String(requestKey), storeIdSnapshot: order.storeId, redeemedById: actor.id, redeemedByName: actor.name,
      items: { create: allocated.map((line) => ({
        id: `sri-${crypto.randomUUID()}`, orderItemId: line.item.id, productId: line.item.productId,
        categoryIdSnapshot: line.categoryId, eligibleSnapshot: line.eligible,
        eligibleAmountCents: line.eligibleAmountCents, redeemedAmountCents: line.redeemedAmountCents,
      })) },
    } })
    for (const line of allocated) await tx.orderItem.update({ where: { id: line.item.id }, data: {
      sweetCardEligibleSnapshot: line.eligible, sweetCardCategoryIdSnapshot: line.categoryId,
      sweetCardRedeemedAmount: line.redeemedAmountCents,
    } })
    await tx.sweetCardLedger.create({ data: {
      id: `scl-${crypto.randomUUID()}`, accountId: account.id, type: 'REDEEM', amountCents: -amount,
      balanceAfterCents: balanceAfter, orderId, redemptionId, requestKey: `redeem:${requestKey}`,
      actorId: actor.id, actorName: actor.name, metadata: { storeId: order.storeId },
    } })
    await tx.sweetCardAccount.update({ where: { id: account.id }, data: {
      balanceCents: balanceAfter, status: balanceAfter === 0n ? 'EXHAUSTED' : 'ACTIVE', version: { increment: 1 },
    } })
    await tx.order.update({ where: { id: order.id }, data: { sweetCardAmount: amount, ...(amount === order.payableAmount ? { paymentStatus: 'pending' } : {}), version: { increment: 1 } } })
    await audit(tx, actor, 'sweet_card.redeemed', { accountId: account.id, credentialId: credential.id }, { orderId, amountCents: amount.toString(), storeId: order.storeId, authorization: { authority: 'STORE_AVAILABILITY_1_0', ...authorization } })
    let settledOrder = await tx.order.findUnique({ where: { id: order.id } })
    if (amount === order.payableAmount) settledOrder = await settlementCoordinator.settleSweetCard(tx, { orderId: order.id })
    return { reused: false, redemption, order: settledOrder }
  }, { isolationLevel: 'Serializable' })

  // P2034 aborts the whole DB-only transaction. Never retry an individual write
  // or another error (whose commit outcome may be unknown).
  return retrySweetCardTransaction(runTransaction)
}

sweetCardRouter.get('/sweet-cards/config', wrap(async (req, res) => {
  const productionTestAllowed = hasSweetCardProductionTestAccess(req.user)
  const commercialAllowed = hasModuleAccess(req.user, MODULE_KEYS.STORE_POS)
  const adminAllowed = hasModuleAccess(req.user, MODULE_KEYS.SWEET_CARD) && hasSweetCardCapability(req.user, SWEET_CARD_CAPABILITIES.VIEW)
  const claimPresentationEnabled = sweetCardClaimPresentationEnabled()
  res.json({ enabled: adminAllowed || (sweetCardEnabled() && commercialAllowed), productionTestAllowed, commercialAllowed, claimPresentationEnabled, presentation: SWEET_CARD_PRESENTATION_CONTRACT })
}))

const requireAllowlistAdmin = (req) => {
  if (!canManageAccounts(req.user)) throw httpError('仅开发者可管理生产测试名单', 403)
}

sweetCardRouter.get('/sweet-cards/production-test-allowlist', wrap(async (req, res) => {
  requireDb(); requireAllowlistAdmin(req)
  const users = await prisma.user.findMany({ where: { status: { not: 'disabled' } }, orderBy: { createdAt: 'asc' } })
  res.json({ principals: users.filter(hasSweetCardProductionTestAccess).map((user) => ({ id: user.id, role: user.role })) })
}))

sweetCardRouter.put('/sweet-cards/production-test-allowlist/:principalId', wrap(async (req, res) => {
  requireDb(); requireAllowlistAdmin(req)
  if (typeof req.body?.enabled !== 'boolean') throw httpError('enabled 必须为布尔值')
  const actor = who(req.user)
  const target = await prisma.user.findUnique({ where: { id: req.params.principalId } })
  if (!target || target.status === 'disabled' || target.role === 'public') throw httpError('测试账号不存在或不可用', 404)
  if (req.body.enabled && !hasModuleAccess(target, MODULE_KEYS.STORE_POS)) throw httpError('测试账号缺少 POS 原始权限', 409)
  const before = hasSweetCardProductionTestAccess(target)
  const permissions = {
    ...normalizeAccountPermissions(target.permissions, target.role, target.assetCenter === true),
    [ACCOUNT_PERMISSION_KEYS.SWEET_CARD_PRODUCTION_TEST]: req.body.enabled,
  }
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: target.id }, data: {
      permissions,
      permissionsUpdatedAt: new Date(),
      permissionsUpdatedBy: req.user.username,
    } })
    await audit(tx, actor, req.body.enabled ? 'sweet_card.production_test_allowlist_enabled' : 'sweet_card.production_test_allowlist_disabled', {}, {
      targetPrincipalId: target.id,
      before,
      after: req.body.enabled,
      change: req.body.enabled ? 'ADD' : 'REMOVE',
    })
  })
  await mirrorUsersToKv()
  res.json({ ok: true, principal: { id: target.id, role: target.role, enabled: req.body.enabled } })
}))

sweetCardRouter.get('/sweet-cards/pos-operators', wrap(async (req, res) => {
  requireDb(); requireAllowlistAdmin(req)
  const users = await prisma.user.findMany({ where: { status: { not: 'disabled' } }, orderBy: { createdAt: 'asc' } })
  res.json({ principals: users.filter(hasSweetCardPosRedeem).map((user) => ({ id: user.id, role: user.role, storeKeys: user.storeKeys })) })
}))

// LEGACY / NOT_AUTHORITATIVE_FOR_POS_REDEMPTION. Preserve historical grants.
sweetCardRouter.put('/sweet-cards/pos-operators/:principalId', wrap(async (req, res) => {
  requireDb(); requireAllowlistAdmin(req)
  throw httpError('甜意卡核销已自动继承门店 POS 权限，无需单独授权', 410)
}))

export async function buildSweetCardOverview(
  user,
  { businessPurpose = 'COMMERCIAL', archived = 'false' } = {},
  db = prisma,
) {
  if (!hasModuleAccess(user, MODULE_KEYS.SWEET_CARD) || !hasSweetCardCapability(user, SWEET_CARD_CAPABILITIES.VIEW)) {
    throw httpError('无甜意卡权限', 403)
  }
  assertSweetCardEnabled()
  const resolvedPurpose = reportPurpose(businessPurpose)
  const resolvedArchived = archiveScope(archived)
  const where = accountOperationalWhere(resolvedPurpose, resolvedArchived)
  const [groups, sums, expired, issued, claimed] = await Promise.all([
    db.sweetCardAccount.groupBy({ by: ['status'], where, _count: { _all: true } }),
    db.sweetCardAccount.aggregate({ where, _count: { _all: true }, _sum: { initialAmountCents: true, balanceCents: true } }),
    db.sweetCardAccount.count({ where: { ...where, status: 'ACTIVE', expiresAt: { lte: new Date() } } }),
    db.sweetCardAccount.count({ where: { ...where, issuedAt: { not: null } } }),
    db.sweetCardClaim.count({ where: { account: where } }),
  ])
  const statusCounts = Object.fromEntries(groups.map((row) => [row.status, row._count._all]))
  statusCounts.ACTIVE = Math.max(0, (statusCounts.ACTIVE || 0) - expired)
  statusCounts.EXPIRED = (statusCounts.EXPIRED || 0) + expired
  return {
    businessPurpose: resolvedPurpose,
    archived: resolvedArchived,
    statusCounts,
    count: sums._count._all,
    issued,
    claimed,
    initialAmountCents: String(sums._sum.initialAmountCents || 0),
    balanceCents: String(sums._sum.balanceCents || 0),
  }
}

sweetCardRouter.get('/sweet-cards/overview', wrap(async (req, res) => {
  requireDb()
  res.json(await buildSweetCardOverview(req.user, {
    businessPurpose: req.query.businessPurpose,
    archived: req.query.archived,
  }))
}))

sweetCardRouter.get('/sweet-cards/reconciliation', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.AUDIT); assertSweetCardEnabled()
  const [accounts, ledger] = await Promise.all([
    prisma.sweetCardAccount.findMany({ select: { id: true, balanceCents: true, batch: { select: { businessPurpose: true } } } }),
    prisma.sweetCardLedger.findMany({ select: { type: true, amountCents: true, account: { select: { batch: { select: { businessPurpose: true } } } } } }),
  ])
  const summarize = (purpose) => {
    const accountRows = purpose === 'ALL' ? accounts : accounts.filter((row) => row.batch?.businessPurpose === purpose)
    const ledgerRows = purpose === 'ALL' ? ledger : ledger.filter((row) => row.account.batch?.businessPurpose === purpose)
    const amount = (type) => ledgerRows.filter((row) => row.type === type).reduce((sum, row) => sum + row.amountCents, 0n)
    const balance = accountRows.reduce((sum, row) => sum + row.balanceCents, 0n)
    const ledgerSum = ledgerRows.reduce((sum, row) => sum + row.amountCents, 0n)
    return { cards: accountRows.length, issueCents: amount('ISSUE').toString(), redeemCents: (-amount('REDEEM')).toString(), refundCents: amount('REFUND').toString(), reversalCents: amount('REVERSAL').toString(), balanceCents: balance.toString(), ledgerCents: ledgerSum.toString(), deltaCents: (ledgerSum - balance).toString() }
  }
  res.json({ scope: 'ALL_REAL_FACTS', all: summarize('ALL'), byPurpose: { COMMERCIAL: summarize('COMMERCIAL'), ACCEPTANCE_TEST: summarize('ACCEPTANCE_TEST') } })
}))

sweetCardRouter.get('/sweet-cards/cards', wrap(async (req, res) => {
  requireDb(); requireAdmin(req); assertSweetCardEnabled()
  const businessPurpose = reportPurpose(req.query.businessPurpose)
  const archived = archiveScope(req.query.archived)
  const where = accountOperationalWhere(businessPurpose, archived)
  if (req.query.status) where.status = String(req.query.status)
  if (req.query.batchId) where.batchId = String(req.query.batchId)
  const cards = await prisma.sweetCardAccount.findMany({ where, orderBy: { createdAt: 'desc' }, take: 300, include: { binding: true, credentials: true, claim: { select: { claimedAt: true } } } })
  res.json({ businessPurpose, archived, cards: cards.map((row) => serializeCard(row)) })
}))

sweetCardRouter.get('/sweet-cards/cards/:id', wrap(async (req, res) => {
  requireDb(); requireAdmin(req); assertSweetCardEnabled()
  const card = await prisma.sweetCardAccount.findUnique({
    where: { id: req.params.id },
    include: {
      batch: { select: { name: true, businessPurpose: true, presentationTemplateKey: true } },
      binding: true,
      credentials: true,
      claim: { select: { claimedAt: true } },
      claimTokens: {
        orderBy: { createdAt: 'desc' }, take: 1,
        select: { id: true, expiresAt: true, revokedAt: true, consumedAt: true, createdAt: true },
      },
      ledger: { orderBy: { createdAt: 'desc' } },
    },
  })
  if (!card) throw httpError('甜意卡不存在', 404)
  res.json({ card: serializeCard(card, true, req.user) })
}))

sweetCardRouter.get('/sweet-cards/usage', wrap(async (req, res) => {
  requireDb(); requireAdmin(req); assertSweetCardEnabled()
  const businessPurpose = reportPurpose(req.query.businessPurpose)
  const archived = archiveScope(req.query.archived)
  const redemptions = await prisma.sweetCardRedemption.findMany({
    where: { account: accountOperationalWhere(businessPurpose, archived) },
    orderBy: { createdAt: 'desc' }, take: 300,
    include: { account: { select: { publicCardNo: true } }, order: { select: { orderNo: true } } },
  })
  res.json({ businessPurpose, archived, redemptions: redemptions.map((row) => ({
    id: row.id, redemptionNo: row.redemptionNo, orderId: row.orderId, orderNo: row.order.orderNo,
    publicCardNo: row.account.publicCardNo, storeId: row.storeIdSnapshot,
    amountCents: row.amountCents.toString(), eligibleSubtotalCents: row.eligibleSubtotalCents.toString(),
    ineligibleSubtotalCents: row.ineligibleSubtotalCents.toString(), redeemedByName: row.redeemedByName, createdAt: row.createdAt,
  })) })
}))

sweetCardRouter.get('/sweet-cards/batches', wrap(async (req, res) => {
  requireDb(); requireAdmin(req); assertSweetCardEnabled()
  const businessPurpose = reportPurpose(req.query.businessPurpose)
  const archived = archiveScope(req.query.archived)
  const batches = await prisma.sweetCardBatch.findMany({ where: batchOperationalWhere(businessPurpose, archived), orderBy: { createdAt: 'desc' }, include: { accounts: { select: { status: true, balanceCents: true, initialAmountCents: true, issuedAt: true } } } })
  res.json({ businessPurpose, archived, batches: batches.map(({ accounts, ...batch }) => ({ ...batch, faceValueCents: batch.faceValueCents.toString(), totalInitialAmountCents: batch.totalInitialAmountCents.toString(), metrics: {
    issued: accounts.filter((a) => a.issuedAt).length, activated: accounts.filter((a) => ['ACTIVE', 'EXHAUSTED'].includes(a.status)).length,
    consumedCents: accounts.reduce((sum, a) => sum + a.initialAmountCents - a.balanceCents, 0n).toString(),
    balanceCents: accounts.reduce((sum, a) => sum + a.balanceCents, 0n).toString(),
  } })) })
}))

async function setBatchArchived(req, shouldArchive) {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.MANAGE); assertSweetCardEnabled()
  const actor = who(req.user)
  const reason = safeText(req.body?.reason, 200)
  return prisma.$transaction(async (tx) => {
    const batch = await tx.sweetCardBatch.findUnique({ where: { id: req.params.id }, select: { id: true, name: true, businessPurpose: true, archivedAt: true } })
    if (!batch) throw httpError('甜意卡批次不存在', 404)
    if (shouldArchive === Boolean(batch.archivedAt)) throw httpError(shouldArchive ? '批次已归档' : '批次未归档', 409)
    const archivedAt = shouldArchive ? new Date() : null
    const changed = await tx.sweetCardBatch.updateMany({
      where: { id: batch.id, archivedAt: shouldArchive ? null : { not: null } },
      data: { archivedAt },
    })
    if (changed.count !== 1) throw httpError('批次已被其他操作更新，请刷新后重试', 409)
    await audit(tx, actor, shouldArchive ? 'sweet_card.batch_archived' : 'sweet_card.batch_restored', { batchId: batch.id }, {
      visibilityOnly: true,
      reason,
      beforeArchivedAt: batch.archivedAt,
      afterArchivedAt: archivedAt,
    })
    return { id: batch.id, name: batch.name, businessPurpose: batch.businessPurpose, archivedAt }
  })
}

sweetCardRouter.post('/sweet-cards/batches/:id/archive', wrap(async (req, res) => {
  res.json({ ok: true, batch: await setBatchArchived(req, true) })
}))

sweetCardRouter.post('/sweet-cards/batches/:id/restore', wrap(async (req, res) => {
  res.json({ ok: true, batch: await setBatchArchived(req, false) })
}))

sweetCardRouter.post('/sweet-cards/batches', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const actor = who(req.user)
  const suppliedRequestKey = req.get('Idempotency-Key')
  const compatibilityRequest = !suppliedRequestKey
  const requestKey = compatibilityRequest
    ? createLegacySweetCardIssueRequestKey()
    : normalizeSweetCardIssueRequestKey(suppliedRequestKey)
  if (compatibilityRequest) {
    logSweetCardIssueObservation({
      event: 'LEGACY_REQUEST_WITHOUT_IDEMPOTENCY_KEY',
      operation: 'SWEET_CARD_BATCH_ISSUE',
    })
  }
  const result = await issueSweetCardBatch({
    db: prisma,
    actor,
    requestKey,
    input: req.body,
    observe: logSweetCardIssueObservation,
  })
  if (result.event !== 'NEW_REQUEST') res.set('Idempotent-Replayed', 'true')
  res.status(201).json(result.response)
}))

async function cardTransition(req, action, { deliveryActivation = false } = {}) {
  const actor = who(req.user)
  const capability = action === 'VOID' ? SWEET_CARD_CAPABILITIES.VOID : action === 'FROZEN' || action === 'UNFREEZE' ? SWEET_CARD_CAPABILITIES.FREEZE : SWEET_CARD_CAPABILITIES.ACTIVATE
  requireAdmin(req, capability); assertSweetCardEnabled()
  return prisma.$transaction(async (tx) => {
    await lockSweetCardAccount(tx, req.params.id)
    const now = new Date()
    const card = await tx.sweetCardAccount.findUnique({
      where: { id: req.params.id },
      include: {
        credentials: { where: { status: { not: 'REVOKED' } } },
        ...(deliveryActivation ? {
          claimTokens: {
            where: { revokedAt: null, consumedAt: null, expiresAt: { gt: now } },
            orderBy: { createdAt: 'desc' }, take: 1,
          },
        } : {}),
      },
    })
    if (!card) throw httpError('甜意卡不存在', 404)
    if (deliveryActivation) assertDeliveryActivationAllowed(card, now)
    let status = action === 'UNFREEZE' ? 'ACTIVE' : action
    if (action === 'ACTIVE') {
      if (!['CREATED', 'FROZEN'].includes(card.status)) throw httpError('当前状态不可激活', 409)
      status = card.balanceCents === 0n ? 'EXHAUSTED' : 'ACTIVE'
      await tx.sweetCardCredential.updateMany({ where: { accountId: card.id, status: 'UNACTIVATED' }, data: { status: 'ACTIVE', activatedAt: now } })
    } else if (action === 'FROZEN' && card.status !== 'ACTIVE') throw httpError('仅 ACTIVE 卡可冻结', 409)
    else if (action === 'UNFREEZE' && card.status !== 'FROZEN') throw httpError('仅 FROZEN 卡可解冻', 409)
    else if (action === 'VOID' && ['EXHAUSTED', 'VOID'].includes(card.status)) throw httpError('当前状态不可作废', 409)
    const data = { status, version: { increment: 1 } }
    if (action === 'ACTIVE') Object.assign(data, { validFrom: card.validFrom || now, expiresAt: card.expiresAt || expiryFor(card.validityType, card.validFrom || now), activatedById: actor.id, activatedAt: card.activatedAt || now })
    await tx.sweetCardAccount.update({ where: { id: card.id }, data })
    if (action === 'VOID') await tx.sweetCardCredential.updateMany({ where: { accountId: card.id, status: { not: 'REVOKED' } }, data: { status: 'REVOKED', revokedAt: now, revokeReason: 'CARD_VOID' } })
    await audit(tx, actor, `sweet_card.${action.toLowerCase()}`, { accountId: card.id }, { before: card.status, after: status })
    if (deliveryActivation) await audit(tx, actor, 'sweet_card.card_delivery_activated', { accountId: card.id }, {
      before: card.status, after: status, economicMutation: false,
    })
    return tx.sweetCardAccount.findUnique({ where: { id: card.id }, include: { binding: true, credentials: true } })
  })
}

for (const [path, action] of [['activate', 'ACTIVE'], ['freeze', 'FROZEN'], ['unfreeze', 'UNFREEZE'], ['void', 'VOID']]) {
  sweetCardRouter.post(`/sweet-cards/cards/:id/${path}`, wrap(async (req, res) => { requireDb(); res.json({ card: serializeCard(await cardTransition(req, action)) }) }))
}

sweetCardRouter.post('/sweet-cards/cards/:id/activate-delivery', wrap(async (req, res) => {
  requireDb()
  res.json({ card: serializeCard(await cardTransition(req, 'ACTIVE', { deliveryActivation: true })) })
}))

sweetCardRouter.put('/sweet-cards/cards/:id/presentation', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const actor = who(req.user)
  const fields = {
    recipientType: safeText(req.body?.recipientType, 60),
    recipientLabel: safeText(req.body?.recipientLabel, 120),
    recipientCompany: safeText(req.body?.recipientCompany, 120),
    giftingScenario: safeText(req.body?.giftingScenario, 120),
    recipientNote: safeText(req.body?.recipientNote, 300),
  }
  const card = await prisma.$transaction(async (tx) => {
    await lockSweetCardAccount(tx, req.params.id)
    const current = await tx.sweetCardAccount.findUnique({ where: { id: req.params.id } })
    if (!current) throw httpError('甜意卡不存在', 404)
    if (current.carrierType !== 'ELECTRONIC') throw httpError('仅电子卡可编辑发放展示信息', 409)
    const changedFields = Object.keys(fields).filter(key => fields[key] !== current[key])
    const updated = changedFields.length
      ? await tx.sweetCardAccount.update({ where: { id: current.id }, data: { ...fields, version: { increment: 1 } } })
      : current
    await audit(tx, actor, 'sweet_card.presentation_updated', { accountId: current.id }, {
      changedFields, presentationOnly: true, economicMutation: false,
    })
    return updated
  })
  res.json({ ok: true, card: serializeCard(card) })
}))

sweetCardRouter.post('/sweet-cards/cards/:id/bind', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.MANAGE); assertSweetCardEnabled()
  const actor = who(req.user); const memberId = safeText(req.body?.memberId, 100)
  const binding = await prisma.$transaction(async tx => {
    await lockSweetCardAccount(tx, req.params.id)
    const card = await tx.sweetCardAccount.findUnique({ where: { id: req.params.id }, include: { binding: true, claim: true } })
    if (!card) throw httpError('甜意卡不存在', 404)
    if (card.bindingMode === 'NONE') throw httpError('该卡不允许绑定', 409)
    if (card.binding || card.claim) throw httpError('甜意卡已领取或绑定', 409)
    if (!await tx.member.findUnique({ where: { id: memberId } })) throw httpError('客户身份不存在', 404)
    const created = await tx.sweetCardBinding.create({ data: {
      id: `scbind-${crypto.randomUUID()}`, accountId: card.id, memberId, userId: null,
      channel: 'ADMIN', boundById: actor.id, boundByName: actor.name,
    } })
    await audit(tx, actor, 'sweet_card.bound', { accountId: card.id }, { memberId, channel: 'ADMIN' })
    return created
  })
  res.status(201).json({ binding })
}))

sweetCardRouter.post('/sweet-cards/cards/:id/lost', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.FREEZE); assertSweetCardEnabled()
  const actor = who(req.user); const now = new Date()
  const card = await prisma.$transaction(async (tx) => {
    await lockSweetCardAccount(tx, req.params.id)
    const current = await tx.sweetCardAccount.findUnique({ where: { id: req.params.id }, include: { binding: true } })
    if (!current) throw httpError('甜意卡不存在', 404)
    if (!current.binding) throw httpError('只有已合法绑定的卡可挂失', 409)
    if (!['ACTIVE', 'FROZEN'].includes(current.status)) throw httpError('当前状态不可挂失', 409)
    await tx.sweetCardCredential.updateMany({ where: { accountId: current.id, status: { not: 'REVOKED' } }, data: { status: 'REVOKED', revokedAt: now, revokeReason: 'LOST' } })
    await tx.sweetCardAccount.update({ where: { id: current.id }, data: { status: 'LOST', version: { increment: 1 } } })
    await audit(tx, actor, 'sweet_card.lost', { accountId: current.id }, { before: current.status, after: 'LOST' })
    return tx.sweetCardAccount.findUnique({ where: { id: current.id }, include: { binding: true, credentials: true } })
  })
  res.json({ card: serializeCard(card) })
}))

sweetCardRouter.post('/sweet-cards/cards/:id/replace', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.MANAGE); assertSweetCardEnabled()
  const actor = who(req.user)
  const result = await prisma.$transaction(async (tx) => {
    await lockSweetCardAccount(tx, req.params.id)
    const card = await tx.sweetCardAccount.findUnique({ where: { id: req.params.id }, include: { binding: true, credentials: { where: { status: 'REVOKED', revokeReason: 'LOST' }, orderBy: { revokedAt: 'desc' }, take: 1 } } })
    if (!card) throw httpError('甜意卡不存在', 404)
    if (!card.binding || card.status !== 'LOST') throw httpError('仅已绑定且已挂失的卡可补发', 409)
    const generated = newCredential(); const credentialId = `scc-${crypto.randomUUID()}`; const now = new Date()
    await tx.sweetCardCredential.create({ data: { id: credentialId, accountId: card.id, publicTokenId: generated.publicTokenId,
      tokenHash: generated.tokenHash, tokenCiphertext: generated.ciphertext, tokenIv: generated.iv, tokenTag: generated.tag,
      status: 'ACTIVE', carrierType: card.carrierType, activatedAt: now } })
    if (card.credentials[0]) await tx.sweetCardCredential.update({ where: { id: card.credentials[0].id }, data: { replacedByCredentialId: credentialId } })
    await tx.sweetCardAccount.update({ where: { id: card.id }, data: { status: card.balanceCents === 0n ? 'EXHAUSTED' : 'ACTIVE', version: { increment: 1 } } })
    await audit(tx, actor, 'sweet_card.credential_replaced', { accountId: card.id, credentialId }, { valueAccountUnchanged: true })
    return { accountId: card.id, credentialId }
  })
  res.status(201).json({ ok: true, ...result, exportRequired: true })
}))

sweetCardRouter.get('/sweet-cards/batches/:id/export', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const actor = who(req.user)
  const batch = await prisma.sweetCardBatch.findUnique({ where: { id: req.params.id }, include: { accounts: { include: { credentials: { where: { status: { not: 'REVOKED' } }, take: 1 } } } } })
  if (!batch) throw httpError('批次不存在', 404)
  const zip = new JSZip(); const manifest = [['cardNo', 'faceValueCents', 'validityType', 'carrierType', 'qrFile'].join(',')]
  for (const card of batch.accounts) {
    const credential = card.credentials[0]; if (!credential) continue
    const svg = await QRCode.toString(decryptToken(credential), { type: 'svg', errorCorrectionLevel: 'H', margin: 4, width: 1200 })
    const name = `${card.publicCardNo}.svg`; zip.file(name, svg)
    manifest.push([card.publicCardNo, card.initialAmountCents.toString(), card.validityType, card.carrierType, name].join(','))
  }
  zip.file('manifest.csv', `\uFEFF${manifest.join('\n')}`)
  const output = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  await audit(prisma, actor, 'sweet_card.qr_exported', { batchId: batch.id }, { cardCount: batch.accounts.length })
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'application/zip'); res.setHeader('Content-Disposition', `attachment; filename="${batch.id}.zip"`); res.send(output)
}))

sweetCardRouter.get('/sweet-cards/cards/:id/presentation', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const card = await prisma.sweetCardAccount.findUnique({ where: { id: req.params.id }, include: { binding: true, batch: true } })
  if (!card) throw httpError('卡片不存在', 404)
  const presentation = buildSweetCardPresentation(card, { carrierType: 'ELECTRONIC' })
  const svg = renderSweetCardPresentation(presentation)
  await audit(prisma, who(req.user), 'sweet_card.presentation_exported', { accountId: card.id }, { templateKey: presentation.designVersion, credentialPurpose: 'NONE', economicMutation: false })
  res.setHeader('Cache-Control', 'no-store'); res.type('image/svg+xml').send(svg)
}))

async function generateClaimPresentation(req, card) {
  requireControlledClaimPresentation(req)
  requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE)
  assertSweetCardEnabled()
  if (req.body?.holderVerificationConfirmed !== true || req.body?.separateProofDelivery !== true) {
    throw httpError('必须确认持有人核验并通过独立渠道交付领取凭证', 400)
  }
  const eligibility = buildClaimAssetEligibility(card, { claimPresentationEnabled: true, canIssue: true })
  if (!eligibility.claimAssetEligible) {
    const error = httpError(eligibility.claimAssetBlockedReason, 409)
    error.publicCode = eligibility.claimAssetBlockedCode
    throw error
  }
  const activeClaimCredential = (card.claimTokens || []).find(row => !row.revokedAt && !row.consumedAt && row.expiresAt > new Date())
  if (activeClaimCredential && req.body?.reissueConfirmed !== true) {
    const error = httpError('已有有效领取凭证，重新生成前必须二次确认', 409)
    error.publicCode = 'CLAIM_CREDENTIAL_REISSUE_CONFIRMATION_REQUIRED'
    throw error
  }
  const carrierType = ['PHYSICAL', 'ELECTRONIC'].includes(req.body?.carrierType) ? req.body.carrierType : card.carrierType
  const actor = who(req.user)
  const credentialId = crypto.randomUUID()
  const claimQrDataUrl = await createOfficialClaimCode({ credentialId })
  let credential
  try {
    credential = await issueSweetCardClaimCredential({
      accountId: card.id,
      credentialId,
      createdById: actor.id,
      reissueConfirmed: req.body?.reissueConfirmed === true,
    })
  } catch (error) {
    if (error?.message === 'CLAIM_CREDENTIAL_REISSUE_CONFIRMATION_REQUIRED') {
      const publicError = httpError('已有有效领取凭证，重新生成前必须二次确认', 409)
      publicError.publicCode = 'CLAIM_CREDENTIAL_REISSUE_CONFIRMATION_REQUIRED'
      throw publicError
    }
    throw error
  }
  const presentation = buildSweetCardPresentation(card, {
    carrierType,
    recipientText: safeText(req.body?.recipientText, 120) || undefined,
    campaignText: safeText(req.body?.campaignText, 120) || undefined,
    designVersion: safeText(req.body?.designVersion, 50) || undefined,
    claimAsset: { state: 'ACTIVE' },
  })
  const svg = carrierType === 'PHYSICAL'
    ? renderPhysicalClaimAsset({ claimQrDataUrl, maskedCardNo: maskedSweetCardNo(card.publicCardNo), expiresAt: credential.expiresAt })
    : renderSweetCardPresentation(presentation, { claimQrDataUrl })
  await audit(prisma, actor, activeClaimCredential ? 'sweet_card.claim_asset_reissued' : 'sweet_card.claim_asset_created', { accountId: card.id }, {
    carrierType, templateKey: presentation.designVersion, purpose: 'MINIPROGRAM_CLAIM', economicMutation: false,
  })
  if (carrierType === 'ELECTRONIC') await audit(prisma, actor, 'sweet_card.electronic_card_generated', { accountId: card.id }, {
    templateKey: presentation.designVersion, purpose: 'MINIPROGRAM_CLAIM', economicMutation: false,
  })
  return {
    claimAsset: {
      id: credential.id, purpose: 'MINIPROGRAM_CLAIM', state: 'ACTIVE', carrierType,
      expiresAt: credential.expiresAt, fileName: `${card.publicCardNo}.claim.${carrierType.toLowerCase()}.svg`,
      svgBase64: Buffer.from(svg).toString('base64'),
    },
    presentation,
    proofDelivery: { channel: 'SEPARATE_CHANNEL_REQUIRED', proof: credential.rawProof },
    economicMutation: 'NONE',
  }
}

sweetCardRouter.post('/sweet-cards/cards/:id/claim-presentation', wrap(async (req, res) => {
  requireDb(); requireControlledClaimPresentation(req)
  const card = await prisma.sweetCardAccount.findUnique({ where: { id: req.params.id }, include: { batch: true, binding: true, claim: true, claimTokens: { orderBy: { createdAt: 'desc' } } } })
  res.status(201).json({ ok: true, ...(await generateClaimPresentation(req, card)) })
}))

// A0 compatibility adapter: the printed card number only locates a verified legacy physical card.
sweetCardRouter.post('/sweet-cards/legacy-physical/claim-presentation', wrap(async (req, res) => {
  requireDb(); requireControlledClaimPresentation(req)
  const publicCardNo = safeText(req.body?.publicCardNo, 80)
  const card = await prisma.sweetCardAccount.findUnique({ where: { publicCardNo }, include: { batch: true, binding: true, claim: true } })
  if (!card || card.carrierType !== 'PHYSICAL') throw httpError('测试实体甜意卡不存在', 404)
  res.status(201).json({ ok: true, legacyCompatibility: 'CARD_NO_LOCATOR_PLUS_SECONDARY_CLAIM', ...(await generateClaimPresentation(req, card)) })
}))

sweetCardRouter.post('/sweet-cards/cards/:id/claim-presentation/revoke', wrap(async (req, res) => {
  requireDb(); requireControlledClaimPresentation(req); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const actor = who(req.user)
  const result = await revokeSweetCardClaimCredential({ accountId: req.params.id, revokedById: actor.id })
  if (result.revokedCount > 0) await audit(prisma, actor, 'sweet_card.claim_asset_revoked', { accountId: req.params.id }, {
    revokedCount: result.revokedCount, purpose: 'MINIPROGRAM_CLAIM', economicMutation: false,
  })
  res.json({ ok: true, claimAsset: { purpose: 'MINIPROGRAM_CLAIM', state: 'REVOKED' }, ...result })
}))

// 环境 B（外部浏览器 / PWA）转发：由服务端生成微信短链（wxmpurl.cn / wxaurl.cn），前端只拿到短链本身。
sweetCardRouter.post('/sweet-cards/cards/:id/claim-url-link', wrap(async (req, res) => {
  requireDb(); requireControlledClaimPresentation(req); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const now = new Date()
  const card = await prisma.sweetCardAccount.findUnique({
    where: { id: req.params.id },
    include: {
      binding: true,
      claim: { select: { claimedAt: true } },
      claimTokens: { where: { revokedAt: null, consumedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' }, take: 1 },
    },
  })
  if (!card) throw httpError('甜意卡不存在', 404)
  if (card.claim) throw httpError('这张甜意卡已被领取，无法再次转发', 409)
  if (card.binding) throw httpError('这张卡已绑定客户，无法转发领取', 409)
  const claimToken = card.claimTokens[0]
  if (!claimToken) {
    throw Object.assign(httpError('这张卡还没有可用的领取凭据，请先生成电子卡', 409), { publicCode: 'CLAIM_CREDENTIAL_REQUIRED' })
  }
  // 审计表的 credential_id 外键指向 SweetCardCredential，而 claimTokens 是 SweetCardClaimToken：
  // 两者 id 空间不同，把 token id 当 credentialId 写会触发 P2003
  // （sweet_card_audit_logs_credential_fkey），把已成功的转发打成 500。
  const linkedCredential = await prisma.sweetCardCredential.findFirst({
    where: { accountId: card.id, revokedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  })
  const link = await createClaimShareLink({ credentialId: claimToken.id })
  let auditState = 'RECORDED'
  try {
    await audit(prisma, who(req.user), 'sweet_card.claim_url_link_created', {
      accountId: card.id, credentialId: linkedCredential?.id || null,
    }, {
      purpose: 'MINIPROGRAM_CLAIM', channel: link.channel, claimTokenId: claimToken.id, economicMutation: false,
    })
  } catch (error) {
    // 微信侧链接已经生成（计次不可退），审计落库失败不能反手把成功结果变成 500；
    // 留痕并在响应里标记，便于后续补记审计。
    console.error('[sweet-card] claim_url_link audit failed', {
      accountId: card.id, claimTokenId: claimToken.id, code: error?.code,
    })
    auditState = 'PENDING'
  }
  // 正式版尚未包含免密领取页时，release 链接会把好友送到旧落地页：显式提示，而不是假装成功。
  const releasePagePending = link.envVersion === 'release'
    && String(process.env.SWEET_CARD_CLAIM_RELEASE_READY || '').trim().toLowerCase() !== 'true'
  res.json({
    ok: true,
    schemeUrl: link.schemeUrl,
    urlLink: link.urlLink,
    channel: link.channel,
    credentialId: link.credentialId,
    claimTokenId: claimToken.id,
    expireDays: link.expireDays,
    envVersion: link.envVersion,
    expiresAt: claimToken.expiresAt,
    auditState,
    ...(releasePagePending ? {
      notice: 'CLAIM_RELEASE_PAGE_PENDING',
      noticeDetail: '小程序正式版还没更新到免密领取页，好友打开会看到旧版领取页',
    } : {}),
  })
}))

// 环境 B 海报：复用卡上现有有效领取凭证出官方小程序码；不签发、不作废任何凭证。
sweetCardRouter.post('/sweet-cards/cards/:id/claim-qrcode', wrap(async (req, res) => {
  requireDb(); requireControlledClaimPresentation(req); requireAdmin(req, SWEET_CARD_CAPABILITIES.ISSUE); assertSweetCardEnabled()
  const now = new Date()
  const card = await prisma.sweetCardAccount.findUnique({
    where: { id: req.params.id },
    include: {
      binding: true,
      claim: { select: { claimedAt: true } },
      claimTokens: { where: { revokedAt: null, consumedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: 'desc' }, take: 1 },
    },
  })
  if (!card) throw httpError('甜意卡不存在', 404)
  if (card.claim) throw httpError('这张甜意卡已被领取，无法再次转发', 409)
  if (card.binding) throw httpError('这张卡已绑定客户，无法转发领取', 409)
  if (!['CREATED', 'ACTIVE'].includes(card.status) || (card.expiresAt && card.expiresAt <= now)) {
    throw httpError('当前卡状态不可转发', 409)
  }
  const claimToken = card.claimTokens[0]
  if (!claimToken) {
    throw Object.assign(httpError('这张卡还没有可用的领取凭据，请先生成电子卡', 409), { publicCode: 'CLAIM_CREDENTIAL_REQUIRED' })
  }
  // 审计 credential_id 外键指向 SweetCardCredential，不是 claim token（否则 P2003）。
  const linkedCredential = await prisma.sweetCardCredential.findFirst({
    where: { accountId: card.id, revokedAt: null },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  })
  const qrDataUrl = await createOfficialClaimCode({ credentialId: claimToken.id })
  let auditState = 'RECORDED'
  try {
    await audit(prisma, who(req.user), 'sweet_card.claim_qrcode_created', {
      accountId: card.id, credentialId: linkedCredential?.id || null,
    }, {
      purpose: 'MINIPROGRAM_CLAIM', channel: 'WXACODE', claimTokenId: claimToken.id, economicMutation: false,
    })
  } catch (error) {
    console.error('[sweet-card] claim_qrcode audit failed', {
      accountId: card.id, claimTokenId: claimToken.id, code: error?.code,
    })
    auditState = 'PENDING'
  }
  const envVersion = claimEnvVersion()
  const releasePagePending = envVersion === 'release'
    && String(process.env.SWEET_CARD_CLAIM_RELEASE_READY || '').trim().toLowerCase() !== 'true'
  res.set('Cache-Control', 'no-store')
  res.json({
    ok: true,
    qrDataUrl,
    claimTokenId: claimToken.id,
    credentialId: claimSceneReference(claimToken.id),
    expiresAt: claimToken.expiresAt,
    envVersion,
    auditState,
    ...(releasePagePending ? {
      notice: 'CLAIM_RELEASE_PAGE_PENDING',
      noticeDetail: '小程序正式版还没更新到免密领取页，好友打开会看到旧版领取页',
    } : {}),
  })
}))

sweetCardRouter.get('/sweet-cards/rules', wrap(async (req, res) => {
  requireDb(); requireAdmin(req); assertSweetCardEnabled()
  const [stores, categories] = await Promise.all([
    prisma.store.findMany({ orderBy: { name: 'asc' }, include: { sweetCardPolicy: true } }),
    prisma.productCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], include: { sweetCardPolicy: true } }),
  ])
  res.json({ stores: stores.map((s) => ({ id: s.key, name: s.name, eligible: s.sweetCardPolicy?.eligible === true })), categories: categories.map((c) => ({ id: c.id, name: c.name, blocked: c.sweetCardPolicy?.blocked === true })) })
}))

sweetCardRouter.put('/sweet-cards/rules', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.MANAGE); assertSweetCardEnabled()
  if (req.body?.eligibleStoreIds !== undefined) throw httpError('请通过设置中的可用门店修改门店开关', 409)
  const actor = who(req.user); const blockedCategoryIds = new Set((req.body?.blockedCategoryIds || []).map(String))
  const categories = await prisma.productCategory.findMany({ select: { id: true } })
  if ([...blockedCategoryIds].some((id) => !categories.some((c) => c.id === id))) throw httpError('规则包含无效权威 ID')
  await prisma.$transaction(async (tx) => {
    for (const category of categories) {
      if (blockedCategoryIds.has(category.id)) await tx.sweetCardCategoryPolicy.upsert({ where: { categoryId: category.id }, create: { categoryId: category.id, blocked: true, updatedById: actor.id, updatedByName: actor.name }, update: { blocked: true, updatedById: actor.id, updatedByName: actor.name } })
      else await tx.sweetCardCategoryPolicy.deleteMany({ where: { categoryId: category.id } })
    }
    await audit(tx, actor, 'sweet_card.rules_updated', {}, { blockedCategoryIds: [...blockedCategoryIds], storePolicyAuthority: 'sweet_card_store_policies' })
  })
  res.json({ ok: true })
}))

sweetCardRouter.get('/sweet-cards/audit', wrap(async (req, res) => {
  requireDb(); requireAdmin(req, SWEET_CARD_CAPABILITIES.AUDIT); assertSweetCardEnabled()
  res.json({ events: await prisma.sweetCardAuditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 500 }) })
}))

sweetCardRouter.post('/pos/orders/:id/sweet-card/inspect', wrap(async (req, res) => {
  requireDb(); requirePos(req); assertSweetCardEnabled()
  const order = await prisma.order.findUnique({ where: { id: req.params.id } }); if (!order) throw httpError('订单不存在', 404)
  rejectSpoof(req.body, req.user, order.storeId)
  if (!(req.user.role === 'developer' || req.user.role === 'admin' || req.user.role === 'finance' || (req.user.storeKeys || []).includes(order.storeId))) throw httpError('无权操作该门店订单', 403)
  res.json({ card: await inspectSweetCard({ orderId: order.id, token: req.body?.token, actor: who(req.user) }) })
}))

sweetCardRouter.post('/pos/orders/:id/sweet-card/redeem', wrap(async (req, res) => {
  requireDb(); requirePos(req); assertSweetCardEnabled()
  const order = await prisma.order.findUnique({ where: { id: req.params.id } }); if (!order) throw httpError('订单不存在', 404)
  rejectSpoof(req.body, req.user, order.storeId)
  if (!(req.user.role === 'developer' || req.user.role === 'admin' || req.user.role === 'finance' || (req.user.storeKeys || []).includes(order.storeId))) throw httpError('无权操作该门店订单', 403)
  const result = await redeemSweetCard({ orderId: order.id, token: req.body?.token, amountCents: req.body?.amountCents, requestKey: req.body?.requestKey, actor: who(req.user) })
  // Prisma returns all seven monetary columns as BigInt on both commit and replay.
  // Match the POS/Sweet Card decimal-string contract without Number coercion.
  res.status(result.reused ? 200 : 201).json({
    ok: true, reused: result.reused,
    redemption: {
      ...result.redemption,
      amountCents: result.redemption.amountCents.toString(),
      eligibleSubtotalCents: result.redemption.eligibleSubtotalCents.toString(),
      ineligibleSubtotalCents: result.redemption.ineligibleSubtotalCents.toString(),
    },
    order: {
      ...result.order,
      subtotal: result.order.subtotal.toString(),
      discountAmount: result.order.discountAmount.toString(),
      payableAmount: result.order.payableAmount.toString(),
      sweetCardAmount: result.order.sweetCardAmount.toString(),
    },
  })
}))
