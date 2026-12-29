// 柚白 Sprint 3 · 批次 1 全量单测：
// 1. store_waste 权限门（提案端与执行端双端：模块权限、仅店长/超管、绑定门店、停用门店）。
// 2. 严禁自动建品、零库存拦截、重名/模糊匹配反问、空原因拦截与 [柚白] 审计前缀截断 <= 100。
// 3. 严格乐观锁：余额变化（即便仍 >= 报损数）或 updatedAt 变化必须返回 409 CONFLICT_STALE_DATA 并置 CONFLICTED。
// 4. 事务原子扣账、WasteRecord + StockLedger 落库、双击幂等防重入、事务后异步 maybeAlertLowStock 容错。
// 5. server/v2.js:L1527 既有 Bug（tx.stockLedger.create 缺 data 包装）修复回归测试。
// 6. AiActionProposalCard.jsx / AiAssistantDrawer.jsx / aiMedia.js 关键防呆护栏静态检查。
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACTION_TYPES,
  YOUBAI_AUDIT_PREFIX,
  createAiActionStore,
  createDefaultActionExecutors,
  formatStoreWasteAuditReason,
} from '../server/ai-actions.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'
import { commitStockWasteItemsInTx } from '../server/v2.js'
import { MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'
import { resolveVoiceTranscribeOutcome, runVoiceTranscribeFlow } from '../src/utils/aiMedia.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const FAKE_KEY = 'sk-test-store-waste-never-log-0001'

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function makeUser({
  id = 'u-manager-1',
  username = 'mgr_guanshe',
  role = 'manager',
  storeKeys = ['guanshe'],
  modules = [MODULE_KEYS.INVENTORY_TRANSFER],
  aiAssistant = true,
  status = 'active',
} = {}) {
  const modulesMap = Array.isArray(modules)
    ? Object.fromEntries(modules.map((key) => [key, true]))
    : modules
  return {
    id,
    username,
    displayName: username,
    role,
    status,
    storeKeys,
    bindingComplete: true,
    permissions: normalizeAccountPermissions(
      { modules: modulesMap, aiAssistant },
      role,
      false,
    ),
  }
}

function createWasteInMemoryDb({ nowMs = () => Date.now() } = {}) {
  const t0 = new Date('2026-12-29T02:00:00.000Z')
  const state = {
    stores: new Map([
      ['guanshe', { key: 'guanshe', name: '北京官舍店', active: true }],
      ['tongying', { key: 'tongying', name: '北京通盈中心店', active: true }],
      ['chaowai', { key: 'chaowai', name: '朝外店', active: false }],
    ]),
    items: new Map([
      ['it-candy-1', { id: 'it-candy-1', name: 'No.1树莓礼盒', category: 'product' }],
      ['it-candy-2', { id: 'it-candy-2', name: '树莓单颗装', category: 'product' }],
      ['it-bag-1', { id: 'it-bag-1', name: '纸质手提袋', category: 'material' }],
      ['it-zero-1', { id: 'it-zero-1', name: '限量空库存品', category: 'product' }],
    ]),
    balances: new Map([
      ['guanshe::it-candy-1', { id: 'sb-1', storeKey: 'guanshe', itemId: 'it-candy-1', quantity: 10, minQty: 8, updatedAt: new Date(t0) }],
      ['guanshe::it-candy-2', { id: 'sb-2', storeKey: 'guanshe', itemId: 'it-candy-2', quantity: 6, minQty: 0, updatedAt: new Date(t0) }],
      ['guanshe::it-bag-1', { id: 'sb-3', storeKey: 'guanshe', itemId: 'it-bag-1', quantity: 20, minQty: 5, updatedAt: new Date(t0) }],
      ['guanshe::it-zero-1', { id: 'sb-4', storeKey: 'guanshe', itemId: 'it-zero-1', quantity: 0, minQty: 1, updatedAt: new Date(t0) }],
      ['tongying::it-candy-1', { id: 'sb-5', storeKey: 'tongying', itemId: 'it-candy-1', quantity: 15, minQty: 2, updatedAt: new Date(t0) }],
      ['chaowai::it-candy-1', { id: 'sb-6', storeKey: 'chaowai', itemId: 'it-candy-1', quantity: 5, minQty: 1, updatedAt: new Date(t0) }],
    ]),
    proposals: new Map(),
    wasteRecords: [],
    stockLedgers: [],
    itemUpsertCalls: 0,
    itemCreateCalls: 0,
  }

  function balKey(storeKey, itemId) {
    return `${storeKey}::${itemId}`
  }

  function matchProposalWhere(row, where = {}) {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR' && Array.isArray(v)) {
        if (!v.some((sub) => matchProposalWhere(row, sub))) return false
        continue
      }
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v && !v.in.includes(row[k])) return false
        if ('gt' in v && !(new Date(row[k]).getTime() > new Date(v.gt).getTime())) return false
        if ('lte' in v && !(new Date(row[k]).getTime() <= new Date(v.lte).getTime())) return false
        continue
      }
      if (row[k] !== v) return false
    }
    return true
  }

  function makeTxApi(targetState) {
    return {
      async $queryRawUnsafe() {
        return []
      },
      store: {
        async findUnique({ where }) {
          return clone(targetState.stores.get(where.key) || null)
        },
        async findMany({ where } = {}) {
          const rows = [...targetState.stores.values()]
          if (where?.active === true) return rows.filter((r) => r.active === true).map(clone)
          return rows.map(clone)
        },
      },
      inventoryItem: {
        async findUnique({ where }) {
          if (where.id) return clone(targetState.items.get(where.id) || null)
          if (where.name) {
            return clone([...targetState.items.values()].find((it) => it.name === where.name) || null)
          }
          return null
        },
        async upsert({ where, create }) {
          targetState.itemUpsertCalls += 1
          const existing = [...targetState.items.values()].find((it) => it.name === where.name)
          if (existing) return clone(existing)
          const row = clone(create)
          targetState.items.set(row.id, row)
          return clone(row)
        },
        async create({ data }) {
          targetState.itemCreateCalls += 1
          const row = clone(data)
          targetState.items.set(row.id, row)
          return clone(row)
        },
      },
      stockBalance: {
        async findUnique({ where }) {
          const comp = where?.storeKey_itemId
          if (!comp) return null
          const row = targetState.balances.get(balKey(comp.storeKey, comp.itemId))
          return row ? clone(row) : null
        },
        async findMany({ where, include } = {}) {
          let rows = [...targetState.balances.values()]
          if (where?.storeKey) rows = rows.filter((r) => r.storeKey === where.storeKey)
          return rows.map((r) => {
            const out = clone(r)
            if (include?.item) out.item = clone(targetState.items.get(r.itemId) || null)
            return out
          })
        },
        async update({ where, data }) {
          const comp = where?.storeKey_itemId
          const key = balKey(comp.storeKey, comp.itemId)
          const cur = targetState.balances.get(key)
          if (!cur) throw new Error('StockBalance not found')
          const next = { ...cur, ...clone(data) }
          targetState.balances.set(key, next)
          return clone(next)
        },
        async updateMany({ where, data }) {
          const key = balKey(where.storeKey, where.itemId)
          const cur = targetState.balances.get(key)
          if (!cur) return { count: 0 }
          if (where.quantity !== undefined && cur.quantity !== where.quantity) return { count: 0 }
          if (where.updatedAt !== undefined) {
            if (new Date(cur.updatedAt).getTime() !== new Date(where.updatedAt).getTime()) return { count: 0 }
          }
          const next = { ...cur, ...clone(data) }
          targetState.balances.set(key, next)
          return { count: 1 }
        },
      },
      wasteRecord: {
        async create(args) {
          assert.ok(args && typeof args.data === 'object', 'wasteRecord.create 必须传 data 对象')
          const row = { ...clone(args.data), createdAt: new Date(nowMs()) }
          targetState.wasteRecords.push(row)
          return clone(row)
        },
      },
      stockLedger: {
        async create(args) {
          assert.ok(args && typeof args.data === 'object', 'stockLedger.create 必须传 data 对象（回归防 L1527 缺陷）')
          const row = { ...clone(args.data), createdAt: new Date(nowMs()) }
          targetState.stockLedgers.push(row)
          return clone(row)
        },
      },
      aiActionProposal: {
        async create({ data }) {
          const now = new Date(nowMs())
          const row = { ...clone(data), createdAt: now, updatedAt: now }
          targetState.proposals.set(row.id, row)
          return clone(row)
        },
        async findUnique({ where }) {
          const row = targetState.proposals.get(where.id)
          return row ? clone(row) : null
        },
        async findMany({ where } = {}) {
          return [...targetState.proposals.values()].filter((r) => matchProposalWhere(r, where)).map(clone)
        },
        async update({ where, data }) {
          const cur = targetState.proposals.get(where.id)
          if (!cur) throw new Error('proposal not found')
          const next = { ...cur, ...clone(data) }
          targetState.proposals.set(where.id, next)
          return clone(next)
        },
        async updateMany({ where, data }) {
          let count = 0
          for (const [id, row] of targetState.proposals.entries()) {
            if (matchProposalWhere(row, where)) {
              targetState.proposals.set(id, { ...row, ...clone(data) })
              count += 1
            }
          }
          return { count }
        },
      },
    }
  }

  const rootApi = makeTxApi(state)
  return {
    state,
    db: {
      ...rootApi,
      async $transaction(fn) {
        const snapshot = {
          stores: new Map(clone([...state.stores.entries()])),
          items: new Map(clone([...state.items.entries()])),
          balances: new Map(clone([...state.balances.entries()])),
          proposals: new Map(clone([...state.proposals.entries()])),
          wasteRecords: clone(state.wasteRecords),
          stockLedgers: clone(state.stockLedgers),
          itemUpsertCalls: state.itemUpsertCalls,
          itemCreateCalls: state.itemCreateCalls,
        }
        try {
          const tx = makeTxApi(snapshot)
          const res = await fn(tx)
          state.stores = snapshot.stores
          state.items = snapshot.items
          state.balances = snapshot.balances
          state.proposals = snapshot.proposals
          state.wasteRecords = snapshot.wasteRecords
          state.stockLedgers = snapshot.stockLedgers
          state.itemUpsertCalls = snapshot.itemUpsertCalls
          state.itemCreateCalls = snapshot.itemCreateCalls
          return res
        } catch (err) {
          throw err
        }
      },
    },
  }
}

