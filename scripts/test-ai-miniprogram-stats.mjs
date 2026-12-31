import test from 'node:test'
import assert from 'node:assert/strict'
import { buildOnlineCatalogDrilldown } from '../server/online-catalog.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { buildToolSummaryForStorage } from '../server/ai-conversations.js'
import { createAiAssistantRouter, shouldForceToolRecheck } from '../server/ai-assistant.js'

const DEV_USER = { id: 'dev-1', username: 'dev', role: 'developer', status: 'active' }
const IMPORTED_AT = new Date('2026-12-31T03:05:00.000Z')
const FAKE_KEY = 'sk-test-fake-key-for-unit-tests-only'

function build1224To1230SampleRows() {
  const rows = []
  const pushRow = ({
    deliveryType,
    storeName = '',
    status,
    goodsCents,
    discountCents = 0,
    shippingCents = 0,
    paidCents = 0,
    refundCents = 0,
    paidAt = null,
    createdAt = '2026-12-27T04:00:00.000Z',
  }) => {
    const totalCents = goodsCents - discountCents + shippingCents
    rows.push({
      createdAt: new Date(createdAt),
      status,
      deliveryType,
      storeName,
      carrier: deliveryType === 'delivery' ? 'SF' : '',
      goodsCents,
      shippingCents,
      totalCents,
      discountCents,
      couponName: discountCents > 0 ? '门店立减券' : '',
      couponTemplateId: discountCents > 0 ? 'tpl-1' : '',
      cancelReason: status === 'CANCELLED' ? '用户取消' : '',
      wechatShippingStatus: status === 'SHIPPED' ? 'SYNCED' : '',
      giftsJson: [],
      pickupDate: deliveryType === 'pickup' ? '2026-12-27' : '',
      paidAt: paidAt ? new Date(paidAt) : null,
      paidCents,
      refundCents,
      shippedAt: status === 'SHIPPED' ? new Date('2026-12-27T05:00:00.000Z') : null,
      receivedAt: null,
      cancelledAt: status === 'CANCELLED' ? new Date('2026-12-27T04:10:00.000Z') : null,
      items: [],
      importedAt: IMPORTED_AT,
    })
  }

  // Pickup: 23 SHIPPED (goods 385700, discount 18000, paid 367700)
  for (let i = 0; i < 22; i += 1) {
    pushRow({
      deliveryType: 'pickup',
      storeName: i < 12 ? '太古坊' : (i < 17 ? '北京官舍店' : '北京西单店'),
      status: 'SHIPPED',
      goodsCents: 16500,
      discountCents: i < 18 ? 1000 : 0,
      paidCents: 16500 - (i < 18 ? 1000 : 0),
      paidAt: '2026-12-27T04:01:00.000Z',
    })
  }
  pushRow({
    deliveryType: 'pickup',
    storeName: '北京通盈中心店',
    status: 'SHIPPED',
    goodsCents: 385700 - 22 * 16500,
    discountCents: 0,
    paidCents: 385700 - 22 * 16500,
    paidAt: '2026-12-27T04:01:00.000Z',
  })
  // Pickup: 1 PENDING_REVIEW (goods 25800, discount 1000, paid 24800)
  pushRow({
    deliveryType: 'pickup',
    storeName: '北京通盈中心店',
    status: 'PENDING_REVIEW',
    goodsCents: 25800,
    discountCents: 1000,
    paidCents: 24800,
    paidAt: '2026-12-28T04:01:00.000Z',
  })
  // Pickup: 1 REFUNDING (goods 6000, paid 6000)
  pushRow({
    deliveryType: 'pickup',
    storeName: '北京通盈中心店',
    status: 'REFUNDING',
    goodsCents: 6000,
    paidCents: 6000,
    paidAt: '2026-12-28T06:01:00.000Z',
  })
  // Pickup: 5 CANCELLED (goods 60200, paid 0)
  for (let i = 0; i < 5; i += 1) {
    pushRow({
      deliveryType: 'pickup',
      storeName: i < 2 ? '太古坊' : (i < 4 ? '北京官舍店' : '北京西单店'),
      status: 'CANCELLED',
      goodsCents: i === 4 ? 12200 : 12000,
      paidCents: 0,
    })
  }

  // Delivery: 9 SHIPPED (goods 191500, discount 6800, shipping 3000, paid 187700)
  for (let i = 0; i < 8; i += 1) {
    pushRow({
      deliveryType: 'delivery',
      status: 'SHIPPED',
      goodsCents: 20000,
      discountCents: i < 6 ? 1000 : 0,
      shippingCents: i < 2 ? 1500 : 0,
      paidCents: 20000 - (i < 6 ? 1000 : 0) + (i < 2 ? 1500 : 0),
      paidAt: '2026-12-26T04:01:00.000Z',
    })
  }
  pushRow({
    deliveryType: 'delivery',
    status: 'SHIPPED',
    goodsCents: 191500 - 8 * 20000,
    discountCents: 800,
    shippingCents: 0,
    paidCents: 191500 - 8 * 20000 - 800,
    paidAt: '2026-12-26T04:01:00.000Z',
  })
  // Delivery: 2 PENDING_REVIEW (goods 138000, discount 800, shipping 0, paid 137200)
  pushRow({
    deliveryType: 'delivery',
    status: 'PENDING_REVIEW',
    goodsCents: 69000,
    discountCents: 800,
    shippingCents: 0,
    paidCents: 68200,
    paidAt: '2026-12-29T04:01:00.000Z',
  })
  pushRow({
    deliveryType: 'delivery',
    status: 'PENDING_REVIEW',
    goodsCents: 69000,
    discountCents: 0,
    shippingCents: 0,
    paidCents: 69000,
    paidAt: '2026-12-29T05:01:00.000Z',
  })
  // Delivery: 1 REFUNDED with refundCents = 0 (goods 27600, paid 27600)
  pushRow({
    deliveryType: 'delivery',
    status: 'REFUNDED',
    goodsCents: 27600,
    paidCents: 27600,
    refundCents: 0,
    paidAt: '2026-12-25T04:01:00.000Z',
  })
  // Delivery: 3 CANCELLED (goods 60100, shipping 3000, paid 0)
  for (let i = 0; i < 3; i += 1) {
    pushRow({
      deliveryType: 'delivery',
      status: 'CANCELLED',
      goodsCents: i === 2 ? 20100 : 20000,
      shippingCents: i < 2 ? 1500 : 0,
      paidCents: 0,
    })
  }

  return rows
}

