// Sprint 2 批次 1 专项单测：原生侧信道图表卡片 + 按角色快捷追问 Chips（无外网、无真实 DB、无真实密钥）
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import {
  MAX_BAR_ITEMS,
  MAX_CHART_CARDS_PER_MESSAGE,
  MAX_DONUT_ITEMS,
  MAX_LINE_POINTS,
  buildDailyInventoryCharts,
  buildMiniprogramCharts,
  buildMpCouponsCharts,
  buildPayrollCharts,
  buildSalesSummaryCharts,
  buildTopProductsCharts,
  filterChartCardsForUser,
} from '../server/ai-charts.js'
import {
  buildInitialQuickPrompts,
  buildSuggestedFollowUps,
} from '../server/ai-suggestions.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'
import {
  buildToolSummaryForStorage,
  createAiConversationStore,
} from '../server/ai-conversations.js'
import {
  applyFallbackResultToMessages,
  applyStreamEventToMessages,
  settleStreamingMessages,
  streamAiChat,
} from '../src/utils/aiSse.js'

const FAKE_KEY = 'sk-test-chart-placeholder-0000'

async function withServer(router, getUser, fn) {
  const app = express()
  app.use(express.json())
  app.use('/api/v2', (req, res, next) => {
    const user = getUser(req)
    if (!user) return res.status(401).json({ error: '未登录' })
    req.user = user
    next()
  })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function makeMockConvStore() {
  const convMap = new Map()
  const msgMap = new Map()
  let txChain = Promise.resolve()
  const client = {
    aiConversation: {
      async findFirst({ where }) {
        const r = convMap.get(where.id)
        return r && r.userId === where.userId && r.deletedAt === null ? { ...r } : null
      },
      async create({ data }) {
        const r = { deletedAt: null, ...data }
        convMap.set(r.id, r)
        return { ...r }
      },
      async update({ where, data }) {
        const r = convMap.get(where.id)
        if (!r || r.userId !== where.userId || r.deletedAt !== null) {
          const e = new Error('not found')
          e.code = 'P2025'
          throw e
        }
        if (data.messageCount?.increment) r.messageCount += data.messageCount.increment
        if (data.lastMessageAt) r.lastMessageAt = data.lastMessageAt
        if (data.updatedAt) r.updatedAt = data.updatedAt
        return { ...r }
      },
    },
    aiMessage: {
      async create({ data }) {
        msgMap.set(data.id, { ...data })
        return { ...data }
      },
      async findMany({ where }) {
        return [...msgMap.values()]
          .filter((m) => m.conversationId === where.conversationId && (!where.userId || m.userId === where.userId))
          .sort((a, b) => a.seq - b.seq)
      },
    },
  }
  const db = {
    async $transaction(fn) {
      const p = txChain.then(() => fn(client), () => fn(client))
      txChain = p.catch(() => {})
      return p
    },
    ...client,
  }
  return {
    store: createAiConversationStore({ db, isDbReady: () => true }),
    msgMap,
    convMap,
  }
}

test('ai-charts：6 类构造器上限截断、BigInt 安全与零敏感信息', () => {
  // 1. 营收：超过 31 天趋势采样 + 超过 6 个渠道折叠为「其他」+ 利润卡独立 acl.domain='profit_report'
  const salesCards = buildSalesSummaryCharts({
    range: { from: '2026-10-01', to: '2026-12-01' },
    rawStoreKeys: ['tongying', 'guanshe'],
    allStores: true,
    metrics: { revenueYuan: '99999.50' },
    storeComparison: Array.from({ length: 10 }, (_, i) => ({
      storeName: `门店${i + 1}`,
      revenueYuan: String((10 - i) * 1000),
      orderCount: 10 - i,
    })),
    trend: {
      points: Array.from({ length: 62 }, (_, i) => ({
        from: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
        revenueYuan: String(1000 + i * 10),
        orderCount: i + 1,
      })),
    },
    channelComposition: Array.from({ length: 8 }, (_, i) => ({
      key: `ch_${i}`,
      revenueYuan: String((8 - i) * 100),
    })),
    profit: {
      available: true,
      operatingProfitYuan: '12345.00',
      stores: [
        { storeName: '通盈', operatingProfitYuan: '7000.00', profitMarginPct: '20.00%' },
        { storeName: '官舍', operatingProfitYuan: '5345.00', profitMarginPct: '18.00%' },
      ],
    },
  })
  const storeBar = salesCards.find((c) => c.id === 'chart_sales_stores')
  const trendLine = salesCards.find((c) => c.id === 'chart_sales_trend')
  const compDonut = salesCards.find((c) => c.id === 'chart_sales_composition')
  const profitBar = salesCards.find((c) => c.id === 'chart_sales_profit')
  assert.equal(storeBar.items.length, MAX_BAR_ITEMS)
  assert.equal(trendLine.points.length, MAX_LINE_POINTS)
  assert.equal(compDonut.items.length, MAX_DONUT_ITEMS)
  assert.equal(compDonut.items[compDonut.items.length - 1].label, '其他')
  assert.equal(profitBar.acl.domain, 'profit_report')

  // 2. 热销单品 TOP 8
  const topCards = buildTopProductsCharts({
    range: { from: '2026-12-20', to: '2026-12-27' },
    rawStoreKeys: ['tongying'],
    allStores: false,
    sort: 'salesQuantity',
    rows: Array.from({ length: 12 }, (_, i) => ({
      productName: `单品${i + 1}`,
      salesQuantity: 100 - i,
      productRevenueYuan: String((100 - i) * 30),
    })),
  })
  assert.equal(topCards[0].items.length, MAX_BAR_ITEMS)
  assert.equal(topCards[0].unit, 'count')

  // 3. 小程序下钻（零 pickupCode/PII）
  const mpCards = buildMiniprogramCharts({
    range: { startDate: '2026-12-20', endDate: '2026-12-27' },
    groupBy: 'store',
    dailySeries: [
      { date: '2026-12-25', orders: 5, paidYuan: '500.00' },
      { date: '2026-12-26', orders: 8, paidYuan: '800.00' },
    ],
    storeBreakdown: [
      { storeName: '通盈', paidOrders: 6, paidYuan: '600.00' },
      { storeName: '太古坊', paidOrders: 4, paidYuan: '400.00' },
    ],
  })
  assert.equal(mpCards.length, 2)
  assert.equal(mpCards[0].acl.domain, 'mp_data')
  assert.equal(JSON.stringify(mpCards).includes('pickupCode'), false)

  // 4. 优惠券报表对比
  const couponCards = buildMpCouponsCharts({
    report: {
      days: 7,
      rows: [
        { name: '新人券', used: 12, redeemRatePct: '40%', drivenRevenueYuan: '1200.00' },
        { name: '复购券', used: 8, redeemRatePct: '25%', drivenRevenueYuan: '800.00' },
      ],
    },
  })
  assert.equal(couponCards[0].acl.domain, 'mp_marketing')
  assert.equal(couponCards[0].unit, 'yuan')

  // 5. 每日盘点（含 BigInt 与非 PII 现金差异 footnote）
  const invCards = buildDailyInventoryCharts({
    date: '2026-12-29',
    rawStoreKeys: ['tongying'],
    allStores: false,
    stores: [
      {
        storeName: '通盈',
        status: 'submitted',
        totalItems: 20n,
        filledCount: 20n,
        outCount: 1n,
        lowCount: 2n,
        cash: { status: 'opening_only', diffYuan: '15.00' },
      },
    ],
  })
  assert.equal(invCards[0].chartType, 'stacked_bar')
  assert.equal(invCards[0].acl.domain, 'daily_inventory')
  assert.match(invCards[0].footnote, /现金班次未完成 1 店/)
  assert.match(invCards[0].footnote, /现金有差额 1 店/)
  assert.ok(JSON.stringify(invCards))

  // 6. 薪酬与人效 ROI
  const payrollCards = buildPayrollCharts({
    period: { periodKey: '2026-12' },
    rawStoreKeys: ['tongying'],
    allStores: false,
    sort: 'roi',
    employees: [
      { displayName: '张三', salary: 5000, revenueToSalaryRoi: 4.2 },
      { displayName: '李四', salary: 4800, revenueToSalaryRoi: 3.8 },
    ],
  })
  assert.equal(payrollCards[0].valueKind, 'ratio')
  assert.equal(payrollCards[0].acl.domain, 'payroll')
})

test('ai-tools：get_daily_inventory_status 透传非 PII cash 摘要且不泄露员工姓名', async () => {
  const ctx = { chartCards: [], archiveCards: [], generatedFiles: [], actionProposals: [], exportDatasets: new Map() }
  const devUser = { id: 'u-dev', role: 'developer', status: 'active', storeKeys: ['tongying'] }
  const registry = createAiToolRegistry({
    db: { store: { findMany: async () => [{ key: 'tongying', name: '通盈' }] } },
    buildDailyInventoryOverview: async () => ({
      date: '2026-12-29',
      serverTime: {},
      stores: [{
        storeKey: 'tongying',
        storeName: '通盈',
        status: 'submitted',
        counterName: '小王',
        submittedAt: '2026-12-29T10:00:00Z',
        earliestTime: '21:45',
        totalItems: 10,
        filledCount: 10,
        outCount: 1,
        lowCount: 1,
        cash: {
          status: 'completed',
          openingCents: 100000,
          closingCents: 105000,
          diffCents: 5000,
          diffReason: '当日现金收款',
          openingUserName: '绝密早班姓名',
          closingUserName: '绝密晚班姓名',
        },
      }],
      alerts: [],
      candyInTransit: [],
    }),
  })
  const raw = await registry.execute('get_daily_inventory_status', '{}', devUser, ctx)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.stores[0].cash.status, 'completed')
  assert.equal(parsed.stores[0].cash.openingYuan, '1000.00')
  assert.equal(parsed.stores[0].cash.closingYuan, '1050.00')
  assert.equal(parsed.stores[0].cash.diffYuan, '50.00')
  assert.equal(raw.includes('绝密早班姓名'), false)
  assert.equal(raw.includes('绝密晚班姓名'), false)
  assert.equal(ctx.chartCards.length, 1)
  assert.equal(ctx.chartCards[0].id, 'chart_daily_inventory')
})

