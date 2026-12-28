// 订单删除/取消保护回归（O / Q 不变量）
import test from 'node:test'
import assert from 'node:assert/strict'
import { assertOrderDeletable, assertOrderCancelable, buildRecognizedRevenueWhere, canCancelOrder, normalizeOrderCancelReason } from '../server/pos-core.js'
import { PaymentService } from '../server/payments/payment-service.js'
import { MemoryPrisma } from './helpers/memory-prisma.mjs'

const order = (overrides = {}) => ({
  id: 'order-1',
  status: 'draft',
  payments: [],
  ...overrides,
})

test('O：存在支付记录的订单禁止删除（不级联清除支付历史）', () => {
  assert.throws(() => assertOrderDeletable(order({ payments: [{ id: 'pay-1' }] })), (error) => error.status === 409)
  assert.throws(() => assertOrderDeletable(order({ status: 'completed', payments: [] })), (error) => error.status === 409)
  assert.throws(() => assertOrderDeletable(order({ status: 'paid', payments: [] })), (error) => error.status === 409)
  assert.throws(() => assertOrderDeletable(order({ status: 'pending_payment', payments: [] })), (error) => error.status === 409)
  assert.throws(() => assertOrderDeletable(order({ status: 'refunded', payments: [] })), (error) => error.status === 409)
  // 无支付记录的草稿订单可删除
  assert.doesNotThrow(() => assertOrderDeletable(order({ status: 'draft', payments: [] })))
})

test('O：未解决微信支付订单禁止取消；终态后可取消', () => {
  const unresolved = { id: 'pay-1', provider: 'wechat_pay', status: 'pending', reconciliationRequired: true }
  assert.throws(() => assertOrderCancelable(order({ status: 'pending_payment' }), unresolved), (error) => error.status === 409)
  assert.throws(() => assertOrderCancelable(order({ status: 'pending_payment' }), { id: 'pay-1', provider: 'wechat_pay', status: 'created' }), (error) => error.status === 409)
  // 明确终态（closed/failed）或不存在未决支付 → 允许取消流程继续
  assert.doesNotThrow(() => assertOrderCancelable(order({ status: 'pending_payment' }), null))
  assert.doesNotThrow(() => assertOrderCancelable(order({ status: 'cancelled' }), unresolved)) // 已取消幂等
})

test('O：门店作废权限按角色、门店和订单创建人收敛', () => {
  const target = order({ storeId: 'chaowai', cashierId: 'staff-1', status: 'pending_payment' })
  assert.equal(canCancelOrder({ id: 'dev-1', role: 'developer', status: 'active', storeKeys: [] }, target), true)
  assert.equal(canCancelOrder({ id: 'cashier-2', role: 'cashier', status: 'active', storeKeys: ['chaowai'] }, target), true)
  assert.equal(canCancelOrder({ id: 'manager-2', role: 'manager', status: 'active', storeKeys: ['chaowai'] }, target), true)
  assert.equal(canCancelOrder({ id: 'staff-1', role: 'staff', status: 'active', storeKeys: ['chaowai'] }, target), true)
  assert.equal(canCancelOrder({ id: 'staff-2', role: 'staff', status: 'active', storeKeys: ['chaowai'] }, target), false)
  assert.equal(canCancelOrder({ id: 'cashier-3', role: 'cashier', status: 'active', storeKeys: ['guanshe'] }, target), false)
  assert.equal(canCancelOrder({ id: 'cashier-4', role: 'cashier', status: 'disabled', storeKeys: ['chaowai'] }, target), false)
})

test('O：作废原因必填、限长并拒绝控制字符', () => {
  assert.equal(normalizeOrderCancelReason('  重复下单  '), '重复下单')
  assert.throws(() => normalizeOrderCancelReason(''), (error) => error.status === 400)
  assert.throws(() => normalizeOrderCancelReason('a'), (error) => error.status === 400)
  assert.throws(() => normalizeOrderCancelReason('x'.repeat(101)), (error) => error.status === 400)
  assert.throws(() => normalizeOrderCancelReason('重复\n下单'), (error) => error.status === 400)
})

function matchesRecognizedWhere(where, order) {
  if (!where) return true
  if (Array.isArray(where.AND)) return where.AND.every((cond) => matchesRecognizedWhere(cond, order))
  if (Array.isArray(where.OR)) return where.OR.some((cond) => matchesRecognizedWhere(cond, order))
  return Object.entries(where).every(([key, expected]) => {
    const actual = order[key]
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('in' in expected) return expected.in.includes(actual)
      if ('some' in expected) return Array.isArray(actual) && actual.some((row) => matchesRecognizedWhere(expected.some, row))
      if ('none' in expected) {
        const list = Array.isArray(actual) ? actual : []
        return !list.some((row) => matchesRecognizedWhere(expected.none, row))
      }
      if ('is' in expected) return actual != null && matchesRecognizedWhere(expected.is, actual)
    }
    return actual === expected
  })
}

