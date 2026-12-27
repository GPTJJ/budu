import { expect, test } from '@playwright/test'

async function beginSwipeRightFromEdge(page, { y = 400, distance = 120 } = {}) {
  await page.evaluate(({ y: clientY, distance: dx }) => {
    const target = document.elementFromPoint(8, clientY) || document.body
    const makeTouch = (clientX) => ({
      identifier: 1,
      target,
      clientX,
      clientY,
      pageX: clientX,
      pageY: clientY,
      screenX: clientX,
      screenY: clientY,
    })
    window.__swipeBackTest = { target, makeTouch, clientY, distance: dx }
    const start = makeTouch(8)
    const move = makeTouch(8 + dx)
    const dispatch = (type, touches, changedTouches) => {
      const event = new TouchEvent(type, { bubbles: true, cancelable: true })
      Object.defineProperties(event, {
        touches: { value: touches },
        changedTouches: { value: changedTouches },
      })
      target.dispatchEvent(event)
    }
    dispatch('touchstart', [start], [start])
    dispatch('touchmove', [move], [move])
  }, { y, distance })
}

async function endSwipeRightFromEdge(page) {
  await page.evaluate(() => {
    const state = window.__swipeBackTest
    if (!state) return
    const move = state.makeTouch(8 + state.distance)
    const event = new TouchEvent('touchend', { bubbles: true, cancelable: true })
    Object.defineProperties(event, {
      touches: { value: [] },
      changedTouches: { value: [move] },
    })
    state.target.dispatchEvent(event)
    delete window.__swipeBackTest
  })
}

async function swipeRightFromEdge(page, options) {
  await beginSwipeRightFromEdge(page, options)
  await endSwipeRightFromEdge(page)
}

async function enterPayment(page, url) {
  await page.goto(url)
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
}

