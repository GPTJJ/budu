import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOrderSnapshot, hashCart, normalizeCartItems, normalizeReductionCode, normalizeSku, parseCents, parseReductionCents } from '../server/pos-core.js'
import { cartTotalCents, changeCartQuantity, formatCents, yuanToCents } from '../src/utils/pos.js'

const product = {
  id: 'product-1',
  productId: 'product-1',
  name: '卡皮巴拉布丁',
  sku: 'BUDU-001',
  unit: '份',
  isActive: true,
  salePriceCents: 7200n,
  costPriceCents: 2350n,
}

test('SKU 去除空白并统一大写', () => {
  assert.equal(normalizeSku(' budu - 001 '), 'BUDU-001')
})

test('金额严格按分处理并正确显示', () => {
  assert.equal(parseCents('7200'), 7200n)
  assert.equal(yuanToCents('72.00'), '7200')
  assert.equal(formatCents(7200n), '¥72.00')
  assert.throws(() => yuanToCents('1.999'), /两位小数/)
})

test('连续快速点击不会丢失购物车数量', () => {
  let cart = {}
  for (let i = 0; i < 100; i += 1) cart = changeCartQuantity(cart, product.productId, 1)
  assert.equal(cart[product.productId], 100)
  cart = changeCartQuantity(cart, product.productId, -1)
  assert.equal(cart[product.productId], 99)
  assert.equal(cartTotalCents(cart, [{ ...product, salePriceCents: '7200' }]), 712800n)
})

test('服务端合并重复商品并拒绝客户端伪造价格', () => {
  assert.deepEqual(normalizeCartItems([
    { productId: 'product-1', quantity: 2 },
    { productId: 'product-1', quantity: 3 },
  ]), [{ productId: 'product-1', quantity: 5, gift: false, comboFlavorIds: [] }])
  assert.throws(() => normalizeCartItems([{ productId: 'product-1', quantity: 1, unitPrice: 1 }]), /服务器计算/)
})

test('购物车哈希与传入顺序无关，支持结算幂等', () => {
  const a = normalizeCartItems([{ productId: 'b', quantity: 1 }, { productId: 'a', quantity: 2 }])
  const b = normalizeCartItems([{ productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 }])
  assert.equal(hashCart(a), hashCart(b))
})

test('订单金额与商品快照在创建后保持不变', () => {
  const snapshot = buildOrderSnapshot([product], [{ productId: product.id, quantity: 3 }])
  assert.equal(snapshot.subtotal, 21600n)
  assert.equal(snapshot.payableAmount, 21600n)
  assert.equal(snapshot.discountAmount, 0n)
  assert.equal(snapshot.lines[0].unitPrice, 7200n)
  assert.equal(snapshot.lines[0].costPriceSnapshot, 2350n)
  product.salePriceCents = 9999n
  product.costPriceCents = 999n
  assert.equal(snapshot.lines[0].unitPrice, 7200n)
  assert.equal(snapshot.lines[0].costPriceSnapshot, 2350n)
})

test('非法数量、下架商品和缺失商品被拒绝', () => {
  assert.throws(() => normalizeCartItems([{ productId: 'product-1', quantity: 0 }]), /1-999/)
  assert.throws(() => buildOrderSnapshot([{ ...product, isActive: false }], [{ productId: product.id, quantity: 1 }]), /未上架/)
  assert.throws(() => buildOrderSnapshot([], [{ productId: 'missing', quantity: 1 }]), /不存在/)
})

