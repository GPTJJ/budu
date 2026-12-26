import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { canCancelOrder } from '../server/pos-core.js'
import { buildOrderWhere, canOperateOrderPayment, canReadOrder, composeOrderSummary } from '../server/pos.js'

test('订单汇总只累计无退款的支付成功订单，退款金额独立展示', () => {
  const summary = composeOrderSummary(
    5,
    { _count: { _all: 3 }, _sum: { payableAmount: 35_000n, discountAmount: 2_500n } },
    { _sum: { refundAmount: 7_200n } },
    { _sum: { quantity: 9 } },
  )
  assert.deepEqual(summary, {
    recordCount: 5,
    paidOrderCount: 3,
    collectedAmount: '35000',
    grossAmount: '35000',
    refundAmount: '7200',
    discountAmount: '2500',
    itemQuantity: 9,
    averageAmount: '11666',
  })
})

test('空订单汇总不会除零或产生负数', () => {
  const summary = composeOrderSummary(0, {}, { _sum: { refundAmount: 100n } }, {}, {})
  assert.equal(summary.collectedAmount, '0')
  assert.equal(summary.averageAmount, '0')
  assert.equal(summary.itemQuantity, 0)
})

test('订单列表默认隐藏已作废，显式筛选仍可审计查看', () => {
  const developer = { id: 'dev-1', role: 'developer', status: 'active', storeKeys: [] }
  assert.deepEqual(buildOrderWhere(developer, {}).status, { not: 'cancelled' })
  assert.equal(buildOrderWhere(developer, { status: 'cancelled' }).status, 'cancelled')
})

test('订单列表可见范围：staff/manager/cashier 可查看本人绑定门店全部订单，且与 developer 选同店口径一致', () => {
  const storeKey = 'store-b61d588309538e0fb78b'
  const query = { from: '2026-12-26', to: '2026-12-26', store: storeKey }
  const developer = { id: 'dev-1', role: 'developer', status: 'active', storeKeys: [] }
  const devWhere = buildOrderWhere(developer, query)

  for (const role of ['staff', 'manager', 'cashier']) {
    const user = { id: `${role}-1`, role, status: 'active', storeKeys: ['xidan', storeKey] }

    const scopedAll = buildOrderWhere(user, { from: '2026-12-26', to: '2026-12-26' })
    assert.deepEqual(scopedAll.storeId, { in: ['xidan', storeKey] })
    assert.equal('cashierId' in scopedAll, false, `${role} 不应被按 cashierId 过滤`)

    const scopedStore = buildOrderWhere(user, query)
    assert.deepEqual(scopedStore, devWhere, `${role} 查询绑定门店时应与 developer 口径完全一致`)
    assert.equal('cashierId' in scopedStore, false)
  }
})

test('订单列表越权防护：非超管严禁跨店查询未绑定门店，停用/公开账号 fail-closed', () => {
  for (const role of ['staff', 'manager', 'cashier']) {
    const user = { id: `${role}-1`, role, status: 'active', storeKeys: ['xidan', 'store-b61d588309538e0fb78b'] }
    const forbiddenStoreWhere = buildOrderWhere(user, { store: 'guanshe' })
    assert.deepEqual(forbiddenStoreWhere.storeId, { in: [] }, `${role} 传未绑定门店必须 fail-closed`)
  }

  for (const blocked of [
    { id: 'disabled-staff', role: 'staff', status: 'disabled', storeKeys: ['xidan'] },
    { id: 'disabled-dev', role: 'developer', status: 'disabled', storeKeys: [] },
    { id: 'public-user', role: 'public', status: 'active', storeKeys: ['xidan'] },
  ]) {
    assert.deepEqual(buildOrderWhere(blocked, { store: 'xidan' }).storeId, { in: [] })
    assert.deepEqual(buildOrderWhere(blocked, {}).storeId, { in: [] })
  }
})