async function startHarness({ db, alertLowStock, nowMs = () => new Date('2026-12-29T06:00:00.000Z').getTime() }) {
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs })
  const executors = createDefaultActionExecutors({ db, nowMs })
  const tools = createAiToolRegistry({ db, actionStore })
  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY, AI_ASSISTANT_ALLOW_MANAGER: 'true' },
    actionStore,
    actionExecutors: executors,
    toolRegistry: tools,
    alertLowStock,
    nowMs,
  })
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const raw = req.headers['x-test-user']
    req.user = raw ? JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8')) : null
    next()
  })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const request = async (method, urlPath, { user, body } = {}) => {
    const headers = { 'content-type': 'application/json' }
    if (user) headers['x-test-user'] = Buffer.from(JSON.stringify(user)).toString('base64')
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await res.json().catch(() => null)
    return { status: res.status, body: json }
  }
  return {
    tools,
    actionStore,
    request,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('formatStoreWasteAuditReason 自动补全 [柚白] 前缀并截断至 100 字', () => {
  assert.equal(formatStoreWasteAuditReason(''), '')
  assert.equal(formatStoreWasteAuditReason('   '), '')
  assert.equal(formatStoreWasteAuditReason('[柚白]   '), '')
  assert.equal(formatStoreWasteAuditReason('外包装破损'), `${YOUBAI_AUDIT_PREFIX}外包装破损`)
  assert.equal(formatStoreWasteAuditReason('[柚白] 过期销毁'), `${YOUBAI_AUDIT_PREFIX}过期销毁`)
  const longReason = '因'.repeat(120)
  const formatted = formatStoreWasteAuditReason(longReason)
  assert.ok(formatted.startsWith(YOUBAI_AUDIT_PREFIX))
  assert.equal(formatted.length, 100)
})

test('propose_store_waste 与确认执行端严格双端鉴权（模块 / 店长 / 绑定门店 / 停用门店）', async () => {
  const { db, state } = createWasteInMemoryDb()
  const harness = await startHarness({ db, alertLowStock: async () => {} })
  try {
    // 1. 无库存模块权限 -> 403 MODULE_FORBIDDEN
    const noModuleMgr = makeUser({ modules: [MODULE_KEYS.INVENTORY_DAILY_COUNT] })
    const r1 = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '运输压损',
      items: [{ itemName: '纸质手提袋', quantity: 2 }],
    }, noModuleMgr))
    assert.equal(r1.ok, false)
    assert.equal(r1.status, 403)
    assert.equal(r1.code, 'MODULE_FORBIDDEN')

    // 2. 有库存模块但非店长（普通店员） -> 403 MANAGER_REQUIRED
    const staffUser = makeUser({ id: 'u-staff-1', username: 'staff_gs', role: 'staff' })
    const r2 = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '破损',
      items: [{ itemName: '纸质手提袋', quantity: 1 }],
    }, staffUser))
    assert.equal(r2.ok, false)
    assert.equal(r2.status, 403)
    assert.equal(r2.code, 'MANAGER_REQUIRED')

    // 3. 店长尝试报损未绑定门店 -> 403 STORE_FORBIDDEN
    const gsMgr = makeUser({ id: 'u-mgr-gs', username: 'mgr_gs', storeKeys: ['guanshe'] })
    const r3 = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京通盈中心店',
      reason: '破损',
      items: [{ itemName: 'No.1树莓礼盒', quantity: 1 }],
    }, gsMgr))
    assert.equal(r3.ok, false)
    assert.equal(r3.status, 403)
    assert.equal(r3.code, 'STORE_FORBIDDEN')

    // 4. 执行端二次鉴权：提案生成后门店被停用 -> 409 STORE_CLOSED
    const dev = makeUser({ id: 'u-dev', username: 'dev', role: 'developer', storeKeys: [] })
    const okProp = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '掉地损坏',
      items: [{ itemName: '纸质手提袋', quantity: 2 }],
    }, dev))
    assert.equal(okProp.ok, true)
    assert.equal(okProp.proposalCreated, true)
    assert.equal(okProp.persisted, false)
    state.stores.set('guanshe', { key: 'guanshe', name: '北京官舍店', active: false })
    const confirmClosed = await harness.request('POST', `/api/v2/ai/actions/${okProp.actionId}/confirm`, {
      user: dev,
      body: {},
    })
    assert.equal(confirmClosed.status, 409)
    assert.equal(confirmClosed.body.code, 'STORE_CLOSED')
    assert.equal(state.balances.get('guanshe::it-bag-1').quantity, 20)

    // 5. 执行端二次鉴权：模拟提案由某店长创建后其被降级为 staff -> 403 MANAGER_REQUIRED
    state.stores.set('guanshe', { key: 'guanshe', name: '北京官舍店', active: true })
    const mgrProp = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '包装开胶',
      items: [{ itemName: '纸质手提袋', quantity: 1 }],
    }, gsMgr))
    assert.equal(mgrProp.ok, true)
    const downgraded = makeUser({ id: 'u-mgr-gs', username: 'mgr_gs', role: 'staff', storeKeys: ['guanshe'] })
    const confirmDenied = await harness.request('POST', `/api/v2/ai/actions/${mgrProp.actionId}/confirm`, {
      user: downgraded,
      body: {},
    })
    assert.equal(confirmDenied.status, 403)
    assert.equal(confirmDenied.body.code, 'MANAGER_REQUIRED')
    assert.equal(state.balances.get('guanshe::it-bag-1').quantity, 20)
  } finally {
    await harness.close()
  }
})