test('filterChartCardsForUser：全域权限复核、门店解绑、allStores 拦截、无 acl/未知 domain 剥离与硬上限 3 张', () => {
  const sampleCards = [
    { id: 'c_sales_all', chartType: 'bar', title: '全店营收', acl: { domain: 'sales_report', storeKeys: ['tongying', 'guanshe'], allStores: true } },
    { id: 'c_sales_ty', chartType: 'bar', title: '通盈营收', acl: { domain: 'sales_report', storeKeys: ['tongying'], allStores: false } },
    { id: 'c_profit', chartType: 'bar', title: '经营利润', acl: { domain: 'profit_report', storeKeys: ['tongying'], allStores: false } },
    { id: 'c_payroll', chartType: 'bar', title: '员工薪酬', acl: { domain: 'payroll', storeKeys: ['tongying'], allStores: false } },
    { id: 'c_inv', chartType: 'stacked_bar', title: '盘点进度', acl: { domain: 'daily_inventory', storeKeys: ['tongying'], allStores: false } },
    { id: 'c_mp_data', chartType: 'line', title: '小程序趋势', acl: { domain: 'mp_data', storeKeys: [], allStores: false } },
    { id: 'c_mp_mkt', chartType: 'bar', title: '券效果', acl: { domain: 'mp_marketing', storeKeys: [], allStores: false } },
    { id: 'c_legacy_no_acl', chartType: 'bar', title: '旧无ACL卡' },
    { id: 'c_unknown', chartType: 'bar', title: '未知域卡', acl: { domain: 'secret_domain', storeKeys: [], allStores: false } },
  ]

  // 1. developer：最多 3 张且剥离 acl
  const dev = { id: 'u1', role: 'developer', status: 'active' }
  const devOut = filterChartCardsForUser(sampleCards, dev, { stripAcl: true })
  assert.equal(devOut.length, MAX_CHART_CARDS_PER_MESSAGE)
  assert.equal('acl' in devOut[0], false)

  // 2. 单店 manager（仅绑定 tongying、显式无 profit/payroll/mp 权限）
  const mgr = {
    id: 'u2',
    role: 'manager',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      reportSalesView: true,
      reportAllStores: false,
      reportCostView: false,
      reportLaborView: false,
      mpConsole: { modules: { overview: false, data: false, marketing: false } },
    },
  }
  const mgrOut = filterChartCardsForUser(sampleCards, mgr, { maxCards: 10 })
  assert.deepEqual(mgrOut.map((c) => c.id), ['c_sales_ty', 'c_inv'])

  // 3. 门店解绑为 guanshe 后，原 tongying 图表立刻剥离
  const mgrMoved = { ...mgr, storeKeys: ['guanshe'] }
  assert.deepEqual(filterChartCardsForUser(sampleCards, mgrMoved, { maxCards: 10 }), [])

  // 4. non-overview 角色（staff）即使传了 daily_inventory 也被剥离
  const staff = { id: 'u3', role: 'staff', status: 'active', storeKeys: ['tongying'], permissions: { aiAssistant: true } }
  assert.deepEqual(filterChartCardsForUser(sampleCards, staff, { maxCards: 10 }), [])

  // 5. 未知 domain 与无 acl 卡对 developer 也必须剥离
  assert.deepEqual(
    filterChartCardsForUser([sampleCards[7], sampleCards[8]], dev, { maxCards: 10 }),
    [],
  )
})

