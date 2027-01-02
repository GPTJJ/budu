import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import youbaiOrbImg from '../../assets/youbai-orb.png'
import { useYoubaiLiveSession } from '../../hooks/useYoubaiLiveSession'

const DOT_INTRO_MS = 200
const WIPE_REVEAL_MS = 340
const DOT_DETACH_MS = 200
const DOT_FADE_MS = 480
const UPDATE_SETTLE_MS = 220
const DEFAULT_COLLAPSED_MAX_H = 132

const RISE_CONTENT_DELAY_MS = 220
const RISE_DONE_MS = 460
const EXIT_FADE_MS = 110
const EXIT_RETURN_MS = 360
const EXIT_TOTAL_MS = EXIT_FADE_MS + EXIT_RETURN_MS + 20
const EDGE_SWEEP_DURATION_MS = 1040
const BOTTOM_ORB_SIZE = 54
const TOP_ORB_SIZE = 48
const RETURN_SCALE = Number((BOTTOM_ORB_SIZE / TOP_ORB_SIZE).toFixed(4)) // 1.125

function getReducedMotion() {
  if (typeof window === 'undefined') return false
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

function getStatusMeta(phase) {
  if (phase === 'transcribing' || phase === 'streaming') {
    return { key: 'querying', label: '查询中' }
  }
  if (phase === 'requesting_permission') {
    return { key: 'preparing', label: '准备中' }
  }
  return { key: 'listening', label: '聆听中' }
}

function computeHeightLimits(viewportH) {
  const safeVh = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 844
  const collapsedMaxH = Math.min(DEFAULT_COLLAPSED_MAX_H, Math.max(88, safeVh - 220))
  const expandedMaxH = Math.max(160, safeVh - 240)
  return { collapsedMaxH, expandedMaxH }
}

function measureBottomSocketCenter(fallbackOrigin) {
  if (typeof document !== 'undefined') {
    const el = document.querySelector('[data-testid="mobile-bottom-nav-youbai"]')
    if (el) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      }
    }
  }
  if (fallbackOrigin && Number.isFinite(fallbackOrigin.x) && Number.isFinite(fallbackOrigin.y)) {
    return { x: fallbackOrigin.x, y: fallbackOrigin.y }
  }
  if (typeof window !== 'undefined') {
    return { x: window.innerWidth / 2, y: window.innerHeight - 44 }
  }
  return { x: 195, y: 800 }
}

function LiveCloseButton({ onClick }) {
  return (
    <button
      type="button"
      data-testid="youbai-live-close"
      aria-label="退出柚白语音"
      onClick={(e) => {
        e.stopPropagation()
        onClick?.()
      }}
      className="youbai-live-close"
    >
      <X className="h-3.5 w-3.5 stroke-[2.2]" aria-hidden="true" />
    </button>
  )
}

/**
 * 极细 1.5–2px 单色边缘微光扫光（严格仅用珍珠白 #FFFFFF 与淡天蓝 #87D1E6，严禁彩虹色）。
 * 外层 pointer-events: none、带 data-budu-overlay-ignore="true"，不锁页面滚动、不拦截点击。
 */