for (const width of [320, 340, 375, 390, 430, 1024]) {
  test(`${width}px POS header 使用 lowercase budu`, async ({ page }) => {
    await page.setViewportSize({ width, height: width >= 768 ? 768 : 820 })
    await page.goto(`/tests/pos-harness.html?user=brand-header-${width}`)
    await expect(page.getByText('budu POS', { exact: true })).toHaveCount(1)
    if (width >= 768) await expect(page.getByText('budu POS', { exact: true })).toBeVisible()
    await expect(page.getByText('BUDU POS', { exact: true })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  })
}

test('iPad 横屏商品分类固定五列并按正式顺序换成两行', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=category-layout')
  const categoryRegion = page.getByLabel('商品分类')
  const buttons = categoryRegion.getByRole('button')
  await expect(buttons).toHaveCount(8)
  await expect(buttons.first()).toHaveText('全部')
  const layout = await categoryRegion.evaluate((region) => {
    const rects = [...region.querySelectorAll('button')].map((button) => {
      const rect = button.getBoundingClientRect()
      return { text: button.textContent.trim(), x: rect.x, y: rect.y, width: rect.width, right: rect.right, bottom: rect.bottom }
    })
    const rows = [...new Set(rects.map((rect) => Math.round(rect.y)))]
    return {
      rects,
      rows,
      perRow: rows.map((rowY) => rects.filter((rect) => Math.round(rect.y) === rowY).length),
      region: region.getBoundingClientRect().toJSON(),
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })
  expect(layout.rects.map((item) => item.text)).toEqual(['全部', '布丁', '蛋糕', '饮品', '冰淇淋', '巧克力豆', '森醒', '太妃糖礼盒超长分类名称'])
  expect(layout.rows).toHaveLength(2)
  expect(layout.perRow).toEqual([5, 3])
  expect(Math.max(...layout.rects.map((item) => item.width)) - Math.min(...layout.rects.map((item) => item.width))).toBeLessThanOrEqual(1)
  expect(Math.max(...layout.rects.map((item) => item.right))).toBeLessThanOrEqual(layout.region.right + 1)
  expect(layout.pageOverflow).toBe(0)

  await page.getByRole('button', { name: '冰淇淋', exact: true }).click()
  await expect(page.getByRole('button', { name: /香草冰淇淋/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /卡皮巴拉布丁/ })).toHaveCount(0)
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await expect(page.getByRole('button', { name: /卡皮巴拉布丁/ })).toBeVisible()

  await page.setViewportSize({ width: 1440, height: 900 })
  await expect.poll(() => categoryRegion.evaluate((region) => {
    const rows = [...new Set([...region.querySelectorAll('button')].map((button) => Math.round(button.getBoundingClientRect().y)))]
    return {
      perRow: rows.map((rowY) => [...region.querySelectorAll('button')].filter((button) => Math.round(button.getBoundingClientRect().y) === rowY).length),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })).toEqual({ perRow: [5, 3], overflow: 0 })
})

test('POS 商品组聚合后选择款式仍把真实 SKU 加入订单', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=product-group-order&groups=1')
  const luckyGroup = page.locator('[data-product-group-id="pg-lucky"]')
  await expect(luckyGroup).toHaveCount(1)
  await expect(luckyGroup).toContainText('12号幸运小饼干')
  await expect(luckyGroup).toContainText('¥79.00 起')
  await expect(luckyGroup).toContainText('4 个款式')
  await expect(page.locator('[data-product-id="p-lucky-blue"]')).toHaveCount(0)
  await expect(luckyGroup.locator('img')).toHaveAttribute('src', /\/api\/v2\/pos\/product-groups\/pg-lucky\/thumbnail/)
  await expect(luckyGroup.locator('img')).toHaveAttribute('loading', 'lazy')

  const samePriceGroup = page.locator('[data-product-group-id="pg-yeti"]')
  await expect(samePriceGroup).toContainText('¥99.00')
  await expect(samePriceGroup).not.toContainText('起')
  await expect(samePriceGroup.locator('img')).toHaveAttribute('src', /\/api\/v2\/pos\/products\/p-yeti-white\/thumbnail/)

  await luckyGroup.click()
  const sheet = page.getByRole('dialog', { name: '选择12号幸运小饼干款式' })
  await expect(sheet.locator('[data-variant-product-id]')).toHaveCount(4)
  await expect(sheet.locator('[data-variant-product-id="p-lucky-blue"] img')).toHaveAttribute('src', /\/api\/v2\/pos\/products\/p-lucky-blue\/thumbnail/)
  await expect(sheet.locator('[data-variant-product-id="p-lucky-blue"] img')).toHaveAttribute('loading', 'lazy')
  await expect(sheet.getByText('蓝', { exact: true })).toBeVisible()
  await sheet.locator('[data-variant-product-id="p-lucky-blue"]').click()
  await expect(page.getByText('12号幸运小饼干-蓝', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  const orderBody = await page.evaluate(() => window.__lastPosOrderBody)
  expect(orderBody.items).toEqual([expect.objectContaining({ productId: 'p-lucky-blue', quantity: 1 })])
})

test('POS 商品组支持组名、款式与 SKU 搜索且单一结果直接展示真实商品', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=product-group-search&groups=1')
  const search = page.getByPlaceholder('搜索商品名称 / SKU / 条码')
  await search.fill('12号幸运小饼干')
  await expect(page.locator('[data-product-group-id="pg-lucky"]')).toBeVisible()
  await search.fill('蓝')
  await expect(page.locator('[data-product-id="p-lucky-blue"]')).toBeVisible()
  await expect(page.locator('[data-product-group-id="pg-lucky"]')).toHaveCount(0)
  await search.fill('LUCKY-12-BLUE')
  await expect(page.locator('[data-product-id="p-lucky-blue"]')).toBeVisible()
  await page.locator('[data-product-id="p-lucky-blue"]').click()
  await expect(page.getByTestId('pos-cart-panel').getByText('12号幸运小饼干-蓝', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
})

for (const width of [320, 340, 375, 390, 430]) {
  test(`${width}px POS 商品组与款式层无横向溢出`, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 })
    await page.goto(`/tests/pos-harness.html?user=product-group-mobile-${width}&groups=1`)
    const group = page.locator('[data-product-group-id="pg-lucky"]')
    await expect(group).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
    await group.click()
    const sheet = page.getByRole('dialog', { name: '选择12号幸运小饼干款式' })
    await expect(sheet).toBeVisible()
    const bounds = await sheet.locator(':scope > div').nth(1).boundingBox()
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.width).toBeLessThanOrEqual(width)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
  })
}

