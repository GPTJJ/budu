// 每日盘点 · 工厂采购在途计算、门店隔离、调拨排除与糖果单位归一化测试（无外部 DB 依赖）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildDailyInventorySheetPayload,
  computeProcurementInTransitByItem,
  computeReplenishment,
  loadStoreProcurementInTransit,
  normalizeDailyInventoryHintText,
  normalizeDailyInventoryUnit,
} from '../server/daily-inventory.js'
import {
  computeLiveReplenishment,
  formatCountHintForTransfer,
  normalizeDailyItemUnit,
} from '../src/components/daily-inventory/dailyInventoryReplenishment.js'
import { DEFAULT_DAILY_INVENTORY_CATEGORIES } from '../server/daily-inventory-seed.js'

test('种子模板：糖果默认为箱且口径提示更新，生巧仍为盒', () => {
  const candy = DEFAULT_DAILY_INVENTORY_CATEGORIES.find((c) => c.code === 'candy_box')
  const nama = DEFAULT_DAILY_INVENTORY_CATEGORIES.find((c) => c.code === 'nama')
  const namaSample = DEFAULT_DAILY_INVENTORY_CATEGORIES.find((c) => c.code === 'nama_sample')
  assert.ok(candy)
  assert.equal(candy.hintText, '整箱重量在2500g以上都视作1箱，箱子上会以✅标记')
  assert.equal(candy.items.length, 12)
  assert.ok(candy.items.every((it) => it.unit === '箱'))
  assert.ok(nama.items.every((it) => it.unit === '盒'))
  assert.ok(namaSample.items.every((it) => it.unit === '盒'))
})

test('单位与提示归一化：仅糖果旧值“盒”或空值转为“箱”，其他分类与自定义提示保留', () => {
  assert.equal(normalizeDailyInventoryUnit('candy_box', '盒'), '箱')
  assert.equal(normalizeDailyInventoryUnit('candy_box', ''), '箱')
  assert.equal(normalizeDailyInventoryUnit('candy_box', '箱'), '箱')
  assert.equal(normalizeDailyInventoryUnit('nama', '盒'), '盒')
  assert.equal(normalizeDailyInventoryUnit('nama_sample', '盒'), '盒')
  assert.equal(normalizeDailyInventoryUnit('choco_bean', '罐'), '罐')

  assert.equal(
    normalizeDailyInventoryHintText('candy_box', '整箱重量在2500g以上都视作1盒，盒子上会以✅标记'),
    '整箱重量在2500g以上都视作1箱，箱子上会以✅标记',
  )
  assert.equal(
    normalizeDailyInventoryHintText('candy_box', '管理员自定义糖果说明'),
    '管理员自定义糖果说明',
  )

  assert.equal(normalizeDailyItemUnit({ categoryCode: 'candy_box', unit: '盒' }), '箱')
  assert.equal(normalizeDailyItemUnit({ categoryCode: 'nama', unit: '盒' }), '盒')
})

test('在途计算纯函数：状态枚举过滤（草稿/取消/结束归零，已下单/收货中计入）', () => {
  const orders = [
    {
      id: 'po-draft',
      storeKey: 'guanshe',
      status: 'DRAFT',
      lines: [{ id: 'l1', inventoryItemId: 'sku-1', unitSnapshot: '箱', orderedQty: '5' }],
      receipts: [],
    },
    {
      id: 'po-ordered',
      storeKey: 'guanshe',
      status: 'ORDERED',
      lines: [{ id: 'l2', inventoryItemId: 'sku-1', unitSnapshot: '箱', orderedQty: '10' }],
      receipts: [],
    },
    {
      id: 'po-cancelled',
      storeKey: 'guanshe',
      status: 'CANCELLED',
      lines: [{ id: 'l3', inventoryItemId: 'sku-1', unitSnapshot: '箱', orderedQty: '7' }],
      receipts: [],
    },
    {
      id: 'po-closed',
      storeKey: 'guanshe',
      status: 'CLOSED',
      lines: [{ id: 'l4', inventoryItemId: 'sku-1', unitSnapshot: '箱', orderedQty: '8' }],
      receipts: [],
    },
    {
      id: 'po-receiving',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [{ id: 'l5', inventoryItemId: 'sku-1', unitSnapshot: '箱', orderedQty: '6' }],
      receipts: [],
    },
  ]
  const result = computeProcurementInTransitByItem(orders, { storeKey: 'guanshe' })
  assert.equal(result.get('sku-1').quantity, 16)
  assert.equal(result.get('sku-1').quantityText, '16')
  assert.equal(result.get('sku-1').unit, '箱')
  assert.equal(result.get('sku-1').orderCount, 2)
})