function LiveEdgeGlow({ open, launchToken }) {
  const reducedMotion = getReducedMotion()
  const [activeKey, setActiveKey] = useState(0)

  useEffect(() => {
    if (reducedMotion || !open || !launchToken) {
      if (!open) setActiveKey(0)
      return undefined
    }
    setActiveKey(launchToken)
    const timer = window.setTimeout(() => {
      setActiveKey((prev) => (prev === launchToken ? 0 : prev))
    }, EDGE_SWEEP_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [open, launchToken, reducedMotion])

  if (!activeKey || reducedMotion) return null

  const fx = (
    <div
      key={activeKey}
      data-testid="youbai-live-launch-fx"
      data-budu-overlay-ignore="true"
      aria-hidden="true"
      className="youbai-live-launch-fx"
    >
      <span
        data-testid="youbai-live-edge-glow"
        className="youbai-live-launch-fx__edge-sweep"
      />
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(fx, document.body) : fx
}

function LiveReplyCapsule({ reply, onClose }) {
  const { id, rawText, compactText, hasFoldedTail, streaming, revision } = reply
  const reducedMotion = getReducedMotion()
  const measureRef = useRef(null)
  const measureCompactRef = useRef(null)
  const mountedRef = useRef(false)
  const prevRevisionRef = useRef(revision)
  const timersRef = useRef([])
  const [expanded, setExpanded] = useState(false)
  const [viewportH, setViewportH] = useState(() => (
    typeof window !== 'undefined' ? (window.visualViewport?.height || window.innerHeight || 844) : 844
  ))
  const [size, setSize] = useState({
    width: 0,
    naturalHeight: 38,
    compactNaturalHeight: 38,
    multiline: false,
    ready: false,
  })
  const [dotStage, setDotStage] = useState(() => (reducedMotion ? 'done' : 'dot_intro'))

  const clearTimers = () => {
    timersRef.current.forEach((t) => window.clearTimeout(t))
    timersRef.current = []
  }

  const schedule = (fn, ms) => {
    const t = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((x) => x !== t)
      fn()
    }, ms)
    timersRef.current.push(t)
  }

  useEffect(() => {
    const onResize = () => {
      setViewportH(window.visualViewport?.height || window.innerHeight || 844)
    }
    window.addEventListener('resize', onResize, { passive: true })
    window.visualViewport?.addEventListener?.('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener?.('resize', onResize)
    }
  }, [])

  const { collapsedMaxH, expandedMaxH } = computeHeightLimits(viewportH)
  const displayText = expanded ? rawText : compactText

  useLayoutEffect(() => {
    const el = measureRef.current
    const compactEl = measureCompactRef.current
    if (!el || !compactEl) return
    const rect = el.getBoundingClientRect()
    const compactRect = compactEl.getBoundingClientRect()
    const width = Math.max(48, Math.ceil(rect.width))
    const naturalHeight = Math.max(36, Math.ceil(rect.height))
    const compactNaturalHeight = Math.max(36, Math.ceil(compactRect.height))
    const multiline = naturalHeight > 44
    setSize((prev) => {
      if (
        prev.ready
        && prev.width === width
        && prev.naturalHeight === naturalHeight
        && prev.compactNaturalHeight === compactNaturalHeight
        && prev.multiline === multiline
      ) {
        return prev
      }
      return { width, naturalHeight, compactNaturalHeight, multiline, ready: true }
    })
  }, [displayText, compactText, hasFoldedTail, expanded])

  useEffect(() => {
    if (reducedMotion) {
      setDotStage('done')
      mountedRef.current = true
      return () => clearTimers()
    }
    mountedRef.current = true
    setDotStage('dot_intro')
    schedule(() => {
      setDotStage('wipe_reveal')
      schedule(() => {
        if (streaming) {
          setDotStage('updating')
          return
        }
        setDotStage('dot_detach')
        schedule(() => {
          setDotStage('dot_fade')
          schedule(() => {
            setDotStage('done')
          }, DOT_FADE_MS)
        }, DOT_DETACH_MS)
      }, WIPE_REVEAL_MS)
    }, DOT_INTRO_MS)

    return () => clearTimers()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!mountedRef.current) return
    if (reducedMotion) {
      setDotStage('done')
      prevRevisionRef.current = revision
      return
    }
    const revChanged = revision !== prevRevisionRef.current
    prevRevisionRef.current = revision

    if (dotStage === 'dot_intro' || dotStage === 'wipe_reveal') return

    if (streaming || revChanged) {
      clearTimers()
      setDotStage('updating')
      if (!streaming) {
        schedule(() => {
          setDotStage('dot_detach')
          schedule(() => {
            setDotStage('dot_fade')
            schedule(() => {
              setDotStage('done')
            }, DOT_FADE_MS)
          }, DOT_DETACH_MS)
        }, UPDATE_SETTLE_MS)
      }
    } else if (dotStage === 'updating') {
      clearTimers()
      schedule(() => {
        setDotStage('dot_detach')
        schedule(() => {
          setDotStage('dot_fade')
          schedule(() => {
            setDotStage('done')
          }, DOT_FADE_MS)
        }, DOT_DETACH_MS)
      }, 120)
    }
  }, [revision, streaming, dotStage, reducedMotion]) // eslint-disable-line react-hooks/exhaustive-deps

  const canExpand = Boolean(hasFoldedTail || size.compactNaturalHeight > collapsedMaxH + 2)
  const hintReserveH = canExpand ? 22 : 0
  const activeMaxH = expanded ? expandedMaxH : collapsedMaxH
  const desiredHeight = size.naturalHeight + hintReserveH
  const clampedHeight = Math.min(desiredHeight, activeMaxH)
  const needsScroll = desiredHeight > activeMaxH + 1

  const isRevealed = reducedMotion || dotStage !== 'dot_intro'
  const showDot = !reducedMotion && dotStage !== 'done'
  const targetWidth = size.ready ? size.width : 0
  const displayWidth = isRevealed ? targetWidth : 0
  const targetRadius = size.multiline || needsScroll || canExpand ? 22 : 999
  const dotNearClose = dotStage === 'dot_detach' || dotStage === 'dot_fade'

  const handleToggleExpand = () => {
    if (!canExpand) return
    setExpanded((prev) => !prev)
  }

  return (
    <div
      data-testid="youbai-live-capsule-slot"
      data-role="assistant"
      data-capsule-id={id}
      className="youbai-live-capsule-slot"
    >
      <div
        ref={measureRef}
        aria-hidden="true"
        className="youbai-live-measure youbai-live-capsule--assistant"
      >
        <span className="youbai-live-capsule__text">{displayText}</span>
      </div>
      <div
        ref={measureCompactRef}
        aria-hidden="true"
        className="youbai-live-measure youbai-live-capsule--assistant"
      >
        <span className="youbai-live-capsule__text">{compactText}</span>
      </div>

      <div className="youbai-live-capsule-anchor">
        <div
          data-testid="youbai-live-capsule"
          data-role="assistant"
          data-multiline={size.multiline ? 'true' : 'false'}
          data-dot-stage={dotStage}
          data-streaming={streaming ? 'true' : 'false'}
          data-revision={revision}
          data-expanded={expanded ? 'true' : 'false'}
          data-can-expand={canExpand ? 'true' : 'false'}
          data-scrollable={needsScroll ? 'true' : 'false'}
          role={canExpand ? 'button' : undefined}
          tabIndex={canExpand ? 0 : undefined}
          aria-expanded={canExpand ? expanded : undefined}
          onClick={canExpand ? handleToggleExpand : undefined}
          onKeyDown={canExpand ? (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              handleToggleExpand()
            }
          } : undefined}
          className={`youbai-live-capsule youbai-live-capsule--assistant${isRevealed ? ' is-revealed' : ''}${dotStage === 'dot_intro' ? ' is-intro' : ''}${canExpand ? ' is-expandable' : ''}`}
          style={{
            width: `${displayWidth}px`,
            height: `${clampedHeight}px`,
            maxHeight: `${activeMaxH}px`,
            borderRadius: `${targetRadius}px`,
            opacity: isRevealed ? 1 : 0,
          }}
        >
          <div
            className="youbai-live-capsule__inner"
            style={{ width: `${targetWidth || 1}px`, height: '100%' }}
          >
            <div
              data-testid="youbai-live-capsule-scroll"
              className={`youbai-live-capsule__scroll no-scrollbar${needsScroll ? ' is-faded-bottom' : ''}`}
              style={{
                maxHeight: `${Math.max(24, activeMaxH - hintReserveH - 16)}px`,
                overflowY: needsScroll ? 'auto' : 'hidden',
              }}
            >
              <span className="youbai-live-capsule__text">{displayText}</span>
            </div>
            {canExpand && (
              <div
                data-testid="youbai-live-expand-toggle"
                className="youbai-live-capsule__expand-hint"
              >
                <span>{expanded ? '收起' : '展开全文'}</span>
                {expanded ? (
                  <ChevronUp className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                )}
              </div>
            )}
          </div>
        </div>

        {showDot && (
          <span
            aria-hidden="true"
            data-testid="youbai-live-lead-dot"
            data-dot-stage={dotStage}
            data-near-close={dotNearClose ? 'true' : 'false'}
            className={`youbai-live-lead-dot youbai-live-lead-dot--${dotStage}${dotNearClose ? ' is-near-close' : ''}`}
            style={{
              left: dotStage === 'dot_intro' ? '0px' : `${displayWidth}px`,
            }}
          >
            <span className="youbai-live-lead-dot__halo" />
            <span className="youbai-live-lead-dot__core" />
          </span>
        )}

        <LiveCloseButton onClick={onClose} />
      </div>
    </div>
  )
}