test('iPad 横屏左订单右商品、快速加购、购物车和搜索', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=layout-user')
  await expect(page.getByRole('heading', { name: '当前订单' })).toBeVisible()
  const layout = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    cart: document.querySelector('[data-testid="pos-cart-panel"]')?.getBoundingClientRect().toJSON(),
    catalog: document.querySelector('[data-testid="pos-catalog-panel"]')?.getBoundingClientRect().toJSON(),
  }))
  expect(layout.width).toBe(1024)
  expect(layout.height).toBe(768)
  expect(layout.scrollWidth).toBe(1024)
  expect(layout.scrollHeight).toBe(768)
  expect(layout.cart.x).toBe(0)
  expect(layout.cart.right).toBeLessThanOrEqual(layout.catalog.x + 1)
  expect(layout.cart.width).toBeGreaterThanOrEqual(390)
  expect(layout.catalog.width).toBeGreaterThan(layout.cart.width)

  const productGrid = await page.locator('[data-testid="pos-product-grid"]').evaluate((grid) => {
    const cards = [...grid.querySelectorAll('[data-testid="pos-product-card"]')].slice(0, 4)
    const cardRects = cards.map((card) => card.getBoundingClientRect().toJSON())
    const longName = grid.querySelector('[data-product-id="p-4"] [data-testid="pos-product-name"]')
    const longNameRect = longName.getBoundingClientRect()
    return {
      columns: getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length,
      cardRects,
      longNameHeight: longNameRect.height,
      longNameClientHeight: longName.clientHeight,
      longNameScrollHeight: longName.scrollHeight,
    }
  })
  expect(productGrid.columns).toBe(3)
  expect(productGrid.cardRects).toHaveLength(4)
  expect(productGrid.cardRects[0].y).toBeCloseTo(productGrid.cardRects[1].y, 0)
  expect(productGrid.cardRects[1].y).toBeCloseTo(productGrid.cardRects[2].y, 0)
  expect(productGrid.cardRects[3].y).toBeGreaterThan(productGrid.cardRects[0].bottom)
  expect(productGrid.longNameHeight).toBeGreaterThan(30)
  expect(productGrid.longNameScrollHeight).toBeLessThanOrEqual(productGrid.longNameClientHeight + 1)

  const product = page.locator('main').getByRole('button', { name: /卡皮巴拉布丁/ })
  const productBox = await product.boundingBox()
  expect(productBox.height).toBeGreaterThanOrEqual(94)
  expect(productBox.height).toBeLessThanOrEqual(120)
  for (let i = 0; i < 30; i += 1) await product.click()
  await expect(page.getByText('合计 · 30 件', { exact: true })).toBeVisible()
  await expect(page.getByText('¥2,160.00', { exact: true }).last()).toBeVisible()

  await page.locator('button:has(svg.lucide-plus)').last().click()
  await page.locator('button:has(svg.lucide-minus)').last().click()
  await expect(page.getByText('合计 · 30 件', { exact: true })).toBeVisible()
  await page.getByPlaceholder('搜索商品名称 / SKU / 条码').fill('690000000002')
  await expect(page.getByRole('button', { name: /草莓奶油蛋糕/ })).toBeVisible()
  await expect(product).toHaveCount(0)
  await page.getByPlaceholder('搜索商品名称 / SKU / 条码').fill('')
  await page.getByRole('button', { name: '蛋糕', exact: true }).click()
  await expect(page.getByRole('button', { name: /草莓奶油蛋糕/ })).toBeVisible()
  await expect(product).toHaveCount(0)
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await expect(product).toBeVisible()
  page.on('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '清空', exact: true }).click()
  await expect(page.getByText('合计 · 0 件', { exact: true })).toBeVisible()

  await page.setViewportSize({ width: 768, height: 1024 })
  await expect.poll(() => page.locator('[data-testid="pos-product-grid"]').evaluate((grid) => (
    getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length
  ))).toBe(3)
  await expect(page.locator('[data-product-id="p-4"] [data-testid="pos-product-name"]')).toBeVisible()
})

test('待支付、模拟支付和成功页刷新恢复', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=refresh-user')
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await expect(page.getByText('¥72.00', { exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '现金收款', exact: true }).click()
  await page.getByRole('dialog', { name: '现金收款确认' }).getByRole('button', { name: '确认收款', exact: true }).click()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  await expect(page.getByText('POS-TEST-refresh-user', { exact: true })).toBeVisible()
})

