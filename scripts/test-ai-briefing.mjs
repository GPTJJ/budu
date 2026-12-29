// Sprint 2 批次 2 专项单测：零幻觉经营晨报（Daily Briefing）（无外网、无真实 DB、无真实密钥）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import http from 'node:http'
import {
  BRIEFING_TTL_MS,
  buildBriefingCacheKey,
  createAiBriefingService,
} from '../server/ai-briefing.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'

const FAKE_KEY = 'sk-test-briefing-placeholder-0000'
const BASE_NOW_MS = Date.parse('2026-12-29T01:00:00.000Z') // 上海时间 2026-12-29 09:00

function mockShanghaiNow(dt = new Date(BASE_NOW_MS)) {
  const iso = new Date(dt.getTime() + 8 * 3600 * 1000).toISOString()
  return { dateStr: iso.slice(0, 10), timeStr: iso.slice(11, 16) }
}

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

function makeRichDeps(overrides = {}) {
  const calls = {
    summary: [],
    dailyInv: [],
    stockAlerts: [],
    mpDrilldown: [],
    approvals: [],
  }
  const deps = {
    db: { store: { findMany: async () => [{ key: 'tongying', name: '通盈' }, { key: 'guanshe', name: '官舍' }] } },
    getShanghaiNow: mockShanghaiNow,
    nowMs: () => BASE_NOW_MS,
    reportQueryService: {
      async summary(_user, query) {
        calls.summary.push(query)
        if (query.from === '2026-12-27') {
          return {
            metrics: { revenue: { valueCents: '2000000' }, orderCount: { value: 200 }, aov: { valueCents: '10000' } },
            coverage: { dailySummary: { state: 'COMPLETE', coveredDays: 2, totalDays: 2 } },
            storeComparison: [],
          }
        }
        return {
          metrics: { revenue: { valueCents: '1400000' }, orderCount: { value: 150 }, aov: { valueCents: '9333' } },
          coverage: { dailySummary: { state: 'COMPLETE', coveredDays: 2, totalDays: 2 } },
          storeComparison: [
            { storeKey: 'tongying', storeName: '通盈', revenueCents: '900000' },
            { storeKey: 'guanshe', storeName: '官舍', revenueCents: '500000' },
          ],
        }
      },
    },
    buildDailyInventoryOverview: async (args) => {
      calls.dailyInv.push(args)
      return {
        date: args.date,
        stores: [
          {
            storeKey: 'tongying',
            storeName: '通盈',
            status: 'submitted',
            counterName: '绝密盘点员甲',
            outCount: 2,
            lowCount: 1,
            cash: {
              status: 'completed',
              openingCents: 100000,
              closingCents: 105000,
              diffCents: 5000,
              openingUserName: '绝密早班姓名',
              closingUserName: '绝密晚班姓名',
            },
          },
          {
            storeKey: 'guanshe',
            storeName: '官舍',
            status: 'none',
            counterName: '绝密盘点员乙',
            outCount: 0,
            lowCount: 0,
            cash: {
              status: 'opening_only',
              openingCents: 80000,
              closingCents: null,
              diffCents: null,
              openingUserName: '绝密早班乙',
              closingUserName: '',
            },
          },
        ],
      }
    },
    listStockAlerts: async (user, query) => {
      calls.stockAlerts.push({ user, query })
      return {
        rows: [
          { storeKey: 'tongying', itemId: 'i1', name: '牛油果酱', quantity: 1, minQty: 3 },
          { storeKey: 'guanshe', itemId: 'i2', name: '打包盒', quantity: 10, minQty: 20 },
        ],
      }
    },
    buildOnlineCatalogDrilldown: async (user, args) => {
      calls.mpDrilldown.push({ user, args })
      return {
        totals: { paidCents: 320000, paidOrders: 24, cancelled: 2, discountCents: 15000, couponDrivenRevenueCents: 180000 },
        couponOverview: { discountCents: 15000, drivenRevenueCents: 180000 },
        wechatShippingSummary: { synced: 19, pending: 2, unsupported: 1, unrecorded: 0 },
        pickupCode: 'SECRET-CODE-9999',
        raw: { buyerPhone: '13800138000', recipientName: '绝密买家', recipientAddress: '绝密地址1号' },
      }
    },
    listApprovalRequests: async (user, query) => {
      calls.approvals.push({ user, query })
      return [
        {
          id: 'ap1',
          title: '报销单1',
          submitterName: '绝密提交人',
          submitterUsername: 'secret_user',
          createdAt: new Date(BASE_NOW_MS - 72 * 3600 * 1000).toISOString(),
        },
        {
          id: 'ap2',
          title: '报销单2',
          submitterName: '绝密提交人2',
          submitterUsername: 'secret_user2',
          createdAt: new Date(BASE_NOW_MS - 5 * 3600 * 1000).toISOString(),
        },
      ]
    },
    ...overrides,
  }
  return { deps, calls }
}