export default function YoubaiLiveOverlay({
  open,
  origin = null,
  launchToken = 0,
  allowed = false,
  serviceEnabled = false,
  onRemainingChange,
  onClose,
  onExited,
}) {
  const { phase, reply, isSpeaking, exitSession } = useYoubaiLiveSession({
    open,
    allowed,
    serviceEnabled,
    onRemainingChange,
    onClose,
  })

  const orbRef = useRef(null)
  const originRef = useRef(origin)
  originRef.current = origin
  const onExitedRef = useRef(onExited)
  onExitedRef.current = onExited
  const wasOpenRef = useRef(false)
  const lastPhaseRef = useRef(phase)
  const lastReplyRef = useRef(reply)
  const flightTimersRef = useRef([])
  const rafRef = useRef(null)

  if (open && phase !== 'idle' && phase !== 'exited') {
    lastPhaseRef.current = phase
  }
  if (open) {
    lastReplyRef.current = reply
  }

  const [flightPhase, setFlightPhase] = useState(() => (getReducedMotion() ? 'docked' : 'pre_rise'))
  const [contentVisible, setContentVisible] = useState(() => getReducedMotion())
  const [flightOffset, setFlightOffset] = useState({ dx: 0, dy: 0 })

  const clearFlightTimers = () => {
    if (rafRef.current != null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    flightTimersRef.current.forEach((t) => window.clearTimeout(t))
    flightTimersRef.current = []
  }

  const scheduleFlight = (fn, ms) => {
    const t = window.setTimeout(() => {
      flightTimersRef.current = flightTimersRef.current.filter((x) => x !== t)
      fn()
    }, ms)
    flightTimersRef.current.push(t)
  }

  const computeOrbDelta = () => {
    const orbEl = orbRef.current
    const startCenter = measureBottomSocketCenter(originRef.current)
    if (!orbEl) return { dx: 0, dy: 0 }
    // 读取未变换时的布局中心（offset/client rect 扣除当前 transform 不可靠，先用父级 header 布局位置计算）
    const parentEl = orbEl.parentElement
    const baseRect = (parentEl || orbEl).getBoundingClientRect()
    const targetX = baseRect.left + baseRect.width / 2
    const targetY = baseRect.top + TOP_ORB_SIZE / 2
    return {
      dx: Math.round(startCenter.x - targetX),
      dy: Math.round(startCenter.y - targetY),
    }
  }

  // 进入飞升 & 退出落回的共享元素时间轴
  useLayoutEffect(() => {
    const reduced = getReducedMotion()
    clearFlightTimers()

    if (open) {
      wasOpenRef.current = true
      if (reduced) {
        setFlightOffset({ dx: 0, dy: 0 })
        setFlightPhase('docked')
        setContentVisible(true)
        return () => clearFlightTimers()
      }

      const delta = computeOrbDelta()
      setFlightOffset(delta)
      setContentVisible(false)
      setFlightPhase('pre_rise')

      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null
          setFlightPhase('rising')
          scheduleFlight(() => {
            setContentVisible(true)
          }, RISE_CONTENT_DELAY_MS)
          scheduleFlight(() => {
            setFlightPhase('docked')
          }, RISE_DONE_MS)
        })
      })
      return () => clearFlightTimers()
    }

    // open === false：若曾经打开过，则先淡出回复/状态签/×，再让球体沿原路径落回底栏空槽
    if (wasOpenRef.current) {
      wasOpenRef.current = false
      setContentVisible(false)
      if (reduced) {
        scheduleFlight(() => {
          onExitedRef.current?.()
        }, 40)
        return () => clearFlightTimers()
      }
      setFlightPhase('fading_content')
      scheduleFlight(() => {
        const delta = computeOrbDelta()
        setFlightOffset(delta)
        setFlightPhase('returning')
      }, EXIT_FADE_MS)
      scheduleFlight(() => {
        onExitedRef.current?.()
      }, EXIT_TOTAL_MS)
      return () => clearFlightTimers()
    }

    return undefined
  }, [open, launchToken]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => clearFlightTimers(), [])

  const effectivePhase = open ? phase : lastPhaseRef.current
  const effectiveReply = open ? reply : lastReplyRef.current
  const statusMeta = getStatusMeta(effectivePhase)
  const hasReply = Boolean(effectiveReply)

  let orbTransform = 'translate3d(0, 0, 0) scale(1)'
  let orbTransition = 'none'
  if (flightPhase === 'pre_rise') {
    orbTransform = `translate3d(${flightOffset.dx}px, ${flightOffset.dy}px, 0) scale(${RETURN_SCALE})`
    orbTransition = 'none'
  } else if (flightPhase === 'rising') {
    orbTransform = 'translate3d(0, 0, 0) scale(1)'
    orbTransition = 'transform 450ms cubic-bezier(0.22, 1, 0.36, 1)'
  } else if (flightPhase === 'returning') {
    orbTransform = `translate3d(${flightOffset.dx}px, ${flightOffset.dy}px, 0) scale(${RETURN_SCALE})`
    orbTransition = `transform ${EXIT_RETURN_MS}ms cubic-bezier(0.32, 0.72, 0, 1)`
  }

  const showTrail = flightPhase === 'rising' && !getReducedMotion()
  const overlay = (
    <div
      data-testid="youbai-live-overlay"
      data-budu-overlay-ignore="true"
      data-phase={effectivePhase}
      data-flight={flightPhase}
      data-speaking={isSpeaking ? 'true' : 'false'}
      className="youbai-live-root"
      aria-live="polite"
    >
      <div className="youbai-live-stack">
        {/* 顶部与底部双岛一致的「柚白」球体形象（真共享元素飞升/落回） */}
        <div data-testid="youbai-live-header" className="youbai-live-header">
          <div
            ref={orbRef}
            data-testid="youbai-live-orb"
            data-flight={flightPhase}
            data-active-state={statusMeta.key}
            className={`youbai-live-orb youbai-live-orb--${statusMeta.key}${isSpeaking ? ' is-speaking' : ''}${flightPhase === 'returning' ? ' is-returning' : ''}`}
            style={{
              transform: orbTransform,
              transition: orbTransition,
            }}
            aria-hidden="true"
          >
            {showTrail && (
              <span
                data-testid="youbai-live-orb-trail"
                className="youbai-live-orb__trail"
                aria-hidden="true"
              />
            )}
            <span className="youbai-live-orb__halo" />
            <img
              data-testid="youbai-live-orb-img"
              src={youbaiOrbImg}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="youbai-live-orb__img youbai-orb-spin"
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
          </div>

          <div
            className={`youbai-live-chrome${contentVisible ? ' is-visible' : ''}`}
            data-visible={contentVisible ? 'true' : 'false'}
          >
            <div className="youbai-live-status-row">
              <span
                data-testid="youbai-live-status-pill"
                data-status={statusMeta.key}
                className="youbai-live-status-pill"
              >
                {statusMeta.key === 'listening' ? (
                  <span className="youbai-live-status-dot" aria-hidden="true" />
                ) : (
                  <span className="youbai-live-status-arc" aria-hidden="true" />
                )}
                <span>{statusMeta.label}</span>
              </span>
              {!hasReply && <LiveCloseButton onClick={exitSession} />}
            </div>
          </div>
        </div>

        {/* 固定单槽位：仅展示最新 1 条「柚白」回复（随 contentVisible 淡入淡出） */}
        {hasReply && (
          <div
            data-testid="youbai-live-capsules"
            className={`youbai-live-capsules youbai-live-chrome${contentVisible ? ' is-visible' : ''}`}
          >
            <LiveReplyCapsule
              key={effectiveReply.id}
              reply={effectiveReply}
              onClose={exitSession}
            />
          </div>
        )}
      </div>
    </div>
  )

  return (
    <>
      <LiveEdgeGlow open={open} launchToken={launchToken} />
      {typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay}
    </>
  )
}
