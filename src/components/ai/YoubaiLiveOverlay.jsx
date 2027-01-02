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
const LAUNCH_FX_DURATION_MS = 860
const DEFAULT_COLLAPSED_MAX_H = 132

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

function LiveLaunchFx({ origin, launchToken }) {
  const reducedMotion = getReducedMotion()
  const [activeKey, setActiveKey] = useState(0)

  useEffect(() => {
    if (reducedMotion || !launchToken) return undefined
    setActiveKey(launchToken)
    const timer = window.setTimeout(() => {
      setActiveKey((prev) => (prev === launchToken ? 0 : prev))
    }, LAUNCH_FX_DURATION_MS)
    return () => window.clearTimeout(timer)
  }, [launchToken, reducedMotion])

  if (!activeKey || reducedMotion) return null

  const originX = Number.isFinite(origin?.x) ? `${Math.round(origin.x)}px` : '50%'
  const originY = Number.isFinite(origin?.y) ? `${Math.round(origin.y)}px` : 'calc(100% - 44px)'

  const fx = (
    <div
      key={activeKey}
      data-testid="youbai-live-launch-fx"
      data-budu-overlay-ignore="true"
      aria-hidden="true"
      className="youbai-live-launch-fx"
      style={{
        '--youbai-origin-x': originX,
        '--youbai-origin-y': originY,
      }}
    >
      <span className="youbai-live-launch-fx__edge" />
      <span className="youbai-live-launch-fx__ripple" />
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

  // 离屏测量当前文本与收起态文本的自然宽高，确保单/多行圆角与展开判断精确无抖动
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

  // 新回复入场：dot_intro -> wipe_reveal -> dot_detach -> dot_fade -> done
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

  // 同一回复流式追加/变长：原地更新宽、高、圆角，并在右边缘重新亮起 #2C2220 呼吸圆点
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
      {/* 不可见测量节点（当前展示文本） */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="youbai-live-measure youbai-live-capsule--assistant"
      >
        <span className="youbai-live-capsule__text">{displayText}</span>
      </div>
      {/* 不可见测量节点（收起态文本，用于稳定判断 canExpand） */}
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

        {/* 领跑呼吸小圆点：统一 #2C2220 内核 + 同色柔光，绝不切红 */}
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

        {/* 独立圆形磨砂白 × 关闭钮：悬浮在当前活跃回复胶囊右外侧约 9px 处 */}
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
}) {
  const { phase, reply, isSpeaking, exitSession } = useYoubaiLiveSession({
    open,
    allowed,
    serviceEnabled,
    onRemainingChange,
    onClose,
  })

  if (!open) return null

  const statusMeta = getStatusMeta(phase)
  const hasReply = Boolean(reply)

  const overlay = (
    <div
      data-testid="youbai-live-overlay"
      data-budu-overlay-ignore="true"
      data-phase={phase}
      data-speaking={isSpeaking ? 'true' : 'false'}
      className="youbai-live-root"
      aria-live="polite"
    >
      <div className="youbai-live-stack">
        {/* 顶部与底部双岛一致的「柚白」球体形象 + 紧贴底沿的极小磨砂白状态签 */}
        <div data-testid="youbai-live-header" className="youbai-live-header">
          <div
            data-testid="youbai-live-orb"
            data-active-state={statusMeta.key}
            className={`youbai-live-orb youbai-live-orb--${statusMeta.key}${isSpeaking ? ' is-speaking' : ''}`}
            aria-hidden="true"
          >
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

        {/* 固定单槽位：仅展示最新 1 条「柚白」回复（无用户胶囊、无旧胶囊退场空白） */}
        {hasReply && (
          <div data-testid="youbai-live-capsules" className="youbai-live-capsules">
            <LiveReplyCapsule
              key={reply.id}
              reply={reply}
              onClose={exitSession}
            />
          </div>
        )}
      </div>
    </div>
  )

  return (
    <>
      <LiveLaunchFx origin={origin} launchToken={launchToken} />
      {typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay}
    </>
  )
}
