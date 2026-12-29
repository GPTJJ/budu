// 柚白 Sprint 3 · 批次 3 拍票存报销草稿（reimbursement_draft）全量单测：
// 1. OCR 新字段（invoiceNo / invoiceCode / sellerName / itemName）提取与中文日期规整（含非法日期拦截）。
// 2. 双端权限拦截（无 APPROVAL 模块 / public / cashier）。
// 3. 抬头三态校验（matched / mismatch / missing_title）：均允许存草稿，不符/无抬头标示并写入 [柚白] 备注。
// 4. 2A 零幻觉：OCR 缺金额/日期且用户文字未明确提及时直接反问（OCR_MISSING_FIELDS），不落提案不落附件；补充后放行。
// 5. 3A 近 30 天本人重复检查：同 invoiceNo 硬拦截（409 DUPLICATE_INVOICE_NO），驳回/撤回不拦截；同日同金额标黄仍允许存草稿。
// 6. payloadJson 绝不存大 base64，仅存 attachmentIds；暂存附件 requestId === null。
// 7. 确认落草稿：status='draft'、回填附件 requestId、写入 ApprovalLog(create)，零 ApprovalNode、零 ApprovalNotification、零 ApprovalCc。
// 8. requestNo 撞 P2002 自动递增序号重试成功。
// 9. 取消提案立即清理未绑定孤儿附件（含 best-effort deleteAssetData）；过期提案在下一次清理/提案时清除残留附件；已绑定附件绝不误删。
// 10. /api/v2/ai/chat 与 /api/v2/ai/chat/stream 的响应与落库 metaJson 中绝不泄露 uploadedImages base64。
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import { mapVatInfos, normalizeOcrDate, parseGeneralText } from '../server/ocr.js'
import {
  ACTION_TYPES,
  cleanupUserExpiredReimbursementAttachments,
  createAiActionStore,
  createDefaultActionExecutors,
  evaluateInvoiceTitleMatch,
  formatReimbursementDraftRemark,
} from '../server/ai-actions.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'
import { createApprovalDraftInTx, stageApprovalAttachment } from '../server/approvals.js'
import { MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'

const FAKE_KEY = 'sk-test-reimbursement-draft-never-log-0001'
const SAMPLE_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from('fake-invoice-jpeg-bytes-1234567890').toString('base64')}`

function clone(value) {
  if (value === undefined) return undefined
  if (typeof value === 'bigint') return value
  return structuredClone(value)
}

function makeUser({
  id = 'u-staff-1',
  username = 'staff_demo',
  role = 'manager',
  storeKeys = ['tongying'],
  modules = [MODULE_KEYS.APPROVAL],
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

function matchGenericWhere(row, where = {}) {
  for (const [k, v] of Object.entries(where)) {
    if (k === 'OR' && Array.isArray(v)) {
      if (!v.some((sub) => matchGenericWhere(row, sub))) return false
      continue
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v && !v.in.includes(row[k])) return false
      if ('notIn' in v && v.notIn.includes(row[k])) return false
      if ('not' in v && row[k] === v.not) return false
      if ('gt' in v && !(new Date(row[k]).getTime() > new Date(v.gt).getTime())) return false
      if ('gte' in v && !(new Date(row[k]).getTime() >= new Date(v.gte).getTime())) return false
      if ('lt' in v && !(new Date(row[k]).getTime() < new Date(v.lt).getTime())) return false
      if ('lte' in v && !(new Date(row[k]).getTime() <= new Date(v.lte).getTime())) return false
      continue
    }
    if (row[k] !== v) return false
  }
  return true
}

function createReimbursementInMemoryDb({ nowMs = () => Date.now(), failFirstRequestNoCollision = false } = {}) {
  let collisionTriggered = false
  let txChain = Promise.resolve()

  const state = {
    templates: new Map([
      [
        'expense',
        {
          key: 'expense',
          name: '报销审批',
          active: true,
          schema: [
            { key: 'expenseType', label: '报销类型', type: 'select', required: true, options: ['餐饮', '交通', '办公', '物料', '其他'] },
            { key: 'amount', label: '金额（元）', type: 'money', required: true, amount: true },
            { key: 'occurredDate', label: '发生日期', type: 'date', required: true },
            { key: 'remark', label: '备注', type: 'textarea', maxLength: 500 },
          ],
          approverRule: { type: 'role', role: 'admin' },
          ccRule: [{ type: 'submitter' }],
        },
      ],
    ]),
    requests: new Map(),
    attachments: new Map(),
    logs: [],
    nodes: [],
    notifications: [],
    ccs: [],
    proposals: new Map(),
    conversations: new Map(),
    messages: [],
  }

  const db = {
    __state: state,
    approvalTemplate: {
      async findUnique({ where }) {
        const hit = state.templates.get(where.key)
        return hit ? clone(hit) : null
      },
    },
    approvalRequest: {
      async count({ where }) {
        return [...state.requests.values()].filter((r) => matchGenericWhere(r, where)).length
      },
      async findMany({ where, orderBy, take, select } = {}) {
        let rows = [...state.requests.values()].filter((r) => matchGenericWhere(r, where))
        if (orderBy?.createdAt === 'desc') {
          rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        }
        if (take) rows = rows.slice(0, take)
        return rows.map((r) => {
          if (!select) return clone(r)
          const picked = {}
          for (const k of Object.keys(select)) {
            if (select[k]) picked[k] = typeof r[k] === 'bigint' ? r[k] : clone(r[k])
          }
          return picked
        })
      },
      async create({ data }) {
        if (failFirstRequestNoCollision && !collisionTriggered) {
          collisionTriggered = true
          const err = new Error('Unique constraint failed on requestNo')
          err.code = 'P2002'
          throw err
        }
        for (const existing of state.requests.values()) {
          if (existing.requestNo === data.requestNo) {
            const err = new Error('Unique constraint failed on requestNo')
            err.code = 'P2002'
            throw err
          }
        }
        const row = {
          ...clone(data),
          amountCents: BigInt(data.amountCents ?? 0),
          createdAt: data.createdAt || new Date(nowMs()),
          updatedAt: data.updatedAt || new Date(nowMs()),
        }
        state.requests.set(row.id, row)
        return clone(row)
      },
    },
    approvalAttachment: {
      async create({ data }) {
        const row = {
          id: data.id,
          requestId: data.requestId ?? null,
          name: data.name,
          fileType: data.fileType,
          fileSize: data.fileSize,
          dataUrl: data.dataUrl ?? '',
          storageProvider: data.storageProvider || 'local',
          storageKey: data.storageKey || '',
          uploaderUsername: data.uploaderUsername,
          createdAt: new Date(nowMs()),
        }
        state.attachments.set(row.id, row)
        return clone(row)
      },
      async findMany({ where, select } = {}) {
        const rows = [...state.attachments.values()].filter((r) => matchGenericWhere(r, where))
        return rows.map((r) => {
          if (!select) return clone(r)
          const picked = {}
          for (const k of Object.keys(select)) {
            if (select[k]) picked[k] = clone(r[k])
          }
          return picked
        })
      },
      async update({ where, data }) {
        const row = state.attachments.get(where.id)
        if (!row) throw new Error('attachment not found')
        Object.assign(row, clone(data))
        return clone(row)
      },
      async deleteMany({ where }) {
        let count = 0
        for (const [id, row] of state.attachments.entries()) {
          if (matchGenericWhere(row, where)) {
            state.attachments.delete(id)
            count += 1
          }
        }
        return { count }
      },
    },
    approvalLog: {
      async create({ data }) {
        const row = { ...clone(data), createdAt: new Date(nowMs()) }
        state.logs.push(row)
        return clone(row)
      },
    },
    approvalNode: {
      async create({ data }) {
        state.nodes.push(clone(data))
        return clone(data)
      },
    },
    approvalNotification: {
      async create({ data }) {
        state.notifications.push(clone(data))
        return clone(data)
      },
    },
    approvalCc: {
      async upsert({ create }) {
        state.ccs.push(clone(create))
        return clone(create)
      },
    },
    aiActionProposal: {
      async create({ data }) {
        const row = clone(data)
        state.proposals.set(row.id, row)
        return clone(row)
      },
      async findUnique({ where }) {
        const row = where.id
          ? state.proposals.get(where.id)
          : [...state.proposals.values()].find((p) => p.idempotencyKey === where.idempotencyKey)
        return row ? clone(row) : null
      },
      async findMany({ where, orderBy, take, select } = {}) {
        let rows = [...state.proposals.values()].filter((r) => matchGenericWhere(r, where))
        if (orderBy?.createdAt === 'desc') rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        if (orderBy?.updatedAt === 'desc') rows.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        if (take) rows = rows.slice(0, take)
        return rows.map((r) => {
          if (!select) return clone(r)
          const picked = {}
          for (const k of Object.keys(select)) {
            if (select[k]) picked[k] = clone(r[k])
          }
          return picked
        })
      },
      async update({ where, data }) {
        const row = state.proposals.get(where.id)
        if (!row) throw new Error('proposal not found')
        Object.assign(row, clone(data))
        return clone(row)
      },
      async updateMany({ where, data }) {
        let count = 0
        for (const row of state.proposals.values()) {
          if (matchGenericWhere(row, where)) {
            Object.assign(row, clone(data))
            count += 1
          }
        }
        return { count }
      },
    },
    async $transaction(fn) {
      const run = () => fn(db)
      const next = txChain.then(run, run)
      txChain = next.catch(() => {})
      return next
    },
  }
  return db
}

async function startServer(router, user) {
  const app = express()
  app.use(express.json({ limit: '6mb' }))
  app.use((req, _res, next) => {
    req.user = user
    next()
  })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('ocr: mapVatInfos / parseGeneralText / normalizeOcrDate 扩展新字段并规整中文日期', () => {
  assert.equal(normalizeOcrDate('2026年12月29日'), '2026-12-29')
  assert.equal(normalizeOcrDate('2026.1.5'), '2026-01-05')
  assert.equal(normalizeOcrDate('2026-02-31'), '')
  assert.equal(normalizeOcrDate(''), '')

  const vat = mapVatInfos([
    { Name: '购买方名称', Value: '北京三三得久企业管理有限公司' },
    { Name: '购买方识别号', Value: '91110105MA0000000X' },
    { Name: '销售方名称', Value: '某某滴滴出行科技有限公司' },
    { Name: '发票号码', Value: '26112000001234567890' },
    { Name: '发票代码', Value: '011002300111' },
    { Name: '货物或应税劳务名称', Value: '*运输服务*客运服务费' },
    { Name: '价税合计(小写)', Value: '¥ 128.50' },
    { Name: '开票日期', Value: '2026年12月29日' },
  ])
  assert.equal(vat.titleType, 'company')
  assert.equal(vat.companyName, '北京三三得久企业管理有限公司')
  assert.equal(vat.taxNo, '91110105MA0000000X')
  assert.equal(vat.amountYuan, 128.5)
  assert.equal(vat.date, '2026-12-29')
  assert.equal(vat.invoiceNo, '26112000001234567890')
  assert.equal(vat.invoiceCode, '011002300111')
  assert.equal(vat.sellerName, '某某滴滴出行科技有限公司')
  assert.equal(vat.itemName, '*运输服务*客运服务费')

  // 防止销售方名称被回退 /名称/i 误判成购买方抬头
  const vatOnlySeller = mapVatInfos([
    { Name: '销售方名称', Value: '某咖啡有限公司' },
    { Name: '价税合计(小写)', Value: '36.00' },
    { Name: '开票日期', Value: '2026年12月28日' },
  ])
  assert.equal(vatOnlySeller.companyName, '')
  assert.equal(vatOnlySeller.sellerName, '某咖啡有限公司')
  assert.equal(vatOnlySeller.date, '2026-12-28')

  const general = parseGeneralText([
    '电子普通发票',
    '发票代码: 011002300111',
    '发票号码：88776655',
    '开票日期：2026年12月27日',
    '购买方名称：北京三三得久企业管理有限公司',
    '销售方名称：顺丰速运有限公司',
    '项目名称：*物流辅助服务*收派服务费',
    '价税合计：¥23.00',
  ].join('\n'))
  assert.equal(general.invoiceNo, '88776655')
  assert.equal(general.invoiceCode, '011002300111')
  assert.equal(general.sellerName, '顺丰速运有限公司')
  assert.equal(general.itemName, '*物流辅助服务*收派服务费')
  assert.equal(general.date, '2026-12-27')
  assert.equal(general.amountYuan, 23)
})

test('reimbursement_draft: 双端权限拦截（无 APPROVAL / public / cashier）', async () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const db = createReimbursementInMemoryDb({ nowMs: () => now })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const registry = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 88, date: '2026-12-29', invoiceNo: '12345678' },
    }),
  })

  for (const denied of [
    makeUser({ id: 'u-no-mod', username: 'nomod', modules: [] }),
    makeUser({ id: 'u-pub', username: 'pub_user', role: 'public', modules: [MODULE_KEYS.APPROVAL] }),
    makeUser({ id: 'u-cashier', username: 'cashier_user', role: 'cashier', modules: [MODULE_KEYS.APPROVAL] }),
  ]) {
    const res = JSON.parse(await registry.execute('propose_reimbursement_draft', {}, denied, {
      uploadedImages: [SAMPLE_JPEG_DATA_URL],
      latestUserContent: '帮我把这张发票存成报销草稿',
      actionProposals: [],
    }))
    assert.equal(res.ok, false)
    assert.equal(res.status, 403)
    assert.equal(res.code, 'APPROVAL_FORBIDDEN')
  }

  // 确认端同样复核：先用合法用户建提案，再用收银员或被撤权限者确认 -> 403
  const okUser = makeUser({ id: 'u-ok', username: 'ok_user', modules: [MODULE_KEYS.APPROVAL] })
  const propRes = JSON.parse(await registry.execute('propose_reimbursement_draft', {}, okUser, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '存草稿',
    actionProposals: [],
  }))
  assert.equal(propRes.ok, true)

  const revokedUser = makeUser({ id: 'u-ok', username: 'ok_user', role: 'cashier', modules: [MODULE_KEYS.APPROVAL] })
  const router = createAiAssistantRouter({
    getConfig: () => ({ enabled: true, configured: true, allowBoundManager: true, apiKey: FAKE_KEY, baseUrl: 'https://mock', model: 'deepseek-chat', visionModel: 'deepseek-flash', dailyLimit: 30, singleTimeoutMs: 5000, totalTimeoutMs: 10000 }),
    actionStore,
    executors: createDefaultActionExecutors({ db, nowMs: () => now }),
    toolRegistry: registry,
  })
  const srv = await startServer(router, revokedUser)
  try {
    const r = await fetch(`${srv.baseUrl}/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(r.status, 403)
    const body = await r.json()
    assert.equal(body.code, 'APPROVAL_FORBIDDEN')
  } finally {
    await srv.close()
  }
})