test('两个员工浏览器上下文的购物车互不串单', async ({ browser }) => {
  const contextA = await browser.newContext({ viewport: { width: 1024, height: 768 } })
  const contextB = await browser.newContext({ viewport: { width: 1024, height: 768 } })
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  await Promise.all([
    pageA.goto('http://127.0.0.1:5198/tests/pos-harness.html?user=employee-a'),
    pageB.goto('http://127.0.0.1:5198/tests/pos-harness.html?user=employee-b'),
  ])
  await pageA.locator('main').getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await pageB.locator('main').getByRole('button', { name: /草莓奶油蛋糕/ }).click()
  await pageB.locator('main').getByRole('button', { name: /草莓奶油蛋糕/ }).click()
  await expect(pageA.getByText('合计 · 1 件', { exact: true })).toBeVisible()
  await expect(pageB.getByText('合计 · 2 件', { exact: true })).toBeVisible()
  await contextA.close()
  await contextB.close()
})

test('iPad 横屏扫码窗口、连续识别与同码防重复提交', async ({ page }) => {
  const authCode = '134567890123456789'
  await enterPayment(page, `/tests/pos-harness.html?user=scanner-layout&codes=${authCode}&duplicate=1&scanDelay=250`)
  await page.getByRole('button', { name: '微信扫码', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '微信付款码扫码' })
  await expect(dialog).toBeVisible()
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  const scannerBox = await dialog.locator(':scope > div').boundingBox()
  expect(viewport).toEqual({ width: 1024, height: 768 })
  expect(scannerBox.width).toBeLessThanOrEqual(992)
  expect(scannerBox.height).toBeLessThanOrEqual(736)
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__paymentRequestCount)).toBe(1)
  expect(await page.evaluate(() => window.__cameraTrackStops)).toBeGreaterThan(0)
  expect(await page.evaluate((code) => JSON.stringify(sessionStorage).includes(code), authCode)).toBe(false)
})

test('相机权限拒绝时显示中文提示并可取消', async ({ page }) => {
  await enterPayment(page, '/tests/pos-harness.html?user=camera-denied&camera=denied')
  await page.getByRole('button', { name: '支付宝扫码', exact: true }).click()
  await expect(page.getByText(/相机权限被拒绝/)).toBeVisible()
  await page.getByRole('button', { name: '重新扫码', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__cameraStarts)).toBe(2)
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('扫码时切后台会释放相机，返回后重新扫码', async ({ page }) => {
  await enterPayment(page, '/tests/pos-harness.html?user=camera-background&scanDelay=800')
  await page.getByRole('button', { name: '微信扫码', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.getByText(/页面已进入后台，摄像头已关闭/)).toBeVisible()
  expect(await page.evaluate(() => window.__cameraTrackStops)).toBeGreaterThan(0)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.getByRole('button', { name: '重新扫码', exact: true }).click()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__cameraStarts)).toBe(2)
})

test('模拟支付失败后可重新扫描新付款码', async ({ page }) => {
  await enterPayment(page, '/tests/pos-harness.html?user=camera-retry&codes=FAIL00000001,134567890123456789')
  await page.getByRole('button', { name: '微信扫码', exact: true }).click()
  await expect(page.getByText('模拟支付失败，请重新扫码', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '微信扫码', exact: true }).click()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__paymentRequestCount)).toBe(2)
})

test('支付处理中提示勿重复付款，关闭后可重新选择支付方式', async ({ page }) => {
  await enterPayment(page, '/tests/pos-harness.html?user=pending-close&paymode=pending')
  await page.getByRole('button', { name: '微信扫码', exact: true }).click()
  await expect(page.getByText('正在确认支付，请勿重复付款', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '关闭当前支付', exact: true }).click()
  await expect(page.getByText('当前支付已关闭，可以重新选择支付方式', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '现金收款', exact: true }).click()
  await page.getByRole('dialog', { name: '现金收款确认' }).getByRole('button', { name: '确认收款', exact: true }).click()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__paymentRequestCount)).toBe(2)
})

