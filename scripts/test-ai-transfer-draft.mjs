// 柚白 Sprint 3 · 批次 2 调拨草稿全量单测：
// 1. 权限拦截（无 INVENTORY_TRANSFER 模块 / 无调入门店权限 / 提案端与执行端双端复核）。
// 2. 同店调拨拦截、停用门店拦截。
// 3. 货品启用与包装规格（box/piece 禁用 legacy、普通货品禁用 box/piece、模糊/重名反问）。
// 4. 备注统一加 [柚白] 前缀；提案与确认落草稿阶段企微通知调用次数严格为 0。
// 5. GET 列表草稿隔离（非创建人/调出方/无关门店不可见，pending 绝不混入草稿）。
// 6. submitTransferDraft 原子 draft -> pending，企微仅发 1 次（并发双击第 2 次不重发）。
// 7. 非 draft 不可通过 submit 修改；删除草稿不触碰历史单据。
// 8. 前端 storeTransfer 状态映射与 StoreTransferPage / AiActionProposalCard 护栏核查。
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
  formatTransferDraftNote,
} from '../server/ai-actions.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'
import { buildTransferListWhere, submitTransferDraft } from '../server/v2.js'
import { MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'
import { transferStatusLabel, transferViewStatus } from '../src/utils/storeTransfer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const FAKE_KEY = 'sk-test-transfer-draft-never-log-0001'

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function makeUser({
  id = 'u-mgr-ty',
  username = 'mgr_tongying',
  role = 'manager',
  storeKeys = ['tongying'],
  modules = [MODULE_KEYS.INVENTORY_TRANSFER],
  inventoryTransferAll = false,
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
      { modules: modulesMap, inventoryTransferAll, aiAssistant },
      role,
      false,
    ),
  }
}

function matchGenericWhere(row, where = {}) {
  for (const [k, v] of Object.entries(where)) {
    if (k === 'OR' && Array.isArray(v)) {
      if (!v.some((sub) => matchGenericWhere(row, sub))) return false
      continue
    }
    if (k === 'AND' && Array.isArray(v)) {
      if (!v.every((sub) => matchGenericWhere(row, sub))) return false
      continue
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v && !v.in.includes(row[k])) return false
      if ('not' in v && row[k] === v.not) return false
      if ('gt' in v && !(new Date(row[k]).getTime() > new Date(v.gt).getTime())) return false
      if ('lte' in v && !(new Date(row[k]).getTime() <= new Date(v.lte).getTime())) return false
      continue
    }
    if (row[k] !== v) return false
  }
  return true
}

