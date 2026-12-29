// 柚白可控写入（每日盘点 + 每日现金盘点）安全、权限、幂等与校验全量测试
// 使用内存事务仿真 DB（无需连接生产/本地 PostgreSQL），可完全重现并发与时钟场景。
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import crypto from 'node:crypto'
import { createAiActionStore, createDefaultActionExecutors, ACTION_TYPES } from '../server/ai-actions.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'
import { MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'

const FAKE_KEY = 'sk-test-ai-actions-never-log-0001'

function dateKey(value) {
  if (!value) return ''
  return new Date(value).toISOString().slice(0, 10)
}

function clone(obj) {
  return obj === undefined ? undefined : structuredClone(obj)
}

function matchWhere(row, where = {}) {
  for (const [k, v] of Object.entries(where)) {
    if (k === 'storeKey_date') {
      if (row.storeKey !== v.storeKey || dateKey(row.date) !== dateKey(v.date)) return false
      continue
    }
    if (k === 'sheetId_itemId') {
      if (row.sheetId !== v.sheetId || row.itemId !== v.itemId) return false
      continue
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('gt' in v && !(new Date(row[k]).getTime() > new Date(v.gt).getTime())) return false
      if ('gte' in v && !(new Date(row[k]).getTime() >= new Date(v.gte).getTime())) return false
      if ('lt' in v && !(new Date(row[k]).getTime() < new Date(v.lt).getTime())) return false
      if ('lte' in v && !(new Date(row[k]).getTime() <= new Date(v.lte).getTime())) return false
      if ('not' in v) {
        if (v.not === null && (row[k] === null || row[k] === undefined)) return false
        if (v.not !== null && row[k] === v.not) return false
      }
      continue
    }
    if (row[k] instanceof Date || v instanceof Date) {
      if (new Date(row[k]).getTime() !== new Date(v).getTime()) return false
      continue
    }
    if (row[k] !== v) return false
  }
  return true
}

function createInMemoryDb({ nowMs = () => Date.now() } = {}) {
  const state = {
    stores: [
      { key: 'guanshe', name: '北京官舍店', active: true },
      { key: 'tongying', name: '北京通盈中心店', active: true },
    ],
    storeConfigs: new Map([
      ['guanshe', { id: 'disc-guanshe', storeKey: 'guanshe', earliestTime: '20:45' }],
      ['tongying', { id: 'disc-tongying', storeKey: 'tongying', earliestTime: '21:45' }],
    ]),
    allItems: [
      {
        id: 'item-candy-1',
        categoryId: 'cat-candy',
        category: { id: 'cat-candy', code: 'candy_box', name: '糖果-整盒', sortOrder: 10, showSum: true, hintText: '', isActive: true },
        name: 'No.1树莓',
        unit: '箱',
        inputType: 'integer',
        lowThreshold: 0,
        targetStock: 1,
        isActive: true,
        sortOrder: 10,
      },
      {
        id: 'item-gift-12',
        categoryId: 'cat-gift',
        category: { id: 'cat-gift', code: 'gift_box', name: '礼盒-成品', sortOrder: 20, showSum: false, hintText: '', isActive: true },
        name: '12颗装',
        unit: '个',
        inputType: 'integer',
        lowThreshold: 0,
        targetStock: 1,
        isActive: true,
        sortOrder: 10,
      },
      {
        id: 'item-mat-12',
        categoryId: 'cat-mat',
        category: { id: 'cat-mat', code: 'material', name: '物料', sortOrder: 30, showSum: false, hintText: '', isActive: true },
        name: '12颗装',
        unit: '',
        inputType: 'level',
        lowThreshold: 1,
        targetStock: null,
        isActive: true,
        sortOrder: 10,
      },
      {
        id: 'item-mat-bag',
        categoryId: 'cat-mat',
        category: { id: 'cat-mat', code: 'material', name: '物料', sortOrder: 30, showSum: false, hintText: '', isActive: true },
        name: '手提袋',
        unit: '',
        inputType: 'level',
        lowThreshold: 1,
        targetStock: null,
        isActive: true,
        sortOrder: 20,
      },
      {
        id: 'item-nama-yuzu',
        categoryId: 'cat-nama',
        category: { id: 'cat-nama', code: 'nama', name: '生巧', sortOrder: 70, showSum: true, hintText: '', isActive: true },
        name: '柚子生巧',
        unit: '盒',
        inputType: 'integer',
        lowThreshold: 0,
        targetStock: 1,
        isActive: true,
        sortOrder: 10,
      },
      {
        id: 'item-nama-sample-yuzu',
        categoryId: 'cat-nama-sample',
        category: { id: 'cat-nama-sample', code: 'nama_sample', name: '生巧试吃', sortOrder: 80, showSum: true, hintText: '', isActive: true },
        name: '柚子生巧',
        unit: '盒',
        inputType: 'integer',
        lowThreshold: 0,
        targetStock: 1,
        isActive: true,
        sortOrder: 10,
      },
      {
        id: 'item-disabled-shop12',
        categoryId: 'cat-shop12',
        category: { id: 'cat-shop12', code: 'shop_12', name: '12样商店', sortOrder: 50, showSum: false, hintText: '', isActive: true },
        name: '墨镜夹',
        unit: '个',
        inputType: 'integer',
        lowThreshold: 0,
        targetStock: 1,
        isActive: true,
        sortOrder: 10,
      },
    ],
    // 通盈店未启用 item-disabled-shop12（墨镜夹）
    enabledByStore: {
      guanshe: ['item-candy-1', 'item-gift-12', 'item-mat-12', 'item-mat-bag', 'item-nama-yuzu', 'item-nama-sample-yuzu', 'item-disabled-shop12'],
      tongying: ['item-candy-1', 'item-gift-12', 'item-mat-12', 'item-mat-bag', 'item-nama-yuzu', 'item-nama-sample-yuzu'],
    },
    proposals: new Map(),
    sheets: new Map(),
    records: new Map(),
    sheetAudits: [],
    cashCounts: new Map(),
    cashAudits: [],
  }

  function makeClient(s) {
    const getRecordsForSheet = (sheetId) => [...s.records.values()].filter((r) => r.sheetId === sheetId).map(clone)
    return {
      store: {
        async findMany() {
          return s.stores.filter((st) => st.active).map((st) => ({ key: st.key, name: st.name }))
        },
      },
      dailyInventoryStoreConfig: {
        async findUnique({ where }) {
          return clone(s.storeConfigs.get(where.storeKey) || null)
        },
      },
      dailyInventoryItem: {
        async findMany() {
          return s.allItems.map(clone)
        },
      },
      dailyInventoryStoreItem: {
        async count({ where }) {
          return (s.enabledByStore[where.storeKey] || []).length
        },
        async findMany({ where }) {
          const allowedIds = new Set(s.enabledByStore[where.storeKey] || [])
          return s.allItems
            .filter((it) => allowedIds.has(it.id))
            .map((it) => ({
              storeKey: where.storeKey,
              itemId: it.id,
              enabled: true,
              sortOrderOverride: null,
              item: clone(it),
            }))
        },
      },
      dailyInventorySheet: {
        async findUnique({ where, include }) {
          const found = [...s.sheets.values()].find((sh) => matchWhere(sh, where))
          if (!found) return null
          const out = clone(found)
          if (include?.records) out.records = getRecordsForSheet(found.id)
          return out
        },
        async findFirst({ where, include }) {
          const matched = [...s.sheets.values()]
            .filter((sh) => matchWhere(sh, where))
            .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
          if (!matched[0]) return null
          const out = clone(matched[0])
          if (include?.records) out.records = getRecordsForSheet(matched[0].id)
          return out
        },
        async create({ data }) {
          const row = {
            id: data.id || `dis-${crypto.randomUUID()}`,
            storeKey: data.storeKey,
            date: new Date(data.date),
            status: data.status || 'draft',
            counterUserId: data.counterUserId || '',
            counterName: data.counterName || '',
            submittedAt: data.submittedAt ? new Date(data.submittedAt) : null,
            version: data.version ?? 1,
            createdAt: new Date(nowMs()),
            updatedAt: new Date(nowMs()),
          }
          s.sheets.set(row.id, row)
          return clone(row)
        },
        async update({ where, data }) {
          const row = s.sheets.get(where.id)
          if (!row) throw new Error('sheet not found')
          for (const [k, v] of Object.entries(data)) {
            if (k === 'version' && v && typeof v === 'object' && 'increment' in v) {
              row.version = (Number(row.version) || 0) + v.increment
            } else {
              row[k] = v
            }
          }
          row.updatedAt = new Date(nowMs())
          return clone(row)
        },
      },
      dailyInventoryRecord: {
        async findMany({ where }) {
          return getRecordsForSheet(where.sheetId)
        },
        async upsert({ where, update, create }) {
          const key = `${where.sheetId_itemId.sheetId}::${where.sheetId_itemId.itemId}`
          const existing = s.records.get(key)
          if (existing) {
            Object.assign(existing, update, { updatedAt: new Date(nowMs()) })
            return clone(existing)
          }
          const created = { ...create, updatedAt: new Date(nowMs()) }
          s.records.set(key, created)
          return clone(created)
        },
      },
      dailyInventoryAudit: {
        async create({ data }) {
          const au = { ...clone(data), createdAt: new Date(nowMs()) }
          s.sheetAudits.push(au)
          return clone(au)
        },
      },
      dailyCashCount: {
        async findUnique({ where }) {
          const found = [...s.cashCounts.values()].find((r) => matchWhere(r, where))
          return clone(found || null)
        },
        async findFirst({ where }) {
          const matched = [...s.cashCounts.values()]
            .filter((r) => matchWhere(r, where))
            .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
          return clone(matched[0] || null)
        },
        async create({ data }) {
          const row = {
            ...clone(data),
            id: data.id || `dcc-${crypto.randomUUID()}`,
            date: new Date(data.date),
            createdAt: new Date(nowMs()),
            updatedAt: new Date(nowMs()),
          }
          s.cashCounts.set(row.id, row)
          return clone(row)
        },
        async update({ where, data }) {
          const row = s.cashCounts.get(where.id)
          if (!row) throw new Error('cash count not found')
          for (const [k, v] of Object.entries(data)) {
            if (k === 'version' && v && typeof v === 'object' && 'increment' in v) {
              row.version = (Number(row.version) || 0) + v.increment
            } else {
              row[k] = v
            }
          }
          row.updatedAt = new Date(nowMs())
          return clone(row)
        },
      },
      dailyCashCountAudit: {
        async create({ data }) {
          const au = { ...clone(data), createdAt: new Date(nowMs()) }
          s.cashAudits.push(au)
          return clone(au)
        },
      },
      aiActionProposal: {
        async create({ data }) {
          if (data.idempotencyKey) {
            const dup = [...s.proposals.values()].find((p) => p.idempotencyKey === data.idempotencyKey)
            if (dup) throw new Error('unique constraint on idempotencyKey')
          }
          const row = {
            ...clone(data),
            businessDate: new Date(data.businessDate),
            expiresAt: new Date(data.expiresAt),
            errorCode: data.errorCode || '',
            errorMessage: data.errorMessage || '',
            confirmedAt: data.confirmedAt || null,
            cancelledAt: data.cancelledAt || null,
            resultJson: data.resultJson ?? null,
          }
          s.proposals.set(row.id, row)
          return clone(row)
        },
        async findUnique({ where }) {
          if (where.id) return clone(s.proposals.get(where.id) || null)
          if (where.idempotencyKey) {
            const hit = [...s.proposals.values()].find((p) => p.idempotencyKey === where.idempotencyKey)
            return clone(hit || null)
          }
          return null
        },
        async findMany({ where, orderBy, take }) {
          let rows = [...s.proposals.values()].filter((p) => matchWhere(p, where))
          if (orderBy?.createdAt === 'desc') {
            rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          }
          if (take) rows = rows.slice(0, take)
          return rows.map(clone)
        },
        async update({ where, data }) {
          const row = s.proposals.get(where.id)
          if (!row) throw new Error('proposal not found')
          Object.assign(row, clone(data))
          return clone(row)
        },
        async updateMany({ where, data }) {
          let count = 0
          for (const row of s.proposals.values()) {
            if (matchWhere(row, where)) {
              Object.assign(row, clone(data))
              count += 1
            }
          }
          return { count }
        },
      },
      async $transaction(fn) {
        // 原子快照回滚仿真：事务失败时恢复业务与提案表状态
        const backup = {
          sheets: clone(s.sheets),
          records: clone(s.records),
          sheetAudits: clone(s.sheetAudits),
          cashCounts: clone(s.cashCounts),
          cashAudits: clone(s.cashAudits),
          proposals: clone(s.proposals),
        }
        try {
          return await fn(makeClient(s))
        } catch (err) {
          s.sheets = backup.sheets
          s.records = backup.records
          s.sheetAudits = backup.sheetAudits
          s.cashCounts = backup.cashCounts
          s.cashAudits = backup.cashAudits
          s.proposals = backup.proposals
          throw err
        }
      },
    }
  }

  return { state, db: makeClient(state) }
}

function makeUser({ id, username, role = 'developer', storeKeys = [], modules = null, aiAssistant = undefined }) {
  const basePerms = normalizeAccountPermissions(null, role)
  if (modules) Object.assign(basePerms.modules, modules)
  if (aiAssistant !== undefined) basePerms.aiAssistant = aiAssistant
  return {
    id,
    username,
    displayName: username,
    role,
    status: 'active',
    storeKeys,
    bindingComplete: true,
    permissions: basePerms,
  }
}

async function withServer(router, usersByToken, fn) {
  const app = express()
  app.use(express.json())
  app.use('/api/v2', (req, res, next) => {
    const token = String(req.headers['x-test-user'] || '')
    const user = usersByToken[token]
    if (!user) return res.status(401).json({ error: '未登录' })
    req.user = user
    next()
  })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    await fn(baseUrl)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function createHarness({ initialNowMs = Date.parse('2026-12-28T14:00:00+08:00'), timeStr = '22:10' } = {}) {
  let currentNowMs = initialNowMs
  let currentTimeStr = timeStr
  const nowMs = () => currentNowMs
  const getShanghaiNow = () => ({ dateStr: '2026-12-28', timeStr: currentTimeStr })

  const { state, db } = createInMemoryDb({ nowMs })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs })
  const actionExecutors = createDefaultActionExecutors({
    db,
    getShanghaiNow,
    ensureTemplates: async () => {},
  })
  const toolRegistry = createAiToolRegistry({
    db,
    actionStore,
    getShanghaiNow,
    accessibleDailyInventoryStoresFor: async (user, client) => {
      const all = await client.store.findMany()
      if (['developer', 'admin', 'finance'].includes(user.role)) return all
      const bound = new Set(user.storeKeys || [])
      return all.filter((s) => bound.has(s.key))
    },
    listDailyInventoryOperatingStores: async (client) => client.store.findMany(),
    loadEnabledDailyInventoryStoreItems: async (storeKey, client) => {
      const links = await client.dailyInventoryStoreItem.findMany({ where: { storeKey, enabled: true } })
      return links.map((l) => ({ ...l.item, effectiveSortOrder: l.item.sortOrder }))
    },
  })

  return {
    state,
    db,
    actionStore,
    actionExecutors,
    toolRegistry,
    getShanghaiNow,
    nowMs,
    advanceMs(delta) {
      currentNowMs += delta
    },
    setTimeStr(t) {
      currentTimeStr = t
    },
  }
}

