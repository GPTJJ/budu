// 通知系统 P0 + P1 修复回归单测：
// 1. partner-replenishment-review 权限与跳转目标（不污染 ALL_MODULE_KEYS 与默认权限）
// 2. 审批通知双写去重与双表已读同步
// 3. seenIds 防提示音误响
// 4. document.hidden 后台暂停轮询判定
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { ALL_MODULE_KEYS, MODULE_KEYS, defaultModuleKeys, hasModuleAccess } from '../shared/accountPermissions.js'
import { allowedTargets } from '../server/notifications.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const vite = await createServer({ root, server: { middlewareMode: true }, logLevel: 'silent' })
const { notificationTargetView, consumeNotificationDeepLink } = await vite.ssrLoadModule('/src/utils/notificationNavigation.js')
const {
  approvalNoticePhase,
  dedupeApprovalItems,
  detectNewlyArrivedAlerts,
  shouldSkipBackgroundPoll,
  ensurePolling,
  getAlerts,
  markNotificationRead,
  markApprovalRead,
  markAllAlertsRead,
} = await vite.ssrLoadModule('/src/utils/inventoryAlerts.js')

test.after(async () => {
  await vite.close()
})

test('allowedTargets 放行 partner-replenishment-review 且不改变 ALL_MODULE_KEYS 与普通角色默认权限', () => {
  assert.equal(ALL_MODULE_KEYS.includes(MODULE_KEYS.PARTNER_REPLENISHMENT_REVIEW), false)
  assert.equal(defaultModuleKeys('finance').includes(MODULE_KEYS.PARTNER_REPLENISHMENT_REVIEW), false)
  assert.equal(defaultModuleKeys('cashier').includes(MODULE_KEYS.PARTNER_REPLENISHMENT_REVIEW), false)

  for (const role of ['developer', 'admin', 'manager', 'staff']) {
    const targets = allowedTargets({ role, status: 'active' })
    assert.equal(targets.includes('partner-replenishment-review'), true, `${role} 应能看到合作商补货审核通知`)
  }
  for (const role of ['finance', 'cashier', 'public']) {
    const targets = allowedTargets({ role, status: 'active' })
    assert.equal(targets.includes('partner-replenishment-review'), false, `${role} 不应看到合作商补货审核通知`)
  }
  assert.equal(hasModuleAccess({ role: 'staff', status: 'active' }, MODULE_KEYS.PARTNER_MANAGEMENT), false)
})

test('notificationTargetView 与深链支持 partner-replenishment-review 跳转', () => {
  assert.equal(notificationTargetView('partner-replenishment-review'), 'partner-replenishment-review')

  const origWindow = globalThis.window
  const origSession = globalThis.sessionStorage
  const store = new Map()
  let replacedUrl = ''
  globalThis.sessionStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  }
  globalThis.window = {
    location: {
      search: '?nav=partner-replenishment-review&refType=partner_replenishment&refId=rpl-123',
      pathname: '/',
      hash: '',
    },
    history: {
      replaceState: (_s, _t, url) => { replacedUrl = url },
    },
  }
  try {
    const target = consumeNotificationDeepLink((key) => key === 'partner-replenishment-review')
    assert.equal(target, 'partner-replenishment-review')
    assert.equal(replacedUrl, '/')
    assert.deepEqual(JSON.parse(store.get('budu-notification-record-focus')), {
      target: 'partner-replenishment-review',
      refType: 'partner_replenishment',
      refId: 'rpl-123',
    })
  } finally {
    globalThis.window = origWindow
    globalThis.sessionStorage = origSession
  }
})

test('审批通知去重：同 requestId 同阶段去重，不同阶段与无对应新表的旧条目保留', () => {
  assert.equal(approvalNoticePhase('approval_todo'), 'todo')
  assert.equal(approvalNoticePhase('approval_result'), 'result')
  assert.equal(approvalNoticePhase('approval_cc'), 'cc')
  assert.equal(approvalNoticePhase('invoice_new'), '')

  const approvalItems = [
    { id: 'old-todo-1', requestId: 'req-1', type: 'approval', noticeType: 'todo' },
    { id: 'old-result-1', requestId: 'req-1', type: 'approval', noticeType: 'result' },
    { id: 'old-only-2', requestId: 'req-2', type: 'approval', noticeType: 'cc' },
    { id: 'old-untyped-3', requestId: 'req-3', type: 'approval', noticeType: 'todo' },
  ]
  const centerItems = [
    { id: 'new-todo-1', refType: 'approval', refId: 'req-1', templateKey: 'approval_todo' },
    { id: 'new-untyped-3', refType: 'approval', refId: 'req-3', templateKey: '' },
    { id: 'new-other', refType: 'invoice', refId: 'req-2', templateKey: 'invoice_new' },
  ]

  const deduped = dedupeApprovalItems(approvalItems, centerItems)
  assert.deepEqual(deduped.map((i) => i.id), ['old-result-1', 'old-only-2'])
})

test('提示音 seenIds：首次加载不响、点读首条次条顶上不误响、真正新增才响', () => {
  const seen = new Set()
  assert.equal(detectNewlyArrivedAlerts([{ id: 'a' }, { id: 'b' }], seen, false), false)
  // 同一批轮询
  assert.equal(detectNewlyArrivedAlerts([{ id: 'a' }, { id: 'b' }], seen, true), false)
  // 点读首条 a 后，b 顶上来成为 items[0]，不误响
  assert.equal(detectNewlyArrivedAlerts([{ id: 'b' }], seen, true), false)
  // 真正到达新通知 c，响一次
  assert.equal(detectNewlyArrivedAlerts([{ id: 'c' }, { id: 'b' }], seen, true), true)
  // 后续轮询无新 id，不再响
  assert.equal(detectNewlyArrivedAlerts([{ id: 'c' }, { id: 'b' }], seen, true), false)
})