function makeMockDb(rows) {
  return {
    onlineOrderArchive: {
      findMany: async ({ where = {} }) => {
        let filtered = rows
        if (where.deliveryType === 'pickup' || where.deliveryType === 'delivery') {
          filtered = filtered.filter((r) => r.deliveryType === where.deliveryType)
        } else if (where.deliveryType?.notIn) {
          filtered = filtered.filter((r) => !where.deliveryType.notIn.includes(r.deliveryType))
        }
        if (where.status) {
          filtered = filtered.filter((r) => r.status === where.status)
        }
        if (where.storeName?.contains) {
          filtered = filtered.filter((r) => String(r.storeName || '').includes(where.storeName.contains))
        }
        if (where.carrier?.equals) {
          filtered = filtered.filter((r) => r.carrier === where.carrier.equals)
        }
        return filtered
      },
      aggregate: async () => ({ _max: { importedAt: IMPORTED_AT } }),
      count: async ({ where = {} }) => rows.filter((r) => {
        if (where.deliveryType === 'pickup' || where.deliveryType === 'delivery') {
          if (r.deliveryType !== where.deliveryType) return false
        }
        return Boolean(r.pickupCode)
      }).length,
    },
  }
}

test('复现 12.24–12.30 样本：已支付与取消单彻底隔离，4,175 - 190 = 3,985 且快递已付运费为 30.00', async () => {
  const rows = build1224To1230SampleRows()
  const mockDb = makeMockDb(rows)
  const registry = createAiToolRegistry({
    buildOnlineCatalogDrilldown: (u, opts) => buildOnlineCatalogDrilldown(u, opts, mockDb),
  })

  // 1. 自提口径
  const pickupRes = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'pickup',
    groupBy: 'delivery',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))

  assert.equal(pickupRes.totals.orders, 30)
  assert.equal(pickupRes.totals.paidOrders, 25)
  assert.equal(pickupRes.totals.cancelled, 5)
  assert.equal(pickupRes.totals.goodsYuan, '4175.00')
  assert.equal(pickupRes.totals.discountYuan, '190.00')
  assert.equal(pickupRes.totals.shippingYuan, '0.00')
  assert.equal(pickupRes.totals.promoAdjustYuan, '0.00')
  assert.equal(pickupRes.totals.grossYuan, '3985.00')
  assert.equal(pickupRes.totals.paidYuan, '3985.00')
  assert.equal(pickupRes.unpaidOrCancelled.cancelledOrders, 5)
  assert.equal(pickupRes.unpaidOrCancelled.cancelledGoodsYuan, '602.00')
  assert.equal(pickupRes.unpaidOrCancelled.cancelledShippingYuan, '0.00')
  assert.match(pickupRes.amountEquation, /4175\.00/)
  assert.match(pickupRes.amountEquation, /190\.00/)
  assert.match(pickupRes.amountEquation, /3985\.00/)
  assert.match(pickupRes.amountEquation, /602\.00/)

  // 2. 快递口径（含已取消运费 30.00 隔离）
  const deliveryRes = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'delivery',
    groupBy: 'delivery',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))

  assert.equal(deliveryRes.totals.orders, 15)
  assert.equal(deliveryRes.totals.paidOrders, 12)
  assert.equal(deliveryRes.totals.cancelled, 3)
  assert.equal(deliveryRes.totals.shippingYuan, '30.00') // 绝不是 60.00
  assert.equal(deliveryRes.unpaidOrCancelled.cancelledShippingYuan, '30.00')
  assert.equal(deliveryRes.unpaidOrCancelled.cancelledGoodsYuan, '601.00')
})