test('安全铁律：AI 聊天整轮调用提案工具绝不直接写业务表；跨分类重名/小数/三档错误/未启用品项均拦截反问', async () => {
  const h = createHarness()
  const devUser = makeUser({ id: 'u-dev', username: '开发者', role: 'developer' })

  // 1. 跨分类重名（12颗装 / 柚子生巧）绝不猜测
  const ambigRes = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
    storeName: '通盈',
    items: [
      { itemName: '12颗装', value: 5 },
      { itemName: '柚子生巧', value: 3 },
    ],
  }, devUser, { actionProposals: [] }))
  assert.equal(ambigRes.ok, false)
  assert.equal(ambigRes.needsClarification, true)
  assert.equal(ambigRes.proposalCreated, false)
  assert.equal(ambigRes.ambiguousItems.length, 2)
  assert.equal(ambigRes.ambiguousItems[0].candidates.length, 2)
  assert.equal(ambigRes.ambiguousItems[1].candidates.length, 2)
  assert.equal(h.state.proposals.size, 0)

  // 2. 小数、三档乱填数字、本店未启用品项拦截
  const badRes = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
    storeName: '通盈',
    items: [
      { itemName: 'No.1树莓', value: 1.5 },
      { itemName: '手提袋', value: 20 },
      { itemName: '墨镜夹', value: 2 },
    ],
  }, devUser, { actionProposals: [] }))
  assert.equal(badRes.ok, false)
  assert.equal(badRes.needsClarification, true)
  assert.equal(badRes.invalidItems.length, 2)
  assert.equal(badRes.unmatchedItems.length, 1)
  assert.match(badRes.unmatchedItems[0].reason, /未启用/)
  assert.equal(h.state.proposals.size, 0)

  // 3. 整轮 /api/v2/ai/chat 生成盘点+现金提案卡后，业务表必须零变化
  let callCount = 0
  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY, AI_ASSISTANT_ALLOW_MANAGER: 'true' },
    actionStore: h.actionStore,
    actionExecutors: h.actionExecutors,
    toolRegistry: h.toolRegistry,
    getShanghaiNow: h.getShanghaiNow,
    nowMs: h.nowMs,
    emitAudit: () => {},
    fetchImpl: async () => {
      callCount += 1
      if (callCount === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'tc-1',
                    function: {
                      name: 'propose_daily_inventory_count',
                      arguments: JSON.stringify({
                        storeName: '通盈',
                        items: [
                          { itemName: 'No.1树莓', value: 3 },
                          { itemName: '柚子生巧', categoryHint: '生巧', value: 2 },
                        ],
                      }),
                    },
                  },
                  {
                    id: 'tc-2',
                    function: {
                      name: 'propose_daily_cash_count',
                      arguments: JSON.stringify({
                        storeName: '通盈',
                        shift: 'opening',
                        breakdown: { '100': 5, '50': 2 },
                      }),
                    },
                  },
                ],
              },
            }],
          }),
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: { role: 'assistant', content: '已生成确认卡，尚未写入数据库，请核对后点击确认录入。' },
          }],
        }),
      }
    },
  })

  await withServer(router, { dev: devUser }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/v2/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '帮我记一下通盈盘点和早班现金' }] }),
    })
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.actionProposals.length, 2)
    // 业务表严格零写入
    assert.equal(h.state.sheets.size, 0)
    assert.equal(h.state.records.size, 0)
    assert.equal(h.state.cashCounts.size, 0)
    assert.equal(h.state.sheetAudits.length, 0)
    assert.equal(h.state.cashAudits.length, 0)
    // 部分报数默认 draft
    const invProp = data.actionProposals.find((p) => p.actionType === ACTION_TYPES.DAILY_INVENTORY_COUNT)
    assert.equal(invProp.preview.defaultMode, 'draft')
    assert.equal(invProp.preview.allowModeSwitch, true)
    // 部分面额自动补 0 并标记 mentioned=false
    const cashProp = data.actionProposals.find((p) => p.actionType === ACTION_TYPES.DAILY_CASH_COUNT)
    assert.equal(cashProp.preview.newCents, 60000)
    assert.equal(cashProp.preview.denominations.find((d) => d.denom === 100).mentioned, true)
    assert.equal(cashProp.preview.denominations.find((d) => d.denom === 20).mentioned, false)
    assert.equal(cashProp.preview.denominations.find((d) => d.denom === 20).count, 0)
  })
})