test('在途计算纯函数：分批入库仅扣减 APPROVED、小数精度准确、全部入库/超收归零且不跨单冲抵', () => {
  const orders = [
    {
      // 部分入库（含小数）+ 待核准/已退回不扣减
      id: 'po-partial',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [{ id: 'l-p', inventoryItemId: 'sku-11', unitSnapshot: '箱', orderedQty: '10' }],
      receipts: [
        { id: 'r1', status: 'APPROVED', lines: [{ orderLineId: 'l-p', receivedQty: '2.5' }] },
        { id: 'r2', status: 'PENDING', lines: [{ orderLineId: 'l-p', receivedQty: '3' }] },
        { id: 'r3', status: 'RETURNED', lines: [{ orderLineId: 'l-p', receivedQty: '4' }] },
      ],
    },
    {
      // 全部入库归零
      id: 'po-full',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [{ id: 'l-f', inventoryItemId: 'sku-11', unitSnapshot: '箱', orderedQty: '5' }],
      receipts: [
        { id: 'r4', status: 'APPROVED', lines: [{ orderLineId: 'l-f', receivedQty: '5' }] },
      ],
    },
    {
      // 超收按 0 截断，绝不冲抵 po-partial 的 7.5
      id: 'po-over',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [{ id: 'l-o', inventoryItemId: 'sku-11', unitSnapshot: '箱', orderedQty: '4' }],
      receipts: [
        { id: 'r5', status: 'APPROVED', lines: [{ orderLineId: 'l-o', receivedQty: '6' }] },
      ],
    },
    {
      // 另一 SKU 全部入库完毕，应不出现在 Map 中
      id: 'po-done',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [{ id: 'l-d', inventoryItemId: 'sku-done', unitSnapshot: '箱', orderedQty: '3' }],
      receipts: [
        { id: 'r6', status: 'APPROVED', lines: [{ orderLineId: 'l-d', receivedQty: '3' }] },
      ],
    },
    {
      // 不同门店订单隔离
      id: 'po-other-store',
      storeKey: 'tongying',
      status: 'ORDERED',
      lines: [{ id: 'l-t', inventoryItemId: 'sku-11', unitSnapshot: '箱', orderedQty: '99' }],
      receipts: [],
    },
  ]

  const gs = computeProcurementInTransitByItem(orders, { storeKey: 'guanshe' })
  assert.deepEqual(gs.get('sku-11'), {
    quantity: 7.5,
    quantityText: '7.5',
    unit: '箱',
    orderCount: 1,
  })
  assert.equal(gs.has('sku-done'), false)

  const ty = computeProcurementInTransitByItem(orders, { storeKey: 'tongying' })
  assert.equal(ty.get('sku-11').quantity, 99)
})