test('live 现金模式：微信/支付宝暂未开通，现金确认收款后完成订单', async ({ page }) => {
  await enterPayment(page, '/tests/pos-harness.html?user=cash-live&posmode=live')
  await expect(page.getByText('现金收款 · 当面确认后完成订单', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /微信扫码/ })).toBeDisabled()
  await expect(page.getByRole('button', { name: /支付宝扫码/ })).toBeDisabled()
  await page.getByRole('button', { name: '现金收款', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '现金收款确认' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('¥72.00', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '确认收款', exact: true }).click()
  await expect(page.getByText('现金已收款，订单已完成', { exact: true })).toBeVisible()
  await expect(page.getByText('支付方式', { exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.__paymentRequestCount)).toBe(1)
})

test('iPad WebKit 支付宝灰度开启后可扫码，付款码不写浏览器存储', async ({ page }) => {
  const authCode = '287634438256643948'
  await enterPayment(page, `/tests/pos-harness.html?user=alipay-live&posmode=live&alipay=1&codes=${authCode}`)
  await expect(page.getByRole('button', { name: '支付宝扫码', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: /微信扫码/ })).toBeDisabled()
  await page.getByRole('button', { name: '支付宝扫码', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '支付宝付款码扫码' })).toBeVisible()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  expect(await page.evaluate((code) => JSON.stringify({ local: localStorage, session: sessionStorage }).includes(code), authCode)).toBe(false)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
})

test('375px 支付宝 pending 时禁用跨渠道付款，撤销明确后恢复', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await enterPayment(page, '/tests/pos-harness.html?user=alipay-pending&posmode=live&alipay=1&paymode=pending&codes=287634438256643948')
  await page.getByRole('button', { name: '支付宝扫码', exact: true }).click()
  await expect(page.getByText('正在核对支付宝扣款结果，请勿再次扫码或改用其他支付方式', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /现金收款/ })).toBeDisabled()
  await expect(page.getByRole('button', { name: /支付宝扫码/ })).toBeDisabled()
  await page.getByRole('button', { name: '关闭当前支付', exact: true }).click()
  await expect(page.getByRole('button', { name: '现金收款', exact: true })).toBeEnabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
})

test('手机端 POS：底部结算栏、分类横滑、购物车抽屉与结算', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/pos-harness.html?user=mobile-pos')
  await expect(page.getByRole('button', { name: /卡皮巴拉布丁/ })).toBeVisible()
  await expect(page.getByRole('button', { name: '结算', exact: true })).toBeVisible()
  await expect(page.getByText('当前订单', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '蛋糕', exact: true }).click()
  await expect(page.getByRole('button', { name: /草莓奶油蛋糕/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /卡皮巴拉布丁/ })).toHaveCount(0)
  await page.getByRole('button', { name: '全部', exact: true }).click()
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await expect(page.getByText('合计 · 1 件', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '打开购物车', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: '购物车' })
  await expect(drawer).toBeVisible()
  await expect(drawer.getByText('当前订单', { exact: true })).toBeVisible()
  await drawer.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await expect(page.getByText('¥72.00', { exact: true })).toBeVisible()
})

test('移动端右滑按页面层级返回，并释放扫码摄像头', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/pos-harness.html?user=swipe-back&scanDelay=800')
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()

  await page.getByRole('button', { name: '打开购物车', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '购物车' })).toBeVisible()
  await beginSwipeRightFromEdge(page, { distance: 240 })
  await expect.poll(() => page.evaluate(() => Number(
    getComputedStyle(document.documentElement).getPropertyValue('--swipe-back-progress'),
  ))).toBeGreaterThan(0.5)
  const tracking = await page.evaluate(() => ({
    active: document.documentElement.classList.contains('swipe-back-active'),
    transform: getComputedStyle(document.getElementById('root')).transform,
    progress: Number(getComputedStyle(document.documentElement).getPropertyValue('--swipe-back-progress')),
  }))
  expect(tracking.active).toBe(true)
  expect(tracking.transform).not.toBe('none')
  expect(tracking.progress).toBeGreaterThan(0.5)
  await endSwipeRightFromEdge(page)
  await expect(page.getByRole('dialog', { name: '购物车' })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('swipe-back-active'))).toBe(false)

  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '微信扫码', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '微信付款码扫码' })).toBeVisible()
  await swipeRightFromEdge(page)
  await expect(page.getByRole('dialog', { name: '微信付款码扫码' })).toHaveCount(0)
  expect(await page.evaluate(() => window.__cameraTrackStops)).toBeGreaterThan(0)

  await swipeRightFromEdge(page)
  await expect(page.getByText('应付金额', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '结算', exact: true })).toBeVisible()
  await swipeRightFromEdge(page)
  await expect.poll(() => page.evaluate(() => window.__posExitCount)).toBe(1)
})