test('单笔订单读取：staff/manager/cashier 可读绑定门店内他人（含 developer）创建的订单，严禁跨店读取', () => {
  const taiguDevOrder = { id: 'ord-1', storeId: 'store-b61d588309538e0fb78b', cashierId: 'dev-1', status: 'completed' }
  const guansheOrder = { id: 'ord-2', storeId: 'guanshe', cashierId: 'staff-1', status: 'completed' }

  assert.equal(canReadOrder({ id: 'dev-2', role: 'developer', status: 'active', storeKeys: [] }, taiguDevOrder), true)
  assert.equal(canReadOrder({ id: 'admin-1', role: 'admin', status: 'active', storeKeys: [] }, guansheOrder), true)

  for (const role of ['staff', 'manager', 'cashier']) {
    const boundUser = { id: `${role}-1`, role, status: 'active', storeKeys: ['xidan', 'store-b61d588309538e0fb78b'] }
    assert.equal(canReadOrder(boundUser, taiguDevOrder), true, `${role} 应能读取绑定门店内他人订单`)
    assert.equal(canReadOrder(boundUser, guansheOrder), false, `${role} 不得跨店读取未绑定门店订单`)
  }

  assert.equal(canReadOrder({ id: 'staff-1', role: 'staff', status: 'disabled', storeKeys: ['store-b61d588309538e0fb78b'] }, taiguDevOrder), false)
  assert.equal(canReadOrder({ id: 'pub-1', role: 'public', status: 'active', storeKeys: ['store-b61d588309538e0fb78b'] }, taiguDevOrder), false)
})

test('敏感写权限隔离：支付写操作与作废权限保持原状，不随读权限放宽', () => {
  const devOrderInTaigu = { id: 'ord-dev', storeId: 'store-b61d588309538e0fb78b', cashierId: 'dev-1', status: 'pending_payment' }
  const staffOwnOrder = { id: 'ord-own', storeId: 'store-b61d588309538e0fb78b', cashierId: 'staff-1', status: 'pending_payment' }
  const unboundOrder = { id: 'ord-other', storeId: 'guanshe', cashierId: 'staff-1', status: 'pending_payment' }

  const staff = { id: 'staff-1', role: 'staff', status: 'active', storeKeys: ['store-b61d588309538e0fb78b'] }
  const manager = { id: 'mgr-1', role: 'manager', status: 'active', storeKeys: ['store-b61d588309538e0fb78b'] }
  const cashier = { id: 'cash-1', role: 'cashier', status: 'active', storeKeys: ['store-b61d588309538e0fb78b'] }
  const developer = { id: 'dev-2', role: 'developer', status: 'active', storeKeys: [] }

  // 1) 支付发起/查单同步/关单/完单：非超管不可操作他人创建的订单，只能操作本人绑定门店订单
  assert.equal(canOperateOrderPayment(staff, devOrderInTaigu), false)
  assert.equal(canOperateOrderPayment(manager, devOrderInTaigu), false)
  assert.equal(canOperateOrderPayment(cashier, devOrderInTaigu), false)
  assert.equal(canOperateOrderPayment(staff, staffOwnOrder), true)
  assert.equal(canOperateOrderPayment(staff, unboundOrder), false)
  assert.equal(canOperateOrderPayment(developer, devOrderInTaigu), true)

  // 2) 作废权限保持原状：staff 不可作废他人订单，manager/cashier 仅限绑定门店
  assert.equal(canCancelOrder(staff, devOrderInTaigu), false)
  assert.equal(canCancelOrder(staff, staffOwnOrder), true)
  assert.equal(canCancelOrder(manager, devOrderInTaigu), true)
  assert.equal(canCancelOrder(cashier, devOrderInTaigu), true)
  assert.equal(canCancelOrder(manager, unboundOrder), false)
  assert.equal(canCancelOrder(cashier, unboundOrder), false)

  // 3) 路由契约守卫：4 个支付写路由必须使用 canOperateOrderPayment，不得退回 canReadOrder
  const posSource = fs.readFileSync(new URL('../server/pos.js', import.meta.url), 'utf8')
  const writeRoutes = [
    "posRouter.post('/pos/orders/:id/payments'",
    "posRouter.post('/pos/payments/:id/query'",
    "posRouter.post('/pos/payments/:id/close'",
    "posRouter.post('/pos/orders/:id/complete'",
  ]
  for (const route of writeRoutes) {
    const start = posSource.indexOf(route)
    assert.notEqual(start, -1, `缺少路由 ${route}`)
    const nextRoute = posSource.indexOf('posRouter.', start + route.length)
    const snippet = nextRoute === -1 ? posSource.slice(start) : posSource.slice(start, nextRoute)
    assert.match(snippet, /canOperateOrderPayment\(/, `${route} 必须使用 canOperateOrderPayment 校验`)
    assert.doesNotMatch(snippet, /canReadOrder\(/, `${route} 不得依赖放宽后的 canReadOrder`)
  }
})