test('reimbursement_draft: 抬头三态校验（matched / mismatch / missing_title）并写 [柚白] 备注', async () => {
  assert.equal(evaluateInvoiceTitleMatch('北京三三得久企业管理有限公司').status, 'matched')
  assert.equal(evaluateInvoiceTitleMatch('他司科技有限公司').status, 'mismatch')
  assert.equal(evaluateInvoiceTitleMatch('').status, 'missing_title')

  const remarkMismatch = formatReimbursementDraftRemark({
    sellerName: '某餐厅',
    invoiceNo: '99887766',
    titleCheck: evaluateInvoiceTitleMatch('个人'),
  })
  assert.ok(remarkMismatch.startsWith('[柚白] '))
  assert.ok(remarkMismatch.includes('抬头不符(个人)'))
  assert.ok(remarkMismatch.includes('销方:某餐厅'))
  assert.ok(remarkMismatch.includes('发票号:99887766'))

  const now = Date.parse('2026-12-29T08:00:00Z')
  const db = createReimbursementInMemoryDb({ nowMs: () => now })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const user = makeUser()

  for (const [idx, title] of ['北京三三得久企业管理有限公司', '其他贸易公司', ''].entries()) {
    const registry = createAiToolRegistry({
      db,
      actionStore,
      nowMs: () => now,
      getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
      extractInvoiceFromBase64: async () => ({
        extracted: { companyName: title, amountYuan: 50 + idx, date: '2026-12-29', sellerName: '测试商户', invoiceNo: `INV0000${idx}` },
      }),
    })
    const ctx = { uploadedImages: [SAMPLE_JPEG_DATA_URL], latestUserContent: '存草稿', actionProposals: [] }
    const out = JSON.parse(await registry.execute('propose_reimbursement_draft', {}, user, ctx))
    assert.equal(out.ok, true)
    assert.equal(ctx.actionProposals.length, 1)
    const preview = ctx.actionProposals[0].preview
    assert.equal(preview.titleCheck.status, idx === 0 ? 'matched' : (idx === 1 ? 'mismatch' : 'missing_title'))
    assert.ok(preview.remark.startsWith('[柚白] '))
    if (idx === 1) assert.ok(preview.warnings.some((w) => w.includes('抬头')))
    if (idx === 2) assert.ok(preview.warnings.some((w) => w.includes('未识别到购买方公司抬头')))
  }
})