test('未付款返回后再次进入 POS 不直接跳付款页', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=return-bug')
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回点单', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '结算', exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByText('应付金额', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '结算', exact: true })).toBeVisible()
  await expect(page.getByText('合计 · 1 件', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回点单', exact: true }).click()
  await page.getByRole('button', { name: '退出 POS', exact: true }).click()
  await page.reload()
  await expect(page.getByText('应付金额', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '结算', exact: true })).toBeVisible()
})

test('POS 赠送/折扣/备注 对应减免并可结算', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=gift-discount')
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await page.getByRole('button', { name: /草莓奶油蛋糕/ }).click()
  await expect(page.getByText('合计 · 2 件', { exact: true })).toBeVisible()
  await expect(page.getByText('¥110.00', { exact: true }).last()).toBeVisible()

  await page.getByRole('button', { name: '赠送 卡皮巴拉布丁', exact: true }).click()
  await expect(page.getByText('¥0.00 赠送', { exact: true })).toBeVisible()
  await expect(page.getByText('¥38.00', { exact: true }).last()).toBeVisible()

  await page.getByRole('button', { name: '9折', exact: true }).click()
  await expect(page.getByText('¥34.20', { exact: true })).toBeVisible()
  await expect(page.getByText('优惠 -¥75.80', { exact: true })).toBeVisible()

  await page.getByLabel('折扣输入').fill('8.5')
  await expect(page.getByText('¥32.30', { exact: true })).toBeVisible()
  await expect(page.getByText('优惠 -¥77.70', { exact: true })).toBeVisible()
  await page.getByPlaceholder('订单备注').fill('测试备注')

  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await expect(page.getByText('¥32.30', { exact: true })).toBeVisible()
})

test('POS 赠送商品再次单点按正常价加入（不再整行赠送）', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=gift-discount')
  await page.locator('main').getByRole('button', { name: /卡皮巴拉布丁/ }).first().click()
  await page.getByRole('button', { name: '赠送 卡皮巴拉布丁', exact: true }).click()
  await expect(page.getByText('¥0.00 赠送', { exact: true })).toBeVisible()

  await page.locator('main').getByRole('button', { name: /卡皮巴拉布丁/ }).first().click()
  await expect(page.getByText('合计 · 2 件', { exact: true })).toBeVisible()
  await expect(page.getByText('¥0.00 赠送', { exact: true })).toBeVisible()
  await expect(page.getByText('¥72.00', { exact: true }).last()).toBeVisible()

  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await expect(page.getByText('¥72.00', { exact: true }).last()).toBeVisible()
})

test('POS 点单内可打开订单记录并返回', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=pos-orders')
  await expect(page.getByPlaceholder('搜索商品名称 / SKU / 条码')).toBeVisible()
  await page.getByRole('button', { name: /订单记录/ }).click()
  await expect(page.getByText('订单记录', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('暂无符合条件的订单', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回', exact: true }).click()
  await expect(page.getByPlaceholder('搜索商品名称 / SKU / 条码')).toBeVisible()
  await expect(page.getByRole('button', { name: /卡皮巴拉布丁/ })).toBeVisible()
})

test('待支付订单可从订单记录点击去支付并重新打开付款界面', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=resume-payment')
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回点单', exact: true }).click()
  await page.getByRole('button', { name: /订单记录/ }).click()
  await page.getByRole('button', { name: /去支付 POS-TEST-resume-payment/ }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await expect(page.getByText('订单号 POS-TEST-resume-payment', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '微信扫码', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '现金收款', exact: true }).click()
  await page.getByRole('dialog', { name: '现金收款确认' }).getByRole('button', { name: '确认收款', exact: true }).click()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '开始下一笔订单', exact: true }).click()
  await expect(page.getByText('还没有选择商品', { exact: true })).toBeVisible()
})