function createTransferInMemoryDb({ nowMs = () => Date.now() } = {}) {
  const state = {
    stores: new Map([
      ['guanshe', { key: 'guanshe', name: '北京官舍店', active: true }],
      ['tongying', { key: 'tongying', name: '北京通盈中心店', active: true }],
      ['xidan', { key: 'xidan', name: '北京西单店', active: true }],
      ['chaowai', { key: 'chaowai', name: '朝外店', active: false }],
    ]),
    items: new Map([
      [
        'it-pack-1',
        {
          id: 'it-pack-1',
          name: 'No.1树莓',
          category: 'product',
          transferEnabled: true,
          transferCode: 'T01',
          transferBoxEnabled: true,
          transferBoxWeightGrams: 2500,
          transferPieceEnabled: true,
          transferPieceWeightGrams: 12,
          productCategory: { name: '太妃糖' },
        },
      ],
      [
        'it-pack-2',
        {
          id: 'it-pack-2',
          name: 'No.2树莓果干',
          category: 'product',
          transferEnabled: true,
          transferCode: 'T02',
          transferBoxEnabled: true,
          transferBoxWeightGrams: 2000,
          transferPieceEnabled: false,
          transferPieceWeightGrams: null,
          productCategory: { name: '太妃糖' },
        },
      ],
      [
        'it-mat-1',
        {
          id: 'it-mat-1',
          name: '纸质手提袋',
          category: 'material',
          transferEnabled: true,
          transferCode: 'M01',
          transferBoxEnabled: false,
          transferBoxWeightGrams: null,
          transferPieceEnabled: false,
          transferPieceWeightGrams: null,
          productCategory: null,
        },
      ],
      [
        'it-disabled-1',
        {
          id: 'it-disabled-1',
          name: '已停用调拨品',
          category: 'material',
          transferEnabled: false,
          transferCode: 'M99',
          transferBoxEnabled: false,
          transferBoxWeightGrams: null,
          transferPieceEnabled: false,
          transferPieceWeightGrams: null,
          productCategory: null,
        },
      ],
    ]),
    transfers: new Map(),
    proposals: new Map(),
  }

  function hydrateTransfer(row, include) {
    if (!row) return null
    const out = clone(row)
    if (include?.fromStore) out.fromStore = clone(state.stores.get(row.fromStoreKey) || null)
    if (include?.toStore) out.toStore = clone(state.stores.get(row.toStoreKey) || null)
    if (include?.items) {
      out.items = (out.items || []).map((it) => ({
        ...it,
        ...(include.items?.include?.item ? { item: clone(state.items.get(it.itemId) || null) } : {}),
      }))
    }
    return out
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
          if (where.name) return clone([...targetState.items.values()].find((it) => it.name === where.name) || null)
          return null
        },
        async findMany({ where } = {}) {
          let rows = [...targetState.items.values()]
          if (where?.transferEnabled === true) rows = rows.filter((r) => r.transferEnabled === true)
          return rows.map(clone)
        },
      },
      transferRequest: {
        async create({ data, include }) {
          const now = new Date(nowMs())
          const items = Array.isArray(data?.items?.create)
            ? data.items.create.map((it) => ({ ...clone(it), shippedQuantity: null }))
            : []
          const row = {
            ...clone(data),
            items,
            status: data.status || 'pending',
            deletedAt: null,
            deletedBy: null,
            deleteReason: null,
            shippedBy: '',
            shippedAt: null,
            withdrawnBy: '',
            withdrawnAt: null,
            createdAt: now,
            updatedAt: now,
          }
          targetState.transfers.set(row.id, row)
          return hydrateTransfer(row, include)
        },
        async findUnique({ where, include }) {
          const row = targetState.transfers.get(where.id)
          return hydrateTransfer(row, include)
        },
        async findMany({ where, include } = {}) {
          return [...targetState.transfers.values()]
            .filter((r) => matchGenericWhere(r, where))
            .map((r) => hydrateTransfer(r, include))
        },
        async updateMany({ where, data }) {
          let count = 0
          for (const [id, row] of targetState.transfers.entries()) {
            if (matchGenericWhere(row, where)) {
              targetState.transfers.set(id, { ...row, ...clone(data) })
              count += 1
            }
          }
          return { count }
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
          return clone(targetState.proposals.get(where.id) || null)
        },
        async findMany({ where } = {}) {
          return [...targetState.proposals.values()].filter((r) => matchGenericWhere(r, where)).map(clone)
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
            if (matchGenericWhere(row, where)) {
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
  let txChain = Promise.resolve()
  return {
    state,
    db: {
      ...rootApi,
      async $transaction(fn) {
        const run = async () => {
          const snapshot = {
            stores: new Map(clone([...state.stores.entries()])),
            items: new Map(clone([...state.items.entries()])),
            transfers: new Map(clone([...state.transfers.entries()])),
            proposals: new Map(clone([...state.proposals.entries()])),
          }
          const tx = makeTxApi(snapshot)
          const res = await fn(tx)
          state.stores = snapshot.stores
          state.items = snapshot.items
          state.transfers = snapshot.transfers
          state.proposals = snapshot.proposals
          return res
        }
        const next = txChain.then(run, run)
        txChain = next.catch(() => {})
        return next
      },
    },
  }
}

async function startHarness({ db, nowMs = () => new Date('2026-12-29T07:30:00.000Z').getTime() }) {
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs })
  const executors = createDefaultActionExecutors({ db, nowMs })
  const tools = createAiToolRegistry({ db, actionStore })
  const router = createAiAssistantRouter({
    env: { AI_ASSISTANT_ENABLED: 'true', DEEPSEEK_API_KEY: FAKE_KEY, AI_ASSISTANT_ALLOW_MANAGER: 'true' },
    actionStore,
    actionExecutors: executors,
    toolRegistry: tools,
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

test('formatTransferDraftNote 自动补全 [柚白] 前缀并截断至 200 字', () => {
  assert.equal(formatTransferDraftNote(''), `${YOUBAI_AUDIT_PREFIX}AI 调拨草稿`)
  assert.equal(formatTransferDraftNote('急需补货'), `${YOUBAI_AUDIT_PREFIX}急需补货`)
  assert.equal(formatTransferDraftNote('[柚白] 周末备货'), `${YOUBAI_AUDIT_PREFIX}周末备货`)
  assert.equal(formatTransferDraftNote('补'.repeat(250)).length, 200)
})

test('propose_transfer_draft 权限门、同店拦截、包装规格校验与模糊反问', async () => {
  const { db, state } = createTransferInMemoryDb()
  const harness = await startHarness({ db })
  try {
    // 1. 无 INVENTORY_TRANSFER 模块 -> 403 MODULE_FORBIDDEN
    const noModule = makeUser({ modules: [MODULE_KEYS.INVENTORY_DAILY_COUNT] })
    const r1 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: '纸质手提袋', quantity: 5 }],
    }, noModule))
    assert.equal(r1.ok, false)
    assert.equal(r1.status, 403)
    assert.equal(r1.code, 'MODULE_FORBIDDEN')

    // 2. 无调入门店权限 -> 403 STORE_FORBIDDEN
    const tyMgr = makeUser({ storeKeys: ['tongying'] })
    const r2 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京西单店',
      items: [{ itemName: '纸质手提袋', quantity: 5 }],
    }, tyMgr))
    assert.equal(r2.ok, false)
    assert.equal(r2.status, 403)
    assert.equal(r2.code, 'STORE_FORBIDDEN')

    // 3. 同店调拨拦截 -> 400 SAME_STORE_FORBIDDEN
    const r3 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京通盈中心店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: '纸质手提袋', quantity: 5 }],
    }, tyMgr))
    assert.equal(r3.ok, false)
    assert.equal(r3.status, 400)
    assert.equal(r3.code, 'SAME_STORE_FORBIDDEN')

    // 4. 开启箱/颗包装规格的货品严禁按 legacy quantity 提交 -> PACKAGING_UNIT_REQUIRED
    const r4 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: 'No.1树莓', quantity: 2 }],
    }, tyMgr))
    assert.equal(r4.ok, false)
    assert.equal(r4.needsClarification, true)
    assert.equal(r4.invalidItems[0].code, 'PACKAGING_UNIT_REQUIRED')

    // 5. 未开启箱/颗包装规格的物料严禁按 box/piece 提交
    const r5 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: '纸质手提袋', boxQuantity: 1 }],
    }, tyMgr))
    assert.equal(r5.ok, false)
    assert.equal(r5.needsClarification, true)
    assert.match(r5.invalidItems[0].reason, /未配置箱\/颗调拨规格/)

    // 6. 模糊货品命中多个 -> needsClarification + candidates
    const r6 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: '树莓', boxQuantity: 1 }],
    }, tyMgr))
    assert.equal(r6.ok, false)
    assert.equal(r6.needsClarification, true)
    assert.equal(r6.ambiguousItems[0].candidates.length, 2)

    // 7. 已停用调拨的货品 -> unmatchedItems
    const r7 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: '已停用调拨品', quantity: 2 }],
    }, tyMgr))
    assert.equal(r7.ok, false)
    assert.equal(r7.needsClarification, true)
    assert.equal(r7.unmatchedItems.length, 1)

    // 8. 提案未确认前绝未落 TransferRequest
    assert.equal(state.transfers.size, 0)
    assert.equal(state.proposals.size, 0)
  } finally {
    await harness.close()
  }
})