test('ai-suggestions：初始快捷提问与动态追问分角色隔离（单店绝不出现“各门店对比”）', () => {
  const dev = { id: 'u-dev', role: 'developer', status: 'active' }
  const devPrompts = buildInitialQuickPrompts(dev)
  assert.ok(devPrompts.length >= 4 && devPrompts.length <= 6)
  assert.ok(devPrompts.some((p) => p.prompt.includes('各门店营收对比')))

  const singleMgr = {
    id: 'u-mgr',
    role: 'manager',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      aiAssistant: true,
      reportSalesView: true,
      reportAllStores: false,
      reportCostView: false,
      reportLaborView: false,
      modules: { 'store-schedule': true, approval: true, 'inventory-daily-count': true },
      mpConsole: { modules: { overview: false, data: false, marketing: false } },
    },
  }
  const mgrPrompts = buildInitialQuickPrompts(singleMgr)
  assert.ok(mgrPrompts.some((p) => p.prompt.includes('本店昨日营收')))
  assert.equal(mgrPrompts.some((p) => p.prompt.includes('各门店对比')), false)
  assert.equal(mgrPrompts.some((p) => p.category === 'payroll'), false)
  assert.equal(mgrPrompts.some((p) => p.category === 'archive'), false)
  assert.equal(mgrPrompts.some((p) => p.category === 'miniprogram'), false)

  // 动态追问：单店 manager 查了营收汇总后，不得推荐利润/净利，也不得出现全店对比
  const followUpsMgr = buildSuggestedFollowUps({
    user: singleMgr,
    toolExecutions: [{ tool: 'get_sales_summary', args: {}, result: { ok: true } }],
    sideChannel: { exportDatasets: new Map([['sales_1', {}]]) },
  })
  assert.ok(followUpsMgr.length >= 2 && followUpsMgr.length <= 3)
  assert.equal(followUpsMgr.some((f) => f.prompt.includes('净利')), false)

  // developer 查了盘点且存在现金差额与缺货，推荐核对现金异常与导出清单
  const followUpsInv = buildSuggestedFollowUps({
    user: dev,
    toolExecutions: [{
      tool: 'get_daily_inventory_status',
      args: {},
      result: { ok: true, alertsCount: 3, stores: [{ storeName: '通盈', cash: { status: 'opening_only', diffYuan: '20.00' } }] },
    }],
    sideChannel: { exportDatasets: new Map([['inventory_1', {}]]) },
  })
  assert.ok(followUpsInv.some((f) => f.id === 'fu_cash_check'))
  assert.ok(followUpsInv.some((f) => f.id === 'fu_inv_export'))
})

