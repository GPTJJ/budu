// 技术债批次 1 回归测试（纯隔离、无外部 DB/网络依赖）
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createPaymentCallbackRouter } from '../server/payment-callbacks.js'
import { commitStockWasteItemsInTx } from '../server/v2.js'
import {
  getUserData,
  loadUserData,
  resetUserData,
} from '../src/utils/userData.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const originalFetch = globalThis.fetch

function readRepo(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  resetUserData()
  globalThis.fetch = originalFetch
})

test('1. 公开支付回调路由拒绝 cash 伪造回调（HTTP 404 且不调用 handleCallback）', async () => {
  let called = 0
  const app = express()
  app.use('/api/payments', createPaymentCallbackRouter({
    async handleCallback() {
      called += 1
      return { payment: { id: 'p-1', status: 'success' } }
    },
  }))
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const res = await fetch(`${base}/api/payments/callback/cash`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signature: 'cash-valid', paymentNo: 'P1', merchantTradeNo: 'M1', status: 'success' }),
    })
    assert.equal(res.status, 404)
    assert.equal(called, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('2. loadUserData 不再请求已退役的 /api/v2/purchase-requests 且数组下标重排映射准确', async () => {
  const calledPaths = []
  globalThis.fetch = async (url) => {
    const u = String(url)
    calledPaths.push(u)
    if (u === '/api/userdata') return jsonResponse({})
    if (u === '/api/v2/daily-entries') {
      return jsonResponse({ rows: [{ date: '2026-12-30', storeKey: 'guanshe', incCents: 12300, ord: 2, staffNames: ['甲'], version: 1 }] })
    }
    if (u === '/api/v2/daily-pay-adjustments') {
      return jsonResponse({ rows: [{ id: 'adj-1', employeeId: 'e1', staffName: '甲', date: '2026-12-30', autoPayCentsSnapshot: 100, adjustedPayCents: 200, reason: 'ok' }] })
    }
    if (u === '/api/v2/pos/daily-summary') return jsonResponse({ rows: [{ date: '2026-12-30', total: 1 }] })
    if (u === '/api/v2/pos/product-sales') return jsonResponse({ rows: [{ sku: 'S1', qty: 3 }] })
    if (u === '/api/v2/transfer-requests') {
      return jsonResponse({ rows: [{ id: 'tr-1', storeKey: 'chaowai', fromStoreKey: 'guanshe', status: 'pending', items: [] }] })
    }
    if (u === '/api/v2/stock') {
      return jsonResponse({ rows: [{ storeKey: 'guanshe', name: '糖果A', quantity: 9, minQty: 2, updatedAt: '2026-12-30T00:00:00Z' }] })
    }
    if (u === '/api/v2/big-bonuses') {
      return jsonResponse({ rows: [{ id: 'bb-1', employeeId: 'e1', staffKey: 'guanshe::甲', staffName: '甲', storeKey: 'guanshe', date: '2026-12-30', amountCents: 50000, bonusCents: 2500 }] })
    }
    if (u === '/api/v2/staff-list') {
      return jsonResponse({ rows: [{ id: 'e1', name: '甲', storeKey: 'guanshe' }] })
    }
    if (u === '/api/v2/stores') {
      return jsonResponse({ rows: [{ key: 'guanshe', name: '官舍店', active: true }] })
    }
    return jsonResponse({ error: `unexpected: ${u}` }, 404)
  }

  await loadUserData({ userId: 'batch1-test-user' })
  assert.equal(calledPaths.includes('/api/v2/purchase-requests'), false, '不得再请求已下线的 /api/v2/purchase-requests')

  const data = getUserData()
  assert.equal(data.entries['2026-12|guanshe|12-30']?.inc, 123)
  assert.equal(data.dailyPayAdjustments[0]?.id, 'adj-1')
  assert.equal(data.posDaily[0]?.total, 1)
  assert.equal(data.posProductSales[0]?.sku, 'S1')
  assert.equal(data.inventoryRequests[0]?.id, 'tr-1')
  assert.equal(data.inventory[0]?.productName, '糖果A')
  assert.equal(data.inventory[0]?.quantity, 9)
  assert.equal(data.bigBonuses[0]?.id, 'bb-1')
  assert.equal(data.bigBonuses[0]?.bonusCents, 2500)
  assert.equal(data.staff[0]?.id, 'e1')
  assert.deepEqual(data.stores, [{ key: 'guanshe', name: '官舍店', active: true }])
})

test('3. App.jsx 登录态轮询调宽为 30000ms 且保留聚焦/可见性即时刷新', () => {
  const appSrc = readRepo('src/App.jsx')
  assert.match(appSrc, /window\.setInterval\(sync,\s*30000\)/)
  assert.doesNotMatch(appSrc, /window\.setInterval\(sync,\s*3000\)/)
  assert.match(appSrc, /window\.addEventListener\('focus',\s*onVisible\)/)
  assert.match(appSrc, /document\.addEventListener\('visibilitychange',\s*onVisible\)/)
})

test('4. commitStockWasteItemsInTx 按 itemId 字典序加 advisory 锁 + StockBalance FOR UPDATE 行锁', async () => {
  const sqlCalls = []
  const items = new Map([
    ['it-z', { id: 'it-z', name: 'Z货品' }],
    ['it-a', { id: 'it-a', name: 'A货品' }],
  ])
  const balances = new Map([
    ['guanshe::it-z', { storeKey: 'guanshe', itemId: 'it-z', quantity: 10 }],
    ['guanshe::it-a', { storeKey: 'guanshe', itemId: 'it-a', quantity: 8 }],
  ])
  const ledgers = []
  const wastes = []
  const tx = {
    async $queryRawUnsafe(sql, ...params) {
      sqlCalls.push({ sql, params })
      return []
    },
    store: {
      async findUnique({ where }) {
        return { key: where.key, name: '官舍店', active: true }
      },
    },
    inventoryItem: {
      async findUnique({ where }) {
        return items.get(where.id) || null
      },
    },
    stockBalance: {
      async findUnique({ where }) {
        const k = `${where.storeKey_itemId.storeKey}::${where.storeKey_itemId.itemId}`
        const row = balances.get(k)
        return row ? { ...row } : null
      },
      async update({ where, data }) {
        const k = `${where.storeKey_itemId.storeKey}::${where.storeKey_itemId.itemId}`
        const next = { ...balances.get(k), ...data }
        balances.set(k, next)
        return next
      },
    },
    stockLedger: {
      async create(args) {
        assert.ok(args && args.data, 'stockLedger.create 必须传 data')
        ledgers.push(args.data)
        return args.data
      },
    },
    wasteRecord: {
      async create(args) {
        wastes.push(args.data)
        return args.data
      },
    },
  }

  const records = await commitStockWasteItemsInTx(tx, {
    storeKey: 'guanshe',
    items: [
      { itemId: 'it-z', quantity: 3, reason: '破损' },
      { itemId: 'it-a', quantity: 2, reason: '试吃' },
    ],
    operator: 'mgr',
  })

  assert.equal(records.length, 2)
  assert.equal(balances.get('guanshe::it-z').quantity, 7)
  assert.equal(balances.get('guanshe::it-a').quantity, 6)
  assert.equal(ledgers.length, 2)
  assert.equal(wastes.length, 2)

  const lockSqls = sqlCalls.filter((c) => c.sql.includes('"StockBalance"') && c.sql.includes('FOR UPDATE'))
  assert.deepEqual(
    lockSqls.map((c) => c.params),
    [['guanshe', 'it-a'], ['guanshe', 'it-z']],
    'StockBalance FOR UPDATE 必须按 itemId 字典序加锁以防死锁',
  )
  const advSqls = sqlCalls.filter((c) => c.sql.includes('pg_advisory_xact_lock'))
  assert.deepEqual(
    advSqls.map((c) => c.params[0]),
    ['stock-balance:guanshe:it-a', 'stock-balance:guanshe:it-z'],
  )
})

test('5. server/v2.js 与 server/payroll-notice.js 并发保护及异常处理静态契约', () => {
  const v2 = readRepo('server/v2.js')
  const payroll = readRepo('server/payroll-notice.js')

  // stock/adjust 加锁且 stockLedger.create 含 data 包装
  const adjustSection = v2.slice(v2.indexOf("v2Router.post('/stock/adjust'"), v2.indexOf("v2Router.get('/stock/ledger'"))
  assert.match(adjustSection, /lockStockBalanceRowsInTx\(tx,\s*storeKey,/)
  assert.match(adjustSection, /tx\.stockLedger\.create\(\{\s*data:\s*\{/)

  // members/:id/consumptions 原子 increment
  const memberSection = v2.slice(v2.indexOf("v2Router.post('/members/:id/consumptions'"))
  assert.match(memberSection, /points:\s*\{\s*increment:\s*points\s*\}/)
  assert.doesNotMatch(memberSection, /points:\s*member\.points\s*\+\s*points/)

  // transfer-requests/:id/ship notify 异常非阻塞捕获
  const shipSection = v2.slice(v2.indexOf("v2Router.post('/transfer-requests/:id/ship'"), v2.indexOf("v2Router.post('/transfer-requests/:id/reject'"))
  assert.match(shipSection, /try\s*\{\s*await notify\(/)
  assert.match(shipSection, /catch\s*\(err\)\s*\{[\s\S]*transfer-ship-notify-failed/)

  // DELETE /invoices/companies/:id 不吞错
  const invDelSection = v2.slice(v2.indexOf("v2Router.delete('/invoices/companies/:id'"), v2.indexOf("v2Router.get('/invoices'"))
  assert.doesNotMatch(invDelSection, /\.catch\(\(\)\s*=>\s*\{\s*\}\)/)
  assert.match(invDelSection, /deleteMany/)

  // payroll-notice confirm / recall / delete 条件 updateMany（无直接 update）
  assert.doesNotMatch(payroll, /prisma\.payrollNotice\.update\(\{/)
  assert.equal((payroll.match(/prisma\.payrollNotice\.updateMany\(/g) || []).length, 3)
  assert.equal((payroll.match(/status:\s*'pending'/g) || []).length >= 2, true)
  assert.match(payroll, /status:\s*\{\s*not:\s*'deleted'\s*\}/)
})