test('propose_store_waste 严禁自动建品、零库存拦截、重名模糊反问与空原因拦截', async () => {
  const { db, state } = createWasteInMemoryDb()
  const harness = await startHarness({ db, alertLowStock: async () => {} })
  const mgr = makeUser()
  try {
    // 1. 不存在的货品 -> 禁止自动建品
    const rMissing = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '摔坏',
      items: [{ itemName: '不存在的新奇商品', quantity: 1 }],
    }, mgr))
    assert.equal(rMissing.ok, false)
    assert.equal(rMissing.proposalCreated, false)
    assert.equal(rMissing.needsClarification, true)
    assert.match(rMissing.unmatchedItems[0].reason, /严禁自动新建货品/)
    assert.equal(state.itemUpsertCalls, 0)
    assert.equal(state.itemCreateCalls, 0)

    // 2. 库存为 0 的存量货品 -> 拦截
    const rZero = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '过期',
      items: [{ itemName: '限量空库存品', quantity: 1 }],
    }, mgr))
    assert.equal(rZero.ok, false)
    assert.equal(rZero.needsClarification, true)
    assert.match(rZero.unmatchedItems[0].reason, /当前库存为 0/)

    // 3. 模糊匹配命中多个货品（树莓 -> No.1树莓礼盒 & 树莓单颗装） -> 必反问
    const rAmbig = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '破损',
      items: [{ itemName: '树莓', quantity: 1 }],
    }, mgr))
    assert.equal(rAmbig.ok, false)
    assert.equal(rAmbig.proposalCreated, false)
    assert.equal(rAmbig.needsClarification, true)
    assert.equal(rAmbig.ambiguousItems.length, 1)
    assert.equal(rAmbig.ambiguousItems[0].candidates.length, 2)

    // 4. 空原因 / 仅前缀原因 -> WASTE_REASON_REQUIRED
    const rNoReason = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '   ',
      items: [{ itemName: '纸质手提袋', quantity: 1 }],
    }, mgr))
    assert.equal(rNoReason.ok, false)
    assert.equal(rNoReason.proposalCreated, false)
    assert.equal(rNoReason.needsClarification, true)
    assert.equal(rNoReason.code, 'WASTE_REASON_REQUIRED')

    // 5. 超过当前库存 -> invalidItems 拦截
    const rOver = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '淋湿报废',
      items: [{ itemName: '树莓单颗装', quantity: 99 }],
    }, mgr))
    assert.equal(rOver.ok, false)
    assert.equal(rOver.needsClarification, true)
    assert.match(rOver.invalidItems[0].reason, /当前库存仅 6/)

    assert.equal(state.proposals.size, 0)
  } finally {
    await harness.close()
  }
})

