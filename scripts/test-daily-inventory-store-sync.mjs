import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { webkit } from '@playwright/test'
import { createServer } from 'vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const vite = await createServer({ root, server: { host: '127.0.0.1', port: 0 }, logLevel: 'silent' })
await vite.listen()
const baseUrl = vite.resolvedUrls.local[0]
const browser = await webkit.launch({ headless: true })

after(async () => {
  await browser.close()
  await vite.close()
})

test('DailyInventoryPage shares storeKey across count, cash, config tabs and overview jumps', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  try {
    await page.goto(`${baseUrl}tests/daily-inventory-store-sync-harness.html`)
    const countSelect = page.getByTestId('daily-inv-store-select')
    await countSelect.waitFor()
    await page.waitForFunction(() => document.querySelector('[data-testid="daily-inv-store-select"]')?.value === 'guanshe')

    // 1. Switch store in count tab -> switch to cash tab -> store stays xidan
    await countSelect.selectOption('xidan')
    await page.waitForFunction(() => document.querySelector('[data-testid="daily-inv-store-select"]')?.value === 'xidan')
    await page.getByTestId('daily-inv-tab-cash').click()
    const cashSelect = page.getByTestId('cash-store-select')
    await cashSelect.waitFor()
    assert.equal(await cashSelect.inputValue(), 'xidan')
    assert.equal(
      await page.evaluate(() => window.__requests.some((r) => r.path === '/api/v2/daily-inventory/cash' && r.search.includes('storeKey=xidan'))),
      true,
    )

    // 2. Switch store in cash tab -> switch to config tab and back to count tab -> store stays tongying
    await cashSelect.selectOption('tongying')
    await page.waitForFunction(() => document.querySelector('[data-testid="cash-store-select"]')?.value === 'tongying')
    await page.getByTestId('daily-inv-tab-config').click()
    const configSelect = page.getByTestId('config-store-select')
    await configSelect.waitFor()
    assert.equal(await configSelect.inputValue(), 'tongying')

    await page.getByTestId('daily-inv-tab-count').click()
    await countSelect.waitFor()
    assert.equal(await countSelect.inputValue(), 'tongying')

    // 3. Jump from overview store card updates shared storeKey across tabs
    await page.getByTestId('daily-inv-tab-overview').click()
    await page.getByTestId('overview-store-card-guanshe').waitFor()
    await page.getByTestId('overview-cash-row-guanshe').click()
    await cashSelect.waitFor()
    assert.equal(await cashSelect.inputValue(), 'guanshe')
    await page.getByTestId('daily-inv-tab-count').click()
    await countSelect.waitFor()
    assert.equal(await countSelect.inputValue(), 'guanshe')
  } finally {
    await page.close()
  }
})

test('DailyInventoryPage preserves dirty-draft guard when switching tabs or stores', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  try {
    await page.goto(`${baseUrl}tests/daily-inventory-store-sync-harness.html`)
    const countSelect = page.getByTestId('daily-inv-store-select')
    await countSelect.waitFor()
    await countSelect.selectOption('xidan')
    await page.waitForFunction(() => document.querySelector('[data-testid="daily-inv-store-select"]')?.value === 'xidan')

    // Make count tab dirty by editing item input
    await page.getByTestId('cat-toggle-cat-1').click()
    const numInput = page.locator('input[type="number"]').first()
    await numInput.waitFor()
    await numInput.fill('9')

    // Attempt switching store dropdown while dirty -> blocked by leave confirmation modal
    await countSelect.selectOption('tongying')
    await page.getByText('有未保存的盘点修改').waitFor()
    await page.getByRole('button', { name: '留下保存' }).click()
    assert.equal(await countSelect.inputValue(), 'xidan')

    // Attempt switching to cash tab while dirty -> blocked by leave confirmation modal
    await page.getByTestId('daily-inv-tab-cash').click()
    await page.getByText('有未保存的盘点修改').waitFor()
    await page.getByRole('button', { name: '留下保存' }).click()
    assert.equal(await countSelect.isVisible(), true)
    assert.equal(await countSelect.inputValue(), 'xidan')

    // Confirm discard -> switches to cash tab and keeps xidan
    await page.getByTestId('daily-inv-tab-cash').click()
    await page.getByText('有未保存的盘点修改').waitFor()
    await page.getByRole('button', { name: /放弃/ }).click()
    const cashSelect = page.getByTestId('cash-store-select')
    await cashSelect.waitFor()
    assert.equal(await cashSelect.inputValue(), 'xidan')
  } finally {
    await page.close()
  }
})

test('Standalone FinancePage (non-embedded) keeps both filter and form store selectors unchanged', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  try {
    await page.goto(`${baseUrl}tests/daily-inventory-store-sync-harness.html?mode=finance-standalone`)
    await page.getByTestId('finance-filter-store-select').waitFor()
    await page.getByTestId('finance-expense-store-select').waitFor()
    assert.equal(await page.getByTestId('finance-filter-store-select').inputValue(), 'all')
    await page.getByTestId('finance-filter-store-select').selectOption('xidan')
    assert.equal(await page.getByTestId('finance-filter-store-select').inputValue(), 'xidan')
    // Form store remains independently selectable in standalone mode
    assert.equal(await page.getByTestId('finance-expense-store-select').isVisible(), true)
    assert.equal(await page.getByTestId('finance-expense-store-locked').count(), 0)
  } finally {
    await page.close()
  }
})
