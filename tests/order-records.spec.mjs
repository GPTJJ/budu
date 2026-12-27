import { expect, test } from '@playwright/test'
import * as XLSX from 'xlsx'

test('订单记录页展示列表、筛选、明细与导出', async ({ page }) => {
  await page.goto('/tests/order-records-harness.html')
  const today = await page.evaluate(() => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
    return `${values.year}-${values.month}-${values.day}`
  })
  await expect(page.getByLabel('开始日期')).toHaveValue(today)
  await expect(page.getByLabel('结束日期')).toHaveValue(today)
  await expect.poll(() => page.evaluate(() => window.__lastOrderQuery)).toMatchObject({ from: today, to: today })
  await expect(page.getByText('共 3 笔订单', { exact: true })).toBeVisible()
  const summary = page.getByRole('region', { name: '订单汇总' })
  await expect(summary.getByText('¥254.00', { exact: true })).toBeVisible()
  await expect(summary.getByText('2 笔', { exact: true })).toBeVisible()
  await expect(summary.getByText('4 件', { exact: true })).toBeVisible()
  await expect(summary.getByText('¥127.00', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-001', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-002', { exact: true })).toBeVisible()

  await page.getByLabel('支付方式').selectOption('cash')
  await page.getByRole('button', { name: '查询', exact: true }).click()
  await expect(page.getByText('共 1 笔订单', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-001', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-002', { exact: true })).toHaveCount(0)

  await page.getByLabel('开始日期').fill('2026-08-01')
  await page.getByLabel('结束日期').fill('2026-08-15')
  await expect.poll(() => page.evaluate(() => window.__lastOrderQuery)).toMatchObject({ from: '2026-08-01', to: '2026-08-15' })

  await page.getByRole('button', { name: /明细/ }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('卡皮巴拉布丁', { exact: true })).toBeVisible()
  await expect(dialog.getByText('PAY-TEST-1', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '完成', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出 Excel', exact: true }).click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/budu订单记录_.+\.xlsx/)
  const stream = await download.createReadStream()
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  const wb = XLSX.read(Buffer.concat(chunks), { type: 'buffer' })
  expect(wb.SheetNames).toEqual(['订单列表', '商品明细'])
  const orderSheet = XLSX.utils.sheet_to_json(wb.Sheets['订单列表'], { header: 1 })
  expect(orderSheet[0]).toContain('商品明细')
  expect(orderSheet.some((row) => row.includes('卡皮巴拉布丁×1'))).toBe(true)
  const itemSheet = XLSX.utils.sheet_to_json(wb.Sheets['商品明细'], { header: 1 })
  expect(itemSheet[0]).toEqual(['订单号', '商品名称', 'SKU', '单价（元）', '数量', '小计（元）'])
  expect(itemSheet.some((row) => row.includes('卡皮巴拉布丁'))).toBe(true)
})

test('开发者可删除订单，删除后列表刷新', async ({ page }) => {
  await page.goto('/tests/order-records-harness.html?deletable=1')
  await expect(page.getByText('共 3 笔订单', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '删除 POS-TEST-ORDER-002' }).click()
  const dialog = page.getByRole('dialog', { name: '删除订单确认' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('POS-TEST-ORDER-002', { exact: true })).toBeVisible()
  const confirmButton = dialog.getByRole('button', { name: '确认删除', exact: true })
  await expect(confirmButton).toBeDisabled()
  await dialog.getByRole('checkbox').check()
  await expect(confirmButton).toBeEnabled()
  await confirmButton.click()
  await expect(page.getByText('共 2 笔订单', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-001', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-002', { exact: true })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.__deletedOrderIds)).toEqual(['order-2'])
})

test('订单删除入口仅开发者可见', async ({ page }) => {
  await page.goto('/tests/order-records-harness.html?deletable=1&role=admin')
  await expect(page.getByText('POS-TEST-ORDER-002', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '删除 POS-TEST-ORDER-002' })).toHaveCount(0)
})