test('ai-briefing：权威口径聚合、环比、异常雷达、零 LLM 调用与零配额扣减', async () => {
  const { deps, calls } = makeRichDeps()
  const devUser = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }
  let llmCalls = 0

  const router = createAiAssistantRouter({
    getConfig: () => ({
      apiKey: FAKE_KEY,
      configured: true,
      enabled: true,
      allowBoundManager: true,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      visionModel: 'deepseek-flash',
      dailyLimit: 30,
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      maxTokens: 4096,
    }),
    briefingService: createAiBriefingService(deps),
    getShanghaiNow: mockShanghaiNow,
    nowMs: () => BASE_NOW_MS,
    fetchImpl: async () => {
      llmCalls += 1
      throw new Error('不应调用 LLM')
    },
  })

  await withServer(router, () => devUser, async (baseUrl) => {
    const stBefore = await (await fetch(`${baseUrl}/api/v2/ai/status`)).json()
    const res = await fetch(`${baseUrl}/api/v2/ai/briefing?mode=t1`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.mode, 't1')
    assert.equal(body.date, '2026-12-28') // 上海昨日
    assert.equal(body.cached, false)
    assert.equal(body.hasAnySection, true)

    assert.equal(body.sections.sales.revenueYuan, 14000)
    assert.equal(body.sections.sales.orderCount, 150)
    assert.equal(body.sections.sales.compareRevenuePct, -30) // (14000-20000)/20000
    assert.equal(body.sections.sales.topStore.storeName, '通盈')
    assert.equal(body.sections.sales.activeStoreCount, 2)

    assert.equal(body.sections.inventoryCash.totalStores, 2)
    assert.equal(body.sections.inventoryCash.submittedCount, 1)
    assert.equal(body.sections.inventoryCash.outCount, 2)
    assert.equal(body.sections.inventoryCash.cashDiffStores, 1)
    assert.equal(body.sections.inventoryCash.cashTotalDiffYuan, 50)
    assert.equal(body.sections.inventoryCash.cashPendingStores, 1)

    assert.equal(body.sections.stockAlerts.count, 2)
    assert.equal(body.sections.stockAlerts.items[0].storeName, '通盈')

    assert.equal(body.sections.miniprogram.paidYuan, 3200)
    assert.equal(body.sections.miniprogram.wechatShippingIssueCount, 3)

    assert.equal(body.sections.approvals.pendingCount, 2)
    assert.equal(body.sections.approvals.overdue48hCount, 1)

    assert.ok(body.anomalies.length === 4)
    assert.equal(body.anomalies[0].severity, 'high')
    assert.ok(body.deepDivePrompt.includes('2026-12-28'))

    const stAfter = await (await fetch(`${baseUrl}/api/v2/ai/status`)).json()
    assert.equal(stAfter.remainingToday, stBefore.remainingToday)
    assert.equal(llmCalls, 0)
    assert.equal(calls.mpDrilldown[0].args.startDate, '2026-12-28')
    assert.equal(calls.mpDrilldown[0].args.endDate, '2026-12-28')
    assert.equal(calls.mpDrilldown[0].args.groupBy, 'wechat_shipping')
  })
})

