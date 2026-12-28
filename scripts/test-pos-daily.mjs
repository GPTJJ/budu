import test from 'node:test'
import assert from 'node:assert/strict'
import { posDailyMetrics } from '../src/utils/posDaily.js'
import { dailyRows } from '../src/utils/selectors.js'
import { seedCachedDataForTest } from '../src/utils/userData.js'

test('POS 赠送金额计入折前营业额与优惠金额', () => {
  assert.deepEqual(posDailyMetrics({
    incCents: '5000',
    originalSalesCents: '6500',
    discountCents: '1500',
    refundCents: '0',
    ord: 1,
    dish: 3,
    dishRevCents: '6500',
    dishIncCents: '5000',
  }), { inc: 50, rev: 65, dis: 15, ord: 1, dish: 3, dishRev: 65, dishInc: 50 })
})

test('旧版汇总缺少折前金额与销量时可安全回退', () => {
  assert.deepEqual(posDailyMetrics({
    incCents: '4500',
    discountCents: '1500',
    refundCents: '500',
    ord: 1,
  }), { inc: 45, rev: 65, dis: 15, ord: 1, dish: 0, dishRev: 0, dishInc: 0 })
})

test('dailyRows 单店与全部门店均正确汇总 POS 商品销量与金额', () => {
  seedCachedDataForTest({
    entries: {},
    analysis: { months: ['2026-12'], daily: {} },
    stores: [
      { key: 'taikoo', name: '太古坊', active: true },
      { key: 'chaowai', name: '朝外店', active: true },
    ],
    posDaily: [
      {
        storeKey: 'taikoo',
        date: '2026-12-28',
        incCents: '16200',
        originalSalesCents: '16200',
        discountCents: '0',
        refundCents: '0',
        ord: 3,
        dish: 8,
        dishRevCents: '16200',
        dishIncCents: '16200',
      },
      {
        storeKey: 'chaowai',
        date: '2026-12-28',
        incCents: '5000',
        originalSalesCents: '6000',
        discountCents: '1000',
        refundCents: '0',
        ord: 1,
        dish: 2,
        dishRevCents: '6000',
        dishIncCents: '5000',
      },
    ],
  })

  const single = dailyRows('2026-12', 'taikoo')
  assert.equal(single.length, 1)
  assert.equal(single[0].inc, 162)
  assert.equal(single[0].ord, 3)
  assert.equal(single[0].dish, 8)
  assert.equal(single[0].dishRev, 162)
  assert.equal(single[0].dishInc, 162)

  const all = dailyRows('2026-12', 'all')
  assert.equal(all.length, 1)
  assert.equal(all[0].inc, 212)
  assert.equal(all[0].ord, 4)
  assert.equal(all[0].dish, 10)
  assert.equal(all[0].dishRev, 222)
  assert.equal(all[0].dishInc, 212)
})