test('全额退款单 refundCents=0 统一口径：refundYuan=276.00 且 grossYuan - refundYuan === paidYuan', async () => {
  const rows = build1224To1230SampleRows()
  const mockDb = makeMockDb(rows)
  const registry = createAiToolRegistry({
    buildOnlineCatalogDrilldown: (u, opts) => buildOnlineCatalogDrilldown(u, opts, mockDb),
  })

  // 快递口径
  const deliveryRes = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'delivery',
    groupBy: 'summary',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))

  assert.equal(deliveryRes.totals.grossYuan, '3525.00')
  assert.equal(deliveryRes.totals.refundYuan, '276.00')
  assert.equal(deliveryRes.totals.paidYuan, '3249.00')
  assert.equal(Math.round((Number(deliveryRes.totals.grossYuan) - Number(deliveryRes.totals.refundYuan)) * 100), Math.round(Number(deliveryRes.totals.paidYuan) * 100))

  // 全部口径
  const allRes = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'all',
    groupBy: 'delivery',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))

  assert.equal(allRes.totals.orders, 45)
  assert.equal(allRes.totals.paidOrders, 37)
  assert.equal(allRes.totals.grossYuan, '7510.00')
  assert.equal(allRes.totals.refundYuan, '276.00')
  assert.equal(allRes.totals.paidYuan, '7234.00')
  assert.equal(Math.round((Number(allRes.totals.grossYuan) - Number(allRes.totals.refundYuan)) * 100), Math.round(Number(allRes.totals.paidYuan) * 100))
})

