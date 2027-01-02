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

test('390×844 单击打开原对话框、拖动取消、长按启动涟漪与音效、底层可点击滚动与 × 退出', async ({ page }) => {
  const pageErrors = []
  page.on('pageerror', (err) => pageErrors.push(err.message))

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

  // 2. 按住后移动超过 10px（模拟滚动），不触发 Live 与音效
  await pointerHold(page, youbaiBtn, 520, { dx: 0, dy: 24 })
  await expect(page.getByTestId('youbai-live-overlay')).toHaveCount(0)
  const chimeBefore = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.chimeCalls)
  expect(chimeBefore).toBe(0)

  // 3. 正常长按 450ms 以上并松手，进入顶部 Live 并触发全局微光涟漪 + 启动音效 + 轻震动
  await pointerHold(page, youbaiBtn, 500)
  const overlay = page.getByTestId('youbai-live-overlay')
  await expect(overlay).toBeVisible()
  await expect(page.getByTestId('mock-ai-drawer')).toHaveCount(0)
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('聆听中')

  const launchFx = page.getByTestId('youbai-live-launch-fx')
  await expect(launchFx).toBeVisible()
  const fxPointerEvents = await launchFx.evaluate((el) => getComputedStyle(el).pointerEvents)
  expect(fxPointerEvents).toBe('none')

  const afterLaunch = await page.evaluate(() => ({
    vibrateCalls: window.__YOUBAI_TEST_STATE__.vibrateCalls,
    chimeCalls: window.__YOUBAI_TEST_STATE__.chimeCalls,
  }))
  expect(afterLaunch.vibrateCalls).toContain(15)
  expect(afterLaunch.chimeCalls).toBe(1)

  // 涟漪自动消失不拦截点击
  await page.waitForTimeout(950)
  await expect(page.getByTestId('youbai-live-launch-fx')).toHaveCount(0)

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
  expect(pageErrors).toEqual([])
})

test('390×844 无用户胶囊、固定单回复槽位紧贴状态签（无大块空白）、#2C2220 领跑圆点与多轮复用', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 520)
  const overlay = page.getByTestId('youbai-live-overlay')
  await expect(overlay).toBeVisible()

  // 第 1 轮：无用户问句胶囊，查询中保持干净留白
  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('今天官舍店营收怎么样？')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('查询中')
  await expect(page.locator('[data-testid="youbai-live-capsule"][data-role="user"]')).toHaveCount(0)
  await expect(page.getByTestId('youbai-live-capsule')).toHaveCount(0)

  // 推送第 1 条回复（先短单行，验证领跑圆点颜色 #2C2220 + 磨砂淡海盐天蓝 + 原地多行过渡）
  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('meta', { conversationId: 'conv-live-1', remainingToday: 29 })
    req.send('delta', { text: '官舍店今日' })
  })

  const replyCapsule = page.getByTestId('youbai-live-capsule')
  await expect(replyCapsule).toHaveCount(1)
  await expect(replyCapsule).toBeVisible()
  const leadDotCoreColor = await page.evaluate(() => {
    const core = document.querySelector('.youbai-live-lead-dot__core')
    return core ? getComputedStyle(core).backgroundColor : null
  })
  expect(leadDotCoreColor).toBe('rgb(44, 34, 32)')

  await page.evaluate(() => {
    window.__TRACKED_NODE__ = document.querySelector('[data-testid="youbai-live-capsule"]')
  })
  await page.waitForTimeout(600)

  const singleStyle = await replyCapsule.evaluate((el) => ({
    bg: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
    radius: el.style.borderRadius,
    multiline: el.getAttribute('data-multiline'),
  }))
  expect(singleStyle.bg).toBe('rgba(232, 245, 250, 0.94)')
  expect(singleStyle.color).toBe('rgb(44, 34, 32)')
  expect(singleStyle.radius).toBe('999px')
  expect(singleStyle.multiline).toBe('false')

  // 原地变长成多行，节点引用未替换且圆角平滑切至 22px
  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('delta', { text: '营收 12,800 元，较昨日同期增长约 14.5%，热销榜前三均为新品系列。' })
  })
  await page.waitForTimeout(260)
  const sameNodeCheck = await page.evaluate(() => {
    const nowNode = document.querySelector('[data-testid="youbai-live-capsule"]')
    return {
      sameNode: nowNode === window.__TRACKED_NODE__,
      radius: nowNode?.style.borderRadius,
      multiline: nowNode?.getAttribute('data-multiline'),
    }
  })
  expect(sameNodeCheck.sameNode).toBe(true)
  expect(sameNodeCheck.multiline).toBe('true')
  expect(sameNodeCheck.radius).toBe('22px')

  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('done', {
      reply: '官舍店今日营收 12,800 元，较昨日同期增长约 14.5%，热销榜前三均为新品系列。',
      remainingToday: 29,
    })
    req.close()
  })
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('聆听中')

  // 第 2、3 轮回复：验证始终仅 1 条回复胶囊、复用 conversationId、且紧贴状态签底部（6-16px）
  for (let round = 2; round <= 3; round += 1) {
    await page.evaluate((r) => {
      window.__YOUBAI_TEST_STATE__.nextTranscripts.push(`追问第 ${r} 轮`)
      window.__YOUBAI_EMIT_UTTERANCE__()
    }, round)
    await expect(page.getByTestId('youbai-live-status-pill')).toContainText('查询中')
    const payload = await page.evaluate((idx) => window.__YOUBAI_TEST_STATE__.streamPayloads[idx], round - 1)
    expect(payload.conversationId).toBe('conv-live-1')

    await page.evaluate((r) => {
      const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[r - 1]
      req.send('delta', { text: `第 ${r} 轮最新回复：通盈中心店今日营收 ${(9000 + r * 200).toLocaleString()} 元。` })
      req.send('done', {
        reply: `第 ${r} 轮最新回复：通盈中心店今日营收 ${(9000 + r * 200).toLocaleString()} 元。`,
        remainingToday: 30 - r,
      })
      req.close()
    }, round)

    await page.waitForTimeout(360)
    await expect(page.locator('[data-testid="youbai-live-capsule"][data-role="user"]')).toHaveCount(0)
    await expect(page.getByTestId('youbai-live-capsule')).toHaveCount(1)
    await expect(page.getByTestId('youbai-live-capsule')).toContainText(`第 ${round} 轮最新回复`)

    const gap = await page.evaluate(() => {
      const pill = document.querySelector('[data-testid="youbai-live-status-pill"]').getBoundingClientRect()
      const cap = document.querySelector('[data-testid="youbai-live-capsule"]').getBoundingClientRect()
      return Number((cap.top - pill.bottom).toFixed(2))
    })
    expect(gap).toBeGreaterThanOrEqual(6)
    expect(gap).toBeLessThanOrEqual(16)
  }
})