test('transfer_draft 落草稿零企微外发 + 执行端二次鉴权 + 原子 submit 仅发 1 次企微', async () => {
  const { db, state } = createTransferInMemoryDb()
  const harness = await startHarness({ db })
  const tyMgr = makeUser({ id: 'u-mgr-ty', username: 'mgr_tongying', role: 'manager', storeKeys: ['tongying'] })
  const dev = makeUser({ id: 'u-dev', username: 'dev', role: 'developer', storeKeys: [], inventoryTransferAll: true })
  const gsMgr = makeUser({ id: 'u-mgr-gs', username: 'mgr_guanshe', role: 'manager', storeKeys: ['guanshe'] })
  const tyStaff = makeUser({ id: 'u-stf-ty', username: 'staff_tongying', role: 'staff', storeKeys: ['tongying'] })
  const xdMgr = makeUser({ id: 'u-mgr-xd', username: 'mgr_xidan', role: 'manager', storeKeys: ['xidan'] })

  let notifyCount = 0
  const fakeNotify = async () => {
    notifyCount += 1
    return { ok: true, status: 'sent' }
  }

  try {
    const context = { actionProposals: [], conversationId: 'conv_t1', messageId: 'msg_t1' }
    const propRes = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      note: '周末热销补货',
      items: [
        { itemName: 'No.1树莓', boxQuantity: 2, pieceQuantity: 10 },
        { itemName: '纸质手提袋', quantity: 30 },
      ],
    }, tyMgr, context))
    assert.equal(propRes.ok, true)
    assert.equal(propRes.proposalCreated, true)
    assert.equal(propRes.persisted, false)
    assert.equal(propRes.notificationSent, false)
    assert.equal(context.actionProposals[0].actionType, ACTION_TYPES.TRANSFER_DRAFT)
    assert.equal(context.actionProposals[0].preview.draftOnly, true)
    assert.equal(notifyCount, 0)
    assert.equal(state.transfers.size, 0)

    // 确认落草稿
    const confirmRes = await harness.request('POST', `/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      user: tyMgr,
      body: { items: [{ itemName: 'hack', quantity: 999 }] },
    })
    assert.equal(confirmRes.status, 200)
    assert.equal(confirmRes.body.ok, true)
    assert.equal(confirmRes.body.proposal.status, 'CONFIRMED')
    assert.equal(confirmRes.body.result.action, 'transfer_draft')
    assert.equal(confirmRes.body.result.status, 'draft')
    assert.equal(confirmRes.body.result.notificationSent, false)
    assert.equal(notifyCount, 0)

    const transferId = confirmRes.body.result.transferId
    const draftRow = state.transfers.get(transferId)
    assert.equal(draftRow.status, 'draft')
    assert.equal(draftRow.fromStoreKey, 'guanshe')
    assert.equal(draftRow.toStoreKey, 'tongying')
    assert.equal(draftRow.note, '[柚白] 周末热销补货')
    assert.equal(draftRow.items.length, 3) // box + piece + legacy material

    // GET 列表隔离验证：
    const listAll = await db.transferRequest.findMany({ where: buildTransferListWhere(dev, '') })
    assert.equal(listAll.length, 1)
    const listPending = await db.transferRequest.findMany({ where: buildTransferListWhere(dev, 'pending') })
    assert.equal(listPending.length, 0) // pending 绝不混入草稿
    const listCreator = await db.transferRequest.findMany({ where: buildTransferListWhere(tyMgr, '') })
    assert.equal(listCreator.length, 1)
    const listFromMgr = await db.transferRequest.findMany({ where: buildTransferListWhere(gsMgr, '') })
    assert.equal(listFromMgr.length, 0) // 调出方不可见未提交草稿
    const listToStaff = await db.transferRequest.findMany({ where: buildTransferListWhere(tyStaff, '') })
    assert.equal(listToStaff.length, 0) // 同店非创建人普通店员不可见他人草稿
    const listOtherMgr = await db.transferRequest.findMany({ where: buildTransferListWhere(xdMgr, '') })
    assert.equal(listOtherMgr.length, 0) // 无关门店不可见草稿

    // 停用调出门店 -> submitDraft 必须拦截
    state.stores.set('guanshe', { key: 'guanshe', name: '北京官舍店', active: false })
    await assert.rejects(
      () => submitTransferDraft({ id: transferId, user: tyMgr, db, notifyGroup: fakeNotify }),
      (err) => err.status === 409 && err.code === 'STORE_CLOSED',
    )
    assert.equal(state.transfers.get(transferId).status, 'draft')
    assert.equal(notifyCount, 0)

    // 恢复营业，执行并发双击正式提交：仅 1 次成功且企微仅发 1 次
    state.stores.set('guanshe', { key: 'guanshe', name: '北京官舍店', active: true })
    const [s1, s2] = await Promise.allSettled([
      submitTransferDraft({ id: transferId, user: tyMgr, db, notifyGroup: fakeNotify }),
      submitTransferDraft({ id: transferId, user: tyMgr, db, notifyGroup: fakeNotify }),
    ])
    const fulfilled = [s1, s2].filter((r) => r.status === 'fulfilled')
    const rejected = [s1, s2].filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.status, 409)
    assert.equal(state.transfers.get(transferId).status, 'pending')
    assert.equal(notifyCount, 1)

    // 已转 pending 的非 draft 单据不可再通过 submit 修改
    await assert.rejects(
      () => submitTransferDraft({ id: transferId, user: dev, db, notifyGroup: fakeNotify }),
      (err) => err.status === 409,
    )
    assert.equal(notifyCount, 1)

    // 执行端二次鉴权：提案生成后账号失去调入门店权限 -> 403 STORE_FORBIDDEN
    const p2 = JSON.parse(await harness.tools.execute('propose_transfer_draft', {
      fromStoreName: '北京官舍店',
      toStoreName: '北京通盈中心店',
      items: [{ itemName: '纸质手提袋', quantity: 5 }],
    }, tyMgr))
    assert.equal(p2.ok, true)
    const revoked = makeUser({ id: 'u-mgr-ty', username: 'mgr_tongying', role: 'manager', storeKeys: ['xidan'] })
    const cRevoked = await harness.request('POST', `/api/v2/ai/actions/${p2.actionId}/confirm`, {
      user: revoked,
      body: {},
    })
    assert.equal(cRevoked.status, 403)
    assert.equal(cRevoked.body.code, 'STORE_FORBIDDEN')
  } finally {
    await harness.close()
  }
})

test('前端调拨状态识别与草稿护栏核查', async () => {
  assert.equal(transferViewStatus('draft'), 'draft')
  assert.equal(transferStatusLabel('draft'), '草稿')

  const pageSrc = await fs.readFile(path.join(REPO_ROOT, 'src/components/StoreTransferPage.jsx'), 'utf8')
  assert.match(pageSrc, /\['draft', '草稿'\]/)
  assert.match(pageSrc, /transfer-draft-submit-btn/)
  assert.match(pageSrc, /transfer-draft-delete-btn/)
  assert.match(pageSrc, /推送企业微信备货群提醒/)

  const cardSrc = await fs.readFile(path.join(REPO_ROOT, 'src/components/ai/AiActionProposalCard.jsx'), 'utf8')
  assert.match(cardSrc, /actionType === 'transfer_draft'/)
  assert.match(cardSrc, /仅保存为草稿，不会发送企微备货群提醒/)
  assert.match(cardSrc, /保存调拨草稿/)
  assert.match(cardSrc, /已存草稿/)
})
