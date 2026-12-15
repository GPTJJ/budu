// 每日库存盘点 Phase 1 后端与权限回归测试（仅连接本地 localhost/127.0.0.1 PostgreSQL）
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import { prisma } from '../server/pg.js'
import { createApp } from '../server/app.js'
import { hashPassword } from '../server/auth.js'
import { ensureDailyInventoryTemplates } from '../server/daily-inventory-seed.js'
import { getShanghaiNow, normalizeCashBreakdown } from '../server/daily-inventory.js'
import { hasModuleAccess, MODULE_KEYS, normalizeAccountPermissions } from '../shared/accountPermissions.js'

const dbUrl = process.env.DATABASE_URL || ''
if (!dbUrl) {
  throw new Error('DATABASE_URL is required (must point to local PostgreSQL)')
}
const parsedUrl = new URL(dbUrl)
if (!['localhost', '127.0.0.1'].includes(parsedUrl.hostname)) {
  throw new Error(`SAFETY_ABORT: test refuses non-local DB host ${parsedUrl.hostname}`)
}

function addDays(dateStr, delta) {
  const d = new Date(`${dateStr}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

async function reqJson(baseUrl, path, { method = 'GET', cookie = '', body = null } = {}) {
  const headers = {}
  if (cookie) headers.Cookie = cookie
  if (body !== null) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text }
  }
  return { status: res.status, headers: res.headers, json, raw: text }
}

async function loginAs(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200, `login failed for ${username}`)
  const setCookie = res.headers.get('set-cookie') || ''
  return setCookie.split(';')[0]
}

test('每日库存盘点 Phase 1 全链路回归测试', async (t) => {
  await ensureDailyInventoryTemplates()
  await ensureDailyInventoryTemplates() // 验证幂等

  // 确保 4 家门店行存在
  for (const s of [
    { key: 'guanshe', name: '北京官舍店' },
    { key: 'tongying', name: '北京通盈中心店' },
    { key: 'xidan', name: '北京西单店' },
    { key: 'chaowai', name: '北京朝外店' },
  ]) {
    await prisma.store.upsert({
      where: { key: s.key },
      update: { active: true },
      create: { key: s.key, name: s.name, active: true },
    })
  }

  const suffix = crypto.randomBytes(3).toString('hex')
  const testUsers = [
    { id: `u-dic-dev-${suffix}`, username: `dic_dev_${suffix}`, role: 'developer', displayName: '盘点开发者', storeKeys: ['guanshe'] },
    { id: `u-dic-mgr-${suffix}`, username: `dic_mgr_${suffix}`, role: 'manager', displayName: '官舍店长', storeKeys: ['guanshe'] },
    { id: `u-dic-s1-${suffix}`, username: `dic_s1_${suffix}`, role: 'staff', displayName: '官舍员工A', storeKeys: ['guanshe'] },
    { id: `u-dic-s2-${suffix}`, username: `dic_s2_${suffix}`, role: 'staff', displayName: '官舍员工B', storeKeys: ['guanshe'] },
  ]
  for (const u of testUsers) {
    await prisma.user.create({
      data: {
        id: u.id,
        username: u.username,
        displayName: u.displayName,
        role: u.role,
        status: 'active',
        storeKeys: u.storeKeys,
        passwordHash: hashPassword('TestPass123!'),
        // 故意模拟老账号：permissions.modules 中不包含 inventory-daily-count
        permissions: { modules: { overview: true, 'store-entry': true } },
      },
    })
  }

  const app = createApp()
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const { dateStr: today } = getShanghaiNow()
  const yesterday = addDays(today, -1)
  const twoDaysAgo = addDays(today, -2)
  const stockBalanceBefore = await prisma.stockBalance.count()
  const stockLedgerBefore = await prisma.stockLedger.count()
  const origGuansheCfg = await prisma.dailyInventoryStoreConfig.findUnique({ where: { storeKey: 'guanshe' } })
  const createdTransferIds = []

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    // 清理本次测试创建的盘点单、调拨单、配置变更与测试账号
    if (createdTransferIds.length > 0) {
      await prisma.transferRequest.deleteMany({ where: { id: { in: createdTransferIds } } })
    }
    const testDates = [today, yesterday, twoDaysAgo].map((d) => new Date(`${d}T00:00:00.000Z`))
    await prisma.dailyInventorySheet.deleteMany({
      where: { storeKey: { in: ['guanshe', 'tongying', 'xidan', 'chaowai'] }, date: { in: testDates } },
    })
    await prisma.dailyCashCount.deleteMany({
      where: { storeKey: { in: ['guanshe', 'tongying', 'xidan', 'chaowai'] }, date: { in: testDates } },
    })
    if (origGuansheCfg) {
      await prisma.dailyInventoryStoreConfig.update({
        where: { storeKey: 'guanshe' },
        data: { earliestTime: origGuansheCfg.earliestTime },
      })
    }
    await prisma.user.deleteMany({ where: { id: { in: testUsers.map((u) => u.id) } } })
    await prisma.$disconnect()
  })

  // 1. 权限向后兼容验证
  await t.test('老账号未显式配置 inventory-daily-count 时按角色默认开放', () => {
    const legacyStaff = { role: 'staff', status: 'active', permissions: { modules: { overview: true } } }
    const legacyMgr = { role: 'manager', status: 'active', permissions: { modules: { overview: true } } }
    const legacyCashier = { role: 'cashier', status: 'active', permissions: { modules: { 'store-pos': true } } }
    const explicitDenied = { role: 'staff', status: 'active', permissions: { modules: { overview: true, 'inventory-daily-count': false } } }
    assert.equal(hasModuleAccess(legacyStaff, MODULE_KEYS.INVENTORY_DAILY_COUNT), true)
    assert.equal(hasModuleAccess(legacyMgr, MODULE_KEYS.INVENTORY_DAILY_COUNT), true)
    assert.equal(hasModuleAccess(legacyCashier, MODULE_KEYS.INVENTORY_DAILY_COUNT), false)
    assert.equal(hasModuleAccess(explicitDenied, MODULE_KEYS.INVENTORY_DAILY_COUNT), false)
    assert.equal(normalizeAccountPermissions(legacyStaff.permissions, 'staff').modules['inventory-daily-count'], true)
  })

  // 2. 幂等 seed 4 店品项数 + 同名跨类目不冲突
  await t.test('4 店初始品项数量与跨类目同名项校验', async () => {
    const guansheEnabled = await prisma.dailyInventoryStoreItem.count({ where: { storeKey: 'guanshe', enabled: true } })
    const tongyingEnabled = await prisma.dailyInventoryStoreItem.count({ where: { storeKey: 'tongying', enabled: true } })
    const tongyingDisabled = await prisma.dailyInventoryStoreItem.count({ where: { storeKey: 'tongying', enabled: false } })
    const xidanEnabled = await prisma.dailyInventoryStoreItem.count({ where: { storeKey: 'xidan', enabled: true } })
    const chaowaiEnabled = await prisma.dailyInventoryStoreItem.count({ where: { storeKey: 'chaowai', enabled: true } })
    assert.equal(guansheEnabled, 84)
    assert.equal(tongyingEnabled, 48)
    assert.equal(tongyingDisabled, 16)
    assert.equal(xidanEnabled, 48)
    assert.equal(chaowaiEnabled, 48)

    // 同名项在礼盒-成品与物料下并存不冲突
    const sameNameBoxes = await prisma.dailyInventoryItem.findMany({ where: { name: '8颗装-方盒' } })
    assert.equal(sameNameBoxes.length, 2)
    assert.deepEqual(sameNameBoxes.map((x) => x.inputType).sort(), ['integer', 'level'])
  })

  const devCookie = await loginAs(baseUrl, testUsers[0].username, 'TestPass123!')
  const mgrCookie = await loginAs(baseUrl, testUsers[1].username, 'TestPass123!')
  const s1Cookie = await loginAs(baseUrl, testUsers[2].username, 'TestPass123!')
  const s2Cookie = await loginAs(baseUrl, testUsers[3].username, 'TestPass123!')

  // 清理目标日期可能存在的历史残留
  await prisma.dailyInventorySheet.deleteMany({
    where: {
      storeKey: 'guanshe',
      date: { in: [today, yesterday, twoDaysAgo].map((d) => new Date(`${d}T00:00:00.000Z`)) },
    },
  })
  await prisma.dailyCashCount.deleteMany({
    where: {
      storeKey: 'guanshe',
      date: { in: [today, yesterday, twoDaysAgo].map((d) => new Date(`${d}T00:00:00.000Z`)) },
    },
  })

  // 3. 门店越权拦截
  await t.test('普通员工访问未绑定门店返回 403', async () => {
    const r = await reqJson(baseUrl, `/api/v2/daily-inventory/sheet?storeKey=tongying&date=${today}`, { cookie: s1Cookie })
    assert.equal(r.status, 403)
    assert.equal(r.json.code, 'STORE_FORBIDDEN')
  })

  // 读取官舍品项 ID
  const sheetRes = await reqJson(baseUrl, `/api/v2/daily-inventory/sheet?storeKey=guanshe&date=${today}`, { cookie: s1Cookie })
  assert.equal(sheetRes.status, 200)
  const flatItems = sheetRes.json.categories.flatMap((c) => c.items)
  assert.equal(flatItems.length, 84)
  const candy1 = flatItems.find((x) => x.name === 'No.1树莓')
  const candy2 = flatItems.find((x) => x.name === 'No.2柠檬')
  const mat1 = flatItems.find((x) => x.inputType === 'level' && x.name === '8颗装-方盒')
  assert.ok(candy1 && candy2 && mat1)

  // 4. 先造一条昨日已提交单（用 developer 受控修正接口），测试一键沿用昨日
  await t.test('昨日盘点通过管理员受控修正落库，且当日可一键沿用昨日到草稿', async () => {
    // 非管理员不可调用 /revise
    const deniedRevise = await reqJson(baseUrl, '/api/v2/daily-inventory/revise', {
      method: 'POST',
      cookie: mgrCookie,
      body: { storeKey: 'guanshe', date: yesterday, reason: '店长尝试跨日改', records: [{ itemId: candy1.id, intValue: 5 }] },
    })
    assert.equal(deniedRevise.status, 403)

    // 管理员不填原因返回 400
    const noReason = await reqJson(baseUrl, '/api/v2/daily-inventory/revise', {
      method: 'POST',
      cookie: devCookie,
      body: { storeKey: 'guanshe', date: yesterday, reason: 'a', records: [{ itemId: candy1.id, intValue: 5 }] },
    })
    assert.equal(noReason.status, 400)

    // 管理员填原因写入昨日已提交盘点
    const okRevise = await reqJson(baseUrl, '/api/v2/daily-inventory/revise', {
      method: 'POST',
      cookie: devCookie,
      body: {
        storeKey: 'guanshe',
        date: yesterday,
        reason: '补录昨日基线盘点用于测试沿用',
        records: [
          { itemId: candy1.id, intValue: 6 },
          { itemId: candy2.id, intValue: 0 },
          { itemId: mat1.id, levelValue: 1 },
        ],
      },
    })
    assert.equal(okRevise.status, 200)
    assert.equal(okRevise.json.audit.action, 'admin_revise')

    // 当日普通员工一键沿用昨日
    const copyRes = await reqJson(baseUrl, '/api/v2/daily-inventory/copy-previous', {
      method: 'POST',
      cookie: s1Cookie,
      body: { storeKey: 'guanshe', date: today },
    })
    assert.equal(copyRes.status, 200)
    assert.equal(copyRes.json.sourceDate, yesterday)
    assert.equal(copyRes.json.copiedCount, 3)

    const afterCopy = await reqJson(baseUrl, `/api/v2/daily-inventory/sheet?storeKey=guanshe&date=${today}`, { cookie: s1Cookie })
    assert.equal(afterCopy.json.sheet.status, 'draft')
    const copiedCandy1 = afterCopy.json.categories.flatMap((c) => c.items).find((x) => x.id === candy1.id)
    assert.equal(copiedCandy1.intValue, 6)
    assert.equal(copiedCandy1.prevIntValue, 6)
  })

  // 5. 草稿保存、早于门禁软提醒拦截 + earlyConfirmed 放行、当天权限与留痕
  await t.test('草稿保存、门禁时间软提醒与当天修改权限及留痕', async () => {
    // 把官舍门禁时间临时设为 23:59，稳定复现「早于规定盘点时间」
    await prisma.dailyInventoryStoreConfig.update({ where: { storeKey: 'guanshe' }, data: { earliestTime: '23:59' } })

    const draftRes = await reqJson(baseUrl, '/api/v2/daily-inventory/draft', {
      method: 'POST',
      cookie: s1Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        records: [
          { itemId: candy1.id, intValue: 8 },
          { itemId: candy2.id, intValue: 0 },
          { itemId: mat1.id, levelValue: 0 },
        ],
      },
    })
    assert.equal(draftRes.status, 200)

    // 首次提交不带 earlyConfirmed -> 409 软提醒
    const earlyBlocked = await reqJson(baseUrl, '/api/v2/daily-inventory/submit', {
      method: 'POST',
      cookie: s1Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        records: [
          { itemId: candy1.id, intValue: 8 },
          { itemId: candy2.id, intValue: 0 },
          { itemId: mat1.id, levelValue: 0 },
        ],
      },
    })
    assert.equal(earlyBlocked.status, 409)
    assert.equal(earlyBlocked.json.code, 'EARLY_CONFIRM_REQUIRED')

    // 带 earlyConfirmed: true -> 放行提交，盘点人自动绑定为官舍员工A
    const submitOk = await reqJson(baseUrl, '/api/v2/daily-inventory/submit', {
      method: 'POST',
      cookie: s1Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        earlyConfirmed: true,
        records: [
          { itemId: candy1.id, intValue: 8 },
          { itemId: candy2.id, intValue: 0 },
          { itemId: mat1.id, levelValue: 0 },
        ],
      },
    })
    assert.equal(submitOk.status, 200)
    assert.equal(submitOk.json.sheet.counterName, '官舍员工A')
    assert.equal(submitOk.json.action, 'submit')

    // 当天另一普通员工（官舍员工B）尝试修改 -> 403
    const s2Blocked = await reqJson(baseUrl, '/api/v2/daily-inventory/submit', {
      method: 'POST',
      cookie: s2Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        earlyConfirmed: true,
        records: [{ itemId: candy1.id, intValue: 9 }],
      },
    })
    assert.equal(s2Blocked.status, 403)

    // 当天本店店长可修改并留痕 same_day_edit
    const mgrEdit = await reqJson(baseUrl, '/api/v2/daily-inventory/submit', {
      method: 'POST',
      cookie: mgrCookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        earlyConfirmed: true,
        records: [
          { itemId: candy1.id, intValue: 7 },
          { itemId: candy2.id, intValue: 0 },
          { itemId: mat1.id, levelValue: 0 },
        ],
      },
    })
    assert.equal(mgrEdit.status, 200)
    assert.equal(mgrEdit.json.action, 'same_day_edit')
    assert.equal(mgrEdit.json.audit.operatorName, '官舍店长')
  })

  // 6. 隔天锁定：普通员工提交昨日返回 403
  await t.test('隔天起自动锁定：普通员工修改昨日返回 403', async () => {
    const pastSubmit = await reqJson(baseUrl, '/api/v2/daily-inventory/submit', {
      method: 'POST',
      cookie: s1Cookie,
      body: {
        storeKey: 'guanshe',
        date: yesterday,
        earlyConfirmed: true,
        records: [{ itemId: candy1.id, intValue: 99 }],
      },
    })
    assert.equal(pastSubmit.status, 403)
    assert.equal(pastSubmit.json.code, 'LOCKED_PAST_DATE')
  })

  // 6.5 未来日期拦截：所有写接口返回 400 FUTURE_DATE_FORBIDDEN，且 sheet 权限全禁
  await t.test('未来日期盘点拦截：sheet 权限关闭且全部写接口返回 400 FUTURE_DATE_FORBIDDEN', async () => {
    const tomorrow = addDays(today, 1)
    const futureSheet = await reqJson(baseUrl, `/api/v2/daily-inventory/sheet?storeKey=guanshe&date=${tomorrow}`, { cookie: devCookie })
    assert.equal(futureSheet.status, 200)
    assert.equal(futureSheet.json.permissions.canEdit, false)
    assert.equal(futureSheet.json.permissions.canSubmit, false)
    assert.equal(futureSheet.json.permissions.canRevise, false)
    assert.equal(futureSheet.json.permissions.lockReason, '不可对未来日期进行盘点')

    for (const [ep, payload] of [
      ['/api/v2/daily-inventory/copy-previous', { storeKey: 'guanshe', date: tomorrow }],
      ['/api/v2/daily-inventory/draft', { storeKey: 'guanshe', date: tomorrow, records: [{ itemId: candy1.id, intValue: 1 }] }],
      ['/api/v2/daily-inventory/submit', { storeKey: 'guanshe', date: tomorrow, earlyConfirmed: true, records: [{ itemId: candy1.id, intValue: 1 }] }],
      ['/api/v2/daily-inventory/revise', { storeKey: 'guanshe', date: tomorrow, reason: '尝试未来日期修正', records: [{ itemId: candy1.id, intValue: 1 }] }],
    ]) {
      const r = await reqJson(baseUrl, ep, { method: 'POST', cookie: devCookie, body: payload })
      assert.equal(r.status, 400, `${ep} should return 400 for future date`)
      assert.equal(r.json.code, 'FUTURE_DATE_FORBIDDEN')
      assert.equal(r.json.error, '不可对未来日期进行盘点')
    }
  })

  // 7. 总览、导出与配置权限校验 + StockBalance/StockLedger 零污染验证
  await t.test('总览红榜、Excel/CSV 导出、配置鉴权及 StockBalance 零污染', async () => {
    const staffOverview = await reqJson(baseUrl, `/api/v2/daily-inventory/overview?date=${today}`, { cookie: s1Cookie })
    assert.equal(staffOverview.status, 403)

    const mgrOverview = await reqJson(baseUrl, `/api/v2/daily-inventory/overview?date=${today}`, { cookie: mgrCookie })
    assert.equal(mgrOverview.status, 200)
    assert.equal(mgrOverview.json.stores.length, 1)
    assert.equal(mgrOverview.json.stores[0].storeKey, 'guanshe')
    assert.ok(mgrOverview.json.alerts.some((a) => a.itemId === mat1.id && a.severity === 'out'))

    const csvRes = await reqJson(baseUrl, `/api/v2/daily-inventory/export?storeKey=guanshe&from=${yesterday}&to=${today}&format=csv`, { cookie: mgrCookie })
    assert.equal(csvRes.status, 200)
    assert.ok(csvRes.raw.includes('No.1树莓'))

    const staffCfg = await reqJson(baseUrl, '/api/v2/daily-inventory/config', { cookie: s1Cookie })
    assert.equal(staffCfg.status, 403)

    const devCfg = await reqJson(baseUrl, '/api/v2/daily-inventory/config', { cookie: devCookie })
    assert.equal(devCfg.status, 200)
    assert.equal(devCfg.json.categories.length, 9)

    // 确认 StockBalance 与 StockLedger 完全未变动
    assert.equal(await prisma.stockBalance.count(), stockBalanceBefore)
    assert.equal(await prisma.stockLedger.count(), stockLedgerBefore)
  })

  // 8. 56 项权威 SKU 绑定、补货建议计算、不可调拨过滤与真实调拨提单（含生巧试吃 isActive=false, transferEnabled=true）
  await t.test('56项权威SKU绑定校验、补货建议计算与带入真实调拨单提交', async () => {
    const allDailyItems = await prisma.dailyInventoryItem.findMany({
      include: {
        category: { select: { code: true, name: true } },
        inventoryItem: { include: { productCategory: { select: { name: true } } } },
      },
    })
    assert.equal(allDailyItems.length, 93)

    const bound = allDailyItems.filter((x) => Boolean(x.inventoryItemId))
    assert.equal(bound.length, 56, '56 项核心盘点品项应全部绑定到权威商品中心 SKU')

    // 确认 0 条误绑到未分类停用僵尸 SKU，且所有绑定项均已开启调拨
    const invalidBindings = bound.filter((x) => !x.inventoryItem?.transferEnabled)
    assert.equal(invalidBindings.length, 0)

    // 确认全部整数类品项安全库存统一为 1，三档物料为 null
    const intItems = allDailyItems.filter((x) => x.inputType === 'integer')
    const levelItems = allDailyItems.filter((x) => x.inputType === 'level')
    assert.ok(intItems.length > 0 && intItems.every((x) => x.targetStock === 1), 'all integer items should have targetStock = 1')
    assert.ok(levelItems.length > 0 && levelItems.every((x) => x.targetStock === null), 'all level items should have targetStock = null')

    // 确认合作品与口罩保持不绑定
    const shouldStayUnbound = allDailyItems.filter(
      (x) => ['senxing', 'shop_12'].includes(x.category.code) || (x.category.code === 'material' && x.name === '口罩'),
    )
    assert.equal(shouldStayUnbound.length, 37)
    assert.ok(shouldStayUnbound.every((x) => x.inventoryItemId === null))

    // 确认同名品项精确区分：礼盒成品 vs 物料空盒；生巧正装 vs 生巧试吃
    const gift8 = allDailyItems.find((x) => x.category.code === 'gift_box' && x.name === '8颗装-方盒')
    const mat8 = allDailyItems.find((x) => x.category.code === 'material' && x.name === '8颗装-方盒')
    const nama92 = allDailyItems.find((x) => x.category.code === 'nama' && x.name === '92%生巧')
    const namaSample92 = allDailyItems.find((x) => x.category.code === 'nama_sample' && x.name === '92%生巧')
    assert.equal(gift8.inventoryItem?.name, '8颗礼盒-方')
    assert.equal(mat8.inventoryItem?.name, '8颗礼盒（方）-物料')
    assert.equal(nama92.inventoryItem?.name, '92%生巧克力')
    assert.equal(namaSample92.inventoryItem?.name, '92% 生巧-试吃')
    assert.equal(namaSample92.inventoryItem?.isActive, false)
    assert.equal(namaSample92.inventoryItem?.transferEnabled, true)

    // 确认 GET /config 返回可选 masterItems 已过滤掉未分类停用僵尸 SKU
    const cfgRes = await reqJson(baseUrl, '/api/v2/daily-inventory/config', { cookie: devCookie })
    assert.equal(cfgRes.status, 200)
    assert.ok(Array.isArray(cfgRes.json.masterItems) && cfgRes.json.masterItems.length > 0)
    const zombieInSelectable = cfgRes.json.masterItems.filter(
      (m) => !m.productCategoryName && !m.isActive && !m.transferEnabled,
    )
    assert.equal(zombieInSelectable.length, 0)

    // 构造混合预警盘点（含可调拨包装产品、可调拨 isActive=false 生巧试吃、可调拨三档物料、不可调拨森醒、未关联口罩）
    const senxingItem = flatItems.find((x) => x.categoryCode === 'senxing' && x.name === '青梅威士忌')
    const maskItem = flatItems.find((x) => x.categoryCode === 'material' && x.name === '口罩')
    const sampleItem = flatItems.find((x) => x.categoryCode === 'nama_sample' && x.name === '92%生巧')
    assert.ok(senxingItem && maskItem && sampleItem)

    const mixedSubmit = await reqJson(baseUrl, '/api/v2/daily-inventory/submit', {
      method: 'POST',
      cookie: mgrCookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        earlyConfirmed: true,
        records: [
          { itemId: candy1.id, intValue: 5 },
          { itemId: candy2.id, intValue: 0 }, // 糖果包装品，targetStock=3 -> 缺货 · 建议补 3 盒，可调拨
          { itemId: sampleItem.id, intValue: 0 }, // 生巧试吃，isActive=false, transferEnabled=true, targetStock=2 -> 可调拨
          { itemId: mat1.id, levelValue: 0 }, // 物料三档 -> 缺货 · 急补，可调拨
          { itemId: senxingItem.id, intValue: 0 }, // 森醒 -> 非调拨合作品
          { itemId: maskItem.id, intValue: 0 }, // 口罩 -> 未关联商品中心 SKU
        ],
      },
    })
    assert.equal(mixedSubmit.status, 200)

    const ov = await reqJson(baseUrl, `/api/v2/daily-inventory/overview?date=${today}`, { cookie: mgrCookie })
    assert.equal(ov.status, 200)
    const gsSummary = ov.json.stores.find((s) => s.storeKey === 'guanshe')
    assert.equal(gsSummary.transferableAlertCount, 3)
    assert.equal(gsSummary.nonTransferableAlertCount, 2)

    const alertByItemId = new Map(ov.json.alerts.map((a) => [a.itemId, a]))
    assert.equal(alertByItemId.get(candy2.id).replenishment.suggestionLabel, '缺货 · 建议补 1 盒')
    assert.equal(alertByItemId.get(candy2.id).replenishment.transferable, true)
    assert.equal(alertByItemId.get(sampleItem.id).replenishment.suggestionLabel, '缺货 · 建议补 1 盒')
    assert.equal(alertByItemId.get(sampleItem.id).replenishment.transferable, true)
    assert.equal(alertByItemId.get(mat1.id).replenishment.suggestionLabel, '缺货 · 急补')
    assert.equal(alertByItemId.get(mat1.id).replenishment.transferable, true)
    assert.equal(alertByItemId.get(senxingItem.id).replenishment.transferable, false)
    assert.equal(alertByItemId.get(senxingItem.id).replenishment.nonTransferReason, '非调拨合作品')
    assert.equal(alertByItemId.get(maskItem.id).replenishment.transferable, false)
    assert.equal(alertByItemId.get(maskItem.id).replenishment.nonTransferReason, '未关联商品中心 SKU')

    // 用带入的可调拨 SKU 提交一笔真实 /api/v2/transfer-requests 调拨单（店员手填数量）
    const candy2Alert = alertByItemId.get(candy2.id)
    const sampleAlert = alertByItemId.get(sampleItem.id)
    const matAlert = alertByItemId.get(mat1.id)
    const transferRes = await reqJson(baseUrl, '/api/v2/transfer-requests', {
      method: 'POST',
      cookie: devCookie,
      body: {
        fromStoreKey: 'tongying',
        toStoreKey: 'guanshe',
        note: `每日盘点补货（${today}）`,
        items: [
          {
            itemId: candy2Alert.inventoryItem.id,
            name: candy2Alert.inventoryItem.name,
            category: candy2Alert.inventoryItem.category,
            boxQuantity: 2,
            pieceQuantity: 0,
            note: '',
          },
          {
            itemId: sampleAlert.inventoryItem.id,
            name: sampleAlert.inventoryItem.name,
            category: sampleAlert.inventoryItem.category,
            quantity: 2,
            note: '',
          },
          {
            itemId: matAlert.inventoryItem.id,
            name: matAlert.inventoryItem.name,
            category: matAlert.inventoryItem.category,
            quantity: 5,
            note: '',
          },
        ],
      },
    })
    assert.equal(transferRes.status, 200, `transfer request failed: ${JSON.stringify(transferRes.json)}`)
    assert.equal(transferRes.json.ok, true)
    assert.equal(transferRes.json.request.items.length, 3)
    createdTransferIds.push(transferRes.json.request.id)
  })

  // 9. 热修回归：重命名已播种品项（dii-candy_box-12）或解绑 SKU 后再次初始化不报主键冲突、不重建旧名且保留管理员修改
  await t.test('重命名种子品项 dii-candy_box-12 后重复初始化与接口查询均返回 200 且不覆写管理员改动', async () => {
    const orig = await prisma.dailyInventoryItem.findUnique({ where: { id: 'dii-candy_box-12' } })
    assert.ok(orig, 'dii-candy_box-12 should exist')
    try {
      // 通过模板配置接口将 No.12巧克力 重命名为 No.0巧克力，同时测试主动解绑 SKU 不被强行回填
      const renameRes = await reqJson(baseUrl, '/api/v2/daily-inventory/config', {
        method: 'PUT',
        cookie: devCookie,
        body: {
          action: 'upsert_item',
          id: orig.id,
          categoryId: orig.categoryId,
          name: 'No.0巧克力',
          unit: orig.unit,
          inputType: orig.inputType,
          lowThreshold: orig.lowThreshold,
          targetStock: orig.targetStock,
          inventoryItemId: null,
          sortOrder: orig.sortOrder,
          isActive: orig.isActive,
        },
      })
      assert.equal(renameRes.status, 200)
      assert.equal(renameRes.json.item.name, 'No.0巧克力')
      assert.equal(renameRes.json.item.inventoryItemId, null)

      // 显式再次调用 ensureDailyInventoryTemplates()，确认不抛 Unique constraint (id) 错误
      await ensureDailyInventoryTemplates()

      const [ovRes, shRes, cfgRes] = await Promise.all([
        reqJson(baseUrl, `/api/v2/daily-inventory/overview?date=${today}`, { cookie: devCookie }),
        reqJson(baseUrl, `/api/v2/daily-inventory/sheet?storeKey=guanshe&date=${today}`, { cookie: devCookie }),
        reqJson(baseUrl, '/api/v2/daily-inventory/config', { cookie: devCookie }),
      ])
      assert.equal(ovRes.status, 200)
      assert.equal(shRes.status, 200)
      assert.equal(cfgRes.status, 200)

      // 确认总品项数仍为 93，未重新生成 No.12巧克力，且 dii-candy_box-12 保持 No.0巧克力 与管理员解绑状态
      const candyItems = await prisma.dailyInventoryItem.findMany({ where: { categoryId: orig.categoryId } })
      assert.equal(candyItems.length, 12)
      assert.equal(candyItems.some((x) => x.name === 'No.12巧克力'), false)
      const renamed = candyItems.find((x) => x.id === 'dii-candy_box-12')
      assert.equal(renamed?.name, 'No.0巧克力')
      assert.equal(renamed?.inventoryItemId, null)
    } finally {
      await prisma.dailyInventoryItem.update({
        where: { id: orig.id },
        data: {
          name: orig.name,
          inventoryItemId: orig.inventoryItemId,
          targetStock: orig.targetStock,
        },
      })
    }
  })

  // 10. 每日现金盘点：6档面额服务端重算、非法张数拦截、差额原因必填、权限锁定、总览融合与导出
  await t.test('每日现金盘点全链路：面额重算、非法张数拦截、差额必填、跨日锁定与管理员修正、总览与导出', async () => {
    // 10.1 纯函数校验：100×3 + 50×2 + 20×4 + 10×1 + 5×2 + 1×3 = ¥503 -> 50300 分
    const calc = normalizeCashBreakdown({ '100': 3, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 })
    assert.equal(calc.cents, 50300)
    assert.equal(calc.totalCount, 15)
    assert.deepEqual(calc.breakdown, { '100': 3, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 })

    // 10.2 非法张数拦截（负数、小数、超 9999、非数字字符串、非法面额）
    for (const bad of [
      { '100': -1 },
      { '50': 1.5 },
      { '20': 10000 },
      { '10': 'abc' },
      { '2': 5 },
    ]) {
      const badRes = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/opening', {
        method: 'POST',
        cookie: s1Cookie,
        body: { storeKey: 'guanshe', date: today, breakdown: bad },
      })
      assert.equal(badRes.status, 400, `expected 400 for bad breakdown ${JSON.stringify(bad)}`)
      assert.equal(badRes.json.code, 'INVALID_CASH_BREAKDOWN')
    }

    // 10.3 确认现金盘点不受晚班库存门禁（earliestTime = 23:59）限制，且不信任前端伪造总额
    await prisma.dailyInventoryStoreConfig.update({ where: { storeKey: 'guanshe' }, data: { earliestTime: '23:59' } })
    const openSubmit = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/opening', {
      method: 'POST',
      cookie: s1Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        openingCents: 9999999, // 伪造字段必须被忽略
        breakdown: { '100': 3, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 },
      },
    })
    assert.equal(openSubmit.status, 200)
    assert.equal(openSubmit.json.action, 'opening_submit')
    assert.equal(openSubmit.json.cashCount.openingCents, 50300)
    assert.deepEqual(openSubmit.json.cashCount.openingBreakdown, { '100': 3, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 })
    assert.equal(openSubmit.json.cashCount.openingUserName, '官舍员工A')
    assert.equal(openSubmit.json.cashCount.status, 'opening_only')

    // 10.4 当天另一普通员工尝试修改早班返回 403；原盘点人与本店店长可修改并留痕 opening_edit
    const s2EditOpen = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/opening', {
      method: 'POST',
      cookie: s2Cookie,
      body: { storeKey: 'guanshe', date: today, breakdown: { '100': 5 } },
    })
    assert.equal(s2EditOpen.status, 403)

    const mgrEditOpen = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/opening', {
      method: 'POST',
      cookie: mgrCookie,
      body: { storeKey: 'guanshe', date: today, breakdown: { '100': 3, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 } },
    })
    assert.equal(mgrEditOpen.status, 200)
    assert.equal(mgrEditOpen.json.action, 'opening_edit')
    assert.equal(mgrEditOpen.json.audit.operatorName, '官舍店长')

    // 10.5 晚班闭店差额 != 0 未填原因（或仅 1 字）返回 400 DIFF_REASON_REQUIRED
    const closingNoReason = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/closing', {
      method: 'POST',
      cookie: s2Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        breakdown: { '100': 4, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 }, // ¥603，差额 +¥100
        diffReason: '收',
      },
    })
    assert.equal(closingNoReason.status, 400)
    assert.equal(closingNoReason.json.code, 'DIFF_REASON_REQUIRED')

    // 10.6 填写 >= 2 字原因提交晚班闭店成功，正确计算 diffCents = +10000 分并持久化 breakdown
    const closingOk = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/closing', {
      method: 'POST',
      cookie: s2Cookie,
      body: {
        storeKey: 'guanshe',
        date: today,
        breakdown: { '100': 4, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 }, // ¥603
        diffReason: '当日现金收款',
      },
    })
    assert.equal(closingOk.status, 200)
    assert.equal(closingOk.json.action, 'closing_submit')
    assert.equal(closingOk.json.cashCount.closingCents, 60300)
    assert.equal(closingOk.json.cashCount.diffCents, 10000)
    assert.equal(closingOk.json.cashCount.diffReason, '当日现金收款')
    assert.equal(closingOk.json.cashCount.closingUserName, '官舍员工B')
    assert.equal(closingOk.json.cashCount.status, 'completed')
    assert.deepEqual(closingOk.json.cashCount.closingBreakdown, { '100': 4, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 })

    // 10.7 隔天锁定拦截普通员工 + 管理员受控修正落库（写入昨日并核验今日 previousClosing 返回）
    const pastClosingDenied = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/closing', {
      method: 'POST',
      cookie: s1Cookie,
      body: { storeKey: 'guanshe', date: yesterday, breakdown: { '100': 5 }, diffReason: '' },
    })
    assert.equal(pastClosingDenied.status, 403)
    assert.equal(pastClosingDenied.json.code, 'LOCKED_PAST_DATE')

    const mgrReviseDenied = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/revise', {
      method: 'POST',
      cookie: mgrCookie,
      body: { storeKey: 'guanshe', date: yesterday, openingBreakdown: { '100': 5 }, reviseReason: '店长无权跨日改' },
    })
    assert.equal(mgrReviseDenied.status, 403)

    const devReviseNoDiffReason = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/revise', {
      method: 'POST',
      cookie: devCookie,
      body: {
        storeKey: 'guanshe',
        date: yesterday,
        openingBreakdown: { '100': 5 },
        closingBreakdown: { '100': 4, '50': 1 }, // ¥450，差 -¥50
        reviseReason: '补录昨日现金台账',
      },
    })
    assert.equal(devReviseNoDiffReason.status, 400)
    assert.equal(devReviseNoDiffReason.json.code, 'DIFF_REASON_REQUIRED')

    const devReviseOk = await reqJson(baseUrl, '/api/v2/daily-inventory/cash/revise', {
      method: 'POST',
      cookie: devCookie,
      body: {
        storeKey: 'guanshe',
        date: yesterday,
        openingBreakdown: { '100': 5 }, // ¥500
        closingBreakdown: { '100': 4, '50': 1 }, // ¥450
        diffReason: '现金采购/支出',
        reviseReason: '补录昨日现金盘点基线',
      },
    })
    assert.equal(devReviseOk.status, 200)
    assert.equal(devReviseOk.json.audit.action, 'admin_revise')
    assert.equal(devReviseOk.json.cashCount.diffCents, -5000)

    // GET /cash 返回今日详情 + previousClosing（昨日闭店 ¥450） + 审计记录
    const cashGet = await reqJson(baseUrl, `/api/v2/daily-inventory/cash?storeKey=guanshe&date=${today}`, { cookie: s1Cookie })
    assert.equal(cashGet.status, 200)
    assert.equal(cashGet.json.cashCount.openingCents, 50300)
    assert.equal(cashGet.json.cashCount.closingCents, 60300)
    assert.equal(cashGet.json.cashCount.diffCents, 10000)
    assert.equal(cashGet.json.previousClosing.date, yesterday)
    assert.equal(cashGet.json.previousClosing.closingCents, 45000)
    assert.ok(cashGet.json.audits.length >= 3)

    // 10.8 未来日期全部写接口返回 400 FUTURE_DATE_FORBIDDEN
    const tomorrow = addDays(today, 1)
    for (const [ep, payload] of [
      ['/api/v2/daily-inventory/cash/opening', { storeKey: 'guanshe', date: tomorrow, breakdown: { '100': 1 } }],
      ['/api/v2/daily-inventory/cash/closing', { storeKey: 'guanshe', date: tomorrow, breakdown: { '100': 1 }, diffReason: '' }],
      ['/api/v2/daily-inventory/cash/revise', { storeKey: 'guanshe', date: tomorrow, openingBreakdown: { '100': 1 }, reviseReason: '测试未来修正' }],
    ]) {
      const r = await reqJson(baseUrl, ep, { method: 'POST', cookie: devCookie, body: payload })
      assert.equal(r.status, 400, `${ep} should return 400 for future date`)
      assert.equal(r.json.code, 'FUTURE_DATE_FORBIDDEN')
    }

    // 10.9 总览返回每个门店的 cash 摘要
    const ovWithCash = await reqJson(baseUrl, `/api/v2/daily-inventory/overview?date=${today}`, { cookie: mgrCookie })
    assert.equal(ovWithCash.status, 200)
    const gsOv = ovWithCash.json.stores.find((s) => s.storeKey === 'guanshe')
    assert.equal(gsOv.cash.status, 'completed')
    assert.equal(gsOv.cash.openingCents, 50300)
    assert.equal(gsOv.cash.closingCents, 60300)
    assert.equal(gsOv.cash.diffCents, 10000)
    assert.equal(gsOv.cash.diffReason, '当日现金收款')
    assert.equal(gsOv.cash.openingUserName, '官舍员工A')
    assert.equal(gsOv.cash.closingUserName, '官舍员工B')

    // 10.10 现金导出 CSV / XLSX（含 11 列、面额明细、差额原因），超 93 天拦截 400
    const csvExport = await reqJson(baseUrl, `/api/v2/daily-inventory/cash/export?storeKey=guanshe&from=${yesterday}&to=${today}&format=csv`, { cookie: mgrCookie })
    assert.equal(csvExport.status, 200)
    assert.ok(csvExport.raw.includes('早班面额明细'))
    assert.ok(csvExport.raw.includes('100元×3 / 50元×2 / 20元×4 / 10元×1 / 5元×2 / 1元×3'))
    assert.ok(csvExport.raw.includes('100元×4 / 50元×2 / 20元×4 / 10元×1 / 5元×2 / 1元×3'))
    assert.ok(csvExport.raw.includes('当日现金收款'))

    const xlsxResp = await fetch(`${baseUrl}/api/v2/daily-inventory/cash/export?storeKey=guanshe&from=${yesterday}&to=${today}&format=xlsx`, {
      headers: { Cookie: mgrCookie },
    })
    assert.equal(xlsxResp.status, 200)
    const xlsxBuf = Buffer.from(await xlsxResp.arrayBuffer())
    assert.ok(xlsxBuf.length > 500 && xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4b, 'xlsx should be a valid zip archive')

    const tooLongExport = await reqJson(baseUrl, `/api/v2/daily-inventory/cash/export?storeKey=guanshe&from=${addDays(today, -100)}&to=${today}&format=csv`, { cookie: mgrCookie })
    assert.equal(tooLongExport.status, 400)

    // 10.11 单店周期在线预览 GET /daily-inventory/history-preview（库存 + 现金 + 62天上限 + 权限）
    const staffPreview = await reqJson(baseUrl, `/api/v2/daily-inventory/history-preview?storeKey=guanshe&from=${yesterday}&to=${today}&type=inventory`, { cookie: s1Cookie })
    assert.equal(staffPreview.status, 403)

    const crossStorePreview = await reqJson(baseUrl, `/api/v2/daily-inventory/history-preview?storeKey=tongying&from=${yesterday}&to=${today}&type=inventory`, { cookie: mgrCookie })
    assert.equal(crossStorePreview.status, 403)
    assert.equal(crossStorePreview.json.code, 'STORE_FORBIDDEN')

    const tooWidePreview = await reqJson(baseUrl, `/api/v2/daily-inventory/history-preview?storeKey=guanshe&from=${addDays(today, -62)}&to=${today}&type=inventory`, { cookie: mgrCookie })
    assert.equal(tooWidePreview.status, 400)
    assert.equal(tooWidePreview.json.code, 'RANGE_TOO_LARGE')
    assert.ok(tooWidePreview.json.error.includes('62'))

    const invPreview = await reqJson(baseUrl, `/api/v2/daily-inventory/history-preview?storeKey=guanshe&from=${yesterday}&to=${today}&type=inventory`, { cookie: mgrCookie })
    assert.equal(invPreview.status, 200)
    assert.equal(invPreview.json.type, 'inventory')
    assert.deepEqual(invPreview.json.dates, [yesterday, today])
    assert.equal(invPreview.json.sheetsByDate[today].status, 'submitted')
    assert.equal(invPreview.json.sheetsByDate[yesterday].status, 'submitted')

    const candyCat = invPreview.json.categories.find((c) => c.code === 'candy_box')
    assert.ok(candyCat && candyCat.showSum)
    assert.equal(candyCat.sumsByDate[yesterday], 6) // 昨日 candy1=6, candy2=0
    assert.equal(candyCat.sumsByDate[today], 5) // 今日最后提交 candy1=5, candy2=0
    const candy1Row = candyCat.items.find((x) => x.id === candy1.id)
    const candy2Row = candyCat.items.find((x) => x.id === candy2.id)
    assert.equal(candy1Row.hasAlertInRange, false)
    assert.equal(candy2Row.hasAlertInRange, true)
    assert.equal(candy2Row.valuesByDate[today].severity, 'out')

    const matCat = invPreview.json.categories.find((c) => c.code === 'material')
    const mat1Row = matCat.items.find((x) => x.id === mat1.id)
    assert.equal(mat1Row.hasAlertInRange, true)
    assert.equal(mat1Row.valuesByDate[yesterday].severity, 'low')
    assert.equal(mat1Row.valuesByDate[today].severity, 'out')

    const cashPreview = await reqJson(baseUrl, `/api/v2/daily-inventory/history-preview?storeKey=guanshe&from=${yesterday}&to=${today}&type=cash`, { cookie: mgrCookie })
    assert.equal(cashPreview.status, 200)
    assert.equal(cashPreview.json.type, 'cash')
    assert.deepEqual(cashPreview.json.summary, {
      recordedDays: 2,
      completedDays: 2,
      totalDiffCents: 5000, // 昨日 -5000 + 今日 +10000
      diffDays: 2,
    })
    assert.equal(cashPreview.json.rows.length, 2)
    assert.equal(cashPreview.json.rows[0].date, today) // 按日期倒序
    assert.equal(cashPreview.json.rows[1].date, yesterday)
    assert.deepEqual(cashPreview.json.rows[0].openingBreakdown, { '100': 3, '50': 2, '20': 4, '10': 1, '5': 2, '1': 3 })
  })
})
