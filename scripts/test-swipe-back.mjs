import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  hasHorizontalScrollAncestor,
  isSwipeBackGesture,
  shouldCompleteSwipe,
  shouldIgnoreSwipeBackStart,
} from '../src/utils/swipeBack.js'

const base = { startX: 18, startY: 300, endX: 120, endY: 308, duration: 280 }
const vw = 390 // iPhone 尺寸

test('左侧边缘快速右滑可以返回', () => {
  assert.equal(isSwipeBackGesture(base), true)
})

test('非边缘起手、距离不足或反向滑动不会返回', () => {
  assert.equal(isSwipeBackGesture({ ...base, startX: 50 }), false)
  assert.equal(isSwipeBackGesture({ ...base, endX: 70 }), false)
  assert.equal(isSwipeBackGesture({ ...base, endX: 0 }), false)
})

test('纵向滚动和过慢手势不会误触返回', () => {
  assert.equal(isSwipeBackGesture({ ...base, endX: 110, endY: 390 }), false)
  assert.equal(isSwipeBackGesture({ ...base, duration: 1200 }), false)
})

test('慢速拖拽：超过屏宽 28% 完成返回', () => {
  const dx = vw * 0.3 // 117px
  assert.equal(shouldCompleteSwipe({ dx, viewportWidth: vw, velocityX: 0.1 }), true)
  assert.equal(shouldCompleteSwipe({ dx: vw * 0.2, viewportWidth: vw, velocityX: 0.1 }), false)
})

test('快速甩动：距离不大但速度足够也返回', () => {
  // 40px 位移、0.9px/ms（900px/s）快速甩动 → 返回
  assert.equal(shouldCompleteSwipe({ dx: 40, viewportWidth: vw, velocityX: 0.9 }), true)
  // 距离过小（<24px）即使速度快也不返回
  assert.equal(shouldCompleteSwipe({ dx: 15, viewportWidth: vw, velocityX: 1.5 }), false)
})

test('速度慢且距离不足时回弹（不返回）', () => {
  assert.equal(shouldCompleteSwipe({ dx: 60, viewportWidth: vw, velocityX: 0.2 }), false)
})

test('进度边界：0 或负位移不返回', () => {
  assert.equal(shouldCompleteSwipe({ dx: 0, viewportWidth: vw, velocityX: 0 }), false)
  assert.equal(shouldCompleteSwipe({ dx: -20, viewportWidth: vw, velocityX: 0 }), false)
})

function makeFakeDoc({ overlayOpen = false } = {}) {
  const body = { tag: 'body', parentElement: null }
  const html = {
    tag: 'html',
    classList: { contains: (cls) => overlayOpen && cls === 'budu-overlay-open' },
  }
  return { body, documentElement: html }
}

test('hasHorizontalScrollAncestor 仅拦截真正可横向滚动的祖先（不含 body/html）', () => {
  const doc = makeFakeDoc()
  const styles = new WeakMap()
  const getStyle = (el) => styles.get(el) || { overflowX: 'visible' }

  const scroller = { parentElement: doc.body, scrollWidth: 600, clientWidth: 390 }
  styles.set(scroller, { overflowX: 'auto' })
  const child = { parentElement: scroller, scrollWidth: 80, clientWidth: 80 }
  assert.equal(hasHorizontalScrollAncestor(child, { doc, getComputedStyleFn: getStyle }), true)

  const nonOverflow = { parentElement: doc.body, scrollWidth: 390, clientWidth: 390 }
  styles.set(nonOverflow, { overflowX: 'auto' })
  const child2 = { parentElement: nonOverflow, scrollWidth: 80, clientWidth: 80 }
  assert.equal(hasHorizontalScrollAncestor(child2, { doc, getComputedStyleFn: getStyle }), false)

  styles.set(doc.body, { overflowX: 'auto' })
  doc.body.scrollWidth = 900
  doc.body.clientWidth = 390
  const plain = { parentElement: doc.body, scrollWidth: 390, clientWidth: 390 }
  assert.equal(hasHorizontalScrollAncestor(plain, { doc, getComputedStyleFn: getStyle }), false)
})

