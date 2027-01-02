import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useYoubaiLiveSession } from '../../hooks/useYoubaiLiveSession'

const DOT_INTRO_MS = 200
const WIPE_REVEAL_MS = 340
const DOT_DETACH_MS = 200
const DOT_FADE_MS = 480
const UPDATE_SETTLE_MS = 220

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

function LiveCapsuleItem({ capsule, isActive, onClose }) {
  const { id, role, text, streaming, revision, exiting } = capsule
  const reducedMotion = getReducedMotion()
  const measureRef = useRef(null)
  const mountedRef = useRef(false)
  const prevRevisionRef = useRef(revision)
  const timersRef = useRef([])
  const [size, setSize] = useState({ width: 0, height: 38, multiline: false, ready: false })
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

  // 使用离屏测量节点精确测量目标宽、高及是否换行，避免展开擦除期间文字抖动
  useLayoutEffect(() => {
    const el = measureRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const width = Math.max(44, Math.ceil(rect.width))
    const height = Math.max(36, Math.ceil(rect.height))
    const multiline = height > 44
    setSize((prev) => {
      if (prev.ready && prev.width === width && prev.height === height && prev.multiline === multiline) {
        return prev
      }
      return { width, height, multiline, ready: true }
    })
  }, [text])

  // 初次入场：dot_intro -> wipe_reveal -> dot_detach -> dot_fade -> done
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
    // 仅在胶囊首次挂载时运行入场时间轴
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 原地更新/变长：revision 或 streaming 变化时右边缘重新亮起 #2C2220 呼吸圆点后再脱钩淡出
  useEffect(() => {
    if (!mountedRef.current) return
    if (reducedMotion) {
      setDotStage('done')
      prevRevisionRef.current = revision
      return
    }
    const revChanged = revision !== prevRevisionRef.current
    prevRevisionRef.current = revision

    // 初始 dot_intro / wipe_reveal 阶段由入场时间轴接管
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

  const isRevealed = reducedMotion || dotStage !== 'dot_intro'
  const showDot = !reducedMotion && dotStage !== 'done' && !exiting
  const targetWidth = size.ready ? size.width : 0
  const displayWidth = isRevealed ? targetWidth : 0
  const targetRadius = size.multiline ? 22 : 999
  const dotNearClose = isActive && (dotStage === 'dot_detach' || dotStage === 'dot_fade')

  return (
    <div
      data-testid="youbai-live-capsule-slot"
      data-role={role}
      data-exiting={exiting ? 'true' : 'false'}
      data-capsule-id={id}
      className={`youbai-live-capsule-slot${exiting ? ' youbai-live-capsule-slot--exiting' : ''}`}
    >
      {/* 不可见测量节点，与真实内容共享排版规则 */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className={`youbai-live-measure youbai-live-capsule--${role}`}
      >
        <span className="youbai-live-capsule__text">{text}</span>
      </div>

      <div className="youbai-live-capsule-anchor">
        <div
          data-testid="youbai-live-capsule"
          data-role={role}
          data-multiline={size.multiline ? 'true' : 'false'}
          data-dot-stage={dotStage}
          data-streaming={streaming ? 'true' : 'false'}
          data-revision={revision}
          className={`youbai-live-capsule youbai-live-capsule--${role}${isRevealed ? ' is-revealed' : ''}${dotStage === 'dot_intro' ? ' is-intro' : ''}`}
          style={{
            width: `${displayWidth}px`,
            height: `${size.height}px`,
            borderRadius: `${targetRadius}px`,
            opacity: isRevealed ? 1 : 0,
          }}
        >
          <div
            className="youbai-live-capsule__inner"
            style={{ width: `${targetWidth || 1}px` }}
          >
            <span className="youbai-live-capsule__text">{text}</span>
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

        {/* 独立圆形磨砂白 × 关闭钮：悬浮在当前活跃胶囊右外侧约 9px 处 */}
        {isActive && !exiting && <LiveCloseButton onClick={onClose} />}
      </div>
    </div>
  )
}

export default function YoubaiLiveOverlay({
  open,
  allowed = false,
  serviceEnabled = false,
  onRemainingChange,
  onClose,
}) {
  const { phase, capsules, isSpeaking, exitSession } = useYoubaiLiveSession({
    open,
    allowed,
    serviceEnabled,
    onRemainingChange,
    onClose,
  })

  if (!open) return null

  const statusMeta = getStatusMeta(phase)
  let activeCapsuleId = ''
  for (let i = capsules.length - 1; i >= 0; i -= 1) {
    if (!capsules[i].exiting) {
      activeCapsuleId = capsules[i].id
      break
    }
  }
  const hasActiveCapsule = Boolean(activeCapsuleId)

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
        {/* 顶部天蓝珍珠呼吸光球 + 紧贴底沿的极小磨砂白状态签 */}
        <div data-testid="youbai-live-header" className="youbai-live-header">
          <div
            data-testid="youbai-live-orb"
            data-active-state={statusMeta.key}
            className={`youbai-live-orb youbai-live-orb--${statusMeta.key}${isSpeaking ? ' is-speaking' : ''}`}
            aria-hidden="true"
          >
            <span className="youbai-live-orb__halo" />
            <span className="youbai-live-orb__sphere" />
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
            {!hasActiveCapsule && <LiveCloseButton onClick={exitSession} />}
          </div>
        </div>

        {/* 最多 3 条 FIFO 胶囊队列（间距 8px） */}
        {capsules.length > 0 && (
          <div data-testid="youbai-live-capsules" className="youbai-live-capsules">
            {capsules.map((capsule) => (
              <LiveCapsuleItem
                key={capsule.id}
                capsule={capsule}
                isActive={capsule.id === activeCapsuleId}
                onClose={exitSession}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay
}