test('权限越界拦截：跨店店长、无模块权限、跨账号代确认与他人已提交单锁定', async () => {
  const h = createHarness()
  const mgrA = makeUser({ id: 'u-mgr-a', username: '官舍店长', role: 'manager', storeKeys: ['guanshe'], aiAssistant: true })
  const mgrB = makeUser({ id: 'u-mgr-b', username: '通盈店长', role: 'manager', storeKeys: ['tongying'], aiAssistant: true })
  const noMod = makeUser({
    id: 'u-nomod',
    username: '无盘点权限',
    role: 'admin',
    modules: { [MODULE_KEYS.INVENTORY_DAILY_COUNT]: false },
  })
  const staff1 = makeUser({ id: 'u-s1', username: '员工A', role: 'staff', storeKeys: ['guanshe'], aiAssistant: true })
  const staff2 = makeUser({ id: 'u-s2', username: '员工B', role: 'staff', storeKeys: ['guanshe'], aiAssistant: true })

  // 官舍店长尝试提案通盈 -> 403
  const crossStore = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
    storeName: '通盈',
    items: [{ itemName: 'No.1树莓', value: 1 }],
  }, mgrA, { actionProposals: [] }))
  assert.equal(crossStore.ok, false)
  assert.equal(crossStore.status, 403)

  // 无盘点模块权限 -> 403
  const modDenied = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
    storeName: '官舍',
    shift: 'opening',
    breakdown: { '100': 1 },
  }, noMod, { actionProposals: [] }))
  assert.equal(modDenied.ok, false)
  assert.equal(modDenied.status, 403)

  // 员工A 生成官舍提案，员工B 与 通盈店长尝试 confirm/cancel -> 404 不泄露存在性
  const propRes = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
    storeName: '官舍',
    items: [{ itemName: 'No.1树莓', value: 4 }],
  }, staff1, { actionProposals: [] }))
  assert.equal(propRes.ok, true)

  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY, AI_ASSISTANT_ALLOW_MANAGER: 'true' },
    actionStore: h.actionStore,
    actionExecutors: h.actionExecutors,
    toolRegistry: h.toolRegistry,
    getShanghaiNow: h.getShanghaiNow,
    nowMs: h.nowMs,
    emitAudit: () => {},
  })

  await withServer(router, { mgrA, mgrB, staff1, staff2 }, async (baseUrl) => {
    const r1 = await fetch(`${baseUrl}/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'mgrB' },
      body: JSON.stringify({}),
    })
    assert.equal(r1.status, 404)

    const r2 = await fetch(`${baseUrl}/api/v2/ai/actions/${propRes.actionId}/cancel`, {
      method: 'POST',
      headers: { 'x-test-user': 'staff2' },
    })
    assert.equal(r2.status, 404)
    assert.equal(h.state.sheets.size, 0)

    // 员工A 正式提交后，员工B 尝试再修改当日已提交单 -> 403
    const okConfirm = await fetch(`${baseUrl}/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'staff1' },
      body: JSON.stringify({ commitMode: 'submit' }),
    })
    assert.equal(okConfirm.status, 200)
    const editBlocked = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
      storeName: '官舍',
      items: [{ itemName: 'No.1树莓', value: 9 }],
    }, staff2, { actionProposals: [] }))
    assert.equal(editBlocked.ok, false)
    assert.equal(editBlocked.status, 403)
  })
})