test('toolSummaryJson 防污染：严禁混入 chartCards / suggestedFollowUps / acl', () => {
  const summary = buildToolSummaryForStorage([{
    tool: 'get_sales_summary',
    args: { from: '2026-12-28', chartCards: [{ id: 'x' }], acl: { domain: 'sales_report' }, suggestedFollowUps: [{ id: 'f' }] },
    result: { ok: true, range: { from: '2026-12-28', to: '2026-12-28' }, chartCards: [{ id: 'y' }], suggestedFollowUps: [{ id: 'g' }], acl: { domain: 'sales_report' } },
  }])
  const raw = JSON.stringify(summary)
  assert.equal(raw.includes('chartCards'), false)
  assert.equal(raw.includes('suggestedFollowUps'), false)
  assert.equal(raw.includes('"acl"'), false)
})

test('端到端：/status 下发 quickPrompts、SSE 与非流式双路径下发 chartCards（无 acl）/ suggestedFollowUps、历史回显实时剥离且追问不落库', async () => {
  const { store: conversationStore, msgMap } = makeMockConvStore()
  const enc = new TextEncoder()

  const devUser = { id: 'u-alice', username: 'alice', role: 'developer', status: 'active' }
  const revokedUser = {
    id: 'u-alice',
    username: 'alice',
    role: 'staff',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: { aiAssistant: true, reportSalesView: false, reportAllStores: false },
  }
  let currentUser = devUser

  let round = 0
  const router = createAiAssistantRouter({
    getConfig: () => ({
      apiKey: FAKE_KEY,
      configured: true,
      enabled: true,
      allowBoundManager: false,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      visionModel: 'deepseek-flash',
      dailyLimit: 30,
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      streamSingleTimeoutMs: 5000,
      streamTotalTimeoutMs: 15000,
      maxTokens: 4096,
    }),
    conversationStore,
    heartbeatMs: 500,
    toolRegistry: {
      definitions: [{ type: 'function', function: { name: 'get_sales_summary', parameters: { type: 'object', properties: {} } } }],
      async execute(_name, _args, _user, ctx) {
        ctx.chartCards.push({
          id: 'chart_sales_stores',
          chartType: 'bar',
          title: '门店营收对比',
          unit: 'yuan',
          valueKind: 'currency',
          items: [
            { label: '通盈', value: 5000, formatted: '¥5,000' },
            { label: '官舍', value: 4200, formatted: '¥4,200' },
          ],
          acl: { domain: 'sales_report', storeKeys: ['tongying', 'guanshe'], allStores: true },
        })
        ctx.exportDatasets.set('sales_1', { defaultTitle: '营收汇总', sheets: [{ name: 's', columns: ['a'], rows: [['1']] }] })
        return JSON.stringify({ ok: true, range: { from: '2026-12-28', to: '2026-12-28' } })
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      round += 1
      if (body.stream) {
        const chunks = round % 2 === 1
          ? [
              { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'get_sales_summary', arguments: '{}' } }] } }] },
              { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
            ]
          : [
              { choices: [{ delta: { content: '通盈与官舍营收对比已生成。' } }] },
              { choices: [], usage: { prompt_tokens: 15, completion_tokens: 8 } },
            ]
        const s = new ReadableStream({
          start(ctrl) {
            for (const c of chunks) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`))
            ctrl.enqueue(enc.encode('data: [DONE]\n\n'))
            ctrl.close()
          },
        })
        return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      // 非流式双路径
      if (round % 2 === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'get_sales_summary', arguments: '{}' } }],
            },
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '非流式营收对比完成。' } }],
      }), { status: 200 })
    },
  })

  await withServer(router, () => currentUser, async (baseUrl) => {
    // 1. /status 下发 quickPrompts 与能力布尔摘要
    const stRes = await fetch(`${baseUrl}/api/v2/ai/status`)
    const stBody = await stRes.json()
    assert.equal(stBody.canViewSalesReport, true)
    assert.equal(stBody.canViewAllStores, true)
    assert.ok(Array.isArray(stBody.quickPrompts) && stBody.quickPrompts.length >= 4)

    // 2. SSE 流式路径
    const events = []
    await streamAiChat({
      url: `${baseUrl}/api/v2/ai/chat/stream`,
      fallbackUrl: `${baseUrl}/api/v2/ai/chat`,
      payload: { message: '对比今日各店营收' },
      onEvent: (event, data) => events.push({ event, data }),
    })
    const metaEv = events.find((e) => e.event === 'meta')
    const scEv = events.find((e) => e.event === 'side_channel')
    assert.ok(scEv)
    assert.equal(scEv.data.chartCards.length, 1)
    assert.equal('acl' in scEv.data.chartCards[0], false) // 前端绝不暴露 acl
    assert.ok(scEv.data.suggestedFollowUps.length >= 2)

    // 校验 DB metaJson：保留带 acl 的 chartCards，严禁存 suggestedFollowUps
    const savedAssistant = [...msgMap.values()].find((m) => m.role === 'assistant')
    assert.equal(savedAssistant.metaJson.chartCards.length, 1)
    assert.equal(savedAssistant.metaJson.chartCards[0].acl.domain, 'sales_report')
    assert.equal('suggestedFollowUps' in savedAssistant.metaJson, false)

    // 3. 非流式路径
    round = 0
    const chatRes = await fetch(`${baseUrl}/api/v2/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '再查一次对比' }),
    })
    const chatBody = await chatRes.json()
    assert.equal(chatBody.chartCards.length, 1)
    assert.equal('acl' in chatBody.chartCards[0], false)
    assert.ok(chatBody.suggestedFollowUps.length >= 2)

    // 4. 权限收回后加载历史消息：chartCards 必须被实时剥离
    currentUser = revokedUser
    const histRes = await fetch(`${baseUrl}/api/v2/ai/conversations/${metaEv.data.conversationId}/messages`)
    const histBody = await histRes.json()
    const histAssistant = histBody.messages.find((m) => m.role === 'assistant')
    assert.deepEqual(histAssistant.chartCards, [])
    assert.equal('suggestedFollowUps' in histAssistant, false)
  })
})