test('store_waste 严格乐观锁：库存期间变动但仍够扣，或 updatedAt 改变时必返回 CONFLICTED', async () => {
  const { db, state } = createWasteInMemoryDb()
  let alertCalls = 0
  const harness = await startHarness({
    db,
    alertLowStock: async () => { alertCalls += 1 },
  })
  const mgr = makeUser()
  try {
    // 场景 A：提案时余额 10，确认前改成 8（仍 >= 报损数 2） -> 必置 CONFLICTED 且不触发告警
    const propA = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '受潮结块',
      items: [{ itemName: 'No.1树莓礼盒', quantity: 2 }],
    }, mgr))
    assert.equal(propA.ok, true)

    state.balances.get('guanshe::it-candy-1').quantity = 8
    state.balances.get('guanshe::it-candy-1').updatedAt = new Date('2026-12-29T06:01:00.000Z')

    const confirmA = await harness.request('POST', `/api/v2/ai/actions/${propA.actionId}/confirm`, {
      user: mgr,
      body: {},
    })
    assert.equal(confirmA.status, 409)
    assert.equal(confirmA.body.code, 'CONFLICT_STALE_DATA')
    assert.equal(confirmA.body.proposal.status, 'CONFLICTED')
    assert.equal(state.balances.get('guanshe::it-candy-1').quantity, 8)
    assert.equal(state.wasteRecords.length, 0)
    assert.equal(state.stockLedgers.length, 0)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(alertCalls, 0)

    // 场景 B：余额改回 8（与提案时相同），但 updatedAt 发生过变化 -> 依然置 CONFLICTED
    const propB = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '陈列压损',
      items: [{ itemName: 'No.1树莓礼盒', quantity: 1 }],
    }, mgr))
    assert.equal(propB.ok, true)

    state.balances.get('guanshe::it-candy-1').updatedAt = new Date('2026-12-29T06:05:00.000Z')

    const confirmB = await harness.request('POST', `/api/v2/ai/actions/${propB.actionId}/confirm`, {
      user: mgr,
      body: {},
    })
    assert.equal(confirmB.status, 409)
    assert.equal(confirmB.body.code, 'CONFLICT_STALE_DATA')
    assert.equal(confirmB.body.proposal.status, 'CONFLICTED')
    assert.equal(state.wasteRecords.length, 0)
    assert.equal(alertCalls, 0)
  } finally {
    await harness.close()
  }
})