test('R2：POS 配置按当前门店拉取（携带 storeId），切换门店重拉并丢弃过期响应', async ({ page }) => {
  await page.goto('/tests/pos-harness.html?user=store-config&stores=2&configStale=1')
  await expect(page.getByRole('button', { name: /卡皮巴拉布丁/ })).toBeVisible()
  // 1) 首次配置请求必须携带当前门店 storeId（服务端按门店返回微信可用性）
  await expect.poll(() => page.evaluate(() => window.__posConfigRequests[0]?.storeId)).toBe('tongying')
  // 2) 切换到第二门店 → 立即触发携带新 storeId 的配置请求
  await page.getByRole('combobox').selectOption('xidan')
  await expect.poll(() => page.evaluate(() => window.__posConfigRequests.length)).toBeGreaterThanOrEqual(2)
  await expect.poll(() => page.evaluate(() => window.__posConfigRequests.at(-1)?.storeId)).toBe('xidan')
  // 3) 进入结算页：通道必须跟随西单配置（未授权微信 → 仅现金，微信/支付宝禁用）
  await page.getByRole('button', { name: /卡皮巴拉布丁/ }).click()
  await page.getByRole('button', { name: '结算', exact: true }).click()
  await expect(page.getByText('应付金额', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /微信扫码/ })).toBeDisabled()
  await expect(page.getByRole('button', { name: /支付宝扫码/ })).toBeDisabled()
  // 4) 过期响应防护：通盈的慢响应（300ms）在切换后到达，必须被丢弃，不得覆盖西单配置
  await page.waitForTimeout(600)
  await expect(page.getByRole('button', { name: /微信扫码/ })).toBeDisabled()
  await expect(page.getByRole('button', { name: /支付宝扫码/ })).toBeDisabled()
  // 5) 现金仍可用，完成订单收尾
  await page.getByRole('button', { name: '现金收款', exact: true }).click()
  await page.getByRole('dialog', { name: '现金收款确认' }).getByRole('button', { name: '确认收款', exact: true }).click()
  await expect(page.getByText('支付成功', { exact: true })).toBeVisible()
})

test('POS 连点防选字、赠/删除间距热区及手机抽屉滚动隔离（无二次确认弹窗）', async ({ page }) => {
  // 1. iPad / 桌面视口
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto('/tests/pos-harness.html?user=gesture-desktop')
  const card = page.getByTestId('pos-product-card').first()
  await expect(card).toBeVisible()
  expect(await card.evaluate((el) => getComputedStyle(el).userSelect || getComputedStyle(el).webkitUserSelect)).toBe('none')
  await card.click()

  const cartPanel = page.getByTestId('pos-cart-panel')
  const giftBtn = cartPanel.getByRole('button', { name: /^赠送 / })
  const delBtn = cartPanel.getByRole('button', { name: /^删除 / })
  const minusBtn = cartPanel.getByRole('button', { name: /^减少 / })
  const plusBtn = cartPanel.getByRole('button', { name: /^增加 / })
  for (const btn of [giftBtn, delBtn, minusBtn, plusBtn]) {
    expect(await btn.evaluate((el) => getComputedStyle(el).userSelect || getComputedStyle(el).webkitUserSelect)).toBe('none')
  }
  const giftBox = await giftBtn.boundingBox()
  const delBox = await delBtn.boundingBox()
  expect(giftBox.width).toBeGreaterThanOrEqual(36)
  expect(giftBox.height).toBeGreaterThanOrEqual(36)
  expect(delBox.width).toBeGreaterThanOrEqual(36)
  expect(delBox.height).toBeGreaterThanOrEqual(36)
  expect(delBox.x - (giftBox.x + giftBox.width)).toBeGreaterThanOrEqual(9.5)
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)

  // 点击删除直接移除，不弹确认框
  await delBtn.click()
  await expect(cartPanel.getByText('合计 · 0 件', { exact: true })).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // 2. 手机视口
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/pos-harness.html?user=gesture-mobile')
  await page.getByTestId('pos-product-card').first().click()
  await page.getByRole('button', { name: '打开购物车', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: '购物车' })
  await expect(drawer).toBeVisible()
  await expect(drawer.locator('.budu-overlay-backdrop')).toHaveCount(1)
  await expect(drawer.locator('.budu-overlay-scroll')).toHaveCount(1)

  const mGiftBox = await drawer.getByRole('button', { name: /^赠送 / }).boundingBox()
  const mDelBox = await drawer.getByRole('button', { name: /^删除 / }).boundingBox()
  const mClearBox = await drawer.getByRole('button', { name: '清空', exact: true }).boundingBox()
  expect(mGiftBox.height).toBeGreaterThanOrEqual(44)
  expect(mDelBox.height).toBeGreaterThanOrEqual(44)
  expect(mDelBox.x - (mGiftBox.x + mGiftBox.width)).toBeGreaterThanOrEqual(11.5)
  expect(mClearBox.height).toBeGreaterThanOrEqual(44)

  await drawer.getByRole('button', { name: /^删除 / }).click()
  await expect(drawer.getByText('点击商品加入购物车', { exact: true })).toBeVisible()
})

