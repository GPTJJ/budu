import { useEffect, useRef, useState } from 'react'
import {
  BarChart3,
  LayoutDashboard,
  Menu,
  ShoppingCart,
} from 'lucide-react'
import { t } from '../utils/text'
import { hasModuleAccess } from '../../shared/accountPermissions'
import youbaiOrbImg from '../assets/youbai-orb.png'
import { playYoubaiLiveStartChime, primeYoubaiLiveAudio } from '../utils/aiMedia'

const LONG_PRESS_MS = 450
const LONG_PRESS_MOVE_CANCEL_PX = 10

const NAV_ITEMS_LEFT = [
  { key: 'overview', label: '首页', icon: LayoutDashboard },
  { key: 'store-entry', label: '录入', icon: BarChart3 },
]

const NAV_ITEM_RIGHT = { key: 'store-pos', label: 'POS点单', icon: ShoppingCart }

export default function MobileBottomNav({
  view,
  user,
  onNavigate,
  onMore,
  onOpenAi,
  onLongPressAi,
  aiOpen = false,
  liveOpen = false,
  liveOrbDetached = false,
}) {
  const orbBtnRef = useRef(null)
  const [pressing, setPressing] = useState(false)
  const orbDetached = Boolean(liveOrbDetached || liveOpen)
  const pressRef = useRef({
    timerId: null,
    pointerId: null,
    startX: 0,
    startY: 0,
    triggered: false,
  })
  const suppressClickRef = useRef(false)
  const suppressClickTimerRef = useRef(null)
  const quickKeys = new Set(['overview', 'store-entry', 'store-pos'])

  const clearLongPressTimer = () => {
    if (pressRef.current.timerId != null) {
      window.clearTimeout(pressRef.current.timerId)
      pressRef.current.timerId = null
    }
  }

  const resetPressState = () => {
    clearLongPressTimer()
    pressRef.current.pointerId = null
    pressRef.current.triggered = false
    setPressing(false)
  }

  useEffect(() => {
    if (orbDetached) setPressing(false)
  }, [orbDetached])

  useEffect(() => {
    const onWindowBlur = () => {
      resetPressState()
    }
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      clearLongPressTimer()
      if (suppressClickTimerRef.current != null) {
        window.clearTimeout(suppressClickTimerRef.current)
        suppressClickTimerRef.current = null
      }
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const renderTab = (item) => {
    const Icon = item.icon
    const allowed = hasModuleAccess(user, item.key)
    const active = allowed && view === item.key
    return (
      <button
        key={item.key}
        type="button"
        disabled={!allowed}
        aria-disabled={!allowed ? 'true' : undefined}
        onClick={() => {
          if (allowed) onNavigate(item.key)
        }}
        className={`budu-press mobile-liquid-nav__item relative flex min-h-14 min-w-0 w-full flex-col items-center justify-center gap-0.5 rounded-[1.2rem] px-0.5 text-[11px] font-semibold ${
          !allowed
            ? 'cursor-not-allowed text-ink-tertiary opacity-40'
            : active
              ? 'text-budu-700'
              : 'text-ink-secondary'
        }`}
        aria-current={active ? 'page' : undefined}
      >
        {active && <span className="mobile-liquid-nav__selection absolute inset-0" aria-hidden="true" />}
        <Icon className={`relative z-[1] h-5 w-5 shrink-0 ${active ? 'stroke-[2.4]' : ''}`} />
        <span className="relative z-[1] whitespace-nowrap leading-none">{t(item.label)}</span>
      </button>
    )
  }

  const handleYoubaiPointerDown = (e) => {
    if (!onLongPressAi || orbDetached) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    // 在同步手势内预热 AudioContext，确保 450ms 后 iOS Safari 可轻柔播放启动双音 chime
    primeYoubaiLiveAudio()
    setPressing(true)
    clearLongPressTimer()
    pressRef.current = {
      timerId: null,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      triggered: false,
    }
    pressRef.current.timerId = window.setTimeout(() => {
      pressRef.current.timerId = null
      pressRef.current.triggered = true
      suppressClickRef.current = true
      setPressing(false)
      try {
        navigator.vibrate?.(15)
      } catch {
        /* 浏览器不支持震动时静默兜底 */
      }
      playYoubaiLiveStartChime()
      const el = orbBtnRef.current
      const origin = el
        ? (() => {
            const rect = el.getBoundingClientRect()
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
          })()
        : null
      onLongPressAi?.(origin)
    }, LONG_PRESS_MS)
  }

  const handleYoubaiPointerMove = (e) => {
    const p = pressRef.current
    if (p.pointerId == null || p.pointerId !== e.pointerId) return
    if (p.timerId == null) return
    if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) > LONG_PRESS_MOVE_CANCEL_PX) {
      clearLongPressTimer()
      setPressing(false)
    }
  }

  const finishYoubaiPointer = (e) => {
    const p = pressRef.current
    if (p.pointerId != null && e && p.pointerId !== e.pointerId) return
    const wasTriggered = p.triggered
    clearLongPressTimer()
    p.pointerId = null
    p.triggered = false
    setPressing(false)
    if (wasTriggered) {
      if (suppressClickTimerRef.current != null) {
        window.clearTimeout(suppressClickTimerRef.current)
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false
        suppressClickTimerRef.current = null
      }, 360)
    }
  }

  const handleYoubaiContextMenu = (e) => {
    e.preventDefault()
  }

  const handleOpenYoubai = (e) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      if (suppressClickTimerRef.current != null) {
        window.clearTimeout(suppressClickTimerRef.current)
        suppressClickTimerRef.current = null
      }
      e?.preventDefault?.()
      e?.stopPropagation?.()
      return
    }
    const el = orbBtnRef.current
    if (el) {
      const rect = el.getBoundingClientRect()
      onOpenAi?.({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
      return
    }
    onOpenAi?.(null)
  }

  return (
    <nav
      data-testid="mobile-bottom-nav"
      className="mobile-liquid-nav fixed inset-x-0 bottom-0 z-30 px-2 lg:hidden"
      style={{ paddingBottom: 'max(0.45rem, env(safe-area-inset-bottom))' }}
      aria-label={t('手机快捷导航')}
    >
      <div className="mobile-liquid-nav__glass relative mx-auto grid max-w-lg grid-cols-[minmax(0,1fr)_minmax(0,1fr)_60px_minmax(0,1fr)_minmax(0,1fr)] items-center overflow-visible rounded-[1.65rem] px-1 py-1">
        {NAV_ITEMS_LEFT.map(renderTab)}

        <div className="h-14 w-[60px]" aria-hidden="true" />

        <button
          ref={orbBtnRef}
          type="button"
          data-testid="mobile-bottom-nav-youbai"
          data-live-open={liveOpen ? 'true' : 'false'}
          data-orb-detached={orbDetached ? 'true' : 'false'}
          data-pressing={pressing ? 'true' : 'false'}
          aria-label={t('打开柚白')}
          title={t('打开柚白')}
          data-swipe-back-ignore="true"
          data-pull-to-refresh-ignore="true"
          onPointerDown={handleYoubaiPointerDown}
          onPointerMove={handleYoubaiPointerMove}
          onPointerUp={finishYoubaiPointer}
          onPointerCancel={finishYoubaiPointer}
          onContextMenu={handleYoubaiContextMenu}
          onClick={handleOpenYoubai}
          className={`budu-no-callout youbai-fab-transition absolute left-1/2 top-1/2 z-[2] inline-flex h-[54px] w-[54px] min-h-[54px] min-w-[54px] -translate-x-1/2 -translate-y-[calc(50%+10px)] appearance-none select-none items-center justify-center rounded-full border-0 bg-transparent p-0 [-webkit-tap-highlight-color:transparent] ${
            aiOpen
              ? 'scale-[0.86] opacity-60'
              : pressing && !orbDetached
                ? 'scale-[0.92] opacity-100'
                : 'scale-100 opacity-100 active:scale-[0.92]'
          }`}
          style={{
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
          {orbDetached ? (
            <span
              aria-hidden="true"
              data-testid="mobile-youbai-orb-socket"
              className="youbai-orb-socket pointer-events-none"
            />
          ) : (
            <>
              <span
                aria-hidden="true"
                data-testid="mobile-youbai-orb-halo"
                className="youbai-orb-halo pointer-events-none"
                style={{ inset: '-6px' }}
              />
              {pressing && (
                <span
                  aria-hidden="true"
                  className="youbai-orb-pressing pointer-events-none"
                />
              )}
              <img
                src={youbaiOrbImg}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="youbai-orb-spin pointer-events-none relative h-[54px] w-[54px] select-none object-contain"
                style={{
                  background: 'transparent',
                  border: 0,
                  outline: 'none',
                  outlineOffset: 0,
                  boxShadow: 'none',
                  filter: 'none',
                  backdropFilter: 'none',
                  WebkitBackdropFilter: 'none',
                }}
              />
            </>
          )}
        </button>

        {renderTab(NAV_ITEM_RIGHT)}

        <button
          type="button"
          onClick={onMore}
          className={`budu-press mobile-liquid-nav__item relative flex min-h-14 min-w-0 w-full flex-col items-center justify-center gap-0.5 rounded-[1.2rem] px-0.5 text-[11px] font-semibold ${
            quickKeys.has(view) ? 'text-ink-secondary' : 'text-budu-700'
          }`}
          aria-label={t('打开全部功能')}
        >
          {!quickKeys.has(view) && <span className="mobile-liquid-nav__selection absolute inset-0" aria-hidden="true" />}
          <Menu className="relative z-[1] h-5 w-5 shrink-0" />
          <span className="relative z-[1] whitespace-nowrap leading-none">{t('更多')}</span>
        </button>
      </div>
    </nav>
  )
}