test('手机与 iPad 订单明细及操作按钮适配触控', async ({ page }) => {
  for (const viewport of [{ width: 390, height: 844 }, { width: 820, height: 1180 }]) {
    await page.setViewportSize(viewport)
    await page.goto('/tests/order-records-harness.html?deletable=1')
    const orderCard = page.getByRole('row').filter({ hasText: 'POS-TEST-ORDER-002' })
    await expect(orderCard).toBeVisible()
    const cardBox = await orderCard.boundingBox()
    expect(cardBox.width).toBeLessThanOrEqual(viewport.width)
    const actionButtons = orderCard.getByRole('button')
    for (let index = 0; index < await actionButtons.count(); index += 1) {
      const box = await actionButtons.nth(index).boundingBox()
      expect(box.height).toBeGreaterThanOrEqual(44)
    }
    await orderCard.getByRole('button', { name: '查看明细 POS-TEST-ORDER-002' }).click()
    const detail = page.getByRole('dialog', { name: '订单明细' })
    await expect(detail).toBeVisible()
    await expect(detail.getByText('草莓奶油蛋糕', { exact: true })).toBeVisible()
    const closeButton = detail.getByRole('button', { name: '关闭', exact: true }).last()
    await expect.poll(async () => (await closeButton.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(overflow).toBeLessThanOrEqual(1)
    await closeButton.click()
  }
})

test('整单退款后订单变为已退款', async ({ page }) => {
  await page.goto('/tests/order-records-harness.html')
  await page.getByRole('button', { name: /退款 POS-TEST-ORDER-001/ }).click()
  const dialog = page.getByRole('dialog', { name: '订单退款' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('整单退款', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '确认退款', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('row').filter({ hasText: 'POS-TEST-ORDER-001' }).getByText('已退款', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /退款 POS-TEST-ORDER-001/ })).toHaveCount(0)
  await page.getByRole('button', { name: /明细/ }).first().click()
  await expect(page.getByRole('dialog', { name: '订单明细' }).getByText('退款记录', { exact: true })).toBeVisible()
  await expect(page.getByRole('dialog', { name: '订单明细' }).getByText(/卡皮巴拉布丁×1/)).toBeVisible()
})

test('部分退款按商品退指定数量', async ({ page }) => {
  await page.goto('/tests/order-records-harness.html')
  await page.getByRole('button', { name: /退款 POS-TEST-ORDER-003/ }).click()
  const dialog = page.getByRole('dialog', { name: '订单退款' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '部分退款', exact: true }).click()
  const puddingRow = dialog.locator('tr').filter({ hasText: '卡皮巴拉布丁' })
  await puddingRow.locator('input').fill('1')
  await expect(dialog.locator('tfoot').getByText('¥72.00', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '确认退款', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('row').filter({ hasText: 'POS-TEST-ORDER-003' }).getByText('部分退款', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /明细/ }).last().click()
  const detail = page.getByRole('dialog', { name: '订单明细' })
  await expect(detail.getByText('退款记录', { exact: true })).toBeVisible()
  await expect(detail.getByText(/卡皮巴拉布丁×1/)).toBeVisible()
})

test('微信支付订单支持部分退款，待支付订单显示去支付', async ({ page }) => {
  await page.goto('/tests/order-records-harness.html')
  await expect(page.getByRole('button', { name: /退款 POS-TEST-ORDER-003/ })).toBeVisible()
  const payButton = page.getByRole('button', { name: /去支付 POS-TEST-ORDER-002/ })
  await expect(payButton).toBeVisible()
  await payButton.click()
  await expect.poll(() => page.evaluate(() => window.__payOrder)).toEqual({ id: 'order-2', orderNo: 'POS-TEST-ORDER-002' })
})

test('门店可将点错的待支付订单作废并记录原因', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 })
  await page.goto('/tests/order-records-harness.html?role=cashier')
  const order = page.getByRole('row').filter({ hasText: 'POS-TEST-ORDER-002' })
  await expect(order.getByRole('button', { name: '作废 POS-TEST-ORDER-002' })).toBeVisible()
  await order.getByRole('button', { name: '作废 POS-TEST-ORDER-002' }).click()

  const dialog = page.getByRole('dialog', { name: '作废订单确认' })
  await expect(dialog).toBeVisible()
  const confirmButton = dialog.getByRole('button', { name: '确认作废', exact: true })
  await expect(confirmButton).toBeDisabled()
  await dialog.getByRole('button', { name: '重复下单', exact: true }).click()
  await expect(confirmButton).toBeEnabled()
  await confirmButton.click()

  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('订单 POS-TEST-ORDER-002 已作废', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-ORDER-002', { exact: true })).toHaveCount(0)
  await expect(page.getByText('共 2 笔订单', { exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.__cancelledOrders)).toEqual([{ id: 'order-2', reason: '重复下单' }])
})

test('手机底部导航包含 POS点单并可跳转', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/mobile-nav-harness.html')
  const nav = page.getByRole('navigation', { name: '手机快捷导航' })
  await expect(nav).toBeVisible()
  const glassStyle = await nav.locator('.mobile-liquid-nav__glass').evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      backdropFilter: style.backdropFilter || style.webkitBackdropFilter,
      borderRadius: style.borderRadius,
      position: getComputedStyle(element.closest('nav')).position,
      bottom: element.closest('nav').getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
    }
  })
  expect(glassStyle.backdropFilter).toContain('blur')
  expect(Number.parseFloat(glassStyle.borderRadius)).toBeGreaterThanOrEqual(24)
  expect(glassStyle.position).toBe('fixed')
  expect(Math.abs(glassStyle.bottom - glassStyle.viewportHeight)).toBeLessThanOrEqual(1)
  await expect(page.getByRole('button', { name: '首页', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('button', { name: 'POS点单', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'POS点单', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__navigated)).toEqual(['store-pos'])
})

test('订单明细支持点击遮罩与 Escape 关闭，点击面板内部不关闭', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto('/tests/order-records-harness.html')
  await page.getByRole('button', { name: /明细/ }).first().click()
  const dialog = page.getByRole('dialog', { name: '订单明细' })
  await expect(dialog).toBeVisible()

  // 点击面板内部不关闭
  await dialog.getByText('商品明细', { exact: true }).click()
  await expect(dialog).toBeVisible()

  // 点击遮罩边缘关闭
  await page.mouse.click(8, 8)
  await expect(dialog).toHaveCount(0)

  // 再次打开后按 Escape 关闭
  await page.getByRole('button', { name: /明细/ }).first().click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

for (const viewport of [{ width: 375, height: 812 }, { width: 390, height: 844 }]) {
  test(`${viewport.width}px 手机端订单记录卡片右侧展示商品摘要且无重叠与溢出`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.goto('/tests/order-records-harness.html?richItems=1')
    await expect(page.getByText('共 4 笔订单', { exact: true })).toBeVisible()

    const cards = page.locator('tbody tr')
    const cardCount = await cards.count()
    expect(cardCount).toBe(4)
    for (let i = 0; i < cardCount; i += 1) {
      await expect(cards.nth(i).getByTestId('order-card-items-summary')).toBeVisible()
    }

    const richCard = page.getByRole('row').filter({ hasText: 'POS-TEST-ORDER-RICH' })
    await expect(richCard.getByTestId('order-card-item-line')).toHaveCount(3)
    await expect(richCard.getByTestId('order-card-items-total')).toHaveText('共 6 件 · 等 4 项')

    const metrics = await richCard.evaluate((row) => {
      const cardRect = row.getBoundingClientRect().toJSON()
      const tds = [...row.querySelectorAll(':scope > td')]
      const summaryTd = tds[4]
      const summaryBox = summaryTd.getBoundingClientRect().toJSON()
      const leftIndices = [1, 2, 5, 6, 7]
      const leftRects = leftIndices.map((idx) => tds[idx].getBoundingClientRect().toJSON())
      const leftMaxRight = Math.max(...leftRects.map((r) => r.right))
      const priceRect = tds[5].getBoundingClientRect().toJSON()
      const payRect = tds[6].getBoundingClientRect().toJSON()
      const statusRect = tds[7].getBoundingClientRect().toJSON()
      const firstItemName = row.querySelector('[data-testid="order-card-item-line"] span')
      const buttons = [...tds[8].querySelectorAll('button')].map((b) => ({
        text: b.textContent.trim(),
        ...b.getBoundingClientRect().toJSON(),
      }))
      return {
        cardWidth: Number(cardRect.width.toFixed(2)),
        cardHeight: Number(cardRect.height.toFixed(2)),
        cardRight: Number(cardRect.right.toFixed(2)),
        leftMaxRight: Number(leftMaxRight.toFixed(2)),
        leftWidth: Number((summaryBox.x - cardRect.x).toFixed(2)),
        summaryX: Number(summaryBox.x.toFixed(2)),
        summaryWidth: Number(summaryBox.width.toFixed(2)),
        summaryRight: Number(summaryBox.right.toFixed(2)),
        payRight: Number(payRect.right.toFixed(2)),
        statusX: Number(statusRect.x.toFixed(2)),
        statusRight: Number(statusRect.right.toFixed(2)),
        priceHeight: Number(priceRect.height.toFixed(2)),
        longNameTruncated: firstItemName ? (firstItemName.scrollWidth > firstItemName.clientWidth && getComputedStyle(firstItemName).textOverflow === 'ellipsis') : false,
        longNameHeight: firstItemName ? Number(firstItemName.getBoundingClientRect().height.toFixed(2)) : 0,
        buttons: buttons.map((b) => ({ text: b.text, h: Number(b.height.toFixed(2)), right: Number(b.right.toFixed(2)) })),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })
    console.log('[ORDER_MOBILE_METRICS]', JSON.stringify({ viewport: viewport.width, ...metrics }))
    expect(metrics.summaryX).toBeGreaterThanOrEqual(metrics.leftMaxRight - 1)
    expect(metrics.summaryRight).toBeLessThanOrEqual(metrics.cardRight + 1)
    expect(metrics.statusX).toBeGreaterThanOrEqual(metrics.payRight - 1)
    expect(metrics.statusRight).toBeLessThanOrEqual(metrics.summaryX + 1)
    expect(metrics.longNameTruncated).toBe(true)
    expect(metrics.longNameHeight).toBeLessThanOrEqual(22)
    expect(metrics.overflow).toBeLessThanOrEqual(1)
    expect(metrics.buttons.length).toBeGreaterThanOrEqual(2)
    for (const btn of metrics.buttons) {
      expect(btn.h).toBeGreaterThanOrEqual(44)
      expect(btn.right).toBeLessThanOrEqual(metrics.cardRight + 1)
    }
  })
}