for (const viewport of [{ width: 375, height: 812 }, { width: 390, height: 844 }]) {
  test(`${viewport.width}px 手机端 POS 商品网格为 4 列方形缩略图且无溢出可加购`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.goto(`/tests/pos-harness.html?user=mobile-4col-${viewport.width}`)
    const grid = page.getByTestId('pos-product-grid')
    await expect(grid).toBeVisible()
    const metrics = await grid.evaluate((gridEl) => {
      const cards = [...gridEl.querySelectorAll('[data-testid="pos-product-card"]')]
      const first = cards[0]
      const thumb = first.querySelector(':scope > div')
      const nameEl = first.querySelector('[data-testid="pos-product-name"]')
      const priceEl = first.querySelector('[data-testid="pos-product-price"]')
      const cardRects = cards.slice(0, 5).map((c) => c.getBoundingClientRect().toJSON())
      const thumbRect = thumb.getBoundingClientRect().toJSON()
      const priceRect = priceEl.getBoundingClientRect().toJSON()
      const firstStyle = getComputedStyle(first)
      const nameStyle = getComputedStyle(nameEl)
      const priceStyle = getComputedStyle(priceEl)
      return {
        columns: getComputedStyle(gridEl).gridTemplateColumns.trim().split(/\s+/).length,
        cardCount: cards.length,
        cardWidth: Number(cardRects[0].width.toFixed(2)),
        cardHeight: Number(cardRects[0].height.toFixed(2)),
        thumbWidth: Number(thumbRect.width.toFixed(2)),
        thumbHeight: Number(thumbRect.height.toFixed(2)),
        row1Ys: cardRects.slice(0, 4).map((r) => Math.round(r.y)),
        card5Y: cardRects[4] ? Math.round(cardRects[4].y) : null,
        card1Bottom: Math.round(cardRects[0].bottom),
        nameFontSize: nameStyle.fontSize,
        priceFontSize: priceStyle.fontSize,
        priceHeight: Number(priceRect.height.toFixed(2)),
        userSelect: firstStyle.userSelect || firstStyle.webkitUserSelect,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        maxRight: Number(Math.max(...cardRects.slice(0, 4).map((r) => r.right)).toFixed(2)),
        unitHidden: [...first.querySelectorAll('span')].some((s) => s.textContent.startsWith('/') && getComputedStyle(s).display === 'none'),
      }
    })
    console.log('[POS_MOBILE_METRICS]', JSON.stringify({ viewport: viewport.width, ...metrics }))
    expect(metrics.columns).toBe(4)
    expect(metrics.cardCount).toBeGreaterThanOrEqual(4)
    expect(Math.max(...metrics.row1Ys) - Math.min(...metrics.row1Ys)).toBeLessThanOrEqual(1)
    if (metrics.card5Y !== null) {
      expect(metrics.card5Y).toBeGreaterThan(metrics.card1Bottom - 1)
    }
    expect(Math.abs(metrics.thumbWidth - metrics.thumbHeight)).toBeLessThanOrEqual(1.5)
    expect(metrics.nameFontSize).toBe('11px')
    expect(metrics.priceHeight).toBeLessThanOrEqual(22)
    expect(metrics.userSelect).toBe('none')
    expect(metrics.overflow).toBe(0)
    expect(metrics.maxRight).toBeLessThanOrEqual(viewport.width + 1)

    await grid.getByTestId('pos-product-card').first().click()
    await expect(page.getByText('合计 · 1 件', { exact: true })).toBeVisible()
  })
}