test('ai-briefing：零 PII 纵深防御（严禁泄露员工姓名/pickupCode/raw/买家 PII）', async () => {
  const { deps } = makeRichDeps()
  const svc = createAiBriefingService(deps)
  const devUser = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }
  const body = await svc.getDailyBriefing(devUser, { mode: 't1' })
  const raw = JSON.stringify(body)
  for (const forbidden of [
    'openingUserName',
    'closingUserName',
    'counterName',
    'submitterName',
    'submitterUsername',
    'pickupCode',
    '"raw"',
    '绝密盘点员甲',
    '绝密早班姓名',
    '绝密晚班姓名',
    '绝密提交人',
    'secret_user',
    'SECRET-CODE-9999',
    '13800138000',
    '绝密买家',
    '绝密地址1号',
  ]) {
    assert.equal(raw.includes(forbidden), false, `检测到敏感内容泄露: ${forbidden}`)
  }
})

test('ai-briefing：分角色与单店权限隔离（单店 manager 无 topStore、无越权版块与异常；极简 staff 返回全 null）', async () => {
  const { deps, calls } = makeRichDeps()
  const svc = createAiBriefingService(deps)

  const singleMgr = {
    id: 'u-mgr',
    username: 'mgr',
    role: 'manager',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      aiAssistant: true,
      reportSalesView: true,
      reportAllStores: false,
      modules: { approval: false, 'inventory-daily-count': true },
      mpConsole: { modules: { overview: false, data: false, marketing: false } },
    },
  }
  const mgrRes = await svc.getDailyBriefing(singleMgr, { mode: 't1' })
  assert.equal(mgrRes.hasAnySection, true)
  assert.equal(mgrRes.sections.sales.scopeLabel, '本人绑定门店')
  assert.equal('topStore' in mgrRes.sections.sales, false)
  assert.equal('activeStoreCount' in mgrRes.sections.sales, false)
  assert.equal(mgrRes.sections.miniprogram, null)
  assert.equal(mgrRes.sections.approvals, null)
  assert.equal(calls.mpDrilldown.length, 0)
  assert.equal(calls.approvals.length, 0)
  assert.equal(mgrRes.anomalies.some((a) => a.domain === 'miniprogram' || a.domain === 'approvals'), false)

  const bareStaff = {
    id: 'u-bare',
    username: 'bare',
    role: 'staff',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: {
      aiAssistant: true,
      reportSalesView: false,
      reportAllStores: false,
      modules: { approval: false },
      mpConsole: { modules: { overview: false, data: false, marketing: false } },
    },
  }
  const bareRes = await svc.getDailyBriefing(bareStaff, { mode: 't1' })
  assert.equal(bareRes.hasAnySection, false)
  assert.equal(bareRes.sections.sales, null)
  assert.equal(bareRes.sections.inventoryCash, null)
  assert.equal(bareRes.sections.stockAlerts, null)
  assert.equal(bareRes.sections.miniprogram, null)
  assert.equal(bareRes.sections.approvals, null)
  assert.equal(bareRes.deepDivePrompt, '')
})

test('ai-briefing：权限指纹缓存命中、refresh 强制重算、门店/权限变更隔离、TTL 过期与容量淘汰', async () => {
  let clock = BASE_NOW_MS
  const cache = new Map()
  const { deps, calls } = makeRichDeps({ nowMs: () => clock })
  const svc = createAiBriefingService({ ...deps, cache, maxCacheEntries: 2 })

  const mgrA = {
    id: 'u-1',
    username: 'u1',
    role: 'manager',
    status: 'active',
    storeKeys: ['tongying'],
    permissions: { aiAssistant: true, reportSalesView: true, reportAllStores: false, mpConsole: { modules: { data: false } } },
  }
  const r1 = await svc.getDailyBriefing(mgrA, { mode: 't1' })
  assert.equal(r1.cached, false)
  const firstCalls = calls.summary.length

  const r2 = await svc.getDailyBriefing(mgrA, { mode: 't1' })
  assert.equal(r2.cached, true)
  assert.equal(calls.summary.length, firstCalls)

  // refresh=true 强制重算
  const r3 = await svc.getDailyBriefing(mgrA, { mode: 't1', refresh: true })
  assert.equal(r3.cached, false)
  assert.ok(calls.summary.length > firstCalls)

  // 变更绑定门店 -> 缓存键不同，不得复用
  const mgrMoved = { ...mgrA, storeKeys: ['guanshe'] }
  assert.notEqual(buildBriefingCacheKey(mgrA, { mode: 't1', date: '2026-12-28' }), buildBriefingCacheKey(mgrMoved, { mode: 't1', date: '2026-12-28' }))
  const r4 = await svc.getDailyBriefing(mgrMoved, { mode: 't1' })
  assert.equal(r4.cached, false)

  // 容量上限 2：再插入一个用户，应淘汰最早项
  const mgrB = { ...mgrA, id: 'u-2', storeKeys: ['taikoo'] }
  await svc.getDailyBriefing(mgrB, { mode: 't1' })
  assert.equal(cache.size, 2)
  assert.equal(cache.has(buildBriefingCacheKey(mgrA, { mode: 't1', date: '2026-12-28' })), false)

  // TTL 过期自动重算（t1 = 10 min）
  clock += BRIEFING_TTL_MS.t1 + 1000
  const r5 = await svc.getDailyBriefing(mgrB, { mode: 't1' })
  assert.equal(r5.cached, false)
})