test('appliedFilters 与 deliveryTypeCounts 在单店/单配送/全量模式下完整返回（未命中补 0）', async () => {
  const rows = build1224To1230SampleRows()
  const mockDb = makeMockDb(rows)
  const registry = createAiToolRegistry({
    buildOnlineCatalogDrilldown: (u, opts) => buildOnlineCatalogDrilldown(u, opts, mockDb),
  })

  // 单店 + 自提
  const singleStore = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    storeName: '太古坊',
    deliveryType: 'pickup',
    groupBy: 'summary',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))

  assert.deepEqual(singleStore.appliedFilters, {
    storeName: '太古坊',
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'pickup',
    deliveryLabel: '门店自提',
    status: 'all',
  })
  assert.deepEqual(singleStore.deliveryTypeCounts, {
    pickup: { label: '门店自提', orders: 14, paidOrders: 12 },
    delivery: { label: '快递配送', orders: 0, paidOrders: 0 },
    unknown: { label: '未标记', orders: 0, paidOrders: 0 },
  })

  // 全店 + 自提
  const allStorePickup = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'pickup',
    groupBy: 'summary',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))
  assert.equal(allStorePickup.appliedFilters.storeName, '全部门店')
  assert.equal(allStorePickup.appliedFilters.deliveryType, 'pickup')
  assert.equal(allStorePickup.deliveryTypeCounts.pickup.orders, 30)
  assert.equal(allStorePickup.deliveryTypeCounts.delivery.orders, 0)

  // 全店 + 全配送
  const allMode = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', {
    startDate: '2026-12-24',
    endDate: '2026-12-30',
    deliveryType: 'all',
    groupBy: 'summary',
  }, DEV_USER, { exportDatasets: new Map(), generatedFiles: [] }))
  assert.equal(allMode.appliedFilters.storeName, '全部门店')
  assert.equal(allMode.appliedFilters.deliveryLabel, '全部配送方式')
  assert.deepEqual(allMode.deliveryTypeCounts, {
    pickup: { label: '门店自提', orders: 30, paidOrders: 25 },
    delivery: { label: '快递配送', orders: 15, paidOrders: 12 },
    unknown: { label: '未标记', orders: 0, paidOrders: 0 },
  })
})

test('buildToolSummaryForStorage：保留 appliedFilters 与关键 totals 字段（paidYuan/grossYuan/refundYuan 不被截断）', () => {
  const summary = buildToolSummaryForStorage([{
    tool: 'get_miniprogram_overview_and_orders',
    args: { startDate: '2026-12-24', endDate: '2026-12-30', deliveryType: 'pickup' },
    result: {
      ok: true,
      groupBy: 'delivery',
      range: { startDate: '2026-12-24', endDate: '2026-12-30', days: 7 },
      appliedFilters: {
        storeName: '全部门店',
        startDate: '2026-12-24',
        endDate: '2026-12-30',
        deliveryType: 'pickup',
        deliveryLabel: '门店自提',
        status: 'all',
      },
      deliveryTypeCounts: {
        pickup: { label: '门店自提', orders: 30, paidOrders: 25 },
        delivery: { label: '快递配送', orders: 0, paidOrders: 0 },
        unknown: { label: '未标记', orders: 0, paidOrders: 0 },
      },
      totals: {
        extraA: 1,
        extraB: 2,
        extraC: 3,
        orders: 30,
        paidOrders: 25,
        cancelled: 5,
        goodsYuan: '4175.00',
        discountYuan: '190.00',
        shippingYuan: '0.00',
        grossYuan: '3985.00',
        refundYuan: '0.00',
        paidYuan: '3985.00',
      },
      chartCards: [{ id: 'c1' }],
      acl: { domain: 'miniprogram' },
    },
  }])

  assert.equal(summary.length, 1)
  const facts = summary[0].facts
  assert.equal(facts.appliedFilters.storeName, '全部门店')
  assert.equal(facts.appliedFilters.deliveryType, 'pickup')
  assert.equal(facts.totals.orders, 30)
  assert.equal(facts.totals.paidOrders, 25)
  assert.equal(facts.totals.cancelled, 5)
  assert.equal(facts.totals.paidYuan, '3985.00')
  assert.equal(facts.totals.grossYuan, '3985.00')
  assert.equal(facts.totals.refundYuan, '0.00')
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('chartCards'), false)
  assert.equal(serialized.includes('"acl"'), false)
})

