import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'

import { enumerateOnlineSkus } from '../server/online-catalog-coverage.js'
import { buildProductDoc, normalizeVariantsForDoc } from '../server/online-catalog-publisher.js'
import { normalizeVariants, onlineSkuId, syncVariantPolicies } from '../server/online-catalog.js'

const expectedHash = (mpId, choices) =>
  'sku-' + crypto.createHash('sha256').update(JSON.stringify([mpId, choices])).digest('hex')

test('无规格与 combo 的 onlineSkuId 哈希保持 100% 不变', () => {
  assert.equal(onlineSkuId('c1'), expectedHash('c1', null))
  assert.equal(onlineSkuId('c1', null), expectedHash('c1', null))
  assert.equal(onlineSkuId('bb', ['b3', 'b1', 'b2', 'b1']), expectedHash('bb', ['b1', 'b1', 'b2', 'b3']))
})

test('多规格 skuId 与双端约定 JSON.stringify([mpId, { variantId }]) 严格一致', () => {
  assert.equal(onlineSkuId('p21', { variantId: 'ov-cream' }), expectedHash('p21', { variantId: 'ov-cream' }))
  assert.notEqual(
    onlineSkuId('p21', { variantId: 'ov-cream' }),
    onlineSkuId('p21', null),
  )
})

test('enumerateOnlineSkus 支持遍历启用规格、跳过停用规格并拒绝 combo+variants 冲突', () => {
  const rows = enumerateOnlineSkus([
    { id: 'c1', status: 'on', combo: null },
    {
      id: 'p21',
      status: 'on',
      combo: null,
      variants: [
        { id: 'ov-1', isActive: true },
        { id: 'ov-2', isActive: false },
        { id: 'ov-3', isActive: true },
      ],
    },
  ])
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map((r) => [r.productId, r.skuId]), [
    ['c1', expectedHash('c1', null)],
    ['p21', expectedHash('p21', { variantId: 'ov-1' })],
    ['p21', expectedHash('p21', { variantId: 'ov-3' })],
  ])

  assert.throws(
    () => enumerateOnlineSkus([{ id: 'bad', status: 'on', combo: { slots: 1, repeat: false, flavorIds: ['c1'] }, variants: [{ id: 'ov-1', isActive: true }] }]),
    /ONLINE_CATALOG_COMBO_VARIANT_CONFLICT/,
  )
})

test('normalizeVariants 拦截空 label / 重复 label / 重复 SKU / 非法 id / 非正价 / combo 互斥 / 全停用', () => {
  assert.throws(() => normalizeVariants([{ label: '', inventoryItemId: 'it-1', price: '79' }]), /展示名/)
  assert.throws(() => normalizeVariants([
    { label: '粉', inventoryItemId: 'it-1', price: '79' },
    { label: '粉', inventoryItemId: 'it-2', price: '79' },
  ]), /重复/)
  assert.throws(() => normalizeVariants([
    { label: '粉', inventoryItemId: 'it-1', price: '79' },
    { label: '蓝', inventoryItemId: 'it-1', price: '79' },
  ]), /重复绑定/)
  assert.throws(() => normalizeVariants([{ id: '中文id', label: '粉', inventoryItemId: 'it-1', price: '79' }]), /规格 ID 无效/)
  assert.throws(() => normalizeVariants([{ label: '粉', inventoryItemId: 'it-1', price: '0' }]), /大于 0/)
  assert.throws(() => normalizeVariants([{ label: '粉', inventoryItemId: 'it-1', price: '79' }], { combo: { slots: 4 } }), /组合商品/)
  assert.throws(() => normalizeVariants([{ label: '粉', inventoryItemId: 'it-1', price: '79', isActive: false }]), /至少需要保留 1 个启用/)

  const ok = normalizeVariants([
    { id: 'ov-2', label: '好运夹心', inventoryItemId: 'it-19', price: '279', sortOrder: 2 },
    { id: 'ov-1', label: '奶油夹心', inventoryItemId: 'it-08', price: '259', sortOrder: 1 },
  ])
  assert.deepEqual(ok.map((v) => v.id), ['ov-1', 'ov-2'])
  assert.equal(ok[1].priceCents, 27900n)
})

test('buildProductDoc 多规格 unitPriceCent 自动取启用规格最低价，无规格保持兼容', () => {
  const category = { name: '12样商店', meta: {} }
  const item = { name: '糖葫芦万年历', unit: '个', spec: '默认', salePriceCents: 25900n }
  const profile = {
    mpId: 'p21',
    title: '糖葫芦小宇宙万年历',
    status: 'ON',
    sortOrder: 10,
    unit: '个',
    spec: '默认',
    priceCents: 29900n, // 故意高于规格价，验证以启用规格最低价为准
    media: { gallery: ['cloud://a.jpg'], detail: [] },
    variants: [
      { id: 'ov-luck', label: '好运夹心', priceCents: 27900n, image: 'cloud://luck.jpg', sortOrder: 3, isActive: true },
      { id: 'ov-cream', label: '奶油夹心', priceCents: 25900n, image: 'cloud://cream.jpg', sortOrder: 1, isActive: true },
      { id: 'ov-old', label: '停用低价', priceCents: 100n, image: '', sortOrder: 0, isActive: false },
    ],
  }
  const doc = buildProductDoc({ profile, category, item })
  assert.equal(doc.unitPriceCent, 25900)
  assert.deepEqual(doc.variants.map((v) => [v.id, v.unitPriceCent]), [
    ['ov-cream', 25900],
    ['ov-luck', 27900],
  ])

  const singleDoc = buildProductDoc({ profile: { ...profile, variants: [], priceCents: 13800n }, category, item })
  assert.equal(singleDoc.unitPriceCent, 13800)
  assert.deepEqual(singleDoc.variants, [])
  assert.deepEqual(normalizeVariantsForDoc([]), [])
})

test('syncVariantPolicies 正确 upsert 启用规格并停用移除/停用规格（保留单品默认 policy）', async () => {
  const upserts = []
  const updates = []
  const fakeTx = {
    onlineProductPolicy: {
      upsert: async (args) => upserts.push(args),
      updateMany: async (args) => updates.push(args),
    },
  }
  const activeSkuIds = await syncVariantPolicies(fakeTx, {
    mpId: 'p21',
    enabled: true,
    userId: 'u-1',
    variants: [
      { id: 'ov-cream', inventoryItemId: 'it-08', isActive: true },
      { id: 'ov-luck', inventoryItemId: 'it-19', isActive: true },
      { id: 'ov-off', inventoryItemId: 'it-17', isActive: false },
    ],
  })
  assert.deepEqual(activeSkuIds, [
    expectedHash('p21', { variantId: 'ov-cream' }),
    expectedHash('p21', { variantId: 'ov-luck' }),
  ])
  assert.equal(upserts.length, 2)
  assert.equal(upserts[0].create.productId, 'it-08')
  assert.equal(upserts[1].create.productId, 'it-19')
  assert.equal(updates.length, 1)
  assert.equal(updates[0].data.enabled, false)
  // 确认保留了无规格单品默认 policy
  assert.ok(updates[0].where.externalSkuId.notIn.includes(expectedHash('p21', null)))
  assert.ok(!updates[0].where.externalSkuId.notIn.includes(expectedHash('p21', { variantId: 'ov-off' })))
})
