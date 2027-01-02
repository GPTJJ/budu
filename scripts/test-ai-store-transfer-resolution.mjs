import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAiToolRegistry,
  loadStoreDisplayNameMap,
  resolveStoreFilterDetailed,
  resolveStoreFilterParam,
} from '../server/ai-tools.js'

function matchesWhereField(actual, cond) {
  if (cond === undefined) return true
  if (cond && typeof cond === 'object') {
    if (Array.isArray(cond.in)) return cond.in.includes(actual)
    if (cond.not !== undefined) return actual !== cond.not
    if (cond.gte !== undefined && actual < cond.gte) return false
    if (cond.lte !== undefined && actual > cond.lte) return false
    return true
  }
  return actual === cond
}

function matchesTransferWhere(row, where = {}) {
  if (where.deletedAt === null && row.deletedAt !== null) return false
  if (where.purpose !== undefined && row.purpose !== where.purpose) return false
  if (!matchesWhereField(row.status, where.status)) return false
  if (!matchesWhereField(row.fromStoreKey, where.fromStoreKey)) return false
  if (!matchesWhereField(row.toStoreKey, where.toStoreKey)) return false
  if (!matchesWhereField(row.createdAt, where.createdAt)) return false
  if (Array.isArray(where.OR) && where.OR.length > 0) {
    if (!where.OR.some((sub) => matchesTransferWhere(row, sub))) return false
  }
  if (Array.isArray(where.AND) && where.AND.length > 0) {
    if (!where.AND.every((sub) => matchesTransferWhere(row, sub))) return false
  }
  return true
}

function buildSampleTransfers() {
  const rows = []
  for (let i = 1; i <= 16; i += 1) {
    rows.push({
      id: `tr-gt-${i}`,
      purpose: 'REAL',
      status: i <= 14 ? 'received' : 'shipped',
      deletedAt: null,
      fromStoreKey: 'guanshe',
      toStoreKey: 'tongying',
      createdAt: new Date(`2026-12-${String(Math.min(28, i)).padStart(2, '0')}T10:00:00+08:00`),
      shippedAt: new Date(`2026-12-${String(Math.min(28, i)).padStart(2, '0')}T12:00:00+08:00`),
      note: '补货',
      items: [{ itemNameSnapshot: '海盐焦糖生巧', quantity: 100, shippedQuantity: 100, quantityUnit: '盒', item: { name: '海盐焦糖生巧', unit: '盒' } }],
      fromStore: { key: 'guanshe', name: '北京官舍店' },
      toStore: { key: 'tongying', name: '北京通盈中心店' },
    })
  }
  for (let i = 1; i <= 6; i += 1) {
    rows.push({
      id: `tr-gx-${i}`,
      purpose: 'REAL',
      status: 'received',
      deletedAt: null,
      fromStoreKey: 'guanshe',
      toStoreKey: 'xidan',
      createdAt: new Date(`2026-12-${String(10 + i).padStart(2, '0')}T11:00:00+08:00`),
      shippedAt: new Date(`2026-12-${String(10 + i).padStart(2, '0')}T13:00:00+08:00`),
      note: '调货',
      items: [{ itemNameSnapshot: '泰式奶茶散糖', quantity: 50, shippedQuantity: 50, quantityUnit: '包', item: { name: '泰式奶茶散糖', unit: '包' } }],
      fromStore: { key: 'guanshe', name: '北京官舍店' },
      toStore: { key: 'xidan', name: '北京西单店' },
    })
  }
  return rows
}