test('并发幂等锁 + 白名单防篡改 + [柚白] 审计留痕 + 提前提交可补全复位', async () => {
  const h = createHarness({ timeStr: '18:00' }) // 早于通盈 21:45
  const dev = makeUser({ id: 'u-dev', username: '开发者', role: 'developer' })
  const propRes = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
    storeName: '通盈',
    items: [{ itemName: 'No.1树莓', value: 3 }],
  }, dev, { actionProposals: [] }))
  assert.equal(propRes.ok, true)
  assert.equal(propRes.defaultMode, 'draft')
  assert.equal(propRes.requiresEarlyConfirm, true)

  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY },
    actionStore: h.actionStore,
    actionExecutors: h.actionExecutors,
    toolRegistry: h.toolRegistry,
    getShanghaiNow: h.getShanghaiNow,
    nowMs: h.nowMs,
    emitAudit: () => {},
  })

  await withServer(router, { dev }, async (baseUrl) => {
    // 1. 切换 submit 但未勾 earlyConfirmed -> 409 且复位 PENDING
    const earlyFail = await fetch(`${baseUrl}/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({ commitMode: 'submit' }),
    })
    assert.equal(earlyFail.status, 409)
    const earlyJson = await earlyFail.json()
    assert.equal(earlyJson.code, 'EARLY_CONFIRM_REQUIRED')
    assert.equal(earlyJson.proposal.status, 'PENDING')

    // 2. 5 并发 confirm + 恶意塞入篡改后的 records / storeKey
    const responses = await Promise.all(Array.from({ length: 5 }, () =>
      fetch(`${baseUrl}/api/v2/ai/actions/${propRes.actionId}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
        body: JSON.stringify({
          commitMode: 'submit',
          earlyConfirmed: true,
          storeKey: 'guanshe',
          records: [{ itemId: 'item-candy-1', intValue: 999 }],
        }),
      }).then(async (r) => ({ status: r.status, body: await r.json() })),
    ))

    const succeeded = responses.filter((r) => r.status === 200)
    const rejected = responses.filter((r) => r.status === 409)
    assert.equal(succeeded.length, 1)
    assert.equal(rejected.length, 4)

    // 落库断言：严格 1 张单、1 条审计、门店仍为通盈、数量仍为 3（未被篡改为 999）
    assert.equal(h.state.sheets.size, 1)
    const sheet = [...h.state.sheets.values()][0]
    assert.equal(sheet.storeKey, 'tongying')
    assert.equal(sheet.version, 1)
    const rec = [...h.state.records.values()][0]
    assert.equal(rec.intValue, 3)
    assert.equal(h.state.sheetAudits.length, 1)
    assert.ok(h.state.sheetAudits[0].reason.startsWith('[柚白] '))
  })
})