test('store_waste 确认成功：原子扣账 + WasteRecord/StockLedger + 幂等防重 + 异步告警失败不回滚', async () => {
  const { db, state } = createWasteInMemoryDb()
  const alertedStores = []
  const harness = await startHarness({
    db,
    alertLowStock: async (storeKey) => {
      alertedStores.push(storeKey)
      throw new Error('simulated wecom alert failure')
    },
  })
  const mgr = makeUser()
  try {
    const context = { actionProposals: [], conversationId: 'conv_1', messageId: 'msg_1' }
    const propRes = JSON.parse(await harness.tools.execute('propose_store_waste', {
      storeName: '北京官舍店',
      reason: '外盒破损不可售',
      items: [
        { itemName: 'No.1树莓礼盒', quantity: 3 },
        { itemName: '纸质手提袋', quantity: 5, reason: '沾水受潮' },
      ],
    }, mgr, context))
    assert.equal(propRes.ok, true)
    assert.equal(context.actionProposals.length, 1)
    assert.equal(context.actionProposals[0].actionType, ACTION_TYPES.STORE_WASTE)
    assert.equal(context.actionProposals[0].preview.irreversible, true)
    assert.equal(context.actionProposals[0].preview.items[0].lowStockAfter, true)

    // 确认前绝未写库
    assert.equal(state.balances.get('guanshe::it-candy-1').quantity, 10)
    assert.equal(state.wasteRecords.length, 0)
    assert.equal(state.stockLedgers.length, 0)

    const confirm1 = await harness.request('POST', `/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      user: mgr,
      // 传入伪造业务字段验证白名单忽略
      body: { items: [{ itemName: 'hack', quantity: 999 }], storeKey: 'tongying' },
    })
    assert.equal(confirm1.status, 200)
    assert.equal(confirm1.body.ok, true)
    assert.equal(confirm1.body.proposal.status, 'CONFIRMED')
    assert.equal(confirm1.body.result.action, 'store_waste')
    assert.equal(confirm1.body.result.totalQuantity, 8)

    // 余额扣减与台账/报损记录校验
    assert.equal(state.balances.get('guanshe::it-candy-1').quantity, 7)
    assert.equal(state.balances.get('guanshe::it-bag-1').quantity, 15)
    assert.equal(state.balances.get('tongying::it-candy-1').quantity, 15)
    assert.equal(state.wasteRecords.length, 2)
    assert.equal(state.stockLedgers.length, 2)

    const candyWaste = state.wasteRecords.find((w) => w.itemId === 'it-candy-1')
    const bagWaste = state.wasteRecords.find((w) => w.itemId === 'it-bag-1')
    assert.equal(candyWaste.reason, '[柚白] 外盒破损不可售')
    assert.equal(bagWaste.reason, '[柚白] 沾水受潮')
    assert.equal(candyWaste.operator, mgr.username)

    const candyLedger = state.stockLedgers.find((l) => l.itemId === 'it-candy-1')
    assert.equal(candyLedger.type, 'waste')
    assert.equal(candyLedger.change, -3)
    assert.equal(candyLedger.balance, 7)
    assert.equal(candyLedger.refId, candyWaste.id)
    assert.equal(candyLedger.operator, mgr.username)

    // 等异步告警完成：已触发且异常未影响已落库数据
    await new Promise((r) => setTimeout(r, 25))
    assert.deepEqual(alertedStores, ['guanshe'])
    assert.equal(state.balances.get('guanshe::it-candy-1').quantity, 7)

    // 双击重复确认 -> 409 ALREADY_CONFIRMED，不二次扣库
    const confirm2 = await harness.request('POST', `/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      user: mgr,
      body: {},
    })
    assert.equal(confirm2.status, 409)
    assert.equal(confirm2.body.code, 'ALREADY_CONFIRMED')
    assert.equal(state.balances.get('guanshe::it-candy-1').quantity, 7)
    assert.equal(state.wasteRecords.length, 2)
  } finally {
    await harness.close()
  }
})