test('在途查询与盘点单组装：仅查 ProcurementOrder，调拨单/旧采购申请单不计入，门店严格隔离，原缺货建议不受影响', async () => {
  let transferQueried = false
  let legacyPurchaseQueried = false
  let capturedOrderWhere = null

  const candyCategory = {
    id: 'dic-candy_box',
    code: 'candy_box',
    name: '糖果-整盒',
    sortOrder: 10,
    showSum: true,
    hintText: '整箱重量在2500g以上都视作1盒，盒子上会以✅标记',
    isActive: true,
  }
  const namaCategory = {
    id: 'dic-nama',
    code: 'nama',
    name: '生巧',
    sortOrder: 70,
    showSum: true,
    hintText: '',
    isActive: true,
  }

  const candy11Item = {
    id: 'dii-candy_box-11',
    categoryId: candyCategory.id,
    name: 'No.11生椰拿铁',
    unit: '盒', // 故意模拟线上 DB 仍存旧值“盒”
    inputType: 'integer',
    lowThreshold: 0,
    targetStock: 1,
    inventoryItemId: 'sku-no11',
    sortOrder: 110,
    isActive: true,
    category: candyCategory,
    inventoryItem: {
      id: 'sku-no11',
      name: 'NO.11生椰拿铁',
      sku: 'NO11',
      category: 'product',
      unit: '箱',
      isActive: true,
      transferEnabled: true,
      transferBoxEnabled: true,
      transferPieceEnabled: false,
      transferBoxWeightGrams: 2500,
      transferPieceWeightGrams: null,
      productCategoryId: 'pc-candy',
      productCategory: { id: 'pc-candy', name: '太妃糖12口味' },
    },
  }
  const candy06Item = {
    id: 'dii-candy_box-06',
    categoryId: candyCategory.id,
    name: 'No.6泰式奶茶',
    unit: '盒',
    inputType: 'integer',
    lowThreshold: 0,
    targetStock: 1,
    inventoryItemId: 'sku-no06',
    sortOrder: 60,
    isActive: true,
    category: candyCategory,
    inventoryItem: {
      id: 'sku-no06',
      name: 'NO.6泰式奶茶',
      sku: 'NO06',
      category: 'product',
      unit: '箱',
      isActive: true,
      transferEnabled: true,
      transferBoxEnabled: true,
      transferPieceEnabled: false,
      transferBoxWeightGrams: 2500,
      transferPieceWeightGrams: null,
      productCategoryId: 'pc-candy',
      productCategory: { id: 'pc-candy', name: '太妃糖12口味' },
    },
  }
  const namaItem = {
    id: 'dii-nama-01',
    categoryId: namaCategory.id,
    name: '92%生巧',
    unit: '盒',
    inputType: 'integer',
    lowThreshold: 0,
    targetStock: 1,
    inventoryItemId: 'sku-nama92',
    sortOrder: 10,
    isActive: true,
    category: namaCategory,
    inventoryItem: null,
  }

  const allOrders = [
    {
      id: 'po-gs-draft',
      storeKey: 'guanshe',
      status: 'DRAFT',
      lines: [{ id: 'l-1', inventoryItemId: 'sku-no11', unitSnapshot: '箱', orderedQty: '9' }],
      receipts: [],
    },
    {
      id: 'po-gs-ordered',
      storeKey: 'guanshe',
      status: 'ORDERED',
      lines: [{ id: 'l-2', inventoryItemId: 'sku-no11', unitSnapshot: '箱', orderedQty: '10' }],
      receipts: [],
    },
    {
      id: 'po-gs-receiving',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [
        { id: 'l-3', inventoryItemId: 'sku-no11', unitSnapshot: '箱', orderedQty: '4' },
        { id: 'l-4', inventoryItemId: 'sku-no06', unitSnapshot: '箱', orderedQty: '2' },
      ],
      receipts: [
        {
          id: 'rc-approved',
          status: 'APPROVED',
          lines: [
            { orderLineId: 'l-3', receivedQty: '1.5' },
            { orderLineId: 'l-4', receivedQty: '2' }, // 全部入库归零
          ],
        },
        {
          id: 'rc-pending',
          status: 'PENDING',
          lines: [{ orderLineId: 'l-3', receivedQty: '2' }], // 待核准不扣减
        },
      ],
    },
    {
      id: 'po-ty-ordered',
      storeKey: 'tongying',
      status: 'ORDERED',
      lines: [{ id: 'l-ty', inventoryItemId: 'sku-no06', unitSnapshot: '箱', orderedQty: '8' }],
      receipts: [],
    },
  ]

  const mockDb = {
    dailyInventoryStoreConfig: {
      findUnique: async () => ({ storeKey: 'guanshe', earliestTime: '20:45' }),
    },
    dailyInventoryStoreItem: {
      count: async () => 3,
      findMany: async () => [
        { storeKey: 'guanshe', enabled: true, sortOrderOverride: null, item: candy11Item },
        { storeKey: 'guanshe', enabled: true, sortOrderOverride: null, item: candy06Item },
        { storeKey: 'guanshe', enabled: true, sortOrderOverride: null, item: namaItem },
      ],
    },
    dailyInventorySheet: {
      findUnique: async () => ({
        id: 'sheet-gs-today',
        storeKey: 'guanshe',
        date: new Date('2026-12-27T00:00:00.000Z'),
        status: 'submitted',
        counterUserId: 'u-1',
        counterName: '店员甲',
        submittedAt: new Date('2026-12-27T12:00:00.000Z'),
        version: 1,
        updatedAt: new Date('2026-12-27T12:00:00.000Z'),
        records: [
          { itemId: candy11Item.id, intValue: 0, levelValue: null, note: '' },
          { itemId: candy06Item.id, intValue: 0, levelValue: null, note: '' },
          { itemId: namaItem.id, intValue: 0, levelValue: null, note: '' },
        ],
        audits: [],
      }),
      findFirst: async () => ({
        date: new Date('2026-12-26T00:00:00.000Z'),
        records: [
          { itemId: candy11Item.id, intValue: 0, levelValue: null },
        ],
      }),
    },
    procurementOrder: {
      findMany: async (args) => {
        capturedOrderWhere = args.where
        const targetStore = args.where.storeKey
        const allowedStatuses = new Set(args.where.status.in)
        const targetIds = new Set(args.where.lines.some.inventoryItemId.in)
        return allOrders
          .filter(
            (o) =>
              o.storeKey === targetStore
              && allowedStatuses.has(o.status)
              && o.lines.some((l) => targetIds.has(l.inventoryItemId)),
          )
          .map((o) => ({
            ...o,
            receipts: args.select.receipts?.where?.status
              ? o.receipts.filter((r) => r.status === args.select.receipts.where.status)
              : o.receipts,
          }))
      },
    },
    transferRequest: {
      findMany: async () => {
        transferQueried = true
        return [{ id: 'tr-1', toStoreKey: 'guanshe', status: 'in_transit', items: [{ itemId: 'sku-no06', quantity: 50 }] }]
      },
    },
    purchaseRequest: {
      findMany: async () => {
        legacyPurchaseQueried = true
        return [{ id: 'pr-1', storeKey: 'guanshe', status: 'pending', items: [{ itemId: 'sku-no06', orderedQty: 30 }] }]
      },
    },
  }

  const payload = await buildDailyInventorySheetPayload({
    user: { id: 'u-1', role: 'staff', storeKeys: ['guanshe'] },
    storeKey: 'guanshe',
    dateStr: '2026-12-27',
    dateObj: new Date('2026-12-27T00:00:00.000Z'),
    now: { dateStr: '2026-12-27', timeStr: '21:50' },
    stores: [{ key: 'guanshe', name: '北京官舍店' }],
    db: mockDb,
  })

  // 绝不查询调拨单或旧采购申请单
  assert.equal(transferQueried, false)
  assert.equal(legacyPurchaseQueried, false)
  assert.equal(capturedOrderWhere.storeKey, 'guanshe')
  assert.deepEqual(capturedOrderWhere.status.in, ['ORDERED', 'RECEIVING'])

  const candyCat = payload.categories.find((c) => c.code === 'candy_box')
  const namaCat = payload.categories.find((c) => c.code === 'nama')
  assert.equal(candyCat.hintText, '整箱重量在2500g以上都视作1箱，箱子上会以✅标记')

  const dtoNo11 = candyCat.items.find((i) => i.id === 'dii-candy_box-11')
  const dtoNo06 = candyCat.items.find((i) => i.id === 'dii-candy_box-06')
  const dtoNama = namaCat.items.find((i) => i.id === 'dii-nama-01')

  // No.11：10 (ORDERED) + (4 - 1.5) (RECEIVING, PENDING不扣) = 12.5 箱，draft 9 不算
  assert.equal(dtoNo11.unit, '箱')
  assert.equal(dtoNo11.inTransitQty, 12.5)
  assert.equal(dtoNo11.inTransitQtyText, '12.5')
  assert.equal(dtoNo11.inTransitUnit, '箱')
  assert.equal(dtoNo11.inTransitOrderCount, 2)
  // 原实盘缺货提示不受在途影响，且单位已归一化为“箱”
  assert.equal(dtoNo11.replenishment.suggestionLabel, '缺货 · 建议补 1 箱')
  const liveNo11 = computeLiveReplenishment(dtoNo11, { intValue: 0, levelValue: null })
  assert.equal(liveNo11.suggestionLabel, '缺货 · 建议补 1 箱')
  assert.equal(
    formatCountHintForTransfer({
      inputType: 'integer',
      value: 0,
      unit: '盒',
      categoryCode: 'candy_box',
      replenishment: liveNo11,
    }),
    '盘点 0 箱 · 建议补 1 箱',
  )

  // No.6：guanshe 采购单已全额入库，tongying 8 箱不串店，调拨单/旧采购申请单不计入 -> 0
  assert.equal(dtoNo06.unit, '箱')
  assert.equal(dtoNo06.inTransitQty, 0)
  assert.equal(dtoNo06.inTransitQtyText, '')
  assert.equal(dtoNo06.replenishment.suggestionLabel, '缺货 · 建议补 1 箱')

  // 生巧仍保持“盒”
  assert.equal(dtoNama.unit, '盒')
  assert.equal(dtoNama.replenishment.suggestionLabel, '缺货 · 建议补 1 盒')
  assert.equal(
    computeReplenishment(candy11Item, { intValue: 0, levelValue: null }).suggestionLabel,
    '缺货 · 建议补 1 箱',
  )

  // 直接验证 loadStoreProcurementInTransit 对 tongying 返回隔离结果
  const tyMap = await loadStoreProcurementInTransit('tongying', ['sku-no06', 'sku-no11'], mockDb)
  assert.equal(tyMap.get('sku-no06').quantity, 8)
  assert.equal(tyMap.has('sku-no11'), false)
})