test('赠送与折扣由服务端统一计算并写入快照', () => {
  const fresh = { ...product, salePriceCents: 7200n, costPriceCents: 2350n }
  const gift = buildOrderSnapshot([fresh], [{ productId: fresh.id, quantity: 2, gift: true }], { discountPercent: 90, remark: '试吃' })
  assert.equal(gift.subtotal, 14400n)
  assert.equal(gift.payableAmount, 0n)
  assert.equal(gift.discountAmount, 14400n)
  assert.equal(gift.lines[0].isGift, true)
  assert.equal(gift.lines[0].lineAmount, 0n)
  assert.equal(gift.lines[0].discountAmount, 14400n)
  assert.equal(gift.lines[0].actualAmount, 0n)
  assert.equal(gift.remark, '试吃')

  const discounted = buildOrderSnapshot([fresh], [{ productId: fresh.id, quantity: 2 }], { discountPercent: 85 })
  assert.equal(discounted.subtotal, 14400n)
  assert.equal(discounted.payableAmount, 12240n)
  assert.equal(discounted.discountAmount, 2160n)
  assert.equal(discounted.lines[0].discountAmount, 2160n)
  assert.equal(discounted.lines[0].actualAmount, 12240n)
  assert.equal(discounted.discountPercent, 85)
  assert.throws(() => buildOrderSnapshot([product], [{ productId: product.id, quantity: 1 }], { discountPercent: 101 }), /折扣/)
  assert.throws(() => buildOrderSnapshot([product], [{ productId: product.id, quantity: 1 }], { discountPercent: 0 }), /折扣/)
})

test('赠送与收费按行分开归并，同一商品可同时存在', () => {
  assert.deepEqual(normalizeCartItems([
    { productId: 'product-1', quantity: 1, gift: true },
    { productId: 'product-1', quantity: 2, gift: false },
  ]), [
    { productId: 'product-1', quantity: 2, gift: false, comboFlavorIds: [] },
    { productId: 'product-1', quantity: 1, gift: true, comboFlavorIds: [] },
  ])
  const fresh = { ...product, salePriceCents: 7200n, costPriceCents: 2350n }
  const snapshot = buildOrderSnapshot([fresh], [
    { productId: fresh.id, quantity: 1, gift: false },
    { productId: fresh.id, quantity: 1, gift: true },
  ], { discountPercent: 100 })
  assert.equal(snapshot.subtotal, 14400n)
  assert.equal(snapshot.payableAmount, 7200n)
  assert.equal(snapshot.lines.length, 2)
  assert.equal(snapshot.lines.find((l) => !l.isGift).actualAmount, 7200n)
  assert.equal(snapshot.lines.find((l) => l.isGift).actualAmount, 0n)

  const a = hashCart({ items: normalizeCartItems([{ productId: 'product-1', quantity: 1, gift: true }]), discountPercent: 90, remark: 'x' })
  const b = hashCart({ items: normalizeCartItems([{ productId: 'product-1', quantity: 1, gift: false }]), discountPercent: 90, remark: 'x' })
  const c = hashCart({ items: normalizeCartItems([{ productId: 'product-1', quantity: 1, gift: true }]), discountPercent: 100, remark: 'x' })
  assert.notEqual(a, b)
  assert.notEqual(a, c)
})

test('赠送状态计入购物车哈希', () => {
  const a = hashCart({ items: [{ productId: 'product-1', quantity: 1, gift: true }], discountPercent: 90, remark: 'x' })
  const b = hashCart({ items: [{ productId: 'product-1', quantity: 1, gift: false }], discountPercent: 90, remark: 'x' })
  const c = hashCart({ items: [{ productId: 'product-1', quantity: 1, gift: true }], discountPercent: 100, remark: 'x' })
  assert.notEqual(a, b)
  assert.notEqual(a, c)
})

test('定额减免支持满100减6与先折后减叠加计算', () => {
  const itemA = { ...product, id: 'p-a', sku: 'BUDU-A', salePriceCents: 6000n, costPriceCents: 2000n }
  const itemB = { ...product, id: 'p-b', sku: 'BUDU-B', salePriceCents: 6000n, costPriceCents: 2000n }
  // 原价 ¥120，无折扣，满100减6 -> 实收 ¥114
  const full100 = buildOrderSnapshot([itemA, itemB], [
    { productId: 'p-a', quantity: 1 },
    { productId: 'p-b', quantity: 1 },
  ], { discountPercent: 100, reductionCents: '600' })
  assert.equal(full100.subtotal, 12000n)
  assert.equal(full100.payableAmount, 11400n)
  assert.equal(full100.discountAmount, 600n)
  assert.equal(full100.reductionCents, 600n)
  assert.equal(full100.lines[0].actualAmount + full100.lines[1].actualAmount, 11400n)

  // 原价 ¥120，9折后 ¥108，再减 ¥6 -> 实收 ¥102，总优惠 ¥18
  const stacked = buildOrderSnapshot([itemA, itemB], [
    { productId: 'p-a', quantity: 1 },
    { productId: 'p-b', quantity: 1 },
  ], { discountPercent: 90, reductionCents: 600 })
  assert.equal(stacked.subtotal, 12000n)
  assert.equal(stacked.payableAmount, 10200n)
  assert.equal(stacked.discountAmount, 1800n)
  assert.equal(stacked.lines[0].actualAmount, 5100n)
  assert.equal(stacked.lines[1].actualAmount, 5100n)
  assert.equal(stacked.lines[0].discountAmount + stacked.lines[1].discountAmount, 1800n)
})