test('统一门店简称解析：支持去城市前缀与末尾店/中心店，歧义与未命中不静默透传', async () => {
  const mockDb = {
    store: {
      findMany: async () => [
        { key: 'guanshe', name: '北京官舍店' },
        { key: 'tongying', name: '北京通盈中心店' },
        { key: 'xidan', name: '北京西单店' },
        { key: 'chaowai', name: '北京朝外店' },
        { key: 'taikoo', name: '北京太古坊店' },
      ],
    },
  }
  const map = await loadStoreDisplayNameMap(mockDb)

  for (const input of ['官舍', '官舍店', '北京官舍店', 'guanshe']) {
    const r = resolveStoreFilterDetailed(input, map)
    assert.equal(r.ok, true, `expected ok for ${input}`)
    assert.equal(r.value, 'guanshe', `expected guanshe for ${input}`)
  }
  for (const input of ['通盈', '通盈店', '通盈中心', '通盈中心店', '北京通盈中心店', 'tongying']) {
    const r = resolveStoreFilterDetailed(input, map)
    assert.equal(r.ok, true, `expected ok for ${input}`)
    assert.equal(r.value, 'tongying', `expected tongying for ${input}`)
  }
  for (const input of ['西单', '西单店', '北京西单店', 'xidan']) {
    assert.equal(resolveStoreFilterParam(input, map), 'xidan')
  }
  for (const input of ['朝外', '朝外店', '北京朝外店', 'chaowai']) {
    assert.equal(resolveStoreFilterParam(input, map), 'chaowai')
  }
  for (const input of ['太古坊', '太古坊店', '北京太古坊店', 'taikoo']) {
    assert.equal(resolveStoreFilterParam(input, map), 'taikoo')
  }
  for (const input of ['', 'all', '全部', '全部门店', '所有门店']) {
    const r = resolveStoreFilterDetailed(input, map)
    assert.equal(r.ok, true)
    assert.equal(r.value, '')
  }

  // 未命中：返回 STORE_NOT_FOUND，绝不透传假英文 key
  const miss = resolveStoreFilterDetailed('火星店', map)
  assert.equal(miss.ok, false)
  assert.equal(miss.errorCode, 'STORE_NOT_FOUND')
  assert.equal(miss.value, '')
  assert.ok(miss.availableStores.includes('北京官舍店'))
  assert.ok(!miss.availableStores.includes('guanshe'))

  // 歧义门店：多家包含同一核心词时返回 STORE_AMBIGUOUS
  const ambigDb = {
    store: {
      findMany: async () => [
        { key: 'taikoo_a', name: '北京太古一店' },
        { key: 'taikoo_b', name: '北京太古二店' },
      ],
    },
  }
  const ambigMap = await loadStoreDisplayNameMap(ambigDb)
  const ambig = resolveStoreFilterDetailed('太古', ambigMap)
  assert.equal(ambig.ok, false)
  assert.equal(ambig.errorCode, 'STORE_AMBIGUOUS')
  assert.equal(ambig.value, '')
  assert.deepEqual(ambig.availableStores.filter((n) => n.includes('太古')).sort(), ['北京太古一店', '北京太古二店'])
})