test('baseVersion 乐观锁冲突 + 过期自动失效 + 取消不落库', async () => {
  const h = createHarness()
  const dev = makeUser({ id: 'u-dev', username: '开发者', role: 'developer' })
  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY },
    actionStore: h.actionStore,
    actionExecutors: h.actionExecutors,
    toolRegistry: h.toolRegistry,
    getShanghaiNow: h.getShanghaiNow,
    nowMs: h.nowMs,
    emitAudit: () => {},
  })

  await withServer(router, { dev }, async (baseUrl) => {
    // 1. baseVersion 冲突
    const p1 = JSON.parse(await h.toolRegistry.execute('propose_daily_inventory_count', {
      storeName: '通盈',
      items: [{ itemName: 'No.1树莓', value: 2 }],
    }, dev, { actionProposals: [] }))
    // 模拟他人在盘点页提前提交（version 变为 1）
    await h.db.dailyInventorySheet.create({
      data: {
        id: 'dis-other',
        storeKey: 'tongying',
        date: new Date('2026-12-28T00:00:00.000Z'),
        status: 'submitted',
        counterUserId: 'u-other',
        counterName: '他人',
        submittedAt: new Date(h.nowMs()),
        version: 1,
      },
    })
    const conflictRes = await fetch(`${baseUrl}/api/v2/ai/actions/${p1.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({ commitMode: 'submit' }),
    })
    assert.equal(conflictRes.status, 409)
    const conflictJson = await conflictRes.json()
    assert.equal(conflictJson.code, 'CONFLICT_STALE_DATA')
    assert.equal(conflictJson.proposal.status, 'CONFLICTED')

    // 2. 过期失效
    const p2 = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
      storeName: '官舍',
      shift: 'opening',
      breakdown: { '100': 2 },
    }, dev, { actionProposals: [] }))
    h.advanceMs(16 * 60 * 1000)
    const listRes = await fetch(`${baseUrl}/api/v2/ai/actions?status=PENDING`, {
      headers: { 'x-test-user': 'dev' },
    })
    assert.equal(listRes.status, 200)
    const listJson = await listRes.json()
    assert.equal(listJson.proposals.some((p) => p.id === p2.actionId), false)

    const expRes = await fetch(`${baseUrl}/api/v2/ai/actions/${p2.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({}),
    })
    assert.equal(expRes.status, 410)
    assert.equal(h.state.cashCounts.size, 0)

    // 3. 取消不落库
    const p3 = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
      storeName: '官舍',
      shift: 'opening',
      breakdown: { '100': 3 },
    }, dev, { actionProposals: [] }))
    const cancelRes = await fetch(`${baseUrl}/api/v2/ai/actions/${p3.actionId}/cancel`, {
      method: 'POST',
      headers: { 'x-test-user': 'dev' },
    })
    assert.equal(cancelRes.status, 200)
    const afterCancelConfirm = await fetch(`${baseUrl}/api/v2/ai/actions/${p3.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({}),
    })
    assert.equal(afterCancelConfirm.status, 409)
    assert.equal((await afterCancelConfirm.json()).code, 'PROPOSAL_CANCELLED')
    assert.equal(h.state.cashCounts.size, 0)
  })
})

test('现金点钞：仅报总额强制 NEEDS_BREAKDOWN、非零差额缺原因复位 PENDING 并可补全落库', async () => {
  const h = createHarness()
  const dev = makeUser({ id: 'u-dev', username: '开发者', role: 'developer' })

  // 1. 完全没报面额 -> NEEDS_BREAKDOWN
  const missingBd = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
    storeName: '通盈',
    shift: 'opening',
    breakdown: {},
    reportedTotalYuan: 800,
  }, dev, { actionProposals: [] }))
  assert.equal(missingBd.ok, false)
  assert.equal(missingBd.code, 'NEEDS_BREAKDOWN')
  assert.equal(missingBd.needsClarification, true)
  assert.equal(h.state.proposals.size, 0)

  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY },
    actionStore: h.actionStore,
    actionExecutors: h.actionExecutors,
    toolRegistry: h.toolRegistry,
    getShanghaiNow: h.getShanghaiNow,
    nowMs: h.nowMs,
    emitAudit: () => {},
  })

  await withServer(router, { dev }, async (baseUrl) => {
    // 2. 早班开档 100×5 = ¥500
    const openProp = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
      storeName: '通盈',
      shift: 'opening',
      breakdown: { '100': 5 },
      reportedTotalYuan: 520, // 故意不一致以验证警告
    }, dev, { actionProposals: [] }))
    assert.equal(openProp.ok, true)
    assert.equal(openProp.totalYuan, '¥500')
    const openCard = h.state.proposals.get(openProp.actionId)
    assert.ok(openCard.previewJson.warnings.some((w) => w.includes('不一致')))

    const confirmOpen = await fetch(`${baseUrl}/api/v2/ai/actions/${openProp.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({}),
    })
    assert.equal(confirmOpen.status, 200)

    // 3. 晚班闭店 100×6 + 20×1 = ¥620，差额 +¥120，缺原因 -> 复位 PENDING -> 补全后落库
    const closeProp = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
      storeName: '通盈',
      shift: 'closing',
      breakdown: { '100': 6, '20': 1 },
    }, dev, { actionProposals: [] }))
    assert.equal(closeProp.ok, true)
    assert.equal(closeProp.requiresDiffReason, true)

    const diffFail = await fetch(`${baseUrl}/api/v2/ai/actions/${closeProp.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({}),
    })
    assert.equal(diffFail.status, 400)
    const diffFailJson = await diffFail.json()
    assert.equal(diffFailJson.code, 'DIFF_REASON_REQUIRED')
    assert.equal(diffFailJson.proposal.status, 'PENDING')

    const diffOk = await fetch(`${baseUrl}/api/v2/ai/actions/${closeProp.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({ diffReason: '当日现金收款' }),
    })
    assert.equal(diffOk.status, 200)
    const cashRow = [...h.state.cashCounts.values()][0]
    assert.equal(cashRow.openingCents, 50000)
    assert.equal(cashRow.closingCents, 62000)
    assert.equal(cashRow.diffCents, 12000)
    assert.equal(cashRow.diffReason, '当日现金收款')
    assert.equal(h.state.cashAudits.length, 2)
    assert.ok(h.state.cashAudits[0].reason.startsWith('[柚白] '))
    assert.ok(h.state.cashAudits[1].reason.startsWith('[柚白] '))
  })
})