test('ai-briefing：单版块故障隔离降级、参数 400/权限 403/未启用 503 校验', async () => {
  const { deps, calls } = makeRichDeps({
    listStockAlerts: async () => {
      throw new Error('台账异常')
    },
    buildOnlineCatalogDrilldown: async () => {
      throw new Error('小程序归档超时')
    },
  })
  const devUser = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }
  const forbiddenUser = { id: 'u-pub', username: 'pub', role: 'public', status: 'active' }
  let activeUser = devUser
  let enabled = true

  const router = createAiAssistantRouter({
    getConfig: () => ({
      apiKey: FAKE_KEY,
      configured: true,
      enabled,
      allowBoundManager: false,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      visionModel: 'deepseek-flash',
      dailyLimit: 30,
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      maxTokens: 4096,
    }),
    briefingService: createAiBriefingService(deps),
    getShanghaiNow: mockShanghaiNow,
    nowMs: () => BASE_NOW_MS,
  })

  await withServer(router, () => activeUser, async (baseUrl) => {
    const partialRes = await fetch(`${baseUrl}/api/v2/ai/briefing?mode=t1`)
    assert.equal(partialRes.status, 200)
    const partialBody = await partialRes.json()
    assert.equal(partialBody.sections.sales.available, true)
    assert.equal(partialBody.sections.inventoryCash.available, true)
    assert.equal(partialBody.sections.approvals.available, true)
    assert.equal(partialBody.sections.stockAlerts.available, false)
    assert.equal(partialBody.sections.miniprogram.available, false)

    // 局部降级不得写入缓存，二次请求必须重新触发查询
    const callsAfterFirst = calls.summary.length
    const partialRes2 = await fetch(`${baseUrl}/api/v2/ai/briefing?mode=t1`)
    assert.equal(partialRes2.status, 200)
    const partialBody2 = await partialRes2.json()
    assert.equal(partialBody2.cached, false)
    assert.ok(calls.summary.length > callsAfterFirst)

    assert.equal((await fetch(`${baseUrl}/api/v2/ai/briefing?date=2026-02-30`)).status, 400)
    assert.equal((await fetch(`${baseUrl}/api/v2/ai/briefing?date=2026-12-30`)).status, 400)
    assert.equal((await fetch(`${baseUrl}/api/v2/ai/briefing?mode=invalid`)).status, 400)

    activeUser = forbiddenUser
    assert.equal((await fetch(`${baseUrl}/api/v2/ai/briefing`)).status, 403)

    activeUser = devUser
    enabled = false
    assert.equal((await fetch(`${baseUrl}/api/v2/ai/briefing`)).status, 503)
  })
})

test('ai-briefing：源码严禁调用或导入 buildOnlineCatalogOverview（强制北京时间 Drilldown）', () => {
  const srcPath = path.resolve('server/ai-briefing.js')
  const source = fs.readFileSync(srcPath, 'utf8')
  assert.equal(source.includes('buildOnlineCatalogOverview'), false)
  assert.equal(source.includes('buildOnlineCatalogDrilldown'), true)
})