test('390×844 超长 12 行含「数据覆盖说明」回复限高不压底栏，点击可展开/收起全文', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 520)
  await expect(page.getByTestId('youbai-live-overlay')).toBeVisible()

  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('给我完整经营汇总')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })

  const longReply = [
    '今日全门店总营收 ¥48,260，较昨日同期 +11.2%。',
    '1. 官舍店：¥16,420（订单 142，客单 ¥115.6）',
    '2. 通盈中心店：¥12,840（订单 118，客单 ¥108.8）',
    '3. 太古坊店：¥9,680（订单 92，客单 ¥105.2）',
    '4. 西单店：¥5,320（订单 61，客单 ¥87.2）',
    '5. 朝外店：¥4,000（订单 45，客单 ¥88.9）',
    '热销前三：海盐焦糖生巧、抹茶生椰拿铁、英式伯爵茶太妃糖。',
    '库存预警：泰式奶茶散糖余量偏低，建议今日补货。',
    '审批待办：2 笔门店报损待复核。',
    '数据覆盖说明：本统计截至今日 12:30 北京时间，已排除测试订单及全额退款单；外卖平台结算存在约 15 分钟延迟，最终以日结账单为准。',
  ].join('\n')

  await page.evaluate((replyText) => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('meta', { conversationId: 'conv-long-1', remainingToday: 29 })
    req.send('delta', { text: replyText })
    req.send('done', { reply: replyText, remainingToday: 29 })
    req.close()
  }, longReply)

  await page.waitForTimeout(420)
  const capsule = page.getByTestId('youbai-live-capsule')
  await expect(capsule).toBeVisible()

  // 收起态：隐藏「数据覆盖说明」、高度 <= 136px 且底部严格高于底栏顶部
  await expect(capsule).not.toContainText('数据覆盖说明')
  await expect(page.getByTestId('youbai-live-expand-toggle')).toContainText('展开全文')

  const collapsedMetrics = await page.evaluate(() => {
    const cap = document.querySelector('[data-testid="youbai-live-capsule"]').getBoundingClientRect()
    const nav = document.querySelector('[data-testid="mobile-bottom-nav"]').getBoundingClientRect()
    return {
      capHeight: Number(cap.height.toFixed(2)),
      capBottom: Number(cap.bottom.toFixed(2)),
      navTop: Number(nav.top.toFixed(2)),
      gapToNav: Number((nav.top - cap.bottom).toFixed(2)),
    }
  })
  expect(collapsedMetrics.capHeight).toBeLessThanOrEqual(136)
  expect(collapsedMetrics.capBottom).toBeLessThan(collapsedMetrics.navTop)
  expect(collapsedMetrics.gapToNav).toBeGreaterThan(200)

  // 点击展开全文：可见完整「数据覆盖说明」，且展开态仍不压底栏
  await capsule.click()
  await page.waitForTimeout(320)
  await expect(capsule).toHaveAttribute('data-expanded', 'true')
  await expect(capsule).toContainText('数据覆盖说明：本统计截至今日 12:30')
  await expect(page.getByTestId('youbai-live-expand-toggle')).toContainText('收起')

  const expandedMetrics = await page.evaluate(() => {
    const cap = document.querySelector('[data-testid="youbai-live-capsule"]').getBoundingClientRect()
    const nav = document.querySelector('[data-testid="mobile-bottom-nav"]').getBoundingClientRect()
    return {
      capBottom: Number(cap.bottom.toFixed(2)),
      navTop: Number(nav.top.toFixed(2)),
    }
  })
  expect(expandedMetrics.capBottom).toBeLessThan(expandedMetrics.navTop)

  // 再次点击收起
  await capsule.click()
  await page.waitForTimeout(320)
  await expect(capsule).toHaveAttribute('data-expanded', 'false')
  await expect(capsule).not.toContainText('数据覆盖说明')
})

