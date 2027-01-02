import { test, expect } from '@playwright/test'

async function pointerHold(page, locator, durationMs = 520, moveOffset = null) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('Target element has no bounding box')
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2

  await locator.evaluate((el, { cx, cy }) => {
    el.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: cx,
      clientY: cy,
    }))
  }, { cx: x, cy: y })

  if (moveOffset) {
    await page.waitForTimeout(120)
    await locator.evaluate((el, { cx, cy, dx, dy }) => {
      el.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: cx + dx,
        clientY: cy + dy,
      }))
    }, { cx: x, cy: y, dx: moveOffset.dx, dy: moveOffset.dy })
  }

  await page.waitForTimeout(durationMs)

  await locator.evaluate((el, { cx, cy }) => {
    el.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      clientX: cx,
      clientY: cy,
    }))
    // 模拟浏览器在 pointerup 后可能紧跟的 click，验证抑制逻辑
    el.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: cx,
      clientY: cy,
    }))
  }, { cx: x, cy: y })
}

test('390×844 单击打开原对话框，拖动超阈值不进入 Live，长按进入 Live 且底层可点击滚动', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  const youbaiBtn = page.getByTestId('mobile-bottom-nav-youbai')
  await expect(youbaiBtn).toBeVisible()

  // 1. 单击保持打开原对话框
  await youbaiBtn.click()
  await expect(page.getByTestId('mock-ai-drawer')).toBeVisible()
  await expect(page.getByTestId('youbai-live-overlay')).toHaveCount(0)
  await page.getByTestId('mock-ai-drawer-close').click()
  await expect(page.getByTestId('mock-ai-drawer')).toHaveCount(0)

  // 2. 按住后移动超过 10px（模拟滚动），不触发 Live
  await pointerHold(page, youbaiBtn, 520, { dx: 0, dy: 24 })
  await expect(page.getByTestId('youbai-live-overlay')).toHaveCount(0)

  // 3. 正常长按 450ms 以上并松手，进入顶部 Live 且不打开原抽屉
  await pointerHold(page, youbaiBtn, 540)
  const overlay = page.getByTestId('youbai-live-overlay')
  await expect(overlay).toBeVisible()
  await expect(page.getByTestId('mock-ai-drawer')).toHaveCount(0)
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('聆听中')

  // 验证触发轻震动兜底
  const vibrateCalls = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.vibrateCalls)
  expect(vibrateCalls).toContain(15)

  // 4. 验证底层页面未被锁滚动，仍可点击与滚动
  const overlayStyle = await overlay.evaluate((el) => ({
    pointerEvents: getComputedStyle(el).pointerEvents,
    bodyPosition: document.body.style.position,
  }))
  expect(overlayStyle.pointerEvents).toBe('none')
  expect(overlayStyle.bodyPosition).not.toBe('fixed')

  const underlayBtn = page.getByTestId('underlay-action-btn')
  await underlayBtn.click()
  await expect(underlayBtn).toContainText('底层按钮点击次数: 1')

  await page.evaluate(() => window.scrollTo(0, 260))
  const scrollY = await page.evaluate(() => window.scrollY)
  expect(scrollY).toBeGreaterThan(100)

  // 5. 点击 × 退出并释放麦克风
  await page.getByTestId('youbai-live-close').click()
  await expect(overlay).toHaveCount(0)
  const stopCalls = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.stopCalls)
  expect(stopCalls).toBe(1)
})