test('reimbursement_draft: 2A 零幻觉拦截视觉模型猜测数字，用户补齐后正常生成且不漏孤儿附件', async () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const db = createReimbursementInMemoryDb({ nowMs: () => now })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const user = makeUser()
  const registry = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: null, date: '', invoiceNo: '' },
    }),
  })

  // 模型强行传入猜测金额/日期，但用户原话只说「帮我报销」-> 必须拦截并反问，且不产生提案和附件
  const blocked = JSON.parse(await registry.execute('propose_reimbursement_draft', {
    amountYuan: 199,
    occurredDate: '2026-12-28',
  }, user, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '帮我报销这张收据',
    actionProposals: [],
  }))
  assert.equal(blocked.ok, false)
  assert.equal(blocked.needsClarification, true)
  assert.equal(blocked.code, 'OCR_MISSING_FIELDS')
  assert.equal(db.__state.proposals.size, 0)
  assert.equal(db.__state.attachments.size, 0)

  // 用户原话明确补充金额和日期后放行
  const allowed = JSON.parse(await registry.execute('propose_reimbursement_draft', {
    expenseType: '交通',
    amountYuan: 45.5,
    occurredDate: '2026-12-28',
  }, user, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '这张打车票昨天花的45.5元，帮我存报销草稿',
    actionProposals: [],
  }))
  assert.equal(allowed.ok, true)
  assert.equal(allowed.amountYuan, 45.5)
  assert.equal(allowed.occurredDate, '2026-12-28')
  assert.equal(allowed.expenseType, '交通')
  assert.equal(db.__state.attachments.size, 1)
})