test('server/v2.js:L1527 回归：commitStockWasteItemsInTx 的 stockLedger.create 必须带 data 包装', async () => {
  const { db, state } = createWasteInMemoryDb()
  const records = await db.$transaction((tx) => commitStockWasteItemsInTx(tx, {
    storeKey: 'guanshe',
    items: [{ itemId: 'it-candy-1', quantity: 2, reason: '前台磕碰' }],
    operator: 'mgr_guanshe',
  }))
  assert.equal(records.length, 1)
  assert.equal(records[0].quantity, 2)
  assert.equal(state.balances.get('guanshe::it-candy-1').quantity, 8)
  assert.equal(state.stockLedgers.length, 1)
  assert.equal(state.stockLedgers[0].type, 'waste')
  assert.equal(state.stockLedgers[0].change, -2)
  assert.equal(state.stockLedgers[0].balance, 8)
  assert.equal(state.wasteRecords.length, 1)
})

test('前端护栏核查：报损卡不可撤销提示与极速盘点防长按/授权状态隔离', async () => {
  const cardSrc = await fs.readFile(path.join(REPO_ROOT, 'src/components/ai/AiActionProposalCard.jsx'), 'utf8')
  assert.match(cardSrc, /actionType === 'store_waste'/)
  assert.match(cardSrc, /不可撤销/)
  assert.match(cardSrc, /确认报损/)

  const drawerSrc = await fs.readFile(path.join(REPO_ROOT, 'src/components/ai/AiAssistantDrawer.jsx'), 'utf8')
  assert.match(drawerSrc, /requesting_permission/)
  assert.match(drawerSrc, /holdReleasedDuringAuthRef/)
  assert.match(drawerSrc, /touchAction:\s*'none'/)
  assert.match(drawerSrc, /WebkitTouchCallout:\s*'none'/)
  assert.match(drawerSrc, /userSelect:\s*'none'/)
  assert.match(drawerSrc, /visibilitychange/)
  assert.match(drawerSrc, /onWindowBlur/)
  assert.match(drawerSrc, /onPointerCancel/)
  assert.match(drawerSrc, /runVoiceTranscribeFlow/)
  assert.match(drawerSrc, /bypassTranscribingCheck:\s*true/)
  assert.match(drawerSrc, /轻点录音回填文字（兼容兜底）/)

  const mediaSrc = await fs.readFile(path.join(REPO_ROOT, 'src/utils/aiMedia.js'), 'utf8')
  assert.match(mediaSrc, /if \(stopped\)[\s\S]*acquiredStream\.getTracks\(\)/)
  assert.match(mediaSrc, /Promise\.race/)
  assert.match(mediaSrc, /1500/)
})