test('candy_box 克重折箱：2500g = 1 箱，支持大小写/kg/混合汇总/部分入库后折算，且不影响非糖果分类', () => {
  const categoryCodeByItemId = new Map([
    ['sku-11', 'candy_box'],
    ['sku-03', 'candy_box'],
    ['sku-01', 'candy_box'],
    ['sku-02', 'candy_box'],
    ['sku-04', 'candy_box'],
    ['sku-05', 'candy_box'],
    ['sku-mix', 'candy_box'],
    ['sku-mix-kg', 'candy_box'],
    ['sku-partial', 'candy_box'],
    ['sku-nama-g', 'nama'],
    ['sku-nama-box', 'nama'],
    ['sku-ice', 'ice_cream'],
    ['sku-mat', 'material'],
  ])

  const orders = [
    {
      id: 'po-candy-grams',
      storeKey: 'guanshe',
      status: 'ORDERED',
      lines: [
        { id: 'l-11', inventoryItemId: 'sku-11', unitSnapshot: 'g', orderedQty: '12500' },     // -> 5 箱
        { id: 'l-03', inventoryItemId: 'sku-03', unitSnapshot: ' G ', orderedQty: '10000' },   // -> 4 箱（大小写与空格）
        { id: 'l-01', inventoryItemId: 'sku-01', unitSnapshot: '克', orderedQty: '7500' },     // -> 3 箱
        { id: 'l-02', inventoryItemId: 'sku-02', unitSnapshot: 'g', orderedQty: '6250' },      // -> 2.5 箱
        { id: 'l-04', inventoryItemId: 'sku-04', unitSnapshot: 'g', orderedQty: '3125' },      // -> 1.25 箱
        { id: 'l-05', inventoryItemId: 'sku-05', unitSnapshot: 'kg', orderedQty: '5' },        // -> 2 箱（5kg=5000g）
        { id: 'l-n1', inventoryItemId: 'sku-nama-g', unitSnapshot: 'g', orderedQty: '12500' }, // 非糖果不折算
        { id: 'l-n2', inventoryItemId: 'sku-nama-box', unitSnapshot: '盒', orderedQty: '50' },
        { id: 'l-ic', inventoryItemId: 'sku-ice', unitSnapshot: '盆', orderedQty: '4' },
        { id: 'l-mt', inventoryItemId: 'sku-mat', unitSnapshot: '包', orderedQty: '6' },
      ],
      receipts: [],
    },
    {
      id: 'po-candy-mix-1',
      storeKey: 'guanshe',
      status: 'ORDERED',
      lines: [
        { id: 'l-m1', inventoryItemId: 'sku-mix', unitSnapshot: 'g', orderedQty: '12500' },   // 5 箱
        { id: 'l-mk1', inventoryItemId: 'sku-mix-kg', unitSnapshot: 'KG', orderedQty: '2.5' }, // 1 箱
      ],
      receipts: [],
    },
    {
      id: 'po-candy-mix-2',
      storeKey: 'guanshe',
      status: 'ORDERED',
      lines: [
        { id: 'l-m2', inventoryItemId: 'sku-mix', unitSnapshot: '箱', orderedQty: '2' },       // +2 箱 = 7 箱
        { id: 'l-mk2', inventoryItemId: 'sku-mix-kg', unitSnapshot: 'g', orderedQty: '3750' }, // +1.5 箱 = 2.5 箱
      ],
      receipts: [],
    },
    {
      id: 'po-candy-partial',
      storeKey: 'guanshe',
      status: 'RECEIVING',
      lines: [
        { id: 'l-p1', inventoryItemId: 'sku-partial', unitSnapshot: 'g', orderedQty: '12500' },
      ],
      receipts: [
        { id: 'rc-1', status: 'APPROVED', lines: [{ orderLineId: 'l-p1', receivedQty: '5000' }] }, // 剩 7500g = 3 箱
        { id: 'rc-2', status: 'PENDING', lines: [{ orderLineId: 'l-p1', receivedQty: '2500' }] },  // 待核准不扣减
      ],
    },
  ]

  const map = computeProcurementInTransitByItem(orders, {
    storeKey: 'guanshe',
    categoryCodeByItemId,
  })

  // candy_box 折箱断言
  assert.deepEqual(map.get('sku-11'), { quantity: 5, quantityText: '5', unit: '箱', orderCount: 1 })
  assert.deepEqual(map.get('sku-03'), { quantity: 4, quantityText: '4', unit: '箱', orderCount: 1 })
  assert.deepEqual(map.get('sku-01'), { quantity: 3, quantityText: '3', unit: '箱', orderCount: 1 })
  assert.deepEqual(map.get('sku-02'), { quantity: 2.5, quantityText: '2.5', unit: '箱', orderCount: 1 })
  assert.deepEqual(map.get('sku-04'), { quantity: 1.25, quantityText: '1.25', unit: '箱', orderCount: 1 })
  assert.deepEqual(map.get('sku-05'), { quantity: 2, quantityText: '2', unit: '箱', orderCount: 1 })
  // 混合汇总与部分入库折算断言
  assert.deepEqual(map.get('sku-mix'), { quantity: 7, quantityText: '7', unit: '箱', orderCount: 2 })
  assert.deepEqual(map.get('sku-mix-kg'), { quantity: 2.5, quantityText: '2.5', unit: '箱', orderCount: 2 })
  assert.deepEqual(map.get('sku-partial'), { quantity: 3, quantityText: '3', unit: '箱', orderCount: 1 })
  // 非糖果分类严格保持原值与原单位，不误折算
  assert.deepEqual(map.get('sku-nama-g'), { quantity: 12500, quantityText: '12500', unit: 'g', orderCount: 1 })
  assert.deepEqual(map.get('sku-nama-box'), { quantity: 50, quantityText: '50', unit: '盒', orderCount: 1 })
  assert.deepEqual(map.get('sku-ice'), { quantity: 4, quantityText: '4', unit: '盆', orderCount: 1 })
  assert.deepEqual(map.get('sku-mat'), { quantity: 6, quantityText: '6', unit: '包', orderCount: 1 })
})