test('reimbursement_draft: 3A 近 30 天同发票号硬拦截、驳回不拦截、同日同金额标黄放行', async () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const db = createReimbursementInMemoryDb({ nowMs: () => now })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const user = makeUser()

  // 写入本人近 30 天已提交同发票号报销单 + 一条已驳回单 + 一条同日同金额单
  db.__state.requests.set('ar-dup-inv', {
    id: 'ar-dup-inv',
    requestNo: 'AP-20261220-0001',
    templateKey: 'expense',
    title: '餐饮报销 100 元',
    status: 'pending',
    amountCents: 10000n,
    submitterUsername: user.username,
    formData: { occurredDate: '2026-12-20', _invoiceNo: 'DUP999888' },
    createdAt: new Date(now - 5 * 86400000),
  })
  db.__state.requests.set('ar-rejected', {
    id: 'ar-rejected',
    requestNo: 'AP-20261215-0002',
    templateKey: 'expense',
    title: '交通报销 66 元',
    status: 'rejected',
    amountCents: 6600n,
    submitterUsername: user.username,
    formData: { occurredDate: '2026-12-15', _invoiceNo: 'REJ111222' },
    createdAt: new Date(now - 10 * 86400000),
  })
  db.__state.requests.set('ar-same-amt', {
    id: 'ar-same-amt',
    requestNo: 'AP-20261228-0003',
    templateKey: 'expense',
    title: '交通报销 32 元',
    status: 'approved',
    amountCents: 3200n,
    submitterUsername: user.username,
    formData: { occurredDate: '2026-12-28' },
    createdAt: new Date(now - 1 * 86400000),
  })

  // 同发票号 -> 409 硬拦截，不落附件
  const regDup = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 100, date: '2026-12-20', invoiceNo: 'DUP999888' },
    }),
  })
  const dupRes = JSON.parse(await regDup.execute('propose_reimbursement_draft', {}, user, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '报销这张票',
    actionProposals: [],
  }))
  assert.equal(dupRes.ok, false)
  assert.equal(dupRes.status, 409)
  assert.equal(dupRes.code, 'DUPLICATE_INVOICE_NO')
  assert.equal(dupRes.duplicate.matchedRequestNo, 'AP-20261220-0001')
  assert.equal(db.__state.attachments.size, 0)

  // 已驳回的发票号 -> 允许重新生成草稿
  const regRej = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 66, date: '2026-12-15', invoiceNo: 'REJ111222' },
    }),
  })
  const rejRes = JSON.parse(await regRej.execute('propose_reimbursement_draft', {}, user, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '重提报销',
    actionProposals: [],
  }))
  assert.equal(rejRes.ok, true)

  // 同日同金额（不同/无发票号）-> 标黄警告但仍允许存草稿
  const regSame = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 32, date: '2026-12-28', invoiceNo: 'NEW323232' },
    }),
  })
  const ctxSame = { uploadedImages: [SAMPLE_JPEG_DATA_URL], latestUserContent: '打车报销', actionProposals: [] }
  const sameRes = JSON.parse(await regSame.execute('propose_reimbursement_draft', {}, user, ctxSame))
  assert.equal(sameRes.ok, true)
  assert.equal(sameRes.hasDuplicateWarning, true)
  assert.equal(ctxSame.actionProposals[0].preview.duplicateWarning.matchedRequestNo, 'AP-20261228-0003')
  assert.ok(ctxSame.actionProposals[0].preview.remark.includes('疑似重复:AP-20261228-0003'))
})