test('语音转写派发纯函数与回归流程：锁死极速盘点必自动发送、轻点录音仅回填不误发', async () => {
  // 1. resolveVoiceTranscribeOutcome 分支断言
  assert.deepEqual(resolveVoiceTranscribeOutcome({ text: '   ', autoSendQuickCount: true }), { action: 'empty' })
  assert.deepEqual(resolveVoiceTranscribeOutcome({ text: '树莓2箱', autoSendQuickCount: true, isOpen: false }), { action: 'ignore' })
  assert.deepEqual(
    resolveVoiceTranscribeOutcome({ text: '官舍店盘点树莓2箱', autoSendQuickCount: true, isOpen: true }),
    { action: 'auto_send', prompt: '【极速盘点】官舍店盘点树莓2箱' },
  )
  assert.deepEqual(
    resolveVoiceTranscribeOutcome({ text: '树莓2箱', autoSendQuickCount: true, isOpen: true }),
    { action: 'auto_send', prompt: '【极速盘点】请按以下口述生成今日每日盘点待确认卡：树莓2箱' },
  )
  assert.deepEqual(
    resolveVoiceTranscribeOutcome({ text: '今天天气不错', autoSendQuickCount: false, isOpen: true }),
    { action: 'fill_input', text: '今天天气不错' },
  )

  // 2. runVoiceTranscribeFlow 回归断言（锁死不再因 try 内 return 吞掉 auto_send）
  const order = []
  let sentPrompt = ''
  let filled = ''
  await runVoiceTranscribeFlow({
    autoSendQuickCount: true,
    transcribe: async () => '官舍店树莓2箱',
    onFinally: () => order.push('finally'),
    onFillInput: (t) => { filled = t; order.push('fill') },
    onAutoSend: async (p) => { sentPrompt = p; order.push('auto_send') },
    onEmpty: () => order.push('empty'),
    onError: () => order.push('error'),
  })
  assert.deepEqual(order, ['finally', 'auto_send'])
  assert.equal(filled, '')
  assert.equal(sentPrompt, '【极速盘点】请按以下口述生成今日每日盘点待确认卡：官舍店树莓2箱')

  // 3. 轻点录音：只回填输入框，绝不误发
  const tapOrder = []
  let tapSent = ''
  let tapFilled = ''
  await runVoiceTranscribeFlow({
    autoSendQuickCount: false,
    transcribe: async () => '查昨天营收',
    onFinally: () => tapOrder.push('finally'),
    onFillInput: (t) => { tapFilled = t; tapOrder.push('fill') },
    onAutoSend: async (p) => { tapSent = p; tapOrder.push('auto_send') },
  })
  assert.deepEqual(tapOrder, ['fill', 'finally'])
  assert.equal(tapFilled, '查昨天营收')
  assert.equal(tapSent, '')

  // 4. 关闭抽屉 / 空文本 / 异常：均必然触发 onFinally，且绝不自动发送
  const errOrder = []
  await runVoiceTranscribeFlow({
    autoSendQuickCount: true,
    getIsOpen: () => false,
    transcribe: async () => '树莓1箱',
    onFinally: () => errOrder.push('finally'),
    onAutoSend: async () => errOrder.push('auto_send'),
  })
  await runVoiceTranscribeFlow({
    autoSendQuickCount: true,
    transcribe: async () => '  ',
    onEmpty: () => errOrder.push('empty'),
    onFinally: () => errOrder.push('finally'),
    onAutoSend: async () => errOrder.push('auto_send'),
  })
  await runVoiceTranscribeFlow({
    autoSendQuickCount: true,
    transcribe: async () => { throw new Error('network err') },
    onError: () => errOrder.push('error'),
    onFinally: () => errOrder.push('finally'),
    onAutoSend: async () => errOrder.push('auto_send'),
  })
  assert.deepEqual(errOrder, ['finally', 'empty', 'finally', 'error', 'finally'])
})