test('R：营收仅统计 PAYMENT 成功或 EXTERNAL+CONFIRMED 且无退款的完成订单', () => {
  const scope = { storeId: 'chaowai' }
  const where = buildRecognizedRevenueWhere(scope)
  assert.deepEqual(where, {
    AND: [
      scope,
      { status: { in: ['paid', 'completed'] } },
      { paymentStatus: 'paid' },
      {
        OR: [
          { settlementAuthority: 'PAYMENT', payments: { some: { status: 'success' } } },
          { settlementAuthority: 'EXTERNAL', externalSettlement: { is: { status: 'CONFIRMED' } } },
        ],
      },
      { refunds: { none: {} } },
    ],
  })

  const base = { storeId: 'chaowai', status: 'completed', paymentStatus: 'paid', refunds: [] }
  // 1. PAYMENT 成功 → 计入
  assert.equal(matchesRecognizedWhere(where, {
    ...base,
    settlementAuthority: 'PAYMENT',
    payments: [{ status: 'success' }],
    externalSettlement: null,
  }), true)
  // 2. EXTERNAL + CONFIRMED → 计入
  assert.equal(matchesRecognizedWhere(where, {
    ...base,
    settlementAuthority: 'EXTERNAL',
    payments: [],
    externalSettlement: { status: 'CONFIRMED' },
  }), true)
  // 3. EXTERNAL 非 CONFIRMED → 排除
  for (const esStatus of ['PENDING', 'FAILED', 'CANCELLED', 'REFUNDED', 'PARTIALLY_REFUNDED']) {
    assert.equal(matchesRecognizedWhere(where, {
      ...base,
      settlementAuthority: 'EXTERNAL',
      payments: [],
      externalSettlement: { status: esStatus },
    }), false, `EXTERNAL status=${esStatus} should be excluded`)
  }
  assert.equal(matchesRecognizedWhere(where, {
    ...base,
    settlementAuthority: 'EXTERNAL',
    payments: [],
    externalSettlement: null,
  }), false)
  // 4. 纯甜意卡全额支付（无 payments 行）→ 暂不放行
  assert.equal(matchesRecognizedWhere(where, {
    ...base,
    settlementAuthority: 'PAYMENT',
    sweetCardAmount: 1500n,
    payableAmount: 1500n,
    payments: [],
    externalSettlement: null,
  }), false)
  // 5. 有退款订单（PAYMENT / EXTERNAL）→ 排除
  assert.equal(matchesRecognizedWhere(where, {
    ...base,
    settlementAuthority: 'PAYMENT',
    payments: [{ status: 'success' }],
    refunds: [{ id: 'rf-1' }],
  }), false)
  assert.equal(matchesRecognizedWhere(where, {
    ...base,
    settlementAuthority: 'EXTERNAL',
    externalSettlement: { status: 'CONFIRMED' },
    refunds: [{ id: 'rf-2' }],
  }), false)
})

test('Q：unresolvedWechatPayment 只命中未决微信支付，终态不命中', async () => {
  const db = new MemoryPrisma()
  db.payments.push({
    id: 'pay-pending', orderId: 'order-1', provider: 'wechat_pay', status: 'pending', reconciliationRequired: true,
    paymentNo: 'PAY-P', merchantTradeNo: 'MT-P', requestKey: 'rk-pending-1', amount: 100n, channel: 'wechat',
    requestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), providerMetadata: {},
  })
  db.payments.push({
    id: 'pay-closed', orderId: 'order-1', provider: 'wechat_pay', status: 'closed', reconciliationRequired: false,
    paymentNo: 'PAY-C', merchantTradeNo: 'MT-C', requestKey: 'rk-closed-1', amount: 100n, channel: 'wechat',
    requestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), providerMetadata: {},
  })
  const service = new PaymentService(db)
  const hit = await service.unresolvedWechatPayment('order-1')
  assert.equal(hit?.id, 'pay-pending')
})

test('Q：未决微信支付存在时，同一订单不可发起其他渠道支付（409 冲突）', async () => {
  const db = new MemoryPrisma()
  db.payments.push({
    id: 'pay-wechat', orderId: 'order-1', provider: 'wechat_pay', status: 'pending', reconciliationRequired: true,
    paymentNo: 'PAY-W', merchantTradeNo: 'MT-W', requestKey: 'rk-wechat-1', amount: 7200n, channel: 'wechat',
    requestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(), providerMetadata: {},
  })
  const service = new PaymentService(db)
  await assert.rejects(
    () => service.createPayment({ orderId: 'order-1', channel: 'cash', requestKey: 'rk-cash-conflict-1' }),
    (error) => error.status === 409,
  )
})
