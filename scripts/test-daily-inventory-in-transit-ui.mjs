// Playwright WebKit (390px) 验证：每日盘点糖果分类在途标签、箱单位、不裁切不重叠及「保存当日修改」品牌色 #EA0029
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { webkit } from '@playwright/test'
import { createServer } from 'vite'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const screenshotOut =
  process.env.DAILY_INV_SCREENSHOT_PATH
  || '/Users/buxieshi/.gemini/antigravity/brain/dc21140d-65ad-4851-90ea-92bc41f92697/daily-inventory-candy-390px.png'

const vite = await createServer({ root, server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
await vite.listen()
const baseUrl = vite.resolvedUrls.local[0]
const browser = await webkit.launch({ headless: true })

after(async () => {
  await browser.close()
  await vite.close()
})

test('390px WebKit: 每日盘点糖果分类显示在途标签、箱单位、零重叠与 #EA0029 保存按钮', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
  try {
    await page.goto(`${baseUrl}tests/daily-inventory-store-sync-harness.html?scenario=candy-in-transit`)
    const toggle = page.getByTestId('cat-toggle-candy_box')
    await toggle.waitFor()
    await toggle.click()

    const no11Row = page.getByTestId('daily-inv-row-dii-candy_box-11')
    await no11Row.waitFor()

    // 1. 单位与在途标签文案断言
    const no1Row = page.getByTestId('daily-inv-row-dii-candy_box-01')
    const no6Row = page.getByTestId('daily-inv-row-dii-candy_box-06')
    const no12Row = page.getByTestId('daily-inv-row-dii-candy_box-12')

    assert.match(await no1Row.textContent(), /\(箱\)/)
    assert.match(await no1Row.getByTestId('daily-inv-intransit-dii-candy_box-01').textContent(), /在途 5 箱/)

    // No.6 无在途，不渲染在途标签；缺货建议仍正常显示“箱”
    assert.equal(await no6Row.getByTestId('daily-inv-intransit-dii-candy_box-06').count(), 0)
    assert.equal(
      (await no6Row.getByTestId('daily-inv-suggestion-dii-candy_box-06').textContent()).trim(),
      '缺货 · 建议补 1 箱',
    )

    // No.11 旧单位“盒”兜底为“箱”，实盘缺货建议不受在途影响，独立展示“在途 10 箱”
    assert.match(await no11Row.textContent(), /\(箱\)/)
    assert.doesNotMatch(await no11Row.textContent(), /\(盒\)/)
    assert.equal(
      (await no11Row.getByTestId('daily-inv-suggestion-dii-candy_box-11').textContent()).trim(),
      '缺货 · 建议补 1 箱',
    )
    assert.equal(
      (await no11Row.getByTestId('daily-inv-intransit-dii-candy_box-11').textContent()).trim(),
      '在途 10 箱',
    )

    // No.12 小数在途
    assert.equal(
      (await no12Row.getByTestId('daily-inv-intransit-dii-candy_box-12').textContent()).trim(),
      '在途 2.5 箱',
    )

    // 2. 390px 几何位置校验：无横向溢出、标签不压住“昨日 0”且彼此不重叠、不挤压右侧输入区
    const layout = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="daily-inv-row-dii-candy_box-11"]')
      const sug = row.querySelector('[data-testid="daily-inv-suggestion-dii-candy_box-11"]')
      const trn = row.querySelector('[data-testid="daily-inv-intransit-dii-candy_box-11"]')
      const prev = row.querySelector('[data-testid="daily-inv-prev-dii-candy_box-11"]')
      const minusBtn = row.querySelector('button[aria-label^="减少"]')
      const submitBtn = document.querySelector('[data-testid="daily-inv-submit-btn"]')

      const r = (el) => {
        const b = el.getBoundingClientRect()
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }
      }
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        row: r(row),
        sug: r(sug),
        trn: r(trn),
        prev: r(prev),
        minusBtn: r(minusBtn),
        submitText: submitBtn?.textContent?.trim() || '',
        submitBg: submitBtn ? getComputedStyle(submitBtn).backgroundColor : '',
      }
    })

    assert.ok(layout.scrollWidth <= layout.innerWidth, `Horizontal overflow: ${layout.scrollWidth} > ${layout.innerWidth}`)
    assert.ok(layout.sug.bottom <= layout.prev.top + 0.5, `Suggestion overlaps prev: ${JSON.stringify(layout)}`)
    assert.ok(layout.trn.bottom <= layout.prev.top + 0.5, `In-transit overlaps prev: ${JSON.stringify(layout)}`)
    const overlaps = !(
      layout.sug.right <= layout.trn.left + 0.5
      || layout.trn.right <= layout.sug.left + 0.5
      || layout.sug.bottom <= layout.trn.top + 0.5
      || layout.trn.bottom <= layout.sug.top + 0.5
    )
    assert.equal(overlaps, false, `Suggestion overlaps in-transit: ${JSON.stringify(layout)}`)
    assert.ok(layout.sug.right <= layout.minusBtn.left + 0.5, `Suggestion overlaps right controls: ${JSON.stringify(layout)}`)
    assert.ok(layout.trn.right <= layout.minusBtn.left + 0.5, `In-transit overlaps right controls: ${JSON.stringify(layout)}`)

    // 3. 底部「保存当日修改」按钮品牌色 #EA0029 === rgb(234, 0, 41)
    assert.equal(layout.submitText, '保存当日修改')
    assert.equal(layout.submitBg, 'rgb(234, 0, 41)')

    // 截一张完整无遮挡的 390px 预览图（所有断言已在上方 390x844 完成）
    await page.setViewportSize({ width: 390, height: 1280 })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(150)
    fs.mkdirSync(path.dirname(screenshotOut), { recursive: true })
    await page.screenshot({ path: screenshotOut, fullPage: true })
  } finally {
    await page.close()
  }
})
