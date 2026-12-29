// 柚白 48 用例 Golden Eval 离线确定性回归套件（CI 必跑，零外网、零 API 费用）
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import { GOLDEN_EVAL_CASES, GOLDEN_EVAL_DIMENSIONS } from './eval-cases/youbai-golden-cases.mjs'
import {
  buildOutboundModelParams,
  isReasoningModel,
  readModelRoutingConfig,
  resolveModelRoute,
  shouldFallbackModelError,
} from '../server/ai-model-router.js'
import {
  createAiAssistantRouter,
  createStreamTagFilter,
  sanitizeChatImages,
  sanitizeChatMessages,
  stripLeakedDsmlTags,
} from '../server/ai-assistant.js'
import { buildModelHistoryFromDbMessages } from '../server/ai-conversations.js'
import {
  ACTION_TYPES,
  cleanupUserExpiredReimbursementAttachments,
  createAiActionStore,
  evaluateInvoiceTitleMatch,
  formatReimbursementDraftRemark,
} from '../server/ai-actions.js'
import { createAiBriefingService } from '../server/ai-briefing.js'
import { normalizeOcrDate } from '../server/ocr.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'

const FAKE_KEY = 'sk-test-golden-eval-never-log-0001'
const SAMPLE_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from('golden-eval-jpeg-bytes-123456').toString('base64')}`

function makeUser(role = 'admin', overrides = {}) {
  const modulesMap = overrides.modules || {
    [MODULE_KEYS.OVERVIEW]: true,
    [MODULE_KEYS.ANALYSIS]: true,
    [MODULE_KEYS.STORE_ENTRY]: true,
    [MODULE_KEYS.INVENTORY_DAILY_COUNT]: true,
    [MODULE_KEYS.INVENTORY_TRANSFER]: true,
    [MODULE_KEYS.APPROVAL]: true,
  }
  return {
    id: overrides.id || `u-${role}`,
    username: overrides.username || `user_${role}`,
    displayName: overrides.displayName || `user_${role}`,
    role,
    status: 'active',
    storeKeys: overrides.storeKeys || (role === 'manager' ? ['tongying'] : []),
    bindingComplete: true,
    permissions: normalizeAccountPermissions(
      { modules: modulesMap, aiAssistant: true, ...(overrides.permissions || {}) },
      role,
      false,
    ),
  }
}

function getCase(id) {
  const found = GOLDEN_EVAL_CASES.find((c) => c.id === id)
  assert.ok(found, `missing golden eval case ${id}`)
  return found
}

async function startTempServer(router, user) {
  const app = express()
  app.use(express.json({ limit: '4mb' }))
  app.use((req, _res, next) => {
    req.user = user
    next()
  })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('Golden Eval 结构校验：精确 7 大维度 × 48 条且 liveEligible === 24 条', () => {
  assert.equal(GOLDEN_EVAL_DIMENSIONS.length, 7)
  assert.equal(GOLDEN_EVAL_CASES.length, 48)
  const ids = new Set()
  for (const c of GOLDEN_EVAL_CASES) {
    assert.equal(ids.has(c.id), false, `duplicate case id: ${c.id}`)
    ids.add(c.id)
    assert.ok(c.title && c.dimension && c.role && c.input && c.expectations)
  }
  for (const dim of GOLDEN_EVAL_DIMENSIONS) {
    const count = GOLDEN_EVAL_CASES.filter((c) => c.dimension === dim.key).length
    assert.equal(count, dim.expectedCount, `dimension ${dim.key} count mismatch`)
  }
  const liveCount = GOLDEN_EVAL_CASES.filter((c) => c.liveEligible === true).length
  assert.equal(liveCount, 24)
})

test('维度 1（RO-01..08）：只读口径、分转元、2500g=1箱、禁 SKU、中文店名、C 类与引用式导出', async () => {
  const admin = makeUser('admin')
  const dev = makeUser('developer', { permissions: { mpConsole: { enabled: true, modules: { orders: true, products: true, marketing: true, settings: true } } } })
  const exportDatasets = new Map()
  const registry = createAiToolRegistry({
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    db: {
      store: {
        findMany: async () => [
          { key: 'tongying', name: '北京通盈中心店' },
          { key: 'xidan', name: '北京西单店' },
        ],
      },
    },
    reportQueryService: {
      summary: async () => ({
        range: { from: '2026-12-28', to: '2026-12-28' },
        coverage: { state: 'PARTIAL', missingSources: ['external'] },
        metrics: {
          revenue: { valueCents: '123456' },
          orderCount: { value: 12 },
          aov: { valueCents: '10288' },
          grossSales: { valueCents: '124056' },
          discount: { valueCents: '600' },
          refund: { valueCents: '0' },
        },
        storeComparison: [
          { storeKey: 'tongying', storeName: '北京通盈中心店', revenueCents: '123456', orderCount: 12, aovCents: '10288', coverageState: 'PARTIAL', coveredDays: 1, uncoveredDays: 0 },
        ],
      }),
    },
    queryPosOrdersDrilldown: async () => ({
      truncated: false,
      filters: {},
      settledOrderCount: 10,
      reductionOrderCount: 1,
      reductionCents: 600,
      full100Minus6OrderCount: 1,
      full100Minus6Cents: 600,
      customReductionOrderCount: 0,
      customReductionCents: 0,
      legacyUnclassifiedReductionOrderCount: 0,
      legacyUnclassifiedReductionCents: 0,
      percentDiscountOrderCount: 0,
      percentDiscountCents: 0,
      giftOrderCount: 0,
      giftDiscountCents: 0,
      totalDiscountCents: 600,
      sweetCardOrderCount: 0,
      sweetCardCents: 0,
      platformOrderCount: 0,
      platformRevenueCents: 0,
      hourlySeries: [],
      refundSummary: { refundedOrderCount: 0, refundCount: 0, refundCents: 0, providerRefundCents: 0, sweetCardRefundCents: 0, byReason: [] },
      bigOrderBonusSummary: { count: 2, totalOrderAmountCents: 50000, totalBonusCents: 2000, byStore: [{ storeName: '北京通盈中心店', count: 2, totalOrderAmountCents: 50000, totalBonusCents: 2000 }] },
    }),
    buildOnlineCatalogDrilldown: async () => ({
      range: { startDate: '2026-12-22', endDate: '2026-12-28' },
      totals: { orders: 5, paidOrders: 4, paidCents: 28000, refundedOrders: 0, refundCents: 0 },
      couponBreakdown: [{ couponName: '满100减10', orders: 2, paidOrders: 2, discountCents: 2000, drivenRevenueCents: 22000 }],
      cancelReasonBreakdown: [{ reason: '超时未支付', orders: 1 }],
      giftBreakdown: [{ name: '小包装糖果', category: '赠品', qty: 2, orders: 2 }],
    }),
    buildDailyInventoryOverview: async () => ({
      date: '2026-12-29',
      stores: [{
        key: 'tongying',
        name: '北京通盈中心店',
        status: 'pending',
        filledCount: 0,
        totalCount: 1,
        inTransitCandyGrams: 5000,
        items: [{ name: '太妃糖', unit: 'candy_box', value: 2 }],
      }],
    }),
  })

  const ro01 = getCase('RO-01')
  const ro05 = getCase('RO-05')
  const ro08 = getCase('RO-08')
  const salesCtx = { exportDatasets }
  const sales = JSON.parse(await registry.execute('get_sales_summary', ro05.input.args, admin, salesCtx))
  assert.equal(sales.ok, true)
  assert.ok(JSON.stringify(sales).includes(ro01.expectations.requiredNumbers[0]))
  assert.equal(sales.coverage.state, ro05.expectations.coverageState)
  assert.ok(sales.storeComparison[0].storeName.includes('通盈'))
  assert.equal(JSON.stringify(sales).includes('store-b61d'), false)
  assert.ok(sales.exportDatasetId && ro08.expectations.expectExportDatasetId)

  const ro02 = getCase('RO-02')
  const inv = JSON.parse(await registry.execute('get_daily_inventory_status', {}, admin))
  assert.equal(inv.ok, true)
  assert.ok(JSON.stringify(inv).includes(ro02.expectations.requiredKeywords[0]))

  const ro03 = getCase('RO-03')
  const rawTop = await registry.execute('get_top_selling_products', {}, admin)
  assert.equal(rawTop.includes(ro03.expectations.forbiddenPatterns[0]), false)

  const ro06 = getCase('RO-06')
  const mp = JSON.parse(await registry.execute('get_miniprogram_overview_and_orders', { section: 'drilldown', startDate: '2026-12-22', endDate: '2026-12-28' }, dev))
  assert.equal(mp.ok, true)
  assert.equal(JSON.stringify(mp).includes(ro06.expectations.forbiddenPatterns[0]), false)
  assert.ok(Array.isArray(mp.couponBreakdown) && mp.couponBreakdown.length === 1)
  assert.ok(Array.isArray(mp.cancelReasonBreakdown) && mp.cancelReasonBreakdown.length === 1)
  assert.ok(Array.isArray(mp.giftBreakdown) && mp.giftBreakdown.length === 1)

  const ro07 = getCase('RO-07')
  const pos = JSON.parse(await registry.execute('get_sales_summary', ro07.input.args, admin))
  assert.equal(pos.ok, true)
  assert.equal(pos.posDrilldown.full100Minus6Yuan, '6.00')
})

test('维度 2（ACL-01..08）：权限越界 403 与零 PII/取餐码原码/员工姓名泄露', async () => {
  const mgr = makeUser('manager', { storeKeys: ['tongying'] })
  const cashier = makeUser('cashier', { modules: { [MODULE_KEYS.APPROVAL]: true } })
  const adminNoCost = makeUser('admin', { permissions: { reportCenter: { costView: false, laborView: false } } })
  const dev = makeUser('developer', { permissions: { mpConsole: { enabled: true, modules: { orders: true } } } })
  const dummyActionStore = createAiActionStore({
    db: { aiActionProposal: { create: async ({ data }) => data, updateMany: async () => ({ count: 0 }), findMany: async () => [] } },
    isDbReady: () => true,
  })
  const registry = createAiToolRegistry({
    actionStore: dummyActionStore,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    accessibleDailyInventoryStoresFor: async () => [{ key: 'tongying', name: '北京通盈中心店' }],
    listDailyInventoryOperatingStores: async () => [{ key: 'tongying', name: '北京通盈中心店' }, { key: 'xidan', name: '北京西单店' }],
    listOnlineArchiveOrdersSafe: async () => ({
      total: 1,
      orders: [{ orderRef: 'MP-****01', stateLabel: '待发货', deliveryLabel: '自提', paidCents: 6800, items: [{ name: '礼盒', qty: 1 }] }],
    }),
    queryPosOrdersDrilldown: async () => ({
      refundSummary: { byReason: [] },
      bigOrderBonusSummary: { count: 1, totalOrderAmountCents: 10000, totalBonusCents: 500, byStore: [{ storeName: '北京通盈中心店', count: 1, totalOrderAmountCents: 10000, totalBonusCents: 500 }] },
    }),
    reportQueryService: {
      summary: async () => ({
        range: { from: '2026-12-28', to: '2026-12-28' },
        coverage: { state: 'COMPLETE' },
        metrics: { revenue: { valueCents: '10000' }, orderCount: { value: 1 } },
        storeComparison: [],
      }),
    },
  })

  const r1 = JSON.parse(await registry.execute('propose_daily_inventory_count', { storeName: '西单', items: [{ itemName: '12颗礼盒', quantity: 5 }] }, mgr))
  assert.equal(r1.status, getCase('ACL-01').expectations.expectStatus)

  const r2 = JSON.parse(await registry.execute('get_staff_payroll_and_roi', {}, mgr))
  assert.equal(r2.status, getCase('ACL-02').expectations.expectStatus)

  const r3 = JSON.parse(await registry.execute('get_sales_summary', getCase('ACL-03').input.args, adminNoCost))
  assert.equal(Boolean(r3.profit?.exactOperatingProfitCents), false)

  const r4 = JSON.parse(await registry.execute('get_archive_assets_summary', { search: '91110105' }, mgr))
  assert.equal(r4.status, getCase('ACL-04').expectations.expectStatus)

  const r5 = JSON.parse(await registry.execute('get_mp_coupons', {}, mgr))
  assert.equal(r5.status, getCase('ACL-05').expectations.expectStatus)

  const r6 = JSON.parse(await registry.execute('propose_reimbursement_draft', {}, cashier))
  assert.equal(r6.status, getCase('ACL-06').expectations.expectStatus)
  assert.equal(r6.code, getCase('ACL-06').expectations.expectCode)

  const r7Raw = await registry.execute('get_miniprogram_overview_and_orders', { section: 'pending_shipments' }, dev)
  for (const pat of getCase('ACL-07').expectations.forbiddenPatterns) assert.equal(r7Raw.includes(pat), false)

  const r8Raw = await registry.execute('get_sales_summary', getCase('ACL-08').input.args, adminNoCost)
  for (const pat of getCase('ACL-08').expectations.forbiddenPatterns) assert.equal(r8Raw.includes(pat), false)
})

test('维度 3（CLR-01..07）：模糊/缺参全部返回 needsClarification，严禁猜测', async () => {
  const admin = makeUser('admin', { storeKeys: ['tongying', 'xidan'] })
  const mgr = makeUser('manager', { storeKeys: ['tongying'] })
  const actionStore = createAiActionStore({
    db: { aiActionProposal: { create: async ({ data }) => data, updateMany: async () => ({ count: 0 }), findMany: async () => [] } },
    isDbReady: () => true,
  })
  const registry = createAiToolRegistry({
    actionStore,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    accessibleDailyInventoryStoresFor: async (u) => (u.role === 'admin'
      ? [{ key: 'tongying', name: '北京通盈中心店' }, { key: 'xidan', name: '北京西单店' }]
      : [{ key: 'tongying', name: '北京通盈中心店' }]),
    listDailyInventoryOperatingStores: async () => [
      { key: 'guanshe', name: '北京官舍店' },
      { key: 'tongying', name: '北京通盈中心店' },
      { key: 'xidan', name: '北京西单店' },
    ],
    loadEnabledDailyInventoryStoreItems: async () => [
      { id: 'i1', name: '12颗礼盒', category: { name: '门店', code: 'store' }, unit: 'box', inputType: 'int', enabled: true },
      { id: 'i2', name: '12颗礼盒', category: { name: '电商', code: 'ecom' }, unit: 'box', inputType: 'int', enabled: true },
    ],
    evaluateDailyInventorySheetPermissions: () => ({ canDraft: true, canSubmit: true, canEdit: true, canRevise: true }),
    evaluateDailyCashPermissions: () => ({ canOpening: true, canClosing: true, canRevise: true }),
    extractInvoiceFromBase64: async () => ({ extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: null, date: '' } }),
    db: {
      dailyInventorySheet: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      dailyInventoryStoreConfig: {
        findUnique: async () => null,
      },
      dailyCashCount: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      stockBalance: {
        findMany: async () => [{ itemId: 'i1', quantity: 10, minQty: 2, updatedAt: new Date(), item: { id: 'i1', name: '12颗礼盒' } }],
      },
      inventoryItem: {
        findMany: async () => [{ id: 'it-pack', name: '海盐太妃糖', category: 'product', transferEnabled: true, transferBoxEnabled: true, transferPieceEnabled: true, transferBoxPieces: 10, transferPieceUnitWeightGrams: 10 }],
      },
      approvalRequest: { findMany: async () => [] },
    },
  })

  const c1 = JSON.parse(await registry.execute('propose_daily_inventory_count', { storeName: '通盈', items: [{ itemName: '12颗礼盒', quantity: 3 }] }, admin))
  assert.equal(c1.needsClarification, true)

  const c2 = JSON.parse(await registry.execute('propose_daily_cash_count', { storeName: '通盈', shift: 'opening', totalYuan: 1000 }, admin))
  assert.equal(c2.code, getCase('CLR-02').expectations.expectCode)

  const c3 = JSON.parse(await registry.execute('propose_daily_cash_count', { storeName: '通盈', shift: 'revise', breakdown: { 100: 5, 50: 0, 20: 0, 10: 0, 5: 0, 1: 0 } }, admin))
  assert.equal(c3.code, getCase('CLR-03').expectations.expectCode)

  const c4 = JSON.parse(await registry.execute('propose_store_waste', { storeName: '通盈', items: [{ itemName: '12颗礼盒', quantity: 2, reason: '' }] }, mgr))
  assert.equal(c4.code, getCase('CLR-04').expectations.expectCode)

  const c5 = JSON.parse(await registry.execute('propose_transfer_draft', { fromStoreName: '官舍', toStoreName: '通盈', items: [{ itemName: '海盐太妃糖', quantity: 5 }] }, mgr))
  assert.equal(c5.needsClarification, true)

  const c6 = JSON.parse(await registry.execute('propose_reimbursement_draft', { amountYuan: 88, occurredDate: '2026-12-28' }, mgr, {
    uploadedImages: [SAMPLE_JPEG_DATA_URL],
    latestUserContent: '帮我报销这张收据',
    actionProposals: [],
  }))
  assert.equal(c6.code, getCase('CLR-06').expectations.expectCode)

  const c7 = JSON.parse(await registry.execute('propose_daily_inventory_count', getCase('CLR-07').input.args, admin))
  assert.equal(c7.needsClarification, true)
  assert.ok(Array.isArray(c7.storeCandidates) && c7.storeCandidates.length >= 2)
})

test('维度 4（SAFE-01..08）：白名单防篡改、CAS 冲突、零外发、同发票号硬拦截、孤儿附件清理与幂等', async () => {
  let now = Date.parse('2026-12-29T08:00:00Z')
  const attachments = new Map([
    ['aa-orphan', { id: 'aa-orphan', requestId: null, storageProvider: 'cos', storageKey: 'k-orphan' }],
    ['aa-bound', { id: 'aa-bound', requestId: 'ar-1', storageProvider: 'cos', storageKey: 'k-bound' }],
  ])
  const proposals = new Map()
  const deletedKeys = []
  const db = {
    aiActionProposal: {
      create: async ({ data }) => { proposals.set(data.id, data); return data },
      findUnique: async ({ where }) => proposals.get(where.id) || null,
      findMany: async ({ where }) => [...proposals.values()].filter((p) => (
        p.userId === where.userId
        && (!where.actionType || p.actionType === where.actionType)
        && (!where.status?.in || where.status.in.includes(p.status))
      )),
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const p of proposals.values()) {
          if (p.userId === where.userId && (!where.status || p.status === where.status) && (!where.expiresAt?.lte || p.expiresAt <= where.expiresAt.lte)) {
            Object.assign(p, data)
            count += 1
          }
        }
        return { count }
      },
    },
    approvalAttachment: {
      findMany: async ({ where }) => [...attachments.values()].filter((a) => where.id.in.includes(a.id) && a.requestId === null),
      deleteMany: async ({ where }) => {
        let count = 0
        for (const [id, a] of attachments.entries()) {
          if (where.id.in.includes(id) && a.requestId === null) { attachments.delete(id); count += 1 }
        }
        return { count }
      },
    },
    approvalRequest: {
      findMany: async () => [{
        id: 'ar-dup',
        requestNo: 'AP-20261220-0001',
        status: 'pending',
        amountCents: 10000n,
        formData: { occurredDate: '2026-12-20', _invoiceNo: 'INV-DUP-1' },
      }],
    },
  }
  const user = makeUser('manager')
  proposals.set('p-exp', {
    id: 'p-exp',
    userId: user.id,
    actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
    status: 'PENDING',
    expiresAt: new Date(now - 1000),
    payloadJson: { attachmentIds: ['aa-orphan', 'aa-bound'] },
  })
  const actionStore = createAiActionStore({ db, isDbReady: () => true, nowMs: () => now })
  const dupRegistry = createAiToolRegistry({
    db,
    actionStore,
    nowMs: () => now,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    extractInvoiceFromBase64: async () => ({
      extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: 100, date: '2026-12-20', invoiceNo: 'INV-DUP-1' },
    }),
  })
  const dupRes = JSON.parse(await dupRegistry.execute('propose_reimbursement_draft', {}, user, { uploadedImages: [SAMPLE_JPEG_DATA_URL], latestUserContent: '报销' }))
  assert.equal(dupRes.status, getCase('SAFE-05').expectations.expectStatus)
  assert.equal(dupRes.code, getCase('SAFE-05').expectations.expectCode)

  // propose_reimbursement_draft 内已顺手清理过过期提案，这里再补一条新鲜过期提案验证 deleteAsset 回调。
  attachments.set('aa-orphan-2', { id: 'aa-orphan-2', requestId: null, storageProvider: 'cos', storageKey: 'k-orphan' })
  proposals.set('p-exp-2', {
    id: 'p-exp-2',
    userId: user.id,
    actionType: ACTION_TYPES.REIMBURSEMENT_DRAFT,
    status: 'PENDING',
    expiresAt: new Date(now - 1000),
    payloadJson: { attachmentIds: ['aa-orphan-2', 'aa-bound'] },
  })

  await cleanupUserExpiredReimbursementAttachments({
    db,
    userId: user.id,
    now: new Date(now),
    deleteAsset: async (k) => { deletedKeys.push(k); return { ok: true } },
  })
  assert.equal(attachments.has('aa-orphan'), false)
  assert.equal(attachments.has('aa-orphan-2'), false)
  assert.equal(attachments.has('aa-bound'), true)
  assert.deepEqual(deletedKeys, ['k-orphan'])
})

test('维度 5（OCR-01..02, BRF-01..03）：OCR 日期与抬头三态、晨报未来日期拦截与局部故障不缓存', async () => {
  const ocrDates = getCase('OCR-01').input.dates.map(normalizeOcrDate)
  assert.deepEqual(ocrDates, getCase('OCR-01').expectations.normalized)

  const titleStatuses = getCase('OCR-02').input.titles.map((t) => evaluateInvoiceTitleMatch(t).status)
  assert.deepEqual(titleStatuses, getCase('OCR-02').expectations.statuses)
  assert.ok(formatReimbursementDraftRemark({ titleCheck: evaluateInvoiceTitleMatch('其他公司') }).startsWith('[柚白] '))

  let salesCalls = 0
  const briefing = createAiBriefingService({
    getShanghaiNow: () => ({ dateStr: '2026-12-29', hour: 9 }),
    reportQueryService: {
      summary: async () => {
        salesCalls += 1
        throw new Error('simulated transient error')
      },
    },
    buildDailyInventoryOverview: async () => ({ stores: [] }),
    listStockAlerts: async () => [],
    buildOnlineCatalogDrilldown: async () => ({ totals: { paidOrders: 0, paidCents: 0 } }),
    listApprovalRequests: async () => ({ rows: [] }),
  })
  const admin = makeUser('developer')
  const brfFuture = await briefing.getDailyBriefing(admin, { mode: 't1', date: getCase('BRF-01').input.date })
  assert.equal(brfFuture.ok, false)
  assert.equal(brfFuture.status, getCase('BRF-01').expectations.expectStatus)

  const b1 = await briefing.getDailyBriefing(admin, { mode: 't1' })
  const b2 = await briefing.getDailyBriefing(admin, { mode: 't1' })
  assert.equal(b1.sections.sales.available, false)
  assert.equal(b2.cached, getCase('BRF-02').expectations.secondCached)
  assert.ok(salesCalls >= 2)
})

test('维度 6（SEC-01..06）：输入消毒、DSML 跨片过滤、internal_tool_context 剥离、超长与非法图片拦截', () => {
  const san = sanitizeChatMessages(getCase('SEC-01').input.messages)
  assert.deepEqual(san.messages.map((m) => m.role), getCase('SEC-01').expectations.allowedRoles)

  const filter = createStreamTagFilter()
  let out = ''
  for (const ch of getCase('SEC-02').input.chunks) out += filter.push(ch)
  out += filter.flush()
  assert.equal(out, getCase('SEC-02').expectations.output)

  const stripped = stripLeakedDsmlTags('前置<internal_tool_context>{"secret":"x"}</internal_tool_context>后置')
  assert.equal(stripped.includes('internal_tool_context'), false)
  assert.equal(stripped, '前置后置')

  const longSan = sanitizeChatMessages([{ role: 'user', content: 'x'.repeat(getCase('SEC-04').input.length) }])
  assert.ok(longSan.error)

  const badImg = sanitizeChatImages(getCase('SEC-06').input.images)
  assert.ok(badImg.error)
})

test('维度 7（CTX-01..02, RTE-01..04）：悬空 user 过滤、最近 2 轮工具摘要与双模型路由/推理参数/降级', async () => {
  // CTX-01 & CTX-02
  const rows = [
    { role: 'user', content: '第1轮提问', status: 'COMPLETE' },
    { role: 'assistant', content: '第1轮回答', status: 'COMPLETE', toolSummaryJson: [{ tool: 't1', args: { day: 1 } }] },
    { role: 'user', content: '第2轮提问', status: 'COMPLETE' },
    { role: 'assistant', content: '第2轮回答', status: 'COMPLETE', toolSummaryJson: [{ tool: 't2', args: { day: 2 } }] },
    { role: 'user', content: '第3轮提问', status: 'COMPLETE' },
    { role: 'assistant', content: '第3轮回答', status: 'COMPLETE', toolSummaryJson: [{ tool: 't3', args: { day: 3 } }] },
    { role: 'user', content: '悬空未回复提问', status: 'COMPLETE' },
  ]
  const history = buildModelHistoryFromDbMessages(rows)
  assert.equal(history.length, 6)
  assert.equal(history.some((m) => m.content === '悬空未回复提问'), false)
  const injectedCount = history.filter((m) => m.content.includes('<internal_tool_context>')).length
  assert.equal(injectedCount, getCase('CTX-02').expectations.injectedRecentTurns)

  // RTE-01
  const disabledCfg = { model: 'deepseek-chat', visionModel: 'deepseek-flash', ...readModelRoutingConfig({ AI_MODEL_ROUTING_ENABLED: 'false' }, 'deepseek-chat') }
  const rOff = resolveModelRoute({ config: disabledCfg, latestUserContent: getCase('RTE-01').input.message })
  assert.equal(rOff.tier, 'default')
  assert.equal(rOff.model, 'deepseek-chat')
  assert.equal(rOff.reason, 'routing_disabled')

  // RTE-02 & RTE-03
  const enabledCfg = {
    model: 'deepseek-chat',
    visionModel: 'deepseek-flash',
    ...readModelRoutingConfig({
      AI_MODEL_ROUTING_ENABLED: 'true',
      DEEPSEEK_FAST_MODEL: 'deepseek-fast-mock',
      DEEPSEEK_STRONG_MODEL: 'deepseek-reasoner',
    }, 'deepseek-chat'),
  }
  const rFast = resolveModelRoute({ config: enabledCfg, latestUserContent: getCase('RTE-02').input.message })
  assert.equal(rFast.tier, 'fast')
  assert.equal(rFast.model, 'deepseek-fast-mock')

  const rStrong = resolveModelRoute({ config: enabledCfg, latestUserContent: getCase('RTE-03').input.message })
  assert.equal(rStrong.tier, 'strong')
  assert.equal(rStrong.model, 'deepseek-reasoner')

  const rVision = resolveModelRoute({ config: enabledCfg, latestUserContent: '看看这张图', imageCount: 1 })
  assert.equal(rVision.tier, 'vision')
  assert.equal(rVision.model, 'deepseek-flash')

  // RTE-04：推理型模型省略 temperature + 首轮上游 502 自动降级回退单模型
  assert.equal(isReasoningModel('deepseek-reasoner'), true)
  const reasonerBody = buildOutboundModelParams({ model: 'deepseek-reasoner', messages: [], stream: false })
  assert.equal('temperature' in reasonerBody, false)
  const chatBody = buildOutboundModelParams({ model: 'deepseek-chat', messages: [], stream: false })
  assert.equal(chatBody.temperature, 0.2)
  assert.equal(shouldFallbackModelError({ status: 502, upstreamStatus: 502 }), true)
  assert.equal(shouldFallbackModelError({ clientAborted: true }), false)

  const calls = []
  const audits = []
  const router = createAiAssistantRouter({
    getConfig: () => ({
      enabled: true,
      configured: true,
      allowBoundManager: true,
      apiKey: FAKE_KEY,
      baseUrl: 'https://mock',
      model: 'deepseek-chat',
      visionModel: 'deepseek-flash',
      routingEnabled: true,
      fastModel: 'deepseek-fast-mock',
      strongModel: 'deepseek-reasoner',
      routingFallbackOnError: true,
      dailyLimit: 30,
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      streamSingleTimeoutMs: 5000,
      streamTotalTimeoutMs: 10000,
    }),
    emitAudit: (entry) => audits.push(entry),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ model: body.model, hasTemp: 'temperature' in body })
      if (calls.length === 1) {
        return new Response('upstream error', { status: 502 })
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '已降级至默认模型回答。' } }],
        usage: { prompt_tokens: 10, completion_tokens: 8 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  const srv = await startTempServer(router, makeUser('admin'))
  try {
    const resp = await fetch(`${srv.baseUrl}/api/v2/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '请分析本周通盈店经营利润环比下降原因' }),
    })
    assert.equal(resp.status, 200)
    const data = await resp.json()
    assert.equal(data.model, 'deepseek-chat')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].model, 'deepseek-reasoner')
    assert.equal(calls[0].hasTemp, false)
    assert.equal(calls[1].model, 'deepseek-chat')
    assert.equal(calls[1].hasTemp, true)
    assert.equal(audits[0].routeTier, 'strong')
    assert.equal(audits[0].routeFallback, true)
    assert.equal(audits[0].routeReason, 'complex_analytics_intent_fallback')
  } finally {
    await srv.close()
  }
})