test('shouldIgnoreSwipeBackStart 拦截表单、显式忽略、弹层及横滑容器，支持 allowInOverlay 放行', () => {
  const makeTarget = ({ matchIgnore = false, matchOverlay = false, parentElement = null } = {}) => ({
    parentElement,
    scrollWidth: 100,
    clientWidth: 100,
    closest(selector) {
      if (selector.includes('data-swipe-back-ignore')) return matchIgnore ? {} : null
      if (selector.includes('role="dialog"')) return matchOverlay ? {} : null
      return null
    },
  })
  const docClosed = makeFakeDoc({ overlayOpen: false })
  const docOpen = makeFakeDoc({ overlayOpen: true })
  const noScroll = () => ({ overflowX: 'visible' })

  // 普通页面放行
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ parentElement: docClosed.body }), doc: docClosed, getComputedStyleFn: noScroll }), false)
  // 表单 / 显式 ignore 始终拦截（即使 allowInOverlay）
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ matchIgnore: true }), allowInOverlay: true, doc: docOpen, getComputedStyleFn: noScroll }), true)
  // 全局弹层打开时默认拦截，allowInOverlay 时放行
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ parentElement: docOpen.body }), doc: docOpen, getComputedStyleFn: noScroll }), true)
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ parentElement: docOpen.body }), allowInOverlay: true, doc: docOpen, getComputedStyleFn: noScroll }), false)
  // dialog 内部默认拦截，allowInOverlay 时放行
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ matchOverlay: true, parentElement: docClosed.body }), doc: docClosed, getComputedStyleFn: noScroll }), true)
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ matchOverlay: true, parentElement: docClosed.body }), allowInOverlay: true, doc: docClosed, getComputedStyleFn: noScroll }), false)
  // 横向滚动容器即使 allowInOverlay 也拦截
  const scroller = { parentElement: docOpen.body, scrollWidth: 800, clientWidth: 360 }
  const hStyle = (el) => (el === scroller ? { overflowX: 'scroll' } : { overflowX: 'visible' })
  assert.equal(shouldIgnoreSwipeBackStart({ target: makeTarget({ matchOverlay: true, parentElement: scroller }), allowInOverlay: true, doc: docOpen, getComputedStyleFn: hStyle }), true)
})

test('CSS 与每日盘点手势契约检查', () => {
  const css = fs.readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')
  const countTab = fs.readFileSync(new URL('../src/components/daily-inventory/DailyInventoryCountTab.jsx', import.meta.url), 'utf8')
  assert.match(css, /\bhtml\s*\{[\s\S]*?overscroll-behavior-y:\s*contain;/)
  assert.match(css, /\bbody\s*\{[\s\S]*?overscroll-behavior-y:\s*contain;/)
  // 确保未在 body 全局禁用 -webkit-touch-callout
  const bodyRule = css.match(/\n\s*body\s*\{([^}]*)\}/)
  assert.ok(bodyRule)
  assert.doesNotMatch(bodyRule[1], /-webkit-touch-callout\s*:\s*none/)
  // .budu-no-callout 不得包含 touch-action: manipulation 以免覆盖 .touch-none
  const noCalloutRule = css.match(/\.budu-no-callout\s*\{([^}]*)\}/)
  assert.ok(noCalloutRule)
  assert.doesNotMatch(noCalloutRule[1], /touch-action/)
  // 每日盘点步进器与档位按钮防长按选字
  assert.match(countTab, /aria-label=\{`减少 \$\{it\.name\}`\}[\s\S]*?select-none/)
  assert.match(countTab, /aria-label=\{`增加 \$\{it\.name\}`\}[\s\S]*?select-none/)
  assert.match(countTab, /role="radio"[\s\S]*?select-none/)
})