test('buildSalesSummaryCharts：5 卡齐备时按显式专项优先保留 profit / posDrilldown / trend', () => {
  const cards = buildSalesSummaryCharts({
    range: { from: '2026-12-20', to: '2026-12-27' },
    rawStoreKeys: ['tongying', 'guanshe'],
    allStores: true,
    metrics: { revenueYuan: '32000.00' },
    storeComparison: [
      { storeName: '通盈', revenueYuan: '20000.00', orderCount: 120 },
      { storeName: '官舍', revenueYuan: '12000.00', orderCount: 80 },
    ],
    trend: {
      points: [
        { from: '2026-12-25', revenueYuan: '15000.00', orderCount: 90 },
        { from: '2026-12-26', revenueYuan: '17000.00', orderCount: 110 },
      ],
    },
    channelComposition: [
      { key: 'store_pos', revenueYuan: '24000.00' },
      { key: 'mini_program', revenueYuan: '8000.00' },
    ],
    posDrilldown: {
      ok: true,
      full100Minus6Yuan: '180.00',
      full100Minus6OrderCount: 30,
      customReductionYuan: '120.00',
      customReductionOrderCount: 6,
    },
    profit: {
      available: true,
      operatingProfitYuan: '8200.00',
      stores: [
        { storeName: '通盈', operatingProfitYuan: '5200.00', profitMarginPct: '26.0%' },
        { storeName: '官舍', operatingProfitYuan: '3000.00', profitMarginPct: '25.0%' },
      ],
    },
  })
  assert.equal(cards.length, 5)
  assert.deepEqual(
    cards.slice(0, 3).map((c) => c.id),
    ['chart_sales_profit', 'chart_pos_discounts', 'chart_sales_trend'],
  )

  const dev = { id: 'u-dev', role: 'developer', status: 'active' }
  const filtered = filterChartCardsForUser(cards, dev, { stripAcl: true })
  assert.equal(filtered.length, 3)
  assert.deepEqual(
    filtered.map((c) => c.id),
    ['chart_sales_profit', 'chart_pos_discounts', 'chart_sales_trend'],
  )
  assert.equal(filtered.some((c) => 'acl' in c), false)
})

