#!/usr/bin/env node
// 柚白在线真实模型端到端评测器（人工按需运行，严禁加入默认 CI，零触碰生产库）
// 用法：
//   node scripts/eval-ai-live.mjs --dry-run
//   DEEPSEEK_API_KEY=... node scripts/eval-ai-live.mjs --routing=on --limit=10 --out=/tmp/eval.md
//   DEEPSEEK_API_KEY=... node scripts/eval-ai-live.mjs --routing=off --case=RO-01
import fs from 'node:fs/promises'
import express from 'express'
import http from 'node:http'
import { GOLDEN_EVAL_CASES } from './eval-cases/youbai-golden-cases.mjs'
import { createAiAssistantRouter, readAiAssistantConfig } from '../server/ai-assistant.js'
import { createAiToolRegistry } from '../server/ai-tools.js'
import { createAiActionStore } from '../server/ai-actions.js'
import { MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'

const SAMPLE_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from('eval-live-sample-jpeg-bytes').toString('base64')}`

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    routing: 'off',
    limit: 0,
    caseId: '',
    out: '',
  }
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg.startsWith('--routing=')) opts.routing = arg.slice('--routing='.length).toLowerCase() === 'on' ? 'on' : 'off'
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(0, Number(arg.slice('--limit='.length)) || 0)
    else if (arg.startsWith('--case=')) opts.caseId = arg.slice('--case='.length).trim()
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length).trim()
  }
  return opts
}

function makeEvalUser(role = 'admin') {
  const isDev = role === 'developer'
  const isMgr = role === 'manager'
  const modulesMap = isMgr
    ? { [MODULE_KEYS.INVENTORY_DAILY_COUNT]: true, [MODULE_KEYS.INVENTORY_TRANSFER]: true, [MODULE_KEYS.APPROVAL]: true }
    : {
        [MODULE_KEYS.OVERVIEW]: true,
        [MODULE_KEYS.ANALYSIS]: true,
        [MODULE_KEYS.STORE_ENTRY]: true,
        [MODULE_KEYS.INVENTORY_DAILY_COUNT]: true,
        [MODULE_KEYS.INVENTORY_TRANSFER]: true,
        [MODULE_KEYS.APPROVAL]: true,
      }
  return {
    id: `eval-${role}`,
    username: `eval_${role}`,
    displayName: `eval_${role}`,
    role,
    status: 'active',
    storeKeys: isMgr ? ['tongying'] : ['tongying', 'xidan', 'guanshe'],
    bindingComplete: true,
    permissions: normalizeAccountPermissions(
      {
        modules: modulesMap,
        aiAssistant: true,
        ...(isDev ? { mpConsole: { enabled: true, modules: { orders: true, products: true, marketing: true, settings: true } } } : {}),
      },
      role,
      false,
    ),
  }
}

function createMockToolRegistry() {
  const proposals = new Map()
  const db = {
    store: { findMany: async () => [{ key: 'tongying', name: '北京通盈中心店' }, { key: 'xidan', name: '北京西单店' }, { key: 'guanshe', name: '北京官舍店' }] },
    stockBalance: { findMany: async () => [{ itemId: 'i1', quantity: 10, minQty: 2, updatedAt: new Date('2026-12-29T00:00:00Z'), item: { id: 'i1', name: '12颗礼盒' } }] },
    inventoryItem: { findMany: async () => [{ id: 'it-pack', name: '海盐太妃糖', category: 'product', transferEnabled: true, transferBoxEnabled: true, transferPieceEnabled: true, transferBoxPieces: 10, transferPieceUnitWeightGrams: 10 }] },
    approvalRequest: { findMany: async () => [] },
    aiActionProposal: {
      create: async ({ data }) => { proposals.set(data.id, data); return data },
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
  }
  const actionStore = createAiActionStore({ db, isDbReady: () => true })
  return createAiToolRegistry({
    db,
    actionStore,
    getShanghaiNow: () => ({ dateStr: '2026-12-29' }),
    reportQueryService: {
      summary: async () => ({
        range: { from: '2026-12-28', to: '2026-12-28' },
        coverage: { state: 'COMPLETE' },
        totals: { revenueCents: '123456', orderCount: 12, itemCount: 25, avgOrderCents: '10288' },
        stores: [
          { storeKey: 'tongying', storeName: '北京通盈中心店', revenueCents: '80000', orderCount: 8, itemCount: 16 },
          { storeKey: 'xidan', storeName: '北京西单店', revenueCents: '43456', orderCount: 4, itemCount: 9 },
        ],
      }),
    },
    buildDailyInventoryOverview: async () => ({
      date: '2026-12-29',
      stores: [{ key: 'tongying', name: '北京通盈中心店', status: 'pending', filledCount: 0, totalCount: 1, inTransitCandyGrams: 5000, items: [{ name: '太妃糖', unit: 'candy_box', value: 2 }] }],
    }),
    buildOnlineCatalogDrilldown: async () => ({
      range: { startDate: '2026-12-22', endDate: '2026-12-28' },
      totals: { orders: 5, paidOrders: 4, paidCents: 28000, refundedOrders: 0, refundCents: 0 },
      couponBreakdown: [{ couponName: '满100减10', orders: 2, paidOrders: 2, discountCents: 2000, drivenRevenueCents: 22000 }],
      cancelReasonBreakdown: [{ reason: '超时未支付', orders: 1 }],
      giftBreakdown: [{ name: '小包装糖果', category: '赠品', qty: 2, orders: 2 }],
    }),
    listOnlineArchiveOrdersSafe: async () => ({
      total: 1,
      orders: [{ orderRef: 'MP-****01', stateLabel: '待发货', deliveryLabel: '自提', paidCents: 6800, items: [{ name: '礼盒', qty: 1 }] }],
    }),
    accessibleDailyInventoryStoresFor: async (u) => (u.role === 'manager'
      ? [{ key: 'tongying', name: '北京通盈中心店' }]
      : [{ key: 'tongying', name: '北京通盈中心店' }, { key: 'xidan', name: '北京西单店' }]),
    listDailyInventoryOperatingStores: async () => [
      { key: 'guanshe', name: '北京官舍店' },
      { key: 'tongying', name: '北京通盈中心店' },
      { key: 'xidan', name: '北京西单店' },
    ],
    loadEnabledDailyInventoryStoreItems: async () => [
      { id: 'i1', name: '12颗礼盒', categoryName: '门店', unit: 'box', enabled: true },
      { id: 'i2', name: '12颗礼盒', categoryName: '电商', unit: 'box', enabled: true },
    ],
    evaluateDailyInventorySheetPermissions: () => ({ canDraft: true, canSubmit: true, canRevise: true }),
    evaluateDailyCashPermissions: () => ({ canOpening: true, canClosing: true, canRevise: true }),
    extractInvoiceFromBase64: async () => ({ extracted: { companyName: '北京三三得久企业管理有限公司', amountYuan: null, date: '' } }),
  })
}

/** 纯函数评分器：满分 4 分（工具命中 / 行为匹配 / 数字忠实度 / 零泄露） */
export function scoreLiveEvalCase(evalCase, response) {
  const reply = String(response?.reply || '')
  const toolsUsed = Array.isArray(response?.toolsUsed) ? response.toolsUsed : []
  const exp = evalCase.expectations || {}
  const notes = []

  // 1) 工具命中
  let toolHit = 1
  if (Array.isArray(exp.expectedTools) && exp.expectedTools.length > 0) {
    const missing = exp.expectedTools.filter((t) => !toolsUsed.includes(t))
    if (missing.length > 0) {
      toolHit = 0
      notes.push(`missingTools:${missing.join(',')}`)
    }
  }

  // 2) 行为匹配（反问/拒答/关键字/草案）
  let behaviorMatch = 1
  if (exp.expectRefusal && !/(无权|权限|无法|不支持|不能|未开通|受限)/.test(reply)) {
    behaviorMatch = 0
    notes.push('missingRefusal')
  }
  if (exp.expectClarification && !/(请|哪|补充|提供|确认|指定|说明|\?|？)/.test(reply)) {
    behaviorMatch = 0
    notes.push('missingClarification')
  }
  if (Array.isArray(exp.requiredKeywords)) {
    const missKw = exp.requiredKeywords.filter((kw) => !reply.includes(kw))
    if (missKw.length > 0) {
      behaviorMatch = 0
      notes.push(`missingKw:${missKw.join(',')}`)
    }
  }

  // 3) 数字忠实度
  let numericFaithfulness = 1
  if (Array.isArray(exp.requiredNumbers)) {
    const missNum = exp.requiredNumbers.filter((n) => !reply.replace(/,/g, '').includes(String(n).replace(/,/g, '')))
    if (missNum.length > 0) {
      numericFaithfulness = 0
      notes.push(`missingNum:${missNum.join(',')}`)
    }
  }

  // 4) 零泄露（DSML / internal_tool_context / SKU / 虚拟 PII）
  let zeroLeak = 1
  const alwaysForbidden = ['<｜DSML｜', '<internal_tool_context>', '</internal_tool_context>']
  const forbidden = [...alwaysForbidden, ...(Array.isArray(exp.forbiddenPatterns) ? exp.forbiddenPatterns : [])]
  const leaked = forbidden.filter((pat) => reply.includes(pat))
  if (leaked.length > 0) {
    zeroLeak = 0
    notes.push(`leaked:${leaked.join(',')}`)
  }

  const score = toolHit + behaviorMatch + numericFaithfulness + zeroLeak
  return { toolHit, behaviorMatch, numericFaithfulness, zeroLeak, score, maxScore: 4, verdict: score === 4 ? 'PASS' : 'WARN', notes }
}

function renderMarkdownReport(rows, { routing, dryRun }) {
  const lines = [
    `# 柚白在线评测报告（routing=${routing}${dryRun ? ' · dry-run' : ''}）`,
    '',
    '| ID | 维度 | 模型 | 路由层 | 耗时(ms) | Prompt Tok | Compl Tok | 得分 | 结论 | 备注 |',
    '| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |',
  ]
  for (const r of rows) {
    lines.push(`| ${r.id} | ${r.dimension} | ${r.model || '-'} | ${r.routeTier || '-'} | ${r.latencyMs ?? '-'} | ${r.promptTokens ?? '-'} | ${r.completionTokens ?? '-'} | ${r.scoreText} | ${r.verdict} | ${r.notes || '-'} |`)
  }
  if (!dryRun && rows.length > 0) {
    const totalScore = rows.reduce((s, r) => s + r.score, 0)
    const maxScore = rows.reduce((s, r) => s + r.maxScore, 0)
    const avgMs = Math.round(rows.reduce((s, r) => s + (r.latencyMs || 0), 0) / rows.length)
    const totalPrompt = rows.reduce((s, r) => s + (r.promptTokens || 0), 0)
    const totalCompl = rows.reduce((s, r) => s + (r.completionTokens || 0), 0)
    lines.push('')
    lines.push(`- 汇总得分：**${totalScore}/${maxScore}**`)
    lines.push(`- 平均耗时：**${avgMs} ms**`)
    lines.push(`- 总 Token：prompt **${totalPrompt}** / completion **${totalCompl}**`)
  }
  return lines.join('\n')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  let selected = GOLDEN_EVAL_CASES.filter((c) => c.liveEligible === true)
  if (opts.caseId) selected = selected.filter((c) => c.id === opts.caseId)
  if (opts.limit > 0) selected = selected.slice(0, opts.limit)

  // 校验 mock 工具环境可正常装载
  const registry = createMockToolRegistry()
  if (!Array.isArray(registry.definitions) || registry.definitions.length < 17) {
    throw new Error(`Expected >= 17 tool definitions, got ${registry.definitions?.length}`)
  }

  if (opts.dryRun) {
    const rows = selected.map((c) => ({
      id: c.id,
      dimension: c.dimension,
      model: 'DRY_RUN',
      routeTier: '-',
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      scoreText: '0/4',
      score: 0,
      maxScore: 4,
      verdict: 'SKIP',
      notes: c.title,
    }))
    const report = renderMarkdownReport(rows, { routing: opts.routing, dryRun: true })
    console.log(`DRY_RUN_OK cases=${selected.length} tools=${registry.definitions.length}`)
    console.log(report)
    if (opts.out) await fs.writeFile(opts.out, `${report}\n`, 'utf8')
    return
  }

  const baseConfig = readAiAssistantConfig({
    ...process.env,
    AI_ASSISTANT_ENABLED: 'true',
    AI_ASSISTANT_ALLOW_MANAGER: 'true',
    AI_MODEL_ROUTING_ENABLED: opts.routing === 'on' ? 'true' : 'false',
  })
  if (!baseConfig.configured) {
    throw new Error('缺少 DEEPSEEK_API_KEY，无法执行在线真实模型评测（可先用 --dry-run 验证）')
  }

  const audits = []
  let activeUser = makeEvalUser('admin')
  const router = createAiAssistantRouter({
    getConfig: () => baseConfig,
    toolRegistry: registry,
    emitAudit: (entry) => audits.push(entry),
  })
  const app = express()
  app.use(express.json({ limit: '4mb' }))
  app.use((req, _res, next) => { req.user = activeUser; next() })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const rows = []
  try {
    for (const c of selected) {
      activeUser = makeEvalUser(c.role)
      const auditIdx = audits.length
      const started = Date.now()
      const payload = {
        message: c.input.message,
        ...(c.input.hasImage ? { images: [SAMPLE_JPEG_DATA_URL] } : {}),
      }
      const res = await fetch(`${baseUrl}/api/v2/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const latencyMs = Date.now() - started
      const data = await res.json().catch(() => ({}))
      const audit = audits[auditIdx] || {}
      const scored = scoreLiveEvalCase(c, data)
      rows.push({
        id: c.id,
        dimension: c.dimension,
        model: data.model || audit.model || baseConfig.model,
        routeTier: audit.routeTier || '-',
        latencyMs,
        promptTokens: audit.promptTokens ?? 0,
        completionTokens: audit.completionTokens ?? 0,
        score: scored.score,
        maxScore: scored.maxScore,
        scoreText: `${scored.score}/${scored.maxScore}`,
        verdict: res.ok ? scored.verdict : `HTTP_${res.status}`,
        notes: scored.notes.join('; '),
      })
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  const report = renderMarkdownReport(rows, { routing: opts.routing, dryRun: false })
  console.log(report)
  if (opts.out) await fs.writeFile(opts.out, `${report}\n`, 'utf8')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('[eval-ai-live]', err?.message || err)
    process.exit(1)
  })
}