test('390×844 状态流转、配色禁黑底、#2C2220 领跑圆点时序、原地多行过渡与 FIFO 3 条顶替', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 540)
  const overlay = page.getByTestId('youbai-live-overlay')
  await expect(overlay).toBeVisible()

  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('今天官舍店营收怎么样？')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })

  // 用户胶囊出现，随后进入查询中
  const userCapsule = page.getByTestId('youbai-live-capsule').first()
  await expect(userCapsule).toBeVisible()
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('查询中')

  // 验证领跑圆点初始为 #2C2220（rgb(44, 34, 32)），非红色
  const leadDotCoreColor = await page.evaluate(() => {
    const core = document.querySelector('.youbai-live-lead-dot__core')
    return core ? getComputedStyle(core).backgroundColor : null
  })
  expect(leadDotCoreColor).toBe('rgb(44, 34, 32)')

  // 等待用户胶囊经历完整时序到 done
  await page.waitForTimeout(1350)
  const userColors = await userCapsule.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
    dotStage: el.getAttribute('data-dot-stage'),
  }))
  expect(userColors.bg).toBe('rgba(255, 254, 251, 0.92)')
  expect(userColors.color).toBe('rgb(44, 34, 32)')
  expect(userColors.dotStage).toBe('done')

  // 推送流式回复：先短单行，再原地变长成多行（验证节点未替换 + 圆角 999 -> 22）
  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('meta', { conversationId: 'conv-live-1', remainingToday: 29 })
    req.send('delta', { text: '官舍店今日' })
  })

  const assistantCapsule = page.getByTestId('youbai-live-capsule').nth(1)
  await expect(assistantCapsule).toBeVisible()
  await page.evaluate(() => {
    window.__TRACKED_NODE__ = document.querySelectorAll('[data-testid="youbai-live-capsule"]')[1]
  })
  await page.waitForTimeout(600)

  const assistantSingle = await assistantCapsule.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    radius: el.style.borderRadius,
    multiline: el.getAttribute('data-multiline'),
  }))
  expect(assistantSingle.bg).toBe('rgba(232, 245, 250, 0.94)')
  expect(assistantSingle.radius).toBe('999px')
  expect(assistantSingle.multiline).toBe('false')

  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('delta', { text: '营收 12,800 元，较昨日同期增长约 14.5%，整体堂食与外卖比例稳定，热销榜前三均为新品系列。' })
  })
  await page.waitForTimeout(260)

  const sameNodeCheck = await page.evaluate(() => {
    const nowNode = document.querySelectorAll('[data-testid="youbai-live-capsule"]')[1]
    return {
      sameNode: nowNode === window.__TRACKED_NODE__,
      radius: nowNode?.style.borderRadius,
      multiline: nowNode?.getAttribute('data-multiline'),
    }
  })
  expect(sameNodeCheck.sameNode).toBe(true)
  expect(sameNodeCheck.multiline).toBe('true')
  expect(sameNodeCheck.radius).toBe('22px')

  // 结束流式，状态回到聆听中
  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('done', {
      reply: '官舍店今日营收 12,800 元，较昨日同期增长约 14.5%，整体堂食与外卖比例稳定，热销榜前三均为新品系列。',
      remainingToday: 29,
    })
    req.close()
  })
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('聆听中')

  // 再发一轮（共 4 条），校验 FIFO 顶替后活跃胶囊 <= 3 且携带 conversationId 复用上下文
  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('那太古坊呢？')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })
  await page.waitForTimeout(100)
  const secondPayload = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.streamPayloads[1])
  expect(secondPayload.conversationId).toBe('conv-live-1')

  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[1]
    req.send('delta', { text: '太古坊今日营收 9,420 元。' })
    req.send('done', { reply: '太古坊今日营收 9,420 元。', remainingToday: 28 })
    req.close()
  })
  await page.waitForTimeout(360)

  const activeSlots = await page.locator('[data-testid="youbai-live-capsule-slot"][data-exiting="false"]').count()
  expect(activeSlots).toBe(3)
})

test('390×844 流式期间用户再次开口 barge-in 立即 abort 上一条请求，静音超时自动退出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 540)
  const overlay = page.getByTestId('youbai-live-overlay')
  await expect(overlay).toBeVisible()

  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('查一下本月排班')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('查询中')

  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('delta', { text: '本月排班共' })
  })
  await page.waitForTimeout(150)

  // 流式期间模拟用户开口打断
  await page.evaluate(() => {
    window.__YOUBAI_EMIT_BARGE_IN__()
  })
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('聆听中')
  const aborted = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.streamAborts[0]?.aborted)
  expect(aborted).toBe(true)

  // 触发静音满 60 秒自动退出
  await page.evaluate(() => {
    window.__YOUBAI_EMIT_IDLE_TIMEOUT__()
  })
  await expect(overlay).toHaveCount(0)
  const stopCalls = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.stopCalls)
  expect(stopCalls).toBe(1)
})

test('390×844 prefers-reduced-motion: reduce 关闭呼吸与领跑圆点动画且胶囊正常显示', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 540)
  await expect(page.getByTestId('youbai-live-overlay')).toBeVisible()

  const orbAnim = await page.evaluate(() => {
    const sphere = document.querySelector('.youbai-live-orb__sphere')
    return sphere ? getComputedStyle(sphere).animationName : null
  })
  expect(orbAnim).toBe('none')

  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('简洁模式测试')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })
  const capsule = page.getByTestId('youbai-live-capsule').first()
  await expect(capsule).toBeVisible()
  await expect(capsule).toContainText('简洁模式测试')
  await expect(page.getByTestId('youbai-live-lead-dot')).toHaveCount(0)
})