test('后台标签页暂停轮询判定', () => {
  assert.equal(shouldSkipBackgroundPoll({ hidden: true }), true)
  assert.equal(shouldSkipBackgroundPoll({ hidden: false }), false)
  assert.equal(shouldSkipBackgroundPoll(undefined), false)
})

test('双写审批通知联动：角标不双计，单条已读双表同步，全部已读双表清零', async () => {
  const origFetch = globalThis.fetch
  const origLocalStorage = globalThis.localStorage
  const ls = new Map()
  globalThis.localStorage = {
    getItem: (k) => ls.get(k) ?? null,
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
  }

  let approvalRows = [
    { id: 'anot-1', requestId: 'req-1', type: 'todo', title: '待审批', content: '单1', readAt: null, createdAt: '2026-12-27T01:00:00.000Z' },
    { id: 'anot-2', requestId: 'req-2', type: 'cc', title: '抄送', content: '单2', readAt: null, createdAt: '2026-12-27T00:50:00.000Z' },
  ]
  let centerRows = [
    { id: 'ntf-1', refType: 'approval', refId: 'req-1', templateKey: 'approval_todo', title: '待审批', content: '单1', status: 'unread', createdAt: '2026-12-27T01:00:00.000Z' },
  ]
  const readCalls = []

  globalThis.fetch = async (url, options = {}) => {
    const u = String(url)
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : {}
    const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data), json: async () => data })

    if (u.includes('/api/v2/approvals/notifications/read') && method === 'POST') {
      readCalls.push({ kind: 'approval', body })
      if (body.all) approvalRows = []
      else approvalRows = approvalRows.filter((r) => !(body.ids || []).includes(r.id))
      return reply({ ok: true, unreadCount: approvalRows.length })
    }
    if (u.includes('/api/v2/notifications/read') && method === 'POST') {
      readCalls.push({ kind: 'center', body })
      if (body.all) centerRows = []
      else centerRows = centerRows.filter((r) => !(body.ids || []).includes(r.id))
      return reply({ ok: true, unreadCount: centerRows.length, totalCount: 338 })
    }
    if (u.includes('/api/v2/approvals/notifications')) {
      return reply({ ok: true, rows: approvalRows })
    }
    if (u.includes('/api/v2/notifications')) {
      return reply({ ok: true, rows: centerRows, unreadCount: centerRows.length, totalCount: 338 })
    }
    if (u.includes('/api/userdata')) return reply({ ok: true, data: {} })
    return reply({ ok: true, rows: [] })
  }

  try {
    ensurePolling({ username: 'sync-tester', role: 'developer', storeKeys: [] })
    await new Promise((r) => setTimeout(r, 80))

    // req-1 双写只计 1 条 + req-2 旧表 1 条 = 共 2 条（不是 3 条），且 total 不等于历史 338
    let st = getAlerts()
    assert.equal(st.unread, 2)
    assert.equal(st.total, 2)
    assert.equal(st.items.length, 2)

    // 单条标已读 ntf-1，同步标记旧表 anot-1
    await markNotificationRead(['ntf-1'])
    assert.ok(readCalls.some((c) => c.kind === 'center' && c.body.ids?.includes('ntf-1')))
    assert.ok(readCalls.some((c) => c.kind === 'approval' && c.body.ids?.includes('anot-1')))
    st = getAlerts()
    assert.equal(st.unread, 1)
    assert.deepEqual(st.items.map((i) => i.id), ['anot-2'])

    // 再测试旧表反向同步（构造 req-3 双写，调 markApprovalRead 同步新表）
    approvalRows = [{ id: 'anot-3', requestId: 'req-3', type: 'result', title: '结果', content: '单3', readAt: null, createdAt: '2026-12-27T02:00:00.000Z' }]
    centerRows = [{ id: 'ntf-3', refType: 'approval', refId: 'req-3', templateKey: 'approval_result', title: '结果', content: '单3', status: 'unread', createdAt: '2026-12-27T02:00:00.000Z' }]
    readCalls.length = 0
    ensurePolling(null)
    ensurePolling({ username: 'sync-tester', role: 'developer', storeKeys: [] })
    await new Promise((r) => setTimeout(r, 80))
    await markApprovalRead(['anot-3'])
    assert.ok(readCalls.some((c) => c.kind === 'approval' && c.body.ids?.includes('anot-3')))
    assert.ok(readCalls.some((c) => c.kind === 'center' && c.body.ids?.includes('ntf-3')))
    assert.equal(getAlerts().unread, 0)

    // 全部已读双表清零
    approvalRows = [{ id: 'anot-4', requestId: 'req-4', type: 'todo', title: '待办', content: '单4', readAt: null, createdAt: '2026-12-27T02:10:00.000Z' }]
    centerRows = [{ id: 'ntf-4', refType: 'invoice', refId: 'inv-4', templateKey: 'invoice_new', title: '开票', content: '单4', status: 'unread', createdAt: '2026-12-27T02:10:00.000Z' }]
    readCalls.length = 0
    ensurePolling(null)
    ensurePolling({ username: 'sync-tester', role: 'developer', storeKeys: [] })
    await new Promise((r) => setTimeout(r, 80))
    await markAllAlertsRead()
    assert.ok(readCalls.some((c) => c.kind === 'center' && c.body.all === true))
    assert.ok(readCalls.some((c) => c.kind === 'approval' && c.body.all === true))
    assert.equal(getAlerts().unread, 0)
    assert.equal(getAlerts().total, 0)
  } finally {
    ensurePolling(null)
    globalThis.fetch = origFetch
    globalThis.localStorage = origLocalStorage
  }
})