test('390×844 顶部柚白球与底部导航栏一致且无 outline 杂边', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 520)
  await expect(page.getByTestId('youbai-live-overlay')).toBeVisible()

  const orbCompare = await page.evaluate(() => {
    const topImg = document.querySelector('[data-testid="youbai-live-orb-img"]')
    const bottomImg = document.querySelector('[data-testid="mobile-bottom-nav-youbai"] img')
    const topStyle = topImg ? getComputedStyle(topImg) : null
    return {
      hasTopImg: Boolean(topImg),
      sameSrc: Boolean(topImg && bottomImg && topImg.currentSrc === bottomImg.currentSrc),
      outlineStyle: topStyle?.outlineStyle,
      outlineWidth: topStyle?.outlineWidth,
      borderTopWidth: topStyle?.borderTopWidth,
      boxShadow: topStyle?.boxShadow,
    }
  })
  expect(orbCompare.hasTopImg).toBe(true)
  expect(orbCompare.sameSrc).toBe(true)
  expect(orbCompare.outlineStyle).toBe('none')
  expect(orbCompare.borderTopWidth).toBe('0px')
  expect(orbCompare.boxShadow).toBe('none')
})

test('390×844 barge-in 立即 abort 上一条请求、60s 静音超时退出、reduced-motion 关闭涟漪与领跑圆点', async ({ page }) => {
  // 1. barge-in 与静音退出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/tests/youbai-live-harness.html')

  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 520)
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

  await page.evaluate(() => {
    window.__YOUBAI_EMIT_BARGE_IN__()
  })
  await expect(page.getByTestId('youbai-live-status-pill')).toContainText('聆听中')
  const aborted = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.streamAborts[0]?.aborted)
  expect(aborted).toBe(true)

  await page.evaluate(() => {
    window.__YOUBAI_EMIT_IDLE_TIMEOUT__()
  })
  await expect(overlay).toHaveCount(0)
  const stopCalls = await page.evaluate(() => window.__YOUBAI_TEST_STATE__.stopCalls)
  expect(stopCalls).toBe(1)

  // 2. prefers-reduced-motion: reduce 关闭涟漪、呼吸与领跑圆点
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/tests/youbai-live-harness.html')
  await pointerHold(page, page.getByTestId('mobile-bottom-nav-youbai'), 520)
  await expect(page.getByTestId('youbai-live-overlay')).toBeVisible()
  await expect(page.getByTestId('youbai-live-launch-fx')).toHaveCount(0)

  const orbImgAnim = await page.evaluate(() => {
    const img = document.querySelector('[data-testid="youbai-live-orb-img"]')
    return img ? getComputedStyle(img).animationName : null
  })
  expect(orbImgAnim).toBe('none')

  await page.evaluate(() => {
    window.__YOUBAI_TEST_STATE__.nextTranscripts.push('简洁模式测试')
    window.__YOUBAI_EMIT_UTTERANCE__()
  })
  await page.evaluate(() => {
    const req = window.__YOUBAI_TEST_STATE__.pendingStreamControllers[0]
    req.send('delta', { text: '简洁模式回复已到达' })
    req.send('done', { reply: '简洁模式回复已到达', remainingToday: 29 })
    req.close()
  })
  await expect(page.getByTestId('youbai-live-capsule')).toBeVisible()
  await expect(page.getByTestId('youbai-live-capsule')).toContainText('简洁模式回复已到达')
  await expect(page.getByTestId('youbai-live-lead-dot')).toHaveCount(0)
})