function makeMockRes() {
  const chunks = []
  let statusCode = 200
  const headers = {}
  const listeners = new Map()
  return {
    statusCode,
    headers,
    chunks,
    setHeader(k, v) { headers[k.toLowerCase()] = v },
    status(code) { statusCode = code; this.statusCode = code; return this },
    flushHeaders() {},
    write(chunk) { chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) chunks.push(String(chunk)); this.ended = true },
    json(body) { this.body = body; this.ended = true; return this },
    on(event, fn) { listeners.set(event, fn) },
    off(event) { listeners.delete(event) },
    get text() { return chunks.join('') },
  }
}

async function invokeRouterPost(router, urlPath, reqObj) {
  const layer = router.stack.find((l) => l.route?.path === urlPath && l.route?.methods?.post)
  assert.ok(layer, `route POST ${urlPath} must exist`)
  const res = makeMockRes()
  const handlers = layer.route.stack.map((s) => s.handle)
  for (const h of handlers) {
    let nextCalled = false
    await h(reqObj, res, () => { nextCalled = true })
    if (!nextCalled || res.ended) break
  }
  return res
}

function makeSseResponse(events) {
  const enc = new TextEncoder()
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode(body))
      ctrl.close()
    },
  })
  return { ok: true, status: 200, body: stream }
}