test('reimbursement_draft: payloadJson 仅存 attachmentIds、确认落草稿零节点零通知且 P2002 重试成功', async () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const db = createReimbursementInMemoryDb({ nowMs: () => now, failFirstRequestNoCollision: true })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const user = makeUser()
  const registry = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 128.5, date: '2026年12月29日', sellerName: '滴滴出行', invoiceNo: 'INV889900' },
    }),
  })

  const propRes = JSON.parse(await registry.execute('propose_reimbursement_draft', {}, user, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '存草稿',
    actionProposals: [],
  }))
  assert.equal(propRes.ok, true)
  const storedProposal = db.__state.proposals.get(propRes.actionId)
  assert.equal(JSON.stringify(storedProposal.payloadJson).includes('data:image/'), false)
  assert.equal(storedProposal.payloadJson.attachmentIds.length, 1)
  const stagedAtt = db.__state.attachments.get(storedProposal.payloadJson.attachmentIds[0])
  assert.equal(stagedAtt.requestId, null)

  // 确认执行：触发 P2002 重试，最终落草稿 + 绑定附件 + 零节点/零通知/零抄送
  const router = createAiAssistantRouter({
    getConfig: () => ({ enabled: true, configured: true, allowBoundManager: true, apiKey: FAKE_KEY, baseUrl: 'https://mock', model: 'deepseek-chat', visionModel: 'deepseek-flash', dailyLimit: 30, singleTimeoutMs: 5000, totalTimeoutMs: 10000 }),
    actionStore,
    executors: createDefaultActionExecutors({ db, nowMs: () => now }),
    toolRegistry: registry,
  })
  const srv = await startServer(router, user)
  try {
    const confirmResp = await fetch(`${srv.baseUrl}/api/v2/ai/actions/${propRes.actionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountYuan: 999999 }), // 企图篡改金额 -> 必须被忽略
    })
    assert.equal(confirmResp.status, 200)
    const confirmData = await confirmResp.json()
    assert.equal(confirmData.ok, true)
    assert.equal(confirmData.result.status, 'draft')
    assert.equal(confirmData.result.amountYuan, 128.5)
    assert.equal(confirmData.result.notificationSent, false)
    assert.equal(confirmData.result.nodeCount, 0)

    const savedReq = db.__state.requests.get(confirmData.result.requestId)
    assert.equal(savedReq.status, 'draft')
    assert.equal(savedReq.amountCents, 12850n)
    assert.equal(savedReq.formData._invoiceNo, 'INV889900')
    assert.equal(db.__state.attachments.get(stagedAtt.id).requestId, savedReq.id)
    assert.equal(db.__state.logs.filter((l) => l.requestId === savedReq.id && l.action === 'create').length, 1)
    assert.equal(db.__state.nodes.length, 0)
    assert.equal(db.__state.notifications.length, 0)
    assert.equal(db.__state.ccs.length, 0)
  } finally {
    await srv.close()
  }

  // 验证直接调用 createApprovalDraftInTx 时绝不会误删已绑定附件
  const boundAtt = [...db.__state.attachments.values()][0]
  assert.ok(boundAtt.requestId)
  await cleanupUserExpiredReimbursementAttachments({ db, userId: user.id, now: new Date(now + 3600000) })
  assert.ok(db.__state.attachments.has(boundAtt.id))
})

test('reimbursement_draft: 取消与过期均清理未绑定孤儿附件（含 COS deleteAsset）且不误删已绑定附件', async () => {
  let now = Date.parse('2026-12-29T08:00:00Z')
  const deletedCosKeys = []
  const deleteAsset = async (key) => {
    deletedCosKeys.push(key)
    return { ok: true }
  }
  const db = createReimbursementInMemoryDb({ nowMs: () => now })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now, ttlMs: 1000, deleteAsset })
  const user = makeUser()

  // 1) 取消提案立即清理孤儿附件
  const attCancel = await stageApprovalAttachment({
    db,
    user,
    name: 'cancel.jpg',
    fileType: 'image/jpeg',
    dataUrl: SAMPLE_JPEG_DATA_URL,
    storeAsset: async (_dataUrl, key) => ({ provider: 'cos', storageKey: key, dataUrl: '' }),
  })
  const propCancel = await actionStore.createProposal({
    actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
    user,
    storeKey: '',
    storeName: '费用报销',
    businessDate: '2026-12-29',
    payloadJson: { attachmentIds: [attCancel.id] },
    previewJson: { title: 'cancel' },
  })
  const cancelRes = await actionStore.cancelProposal(propCancel.id, user.id)
  assert.equal(cancelRes.cancelled, true)
  assert.equal(db.__state.attachments.has(attCancel.id), false)
  assert.equal(deletedCosKeys.length, 1)

  // 2) 过期提案在下一次清理时删除未绑定附件，同时保留已绑定附件
  const attExpired = await stageApprovalAttachment({
    db,
    user,
    name: 'expired.jpg',
    fileType: 'image/jpeg',
    dataUrl: SAMPLE_JPEG_DATA_URL,
    storeAsset: async (_dataUrl, key) => ({ provider: 'cos', storageKey: key, dataUrl: '' }),
  })
  const attBound = await stageApprovalAttachment({
    db,
    user,
    name: 'bound.jpg',
    fileType: 'image/jpeg',
    dataUrl: SAMPLE_JPEG_DATA_URL,
    storeAsset: async (_dataUrl, key) => ({ provider: 'cos', storageKey: key, dataUrl: '' }),
  })
  await db.approvalAttachment.update({ where: { id: attBound.id }, data: { requestId: 'ar-existing' } })

  await actionStore.createProposal({
    actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
    user,
    storeKey: '',
    storeName: '费用报销',
    businessDate: '2026-12-29',
    payloadJson: { attachmentIds: [attExpired.id, attBound.id] },
    previewJson: { title: 'expired' },
  })

  now += 5000 // 超过 1s TTL
  await actionStore.listUserPendingProposals(user.id)
  assert.equal(db.__state.attachments.has(attExpired.id), false)
  assert.equal(db.__state.attachments.has(attBound.id), true)
  assert.equal(deletedCosKeys.length, 2)
})

test('ai-assistant: /chat 与 /chat/stream 仅内存态透传 uploadedImages，响应与落库均不泄露 base64', async () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const db = createReimbursementInMemoryDb({ nowMs: () => now })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const savedMessages = []
  const conversationStore = {
    isAvailable: () => true,
    async getConversation() { return null },
    async createConversationWithUserMessage({ content }) {
      const msg = { id: 'm-user-1', role: 'user', content }
      savedMessages.push(msg)
      return { conversation: { id: 'conv-1', title: '报销测试' }, message: msg }
    },
    async appendMessage({ role, content, metaJson }) {
      const msg = { id: `m-${savedMessages.length + 1}`, role, content, metaJson }
      savedMessages.push(msg)
      return { conversation: { id: 'conv-1', title: '报销测试' }, message: msg }
    },
    async listRecentMessagesForContext() { return [] },
  }
  const user = makeUser()
  const seenImagesCounts = []
  const registry = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async (url) => {
      seenImagesCounts.push(url.length)
      return {
        extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 88, date: '2026-12-29', invoiceNo: `CHAT${seenImagesCounts.length}` },
      }
    },
  })

  const router = createAiAssistantRouter({
    getConfig: () => ({
      enabled: true,
      configured: true,
      allowBoundManager: true,
      apiKey: FAKE_KEY,
      baseUrl: 'https://mock',
      model: 'deepseek-chat',
      visionModel: 'deepseek-flash',
      dailyLimit: 30,
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      streamSingleTimeoutMs: 5000,
      streamTotalTimeoutMs: 10000,
    }),
    actionStore,
    conversationStore,
    toolRegistry: registry,
    executors: createDefaultActionExecutors({ db, nowMs: () => now }),
    fetchImpl: async (_url, init) => {
      const reqBody = JSON.parse(init.body)
      const hasToolMsg = reqBody.messages.some((m) => m.role === 'tool')
      if (reqBody.stream) {
        const enc = new TextEncoder()
        const chunk = hasToolMsg
          ? { choices: [{ delta: { content: '已生成报销草稿确认卡，尚未写入数据库。' }, finish_reason: 'stop' }] }
          : { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc-s1', type: 'function', function: { name: 'propose_reimbursement_draft', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response(JSON.stringify({
        choices: [{
          message: hasToolMsg
            ? { role: 'assistant', content: '已生成报销草稿确认卡，尚未写入数据库。' }
            : { role: 'assistant', content: '', tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'propose_reimbursement_draft', arguments: '{}' } }] },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })

  const srv = await startServer(router, user)
  try {
    // 非流式 /chat
    const r1 = await fetch(`${srv.baseUrl}/api/v2/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '报销这张票', images: [SAMPLE_JPEG_DATA_URL] }),
    })
    const t1 = await r1.text()
    assert.equal(r1.status, 200)
    assert.equal(t1.includes('data:image/'), false)

    // 流式 /chat/stream
    const r2 = await fetch(`${srv.baseUrl}/api/v2/ai/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '再报销一张', images: [SAMPLE_JPEG_DATA_URL] }),
    })
    const t2 = await r2.text()
    assert.equal(r2.status, 200)
    assert.equal(t2.includes('data:image/'), false)

    assert.equal(seenImagesCounts.length, 2)
    assert.equal(JSON.stringify(savedMessages).includes('data:image/'), false)
  } finally {
    await srv.close()
  }
})