test('ai-suggestions：mpConsole.overview 拆分、无权账号返回空数组、salesQuantity 排序不重复推荐 fu_prod_qty', () => {
  const mpOverviewOnly = {
    id: 'u-mp-ov',
    role: 'staff',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      aiAssistant: true,
      reportSalesView: false,
      reportAllStores: false,
      modules: {},
      mpConsole: { modules: { overview: true, data: false, marketing: false } },
    },
  }
  const mpOvPrompts = buildInitialQuickPrompts(mpOverviewOnly)
  assert.deepEqual(mpOvPrompts.map((p) => p.id), ['mp_today_overview'])
  assert.equal(mpOvPrompts[0].prompt, '小程序今日成交与待发货概况')
  assert.equal(mpOvPrompts[0].prompt.includes('用券'), false)

  const bareStaff = {
    id: 'u-bare',
    role: 'staff',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      aiAssistant: true,
      reportSalesView: false,
      reportAllStores: false,
      modules: {},
      mpConsole: { modules: { overview: false, data: false, marketing: false } },
    },
  }
  assert.deepEqual(buildInitialQuickPrompts(bareStaff), [])

  const salesUser = {
    id: 'u-sales',
    role: 'manager',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      aiAssistant: true,
      reportSalesView: true,
      reportAllStores: false,
    },
  }
  const qtySortedFollowUps = buildSuggestedFollowUps({
    user: salesUser,
    toolExecutions: [{ tool: 'get_top_selling_products', args: { sort: 'salesQuantity' }, result: { ok: true } }],
  })
  assert.equal(qtySortedFollowUps.some((f) => f.id === 'fu_prod_qty'), false)

  const revSortedFollowUps = buildSuggestedFollowUps({
    user: salesUser,
    toolExecutions: [{ tool: 'get_top_selling_products', args: { sort: 'productRevenue' }, result: { ok: true } }],
  })
  assert.equal(revSortedFollowUps.some((f) => f.id === 'fu_prod_qty'), true)
})