test('现金管理员修正 revise：缺 targetShift 强制 NEEDS_TARGET_SHIFT 反问，指定早/晚班严格单边修正且绑定会话/消息ID', async () => {
  const h = createHarness({ timeStr: '10:30' })
  const dev = { id: 'dev-1', username: 'owner', role: 'developer', status: 'active' }
  const todayObj = new Date('2026-12-28T00:00:00.000Z')
  h.state.cashCounts.set('dcc-seed', {
    id: 'dcc-seed',
    storeKey: 'tongying',
    date: todayObj,
    openingCents: 50000,
    openingBreakdownJson: { '100': 5, '50': 0, '20': 0, '10': 0, '5': 0, '1': 0 },
    openingUserId: 's1',
    openingUserName: '早班小张',
    openingSubmittedAt: new Date(),
    closingCents: 60000,
    closingBreakdownJson: { '100': 6, '50': 0, '20': 0, '10': 0, '5': 0, '1': 0 },
    closingUserId: 's2',
    closingUserName: '晚班小李',
    closingSubmittedAt: new Date(),
    diffCents: 10000,
    diffReason: '当日现金收款',
    version: 2,
  })

  // 1. revise 缺失 targetShift 必须强制反问，严禁默认早班且不落提案
  const missingTarget = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
    storeName: '通盈',
    shift: 'revise',
    breakdown: { '100': 7 },
  }, dev, { actionProposals: [], conversationId: 'conv_1', messageId: 'msg_1' }))
  assert.equal(missingTarget.ok, false)
  assert.equal(missingTarget.code, 'NEEDS_TARGET_SHIFT')
  assert.equal(missingTarget.needsClarification, true)
  assert.equal(missingTarget.proposalCreated, false)
  assert.equal(h.state.proposals.size, 0)

  // 2. revise + targetShift: 'closing' 仅改晚班、早班保持 ¥500 不变、关联 conversationId/messageId
  const ctxClosing = { actionProposals: [], conversationId: 'conv_revise', messageId: 'msg_revise_close' }
  const closeRevise = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
    storeName: '通盈',
    shift: 'revise',
    targetShift: 'closing',
    breakdown: { '100': 7, '50': 0, '20': 0, '10': 0, '5': 0, '1': 0 },
    reason: '晚班复点修正',
  }, dev, ctxClosing))
  assert.equal(closeRevise.ok, true)
  assert.equal(closeRevise.targetShift, 'closing')
  assert.equal(ctxClosing.actionProposals[0].conversationId, 'conv_revise')
  assert.equal(ctxClosing.actionProposals[0].messageId, 'msg_revise_close')
  assert.equal(ctxClosing.actionProposals[0].preview.shiftLabel, '管理员修正（晚班）')
  assert.equal(ctxClosing.actionProposals[0].preview.oldTotalText, '¥600')
  assert.equal(ctxClosing.actionProposals[0].preview.expectedDiffText, '+¥200')

  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY, AI_ASSISTANT_ALLOW_MANAGER: 'true' },
    actionStore: h.actionStore,
    actionExecutors: h.actionExecutors,
    toolRegistry: h.toolRegistry,
    getShanghaiNow: h.getShanghaiNow,
    nowMs: h.nowMs,
    emitAudit: () => {},
  })
  await withServer(router, { dev }, async (baseUrl) => {
    const confirmClose = await fetch(`${baseUrl}/api/v2/ai/actions/${closeRevise.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({ reviseReason: '复点晚班现金纠正' }),
    })
    assert.equal(confirmClose.status, 200)
    const confirmCloseJson = await confirmClose.json()
    assert.equal(confirmCloseJson.result.targetShift, 'closing')

    const afterClose = h.state.cashCounts.get('dcc-seed')
    assert.equal(afterClose.openingCents, 50000) // 早班未被覆盖
    assert.equal(afterClose.closingCents, 70000) // 晚班更新为 ¥700
    assert.equal(afterClose.diffCents, 20000)

    // 3. revise + targetShift: 'opening' 仅改早班、晚班保持 ¥700 不变
    const openRevise = JSON.parse(await h.toolRegistry.execute('propose_daily_cash_count', {
      storeName: '通盈',
      shift: 'revise',
      targetShift: 'opening',
      breakdown: { '100': 5, '50': 1 },
      reason: '早班补录50元',
    }, dev, { actionProposals: [], conversationId: 'conv_revise', messageId: 'msg_revise_open' }))
    assert.equal(openRevise.ok, true)
    assert.equal(openRevise.targetShift, 'opening')

    const confirmOpen = await fetch(`${baseUrl}/api/v2/ai/actions/${openRevise.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'dev' },
      body: JSON.stringify({ reviseReason: '早班漏数50元修正' }),
    })
    assert.equal(confirmOpen.status, 200)
    const afterOpen = h.state.cashCounts.get('dcc-seed')
    assert.equal(afterOpen.openingCents, 55000)
    assert.equal(afterOpen.closingCents, 70000) // 晚班未被覆盖
    assert.equal(afterOpen.diffCents, 15000)
  })
})