test('定额减免多行比例分摊余数守恒且小额行不越界', () => {
  const p1 = { ...product, id: 'p-1', sku: 'S1', salePriceCents: 3333n, costPriceCents: 1000n }
  const p2 = { ...product, id: 'p-2', sku: 'S2', salePriceCents: 3333n, costPriceCents: 1000n }
  const p3 = { ...product, id: 'p-3', sku: 'S3', salePriceCents: 3334n, costPriceCents: 1000n }
  const giftItem = { ...product, id: 'p-gift', sku: 'SG', salePriceCents: 5000n, costPriceCents: 1500n }
  const snap = buildOrderSnapshot([p1, p2, p3, giftItem], [
    { productId: 'p-1', quantity: 1 },
    { productId: 'p-2', quantity: 1 },
    { productId: 'p-3', quantity: 1 },
    { productId: 'p-gift', quantity: 1, gift: true },
  ], { discountPercent: 95, reductionCents: '100' })
  // 收费原价 10000，95折 = 9500，减100 = 9400，赠品5000 -> 总优惠 5600
  assert.equal(snap.subtotal, 15000n)
  assert.equal(snap.payableAmount, 9400n)
  assert.equal(snap.discountAmount, 5600n)
  const paidLines = snap.lines.filter((l) => !l.isGift)
  const giftLine = snap.lines.find((l) => l.isGift)
  assert.equal(giftLine.actualAmount, 0n)
  assert.equal(giftLine.discountAmount, 5000n)
  assert.equal(paidLines.reduce((sum, l) => sum + l.actualAmount, 0n), snap.payableAmount)
  assert.equal(snap.lines.reduce((sum, l) => sum + l.discountAmount, 0n), snap.discountAmount)
  for (const line of paidLines) {
    assert.ok(line.actualAmount >= 0n)
    assert.ok(line.discountAmount >= 0n)
  }

  // 小额行 + 大额行极值分摊：减免额接近折后小计，不得出现负行实付
  const tiny = { ...product, id: 'p-tiny', sku: 'ST', salePriceCents: 1n, costPriceCents: 0n }
  const big = { ...product, id: 'p-big', sku: 'SB', salePriceCents: 10000n, costPriceCents: 1000n }
  const extreme = buildOrderSnapshot([tiny, big], [
    { productId: 'p-tiny', quantity: 1 },
    { productId: 'p-big', quantity: 1 },
  ], { discountPercent: 100, reductionCents: '10000' })
  assert.equal(extreme.payableAmount, 1n)
  assert.equal(extreme.lines.reduce((sum, l) => sum + l.actualAmount, 0n), 1n)
  for (const line of extreme.lines) {
    assert.ok(line.actualAmount >= 0n && line.actualAmount <= line.lineAmount)
  }
})