test('get_staff_payroll_and_roi：非全店 admin 查跨店排班员工时 acl.storeKeys 严格取交集且不被误剥离', async () => {
  const nonAllAdmin = {
    id: 'u-admin-ty',
    role: 'admin',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      reportAllStores: false,
      reportLaborView: true,
      modules: { 'staff-payroll': true },
    },
  }
  const ctx = { chartCards: [], archiveCards: [], generatedFiles: [], actionProposals: [], exportDatasets: new Map() }
  const registry = createAiToolRegistry({
    db: { store: { findMany: async () => [{ key: 'tongying', name: '通盈' }, { key: 'guanshe', name: '官舍' }] } },
    loadAuthoritativePayrollRange: async () => ({
      period: { periodType: 'month', periodKey: '2026-12', periodStart: '2026-12-01', periodEnd: '2026-12-31' },
      employees: [],
      result: {
        mode: 'authoritative',
        calculationReady: true,
        issueReady: true,
        payroll: {
          employees: [
            { employeeId: 'e1', displayName: '跨店员工甲', storesWorked: ['tongying', 'guanshe'], salary: 5200, workedRevenue: 20000, orders: 100 },
            { employeeId: 'e2', displayName: '本店员工乙', storesWorked: ['tongying'], salary: 4800, workedRevenue: 18000, orders: 90 },
          ],
        },
      },
    }),
  })
  const raw = await registry.execute('get_staff_payroll_and_roi', JSON.stringify({ month: '2026-12' }), nonAllAdmin, ctx)
  const parsed = JSON.parse(raw)
  assert.equal(parsed.ok, true)
  assert.equal(ctx.chartCards.length, 1)
  assert.equal(ctx.chartCards[0].acl.allStores, false)
  assert.deepEqual(ctx.chartCards[0].acl.storeKeys, ['tongying'])

  const filtered = filterChartCardsForUser(ctx.chartCards, nonAllAdmin, { stripAcl: true })
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].id, 'chart_staff_payroll')
  assert.equal('acl' in filtered[0], false)
})