test('get_store_transfers 2026-12 官舍/通盈/西单简称筛选、fromStore/toStore、未命中提示与权限校验', async () => {
  const sampleRows = buildSampleTransfers()
  const capturedWheres = []
  const capturedSalesCalls = []
  const mockDb = {
    store: {
      findMany: async () => [
        { key: 'guanshe', name: '北京官舍店' },
        { key: 'tongying', name: '北京通盈中心店' },
        { key: 'xidan', name: '北京西单店' },
        { key: 'chaowai', name: '北京朝外店' },
      ],
    },
    transferRequest: {
      findMany: async ({ where }) => {
        capturedWheres.push(where)
        return sampleRows.filter((row) => matchesTransferWhere(row, where))
      },
    },
  }
  const registry = createAiToolRegistry({
    db: mockDb,
    reportQueryService: {
      summary: async (_user, params) => {
        capturedSalesCalls.push(params)
        return { totals: { revenue: 1000 } }
      },
    },
    getShanghaiNow: () => ({ dateStr: '2027-01-02', timeStr: '13:00' }),
  })

  const devUser = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }
  const scopedAdmin = {
    id: 'u-adm',
    username: 'adm',
    role: 'admin',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: { modules: { 'inventory-transfer': true }, inventoryTransferAll: false },
  }

  // 1. fromStore='官舍', toStore='通盈' -> 命中 16 条
  const r1 = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    fromStore: '官舍',
    toStore: '通盈',
  }, devUser))
  assert.equal(r1.ok, true)
  assert.equal(r1.summary.totalCount, 16)
  assert.equal(r1.filters.fromStore, '北京官舍店')
  assert.equal(r1.filters.toStore, '北京通盈中心店')
  assert.equal(capturedWheres[0].fromStoreKey, 'guanshe')
  assert.equal(capturedWheres[0].toStoreKey, 'tongying')

  // 2. fromStore='官舍店', toStore='通盈店' -> 同样命中 16 条
  const r2 = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    fromStore: '官舍店',
    toStore: '通盈店',
  }, devUser))
  assert.equal(r2.ok, true)
  assert.equal(r2.summary.totalCount, 16)

  // 3. 原参数兼容：store='通盈店', direction='in' -> 16 条
  const r3 = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '通盈店',
    direction: 'in',
  }, devUser))
  assert.equal(r3.ok, true)
  assert.equal(r3.summary.totalCount, 16)
  assert.equal(capturedWheres[2].toStoreKey, 'tongying')

  // 4. 原参数兼容：store='官舍店', direction='out' -> 22 条（16->通盈 + 6->西单）
  const r4 = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '官舍店',
    direction: 'out',
  }, devUser))
  assert.equal(r4.ok, true)
  assert.equal(r4.summary.totalCount, 22)
  assert.equal(capturedWheres[3].fromStoreKey, 'guanshe')

  // 5. store='西单店', direction='in' -> 6 条
  const r5 = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '西单店',
    direction: 'in',
  }, devUser))
  assert.equal(r5.ok, true)
  assert.equal(r5.summary.totalCount, 6)

  // 6. 未命中门店返回明确 400 错误，绝不返回假 0 条
  const rMiss = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '火星店',
  }, devUser))
  assert.equal(rMiss.ok, false)
  assert.equal(rMiss.status, 400)
  assert.equal(rMiss.code, 'STORE_NOT_FOUND')

  // 7. 权限边界：scopedAdmin(tongying) 可查 官舍->通盈，不可查 官舍->西单
  const rScopedOk = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    fromStore: '官舍',
    toStore: '通盈',
  }, scopedAdmin))
  assert.equal(rScopedOk.ok, true)
  assert.equal(rScopedOk.summary.totalCount, 16)

  const rScopedDeny = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    fromStore: '官舍',
    toStore: '西单',
  }, scopedAdmin))
  assert.equal(rScopedDeny.ok, false)
  assert.equal(rScopedDeny.status, 403)

  // 8. scopedAdmin 未命中门店提示仅展示权限内门店中文名（不泄露其他门店）
  const rScopedMiss = JSON.parse(await registry.execute('get_store_transfers', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '火星店',
  }, scopedAdmin))
  assert.equal(rScopedMiss.ok, false)
  assert.equal(rScopedMiss.status, 400)
  assert.deepEqual(rScopedMiss.availableStores, ['北京通盈中心店'])

  // 9. 其余共用工具验证：get_sales_summary 也支持短门店名与未命中报错
  const rSales = JSON.parse(await registry.execute('get_sales_summary', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '通盈店',
  }, devUser))
  assert.equal(rSales.ok, true)
  assert.equal(capturedSalesCalls[0].store, 'tongying')

  const rSalesMiss = JSON.parse(await registry.execute('get_sales_summary', {
    from: '2026-12-01',
    to: '2026-12-31',
    store: '火星店',
  }, devUser))
  assert.equal(rSalesMiss.ok, false)
  assert.equal(rSalesMiss.status, 400)
  assert.equal(rSalesMiss.code, 'STORE_NOT_FOUND')
})