test('零工具编造数字护栏：纯函数判定 + /chat 与 /chat/stream 端到端强制重查', async () => {
  const toolsList = ['get_miniprogram_overview_and_orders', 'get_sales_summary']

  // 1. 纯函数判定
  assert.equal(shouldForceToolRecheck({
    userMessage: '这期间一共有多少自提订单',
    replyText: '全部门店自提订单共 63 笔，实收 9,860.00 元。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: toolsList,
  }), true)

  assert.equal(shouldForceToolRecheck({
    userMessage: '这期间一共有多少自提订单',
    replyText: '共 30 笔',
    toolRounds: 1,
    canCallTools: true,
    availableToolNames: toolsList,
  }), false)

  assert.equal(shouldForceToolRecheck({
    userMessage: '什么是自提订单',
    replyText: '自提订单是顾客线上下单后到店取货的订单，通常支持 7 天内取货。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: toolsList,
  }), false)

  assert.equal(shouldForceToolRecheck({
    userMessage: '这期间一共有多少自提订单',
    replyText: '当前系统未查到相关订单数据。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: toolsList,
  }), false)

  assert.equal(shouldForceToolRecheck({
    userMessage: '帮我核对这张表里的订单笔数',
    replyText: '表格里共 12 笔订单。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: toolsList,
    hasAttachments: true,
  }), false)

  // 2. /chat 非流式端到端：第 1 轮返回零工具编造 63 笔 -> 自动重查且 tool_choice=required -> 调用工具 -> 输出 30 笔
  const chatCalls = []
  const rows = build1224To1230SampleRows()
  const mockDb = makeMockDb(rows)
  const mockRegistry = createAiToolRegistry({
    buildOnlineCatalogDrilldown: (u, opts) => buildOnlineCatalogDrilldown(u, opts, mockDb),
  })
  const chatRouter = createAiAssistantRouter({
    getConfig: () => ({
      apiKey: FAKE_KEY,
      configured: true,
      enabled: true,
      allowBoundManager: false,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      maxTokens: 2048,
      dailyLimit: 50,
    }),
    tools: mockRegistry,
    emitAudit: () => {},
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body)
      chatCalls.push(parsed)
      if (chatCalls.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { role: 'assistant', content: '全部门店自提订单共 63 笔，实收 9,860.00 元。' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
        }
      }
      if (chatCalls.length === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call-1',
                  type: 'function',
                  function: {
                    name: 'get_miniprogram_overview_and_orders',
                    arguments: JSON.stringify({ startDate: '2026-12-24', endDate: '2026-12-30', deliveryType: 'pickup', groupBy: 'summary' }),
                  },
                }],
              },
            }],
            usage: { prompt_tokens: 120, completion_tokens: 25 },
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: '统计口径：2026-12-24 至 2026-12-30 · 全部门店 · 门店自提\n共 30 笔，已支付 25 笔，净实收 3,985.00 元。' } }],
          usage: { prompt_tokens: 150, completion_tokens: 30 },
        }),
      }
    },
  })

  const chatRes = await invokeRouterPost(chatRouter, '/ai/chat', {
    user: DEV_USER,
    body: {
      messages: [
        { role: 'user', content: '12.24-12.30 之间有多少太古坊自提的小程序订单' },
        { role: 'assistant', content: '太古坊自提共 14 笔。' },
        { role: 'user', content: '这期间一共有多少自提订单' },
      ],
    },
    headers: {},
  })

  assert.equal(chatRes.statusCode, 200)
  assert.equal(chatCalls.length, 3)
  assert.equal(chatCalls[1].tool_choice, 'required')
  assert.match(chatCalls[1].messages.at(-1).content, /系统核验提醒/)
  assert.match(chatRes.body.reply, /30 笔/)

  // 3. /chat/stream 流式端到端：验证 reset_draft 清除首次编造内容并强制重查
  const streamCalls = []
  const streamRouter = createAiAssistantRouter({
    getConfig: () => ({
      apiKey: FAKE_KEY,
      configured: true,
      enabled: true,
      allowBoundManager: false,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      streamSingleTimeoutMs: 5000,
      streamTotalTimeoutMs: 10000,
      maxTokens: 2048,
      dailyLimit: 50,
    }),
    tools: mockRegistry,
    emitAudit: () => {},
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(init.body)
      streamCalls.push(parsed)
      if (streamCalls.length === 1) {
        return makeSseResponse([
          { choices: [{ delta: { content: '全部门店自提共 63 笔，实收 9,860.00 元。' } }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
        ])
      }
      if (streamCalls.length === 2) {
        return makeSseResponse([
          {
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'sc-1',
                  type: 'function',
                  function: {
                    name: 'get_miniprogram_overview_and_orders',
                    arguments: JSON.stringify({ startDate: '2026-12-24', endDate: '2026-12-30', deliveryType: 'pickup', groupBy: 'summary' }),
                  },
                }],
              },
            }],
          },
          { choices: [], usage: { prompt_tokens: 120, completion_tokens: 25 } },
        ])
      }
      return makeSseResponse([
        { choices: [{ delta: { content: '统计口径：2026-12-24 至 2026-12-30 · 全部门店 · 门店自提\n共 30 笔，净实收 3,985.00 元。' } }] },
        { choices: [], usage: { prompt_tokens: 150, completion_tokens: 30 } },
      ])
    },
  })

  const streamRes = await invokeRouterPost(streamRouter, '/ai/chat/stream', {
    user: DEV_USER,
    body: {
      messages: [
        { role: 'user', content: '12.24-12.30 之间有多少太古坊自提的小程序订单' },
        { role: 'assistant', content: '太古坊自提共 14 笔。' },
        { role: 'user', content: '这期间一共有多少自提订单' },
      ],
    },
    headers: {},
    on() {},
  })

  assert.equal(streamCalls.length, 3)
  assert.equal(streamCalls[1].tool_choice, 'required')
  assert.match(streamRes.text, /event: reset_draft/)
  assert.match(streamRes.text, /tool_recheck_required/)
  assert.match(streamRes.text, /30 笔/)
})