test('React 18 Automatic Batching 回归：同批延迟 flush delta/side_channel/done 与 fallback 零丢失且 settle 正确收口', async () => {
  const createDeferredBatchState = (initial) => {
    let state = initial
    const queue = []
    return {
      enqueue(updater) {
        queue.push(updater)
      },
      flush() {
        for (const fn of queue.splice(0)) {
          state = typeof fn === 'function' ? fn(state) : fn
        }
        return state
      },
      peek() {
        return state
      },
    }
  }

  // (a)(b) 同一个 SSE chunk 内连续到达 delta -> side_channel -> done
  const targetMsgId = 'a-stream-placeholder-1'
  const batch = createDeferredBatchState([
    { id: 'u-1', role: 'user', content: '对比门店营收' },
    {
      id: targetMsgId,
      role: 'assistant',
      content: '',
      streaming: true,
      statusStage: 'thinking',
      statusText: '正在思考…',
      toolsUsed: [],
      archiveCards: [],
      generatedFiles: [],
      chartCards: [],
      actionProposals: [],
    },
  ])
  let followUps = []
  const enc = new TextEncoder()
  const singleChunkSse = [
    'event: delta\ndata: ' + JSON.stringify({ text: '以下是各门店营收对比。' }) + '\n\n',
    'event: side_channel\ndata: ' + JSON.stringify({
      chartCards: [{ id: 'chart_sales_stores', chartType: 'bar', title: '门店营收对比' }],
      toolsUsed: ['get_sales_summary'],
      suggestedFollowUps: [{ id: 'fu_1', label: '看趋势', prompt: '拉一下趋势图' }],
    }) + '\n\n',
    'event: done\ndata: ' + JSON.stringify({
      assistantMessageId: 'msg_db_1',
      reply: '以下是各门店营收对比。',
      toolsUsed: ['get_sales_summary'],
    }) + '\n\n',
  ].join('')

  await streamAiChat({
    url: 'http://mock.local/api/v2/ai/chat/stream',
    fallbackUrl: 'http://mock.local/api/v2/ai/chat',
    payload: { message: '对比门店营收' },
    fetchImpl: async () => new Response(new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(enc.encode(singleChunkSse))
        ctrl.close()
      },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    onEvent: (eventName, data) => {
      batch.enqueue((prev) => applyStreamEventToMessages(prev, targetMsgId, eventName, data))
      if (eventName === 'side_channel' && Array.isArray(data?.suggestedFollowUps)) {
        followUps = data.suggestedFollowUps
      }
    },
  })

  // 在 flush 前验证所有 updater 均已延迟入队（真实模拟 React 18 批处理）
  assert.equal(batch.peek()[1].id, targetMsgId)
  assert.equal(batch.peek()[1].streaming, true)

  const afterStream = batch.flush()
  assert.equal(afterStream.length, 2)
  assert.equal(afterStream[1].id, 'msg_db_1')
  assert.equal(afterStream[1].streaming, false)
  assert.equal(afterStream[1].statusStage, '')
  assert.equal(afterStream[1].statusText, '')
  assert.equal(afterStream[1].status, 'COMPLETE')
  assert.equal(afterStream[1].content, '以下是各门店营收对比。')
  assert.deepEqual(afterStream[1].toolsUsed, ['get_sales_summary'])
  assert.equal(afterStream[1].chartCards.length, 1)
  assert.equal(afterStream[1].chartCards[0].id, 'chart_sales_stores')
  assert.equal(followUps.length, 1)

  // 已 COMPLETE 状态再遇到 error/settle 也不得覆写为 ABORTED
  const settledAfterComplete = settleStreamingMessages(afterStream, targetMsgId)
  assert.equal(settledAfterComplete[1].status, 'COMPLETE')
  assert.equal(settledAfterComplete[1].streaming, false)

  // (c) onFallbackResult 延迟批处理同样完整保留卡片并收敛 COMPLETE
  const fbTargetId = 'a-stream-placeholder-fb'
  const fbBatch = createDeferredBatchState([
    {
      id: fbTargetId,
      role: 'assistant',
      content: '',
      streaming: true,
      statusStage: 'thinking',
      statusText: '正在思考…',
      toolsUsed: [],
      archiveCards: [],
      generatedFiles: [],
      chartCards: [],
      actionProposals: [],
    },
  ])
  await streamAiChat({
    url: 'http://mock.local/api/v2/ai/chat/stream',
    fallbackUrl: 'http://mock.local/api/v2/ai/chat',
    payload: { message: '降级测试' },
    fetchImpl: async (url) => {
      if (url.endsWith('/stream')) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
      return new Response(JSON.stringify({
        assistantMessageId: 'msg_fb_1',
        reply: '降级响应完成。',
        toolsUsed: ['get_sales_summary'],
        chartCards: [{ id: 'chart_sales_trend', chartType: 'line', title: '营业额趋势' }],
        archiveCards: [{ id: 'arc_1', title: '证照A' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
    onFallbackResult: (data) => {
      fbBatch.enqueue((prev) => applyFallbackResultToMessages(prev, fbTargetId, data))
    },
  })
  const afterFb = fbBatch.flush()
  assert.equal(afterFb[0].id, 'msg_fb_1')
  assert.equal(afterFb[0].streaming, false)
  assert.equal(afterFb[0].status, 'COMPLETE')
  assert.deepEqual(afterFb[0].toolsUsed, ['get_sales_summary'])
  assert.equal(afterFb[0].chartCards.length, 1)
  assert.equal(afterFb[0].archiveCards.length, 1)

  // (d) settleStreamingMessages() 无 targetMsgId 收口有内容与空占位气泡，不动已完成消息
  const mixed = [
    { id: 'm-done', role: 'assistant', content: '历史回复', streaming: false, status: 'COMPLETE' },
    { id: 'm-partial', role: 'assistant', content: '半截正文', streaming: true, statusStage: 'writing', statusText: '正在生成回答…' },
    { id: 'm-empty', role: 'assistant', content: '', streaming: true, statusStage: 'thinking', statusText: '正在思考…', chartCards: [] },
  ]
  const settledMixed = settleStreamingMessages(mixed)
  assert.equal(settledMixed.length, 2)
  assert.equal(settledMixed[0].id, 'm-done')
  assert.equal(settledMixed[0].status, 'COMPLETE')
  assert.equal(settledMixed[1].id, 'm-partial')
  assert.equal(settledMixed[1].streaming, false)
  assert.equal(settledMixed[1].statusStage, '')
  assert.equal(settledMixed[1].statusText, '')
  assert.equal(settledMixed[1].status, 'ABORTED')
})