test('定额减免越界、非法格式与实收<=0拦截', () => {
  const item = { ...product, id: 'p-r', sku: 'SR', salePriceCents: 5000n, costPriceCents: 1000n }
  assert.equal(parseReductionCents(undefined), 0n)
  assert.equal(parseReductionCents(''), 0n)
  assert.equal(parseReductionCents(600), 600n)
  assert.equal(parseReductionCents('600'), 600n)
  assert.equal(parseReductionCents(0n), 0n)
  assert.throws(() => parseReductionCents(-1), /非负整数/)
  assert.throws(() => parseReductionCents(1.5), /非负整数/)
  assert.throws(() => parseReductionCents('12.34'), /非负整数/)
  assert.throws(() => parseReductionCents('abc'), /非负整数/)
  assert.throws(() => parseReductionCents({}), /非负整数/)

  // 超过折后金额
  assert.throws(() => buildOrderSnapshot([item], [{ productId: 'p-r', quantity: 1 }], { discountPercent: 100, reductionCents: 5001 }), /超过折后金额/)
  // 折后为 4000，减免 4500 越界
  assert.throws(() => buildOrderSnapshot([item], [{ productId: 'p-r', quantity: 1 }], { discountPercent: 80, reductionCents: 4500 }), /超过折后金额/)
  // 减免导致实收 == 0
  assert.throws(() => buildOrderSnapshot([item], [{ productId: 'p-r', quantity: 1 }], { discountPercent: 100, reductionCents: 5000 }), /大于 ¥0\.00/)
  assert.throws(() => buildOrderSnapshot([item], [{ productId: 'p-r', quantity: 1 }], { discountPercent: 80, reductionCents: 4000 }), /大于 ¥0\.00/)
})

test('定额减免计入购物车哈希防止复用旧幂等键', () => {
  const items = normalizeCartItems([{ productId: 'product-1', quantity: 2 }])
  const baseHash = hashCart({ items, discountPercent: 100, remark: '' })
  const r600Hash = hashCart({ items, discountPercent: 100, reductionCents: '600', remark: '' })
  const r500Hash = hashCart({ items, discountPercent: 100, reductionCents: '500', remark: '' })
  assert.notEqual(baseHash, r600Hash)
  assert.notEqual(r600Hash, r500Hash)
})

test('POS reductionCode 强校验：FULL_100_MINUS_6 单笔满100封顶减6，大额不误伤', () => {
  const expensive = { ...product, id: 'p-big', sku: 'SB', salePriceCents: 30000n, costPriceCents: 10000n }
  const small = { ...product, id: 'p-small', sku: 'SS', salePriceCents: 8000n, costPriceCents: 3000n }

  // 单笔 ¥300 选满100减6（封顶减 ¥6 = 600分）合法
  const bigFull = buildOrderSnapshot([expensive], [{ productId: 'p-big', quantity: 1 }], {
    discountPercent: 100,
    reductionCents: 600,
    reductionCode: 'FULL_100_MINUS_6',
  })
  assert.equal(bigFull.reductionCode, 'FULL_100_MINUS_6')
  assert.equal(bigFull.reductionCents, 600n)
  assert.equal(bigFull.payableAmount, 29400n)

  // 自定义减免
  const custom = buildOrderSnapshot([expensive], [{ productId: 'p-big', quantity: 1 }], {
    discountPercent: 100,
    reductionCents: 1800,
    reductionCode: 'CUSTOM',
  })
  assert.equal(custom.reductionCode, 'CUSTOM')
  assert.equal(custom.payableAmount, 28200n)

  // 老客户端不传 reductionCode 向后兼容，落 ''
  const legacy = buildOrderSnapshot([expensive], [{ productId: 'p-big', quantity: 1 }], {
    discountPercent: 100,
    reductionCents: 600,
  })
  assert.equal(legacy.reductionCode, '')

  // 减免为 0 时归零 ''
  assert.equal(normalizeReductionCode('FULL_100_MINUS_6', { afterPercentAmount: 12000n, reductionCents: 0n }), '')

  // 折后未满 ¥100 或减免额 ≠ 600 强校验拦截
  assert.throws(() => buildOrderSnapshot([small], [{ productId: 'p-small', quantity: 1 }], {
    discountPercent: 100,
    reductionCents: 600,
    reductionCode: 'FULL_100_MINUS_6',
  }), /满100减6条件不满足/)
  assert.throws(() => buildOrderSnapshot([expensive], [{ productId: 'p-big', quantity: 1 }], {
    discountPercent: 100,
    reductionCents: 1200,
    reductionCode: 'FULL_100_MINUS_6',
  }), /满100减6条件不满足/)
  assert.throws(() => buildOrderSnapshot([expensive], [{ productId: 'p-big', quantity: 1 }], {
    discountPercent: 100,
    reductionCents: 500,
    reductionCode: 'INVALID_CODE',
  }), /减免类型无效/)
})
