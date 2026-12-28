import { useEffect, useRef, useState } from 'react'
import youbaiOrbImg from '../../assets/youbai-orb.png'

const STORAGE_KEY = 'budu-ai-fab-pos-v1'
const DRAG_THRESHOLD_PX = 7
const FAB_SIZE = 58

function getSafeBounds(elWidth = FAB_SIZE, elHeight = FAB_SIZE) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const minX = 10
  const maxX = Math.max(minX, vw - elWidth - 10)
  const headerEl = document.querySelector('header')
  const safeTop = headerEl ? Number.parseFloat(getComputedStyle(headerEl).paddingTop) || 0 : 0
  const minY = Math.max(12, Math.ceil(safeTop) + 8)
  const navEl = document.querySelector('[data-testid="mobile-bottom-nav"]')
  const navRect = navEl ? navEl.getBoundingClientRect() : null
  const navVisible = Boolean(navRect && navRect.height > 0 && navRect.top < vh)
  const maxY = navVisible
    ? Math.max(minY, Math.floor(navRect.top - elHeight - 12))
    : Math.max(minY, vh - elHeight - 20)
  return { minX, maxX, minY, maxY }
}

function clampPos(x, y, bounds) {
  return {
    x: Math.round(Math.min(bounds.maxX, Math.max(bounds.minX, x))),
    y: Math.round(Math.min(bounds.maxY, Math.max(bounds.minY, y))),
  }
}

export default function AiAssistantFab({ onClick, hidden = false }) {
  const btnRef = useRef(null)
  const dragRef = useRef({
    active: false,
    pointerId: null,
    startClientX: 0,
    startClientY: 0,
    startLeft: 0,
    startTop: 0,
    width: FAB_SIZE,
    height: FAB_SIZE,
    moved: false,
    lastPos: null,
  })
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef(null)
  const [pos, setPos] = useState(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
          const rect = btnRef.current?.getBoundingClientRect()
          const bounds = getSafeBounds(rect?.width || FAB_SIZE, rect?.height || FAB_SIZE)
          setPos(clampPos(parsed.x, parsed.y, bounds))
        }
      }
    } catch {
      /* 隐私模式或解析失败时保持默认右下角位置 */
    }
  }, [])

  useEffect(() => {
    const handleResize = () => {
      setPos((prev) => {
        if (!prev) return prev
        const rect = btnRef.current?.getBoundingClientRect()
        const bounds = getSafeBounds(rect?.width || FAB_SIZE, rect?.height || FAB_SIZE)
        const next = clampPos(prev.x, prev.y, bounds)
        if (next.x === prev.x && next.y === prev.y) return prev
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
        } catch {
          /* ignore */
        }
        return next
      })
    }
    window.addEventListener('resize', handleResize)
    window.addEventListener('orientationchange', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('orientationchange', handleResize)
    }
  }, [])

  const finishDrag = (e, commit) => {
    const d = dragRef.current
    if (!d.active) return
    if (e && d.pointerId !== e.pointerId) return
    try {
      if (btnRef.current && d.pointerId != null && btnRef.current.hasPointerCapture?.(d.pointerId)) {
        btnRef.current.releasePointerCapture(d.pointerId)
      }
    } catch {
      /* ignore */
    }
    if (d.moved) {
      if (commit && d.lastPos) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(d.lastPos))
        } catch {
          /* ignore */
        }
      }
      suppressClickRef.current = true
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = setTimeout(() => {
        suppressClickRef.current = false
        suppressTimerRef.current = null
      }, 60)
    }
    d.active = false
    d.pointerId = null
    d.moved = false
    d.lastPos = null
    setDragging(false)
  }

  useEffect(() => {
    const onWindowBlur = () => finishDrag(null, false)
    const onVisibilityChange = () => {
      if (document.hidden) finishDrag(null, false)
    }
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current)
    }
  }, [])

  const handlePointerDown = (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const el = btnRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      width: rect.width || FAB_SIZE,
      height: rect.height || FAB_SIZE,
      moved: false,
      lastPos: null,
    }
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId)
    } catch {
      /* ignore */
    }
  }

  const handlePointerMove = (e) => {
    const d = dragRef.current
    if (!d.active || d.pointerId !== e.pointerId) return
    const dx = e.clientX - d.startClientX
    const dy = e.clientY - d.startClientY
    if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    if (!d.moved) {
      d.moved = true
      setDragging(true)
    }
    const bounds = getSafeBounds(d.width, d.height)
    const next = clampPos(d.startLeft + dx, d.startTop + dy, bounds)
    d.lastPos = next
    setPos(next)
  }

  const handlePointerUp = (e) => finishDrag(e, true)
  const handlePointerCancel = (e) => finishDrag(e, false)

  const handleClick = (e) => {
    if (hidden) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      if (suppressTimerRef.current) {
        clearTimeout(suppressTimerRef.current)
        suppressTimerRef.current = null
      }
      e.preventDefault()
      e.stopPropagation()
      return
    }
    const rect = btnRef.current?.getBoundingClientRect()
    const origin = rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null
    onClick?.(origin)
  }

  return (
    <button
      ref={btnRef}
      type="button"
      data-testid="ai-assistant-fab"
      data-hidden={hidden ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : 'false'}
      aria-label="打开柚白"
      aria-hidden={hidden ? 'true' : undefined}
      tabIndex={hidden ? -1 : undefined}
      title="打开柚白"
      data-swipe-back-ignore="true"
      data-pull-to-refresh-ignore="true"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onClick={handleClick}
      className={`budu-no-callout youbai-fab-transition fixed right-4 bottom-[calc(5.75rem+env(safe-area-inset-bottom))] z-30 hidden h-[58px] w-[58px] min-h-[58px] min-w-[58px] appearance-none select-none items-center justify-center border-0 bg-transparent p-0 [box-shadow:none] [outline:none] [filter:none] [-webkit-tap-highlight-color:transparent] lg:bottom-7 lg:right-7 lg:inline-flex ${
        hidden
          ? 'pointer-events-none scale-[0.72] opacity-0'
          : dragging
            ? 'scale-100 opacity-100'
            : 'scale-100 opacity-100 hover:scale-[1.04] active:scale-[0.92]'
      }`}
      style={{
        ...(pos ? { left: `${pos.x}px`, top: `${pos.y}px`, right: 'auto', bottom: 'auto' } : null),
        touchAction: 'none',
        background: 'transparent',
        border: 0,
        boxShadow: 'none',
        outline: 'none',
        WebkitAppearance: 'none',
        appearance: 'none',
        filter: 'none',
        backdropFilter: 'none',
        WebkitBackdropFilter: 'none',
      }}
    >
      <span
        aria-hidden="true"
        data-testid="ai-fab-float"
        className="youbai-fab-float pointer-events-none relative inline-flex h-[58px] w-[58px] items-center justify-center"
      >
        <span
          aria-hidden="true"
          data-testid="ai-fab-halo"
          className="youbai-orb-halo"
        />
        <img
          src={youbaiOrbImg}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="youbai-orb-spin pointer-events-none relative z-[1] block h-[58px] w-[58px] select-none object-contain border-0 bg-transparent [box-shadow:none] [outline:none] [filter:none]"
          style={{
            background: 'transparent',
            border: 0,
            boxShadow: 'none',
            outline: 'none',
            outlineOffset: 0,
            filter: 'none',
            backdropFilter: 'none',
            WebkitBackdropFilter: 'none',
          }}
        />
      </span>
    </button>
  )
}
