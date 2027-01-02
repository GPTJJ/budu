import { useCallback, useEffect, useRef, useState } from 'react'
import { createContinuousVoiceMonitor, isAudioRecordingSupported } from '../utils/aiMedia'
import { streamAiChat } from '../utils/aiSse'

const MAX_ACTIVE_CAPSULES = 3
const TRANSCRIBE_TIMEOUT_MS = 25000
const STREAM_TIMEOUT_MS = 105000
const IDLE_SILENCE_TIMEOUT_MS = 60000
const MAX_HISTORY_MESSAGES = 10
const MAX_HISTORY_ASSISTANT_CHARS = 4000
const EXIT_ANIM_MS = 260
const REDUCED_EXIT_ANIM_MS = 40
const UNAVAILABLE_AUTO_CLOSE_MS = 8000

function isReducedMotionPreferred() {
  if (typeof window === 'undefined') return false
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

function formatLiveReplyText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/^\|?[\s:|-]+\|?$/gm, '')
    .replace(/\n{2,}/g, ' ')
    .replace(/\n/g, ' ')
    .trim()
}

function getTestBridge() {
  if (typeof window === 'undefined') return null
  return window.__YOUBAI_LIVE_TEST_BRIDGE__ || null
}

/**
 * 「柚白」顶部连续语音 Live 状态机：
 * idle -> requesting_permission -> listening -> transcribing -> streaming -> listening（循环），支持 exited。
 * - 复用 aiMedia.js 的 createContinuousVoiceMonitor（1200ms 静音自动断句 + 60s 连续静音自动退出 + barge-in 打断）
 * - 复用 /api/v2/ai/transcribe -> /api/v2/ai/chat/stream（纯文本流式，无 TTS）
 * - 维护最多 3 条活跃胶囊（FIFO 向上位移淡出），支持同一胶囊原地更新
 */
export function useYoubaiLiveSession({
  open,
  allowed = false,
  serviceEnabled = false,
  onRemainingChange,
  onClose,
  voiceMonitorFactory,
} = {}) {
  const [phase, setPhase] = useState('idle')
  const [capsules, setCapsules] = useState([])
  const [isSpeaking, setIsSpeaking] = useState(false)

  const openRef = useRef(open)
  openRef.current = open
  const phaseRef = useRef('idle')
  phaseRef.current = phase
  const allowedRef = useRef(allowed)
  allowedRef.current = allowed
  const serviceEnabledRef = useRef(serviceEnabled)
  serviceEnabledRef.current = serviceEnabled
  const onRemainingChangeRef = useRef(onRemainingChange)
  onRemainingChangeRef.current = onRemainingChange
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const voiceMonitorFactoryRef = useRef(voiceMonitorFactory)
  voiceMonitorFactoryRef.current = voiceMonitorFactory

  const monitorRef = useRef(null)
  const transcribeAbortRef = useRef(null)
  const streamAbortRef = useRef(null)
  const requestGenRef = useRef(0)
  const conversationIdRef = useRef('')
  const historyRef = useRef([])
  const exitTimersRef = useRef(new Set())
  const autoCloseTimerRef = useRef(null)
  const capsuleSeqRef = useRef(0)
  const cleanedUpRef = useRef(false)

  const updatePhase = useCallback((nextPhase) => {
    phaseRef.current = nextPhase
    setPhase(nextPhase)
  }, [])

  const clearAutoCloseTimer = useCallback(() => {
    if (autoCloseTimerRef.current) {
      window.clearTimeout(autoCloseTimerRef.current)
      autoCloseTimerRef.current = null
    }
  }, [])

  const clearExitTimers = useCallback(() => {
    exitTimersRef.current.forEach((timerId) => window.clearTimeout(timerId))
    exitTimersRef.current.clear()
  }, [])

  const pushCapsule = useCallback(({ id, role, text, streaming = false }) => {
    const cleanText = String(text || '')
    const finalId = id || `live-${role}-${Date.now()}-${++capsuleSeqRef.current}`
    const exitIds = []

    setCapsules((prev) => {
      const nextItem = {
        id: finalId,
        role,
        text: cleanText,
        streaming: Boolean(streaming),
        revision: 1,
        createdAt: Date.now(),
        exiting: false,
      }
      const next = [...prev, nextItem]
      const activeIndices = []
      for (let i = 0; i < next.length; i += 1) {
        if (!next[i].exiting) activeIndices.push(i)
      }
      if (activeIndices.length > MAX_ACTIVE_CAPSULES) {
        const overflowCount = activeIndices.length - MAX_ACTIVE_CAPSULES
        for (let i = 0; i < overflowCount; i += 1) {
          const idx = activeIndices[i]
          next[idx] = { ...next[idx], exiting: true, streaming: false }
          exitIds.push(next[idx].id)
        }
      }
      return next
    })

    if (exitIds.length > 0) {
      const delay = isReducedMotionPreferred() ? REDUCED_EXIT_ANIM_MS : EXIT_ANIM_MS
      const timerId = window.setTimeout(() => {
        exitTimersRef.current.delete(timerId)
        setCapsules((prev) => prev.filter((item) => !exitIds.includes(item.id)))
      }, delay)
      exitTimersRef.current.add(timerId)
    }

    return finalId
  }, [])

  const updateCapsule = useCallback((id, updater) => {
    if (!id) return
    setCapsules((prev) => prev.map((item) => {
      if (item.id !== id) return item
      const patch = typeof updater === 'function' ? updater(item) : updater
      if (!patch) return item
      const textChanged = patch.text !== undefined && patch.text !== item.text
      return {
        ...item,
        ...patch,
        revision: textChanged ? (item.revision || 1) + 1 : item.revision,
      }
    }))
  }, [])

  const markStreamingCapsulesSettled = useCallback(() => {
    setCapsules((prev) => {
      let changed = false
      const next = prev.map((item) => {
        if (!item.streaming) return item
        changed = true
        return { ...item, streaming: false }
      })
      return changed ? next : prev
    })
  }, [])

  const cleanupResources = useCallback(() => {
    requestGenRef.current += 1
    clearAutoCloseTimer()
    clearExitTimers()

    if (transcribeAbortRef.current) {
      transcribeAbortRef.current.abort()
      transcribeAbortRef.current = null
    }
    if (streamAbortRef.current) {
      streamAbortRef.current.abort()
      streamAbortRef.current = null
    }
    const activeMonitor = monitorRef.current
    monitorRef.current = null
    if (activeMonitor) {
      void activeMonitor.stop()
    }
    conversationIdRef.current = ''
    historyRef.current = []
    setIsSpeaking(false)
  }, [clearAutoCloseTimer, clearExitTimers])

  const exitSession = useCallback(() => {
    if (cleanedUpRef.current) return
    cleanedUpRef.current = true
    cleanupResources()
    updatePhase('exited')
    onCloseRef.current?.()
  }, [cleanupResources, updatePhase])

  const sendLiveQuery = useCallback(async (rawQuestion) => {
    const question = String(rawQuestion || '').trim()
    if (!question || cleanedUpRef.current || !openRef.current) return

    const myGen = ++requestGenRef.current
    const isCurrentGen = () => requestGenRef.current === myGen && !cleanedUpRef.current && openRef.current

    if (streamAbortRef.current) {
      streamAbortRef.current.abort()
      streamAbortRef.current = null
    }

    const controller = new AbortController()
    streamAbortRef.current = controller
    const timeoutId = window.setTimeout(() => controller.abort(), STREAM_TIMEOUT_MS)

    updatePhase('streaming')
    setIsSpeaking(false)
    // 流式回复期间开启 barge-in 监听：用户一旦再次开口立刻 abort 当前请求并衔接录音
    monitorRef.current?.setMode?.('barge_in')

    const assistantCapsuleId = `live-a-${Date.now()}-${++capsuleSeqRef.current}`
    let capsuleCreated = false
    let draftRaw = ''
    let gotDone = false
    let streamErrorMessage = ''

    const ensureAssistantText = (nextText, streaming) => {
      const displayText = formatLiveReplyText(nextText)
      if (!displayText) return
      if (!capsuleCreated) {
        capsuleCreated = true
        pushCapsule({
          id: assistantCapsuleId,
          role: 'assistant',
          text: displayText,
          streaming,
        })
      } else {
        updateCapsule(assistantCapsuleId, { text: displayText, streaming })
      }
    }

    const nextHistory = [...historyRef.current, { role: 'user', content: question }].slice(-MAX_HISTORY_MESSAGES)
    const payload = {
      ...(conversationIdRef.current ? { conversationId: conversationIdRef.current } : {}),
      message: question,
      messages: nextHistory.map((m) => ({
        role: m.role,
        content: m.role === 'assistant' && m.content.length > MAX_HISTORY_ASSISTANT_CHARS
          ? `${m.content.slice(0, MAX_HISTORY_ASSISTANT_CHARS - 1)}…`
          : m.content,
      })),
    }

    try {
      await streamAiChat({
        url: '/api/v2/ai/chat/stream',
        fallbackUrl: '/api/v2/ai/chat',
        payload,
        signal: controller.signal,
        onEvent: (eventName, data) => {
          if (!isCurrentGen()) return
          if (eventName === 'meta') {
            if (typeof data?.remainingToday === 'number') {
              onRemainingChangeRef.current?.(data.remainingToday)
            }
            if (data?.conversationId) {
              conversationIdRef.current = String(data.conversationId)
            }
            return
          }
          if (eventName === 'reset_draft') {
            draftRaw = ''
            return
          }
          if (eventName === 'delta') {
            const chunk = typeof data?.text === 'string' ? data.text : ''
            if (!chunk) return
            draftRaw += chunk
            ensureAssistantText(draftRaw, true)
            return
          }
          if (eventName === 'done') {
            gotDone = true
            if (typeof data?.remainingToday === 'number') {
              onRemainingChangeRef.current?.(data.remainingToday)
            }
            const finalRaw = String(data?.reply || draftRaw || '暂无可展示的结果')
            draftRaw = finalRaw
            ensureAssistantText(finalRaw, false)
            historyRef.current = [
              ...nextHistory,
              { role: 'assistant', content: finalRaw },
            ].slice(-MAX_HISTORY_MESSAGES)
            return
          }
          if (eventName === 'error') {
            if (gotDone) return
            streamErrorMessage = String(data?.message || '柚白暂时开小差了，请稍后再试')
          }
        },
        onFallbackResult: (data) => {
          if (!isCurrentGen()) return
          gotDone = true
          if (typeof data?.remainingToday === 'number') {
            onRemainingChangeRef.current?.(data.remainingToday)
          }
          if (data?.conversationId) {
            conversationIdRef.current = String(data.conversationId)
          }
          const finalRaw = String(data?.reply || '暂无可展示的结果')
          draftRaw = finalRaw
          ensureAssistantText(finalRaw, false)
          historyRef.current = [
            ...nextHistory,
            { role: 'assistant', content: finalRaw },
          ].slice(-MAX_HISTORY_MESSAGES)
        },
      })

      if (!isCurrentGen()) return
      if (streamErrorMessage && !gotDone) {
        if (capsuleCreated) {
          updateCapsule(assistantCapsuleId, { streaming: false })
        } else {
          pushCapsule({ role: 'assistant', text: streamErrorMessage, streaming: false })
        }
      } else if (!gotDone) {
        if (capsuleCreated) {
          updateCapsule(assistantCapsuleId, { streaming: false })
        } else {
          pushCapsule({ role: 'assistant', text: '连接提前中断，请再说一次', streaming: false })
        }
      }
    } catch (err) {
      if (!isCurrentGen()) return
      if (err?.name === 'AbortError') {
        if (capsuleCreated) {
          updateCapsule(assistantCapsuleId, { streaming: false })
        }
        return
      }
      const message = err?.message || '网络波动，请再试一次'
      if (capsuleCreated) {
        updateCapsule(assistantCapsuleId, { streaming: false })
      } else {
        pushCapsule({ role: 'assistant', text: message, streaming: false })
      }
    } finally {
      window.clearTimeout(timeoutId)
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null
      }
      if (isCurrentGen()) {
        updatePhase('listening')
        monitorRef.current?.setMode?.('listening')
        monitorRef.current?.resetIdleTimer?.()
      }
    }
  }, [pushCapsule, updateCapsule, updatePhase])

  const handleUtteranceReady = useCallback(async ({ blob } = {}) => {
    if (!blob || cleanedUpRef.current || !openRef.current) return

    const myGen = ++requestGenRef.current
    const isCurrentGen = () => requestGenRef.current === myGen && !cleanedUpRef.current && openRef.current

    if (transcribeAbortRef.current) {
      transcribeAbortRef.current.abort()
      transcribeAbortRef.current = null
    }
    const controller = new AbortController()
    transcribeAbortRef.current = controller
    const timeoutId = window.setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS)

    updatePhase('transcribing')
    setIsSpeaking(false)

    try {
      const res = await fetch('/api/v2/ai/transcribe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'audio/wav' },
        body: blob,
        signal: controller.signal,
      })
      let data = null
      try {
        data = await res.json()
      } catch {
        /* 空响应体 */
      }
      if (!isCurrentGen()) return
      if (!res.ok) {
        throw new Error(data?.error || `语音转写失败（${res.status}）`)
      }
      const text = String(data?.text || '').trim()
      if (!text) {
        updatePhase('listening')
        monitorRef.current?.setMode?.('listening')
        monitorRef.current?.resetIdleTimer?.()
        return
      }
      pushCapsule({ role: 'user', text, streaming: false })
      if (transcribeAbortRef.current === controller) {
        transcribeAbortRef.current = null
      }
      window.clearTimeout(timeoutId)
      await sendLiveQuery(text)
    } catch (err) {
      window.clearTimeout(timeoutId)
      if (!isCurrentGen()) return
      if (err?.name === 'AbortError') return
      pushCapsule({ role: 'assistant', text: err?.message || '没听清，请再说一次', streaming: false })
      updatePhase('listening')
      monitorRef.current?.setMode?.('listening')
      monitorRef.current?.resetIdleTimer?.()
    } finally {
      window.clearTimeout(timeoutId)
      if (transcribeAbortRef.current === controller) {
        transcribeAbortRef.current = null
      }
    }
  }, [pushCapsule, sendLiveQuery, updatePhase])

  const handleSpeechStart = useCallback(({ interrupted } = {}) => {
    if (cleanedUpRef.current || !openRef.current) return
    setIsSpeaking(true)
    if (interrupted || phaseRef.current === 'streaming' || phaseRef.current === 'transcribing') {
      requestGenRef.current += 1
      if (streamAbortRef.current) {
        streamAbortRef.current.abort()
        streamAbortRef.current = null
      }
      if (transcribeAbortRef.current) {
        transcribeAbortRef.current.abort()
        transcribeAbortRef.current = null
      }
      markStreamingCapsulesSettled()
      updatePhase('listening')
    }
  }, [markStreamingCapsulesSettled, updatePhase])

  useEffect(() => {
    if (!open) {
      cleanedUpRef.current = false
      cleanupResources()
      setCapsules([])
      updatePhase('idle')
      return undefined
    }

    cleanedUpRef.current = false
    setCapsules([])
    setIsSpeaking(false)

    const bridge = getTestBridge()
    if (!allowedRef.current || !serviceEnabledRef.current) {
      updatePhase('listening')
      pushCapsule({
        role: 'assistant',
        text: !allowedRef.current ? '暂未开通柚白使用权限' : 'AI 助手尚未启用，请稍后再试',
        streaming: false,
      })
      autoCloseTimerRef.current = window.setTimeout(() => {
        autoCloseTimerRef.current = null
        exitSession()
      }, UNAVAILABLE_AUTO_CLOSE_MS)
      return () => {
        cleanupResources()
      }
    }

    const customFactory = voiceMonitorFactoryRef.current || bridge?.createMonitor
    if (!customFactory && !isAudioRecordingSupported()) {
      updatePhase('listening')
      pushCapsule({
        role: 'assistant',
        text: '当前浏览器不支持连续语音，请轻点柚白改用文字对话',
        streaming: false,
      })
      autoCloseTimerRef.current = window.setTimeout(() => {
        autoCloseTimerRef.current = null
        exitSession()
      }, UNAVAILABLE_AUTO_CLOSE_MS)
      return () => {
        cleanupResources()
      }
    }

    const timeoutOverride = Number(bridge?.idleSilenceTimeoutMs)
    const monitorOptions = {
      idleSilenceTimeoutMs: Number.isFinite(timeoutOverride) && timeoutOverride > 0
        ? timeoutOverride
        : IDLE_SILENCE_TIMEOUT_MS,
      onSpeechStart: (info) => handleSpeechStart(info),
      onUtteranceReady: (info) => { void handleUtteranceReady(info) },
      onVadChange: ({ hasSpoken }) => {
        if (!cleanedUpRef.current && openRef.current) {
          setIsSpeaking(Boolean(hasSpoken))
        }
      },
      onIdleTimeout: () => {
        exitSession()
      },
      onError: (err) => {
        if (cleanedUpRef.current || !openRef.current) return
        pushCapsule({ role: 'assistant', text: err?.message || '录音异常，请重试', streaming: false })
      },
    }

    const monitor = customFactory
      ? customFactory(monitorOptions)
      : createContinuousVoiceMonitor(monitorOptions)
    monitorRef.current = monitor
    updatePhase('requesting_permission')

    let cancelled = false
    Promise.resolve(monitor.start())
      .then((res) => {
        if (cancelled || cleanedUpRef.current || !openRef.current || res?.aborted) {
          void monitor.stop?.()
          if (monitorRef.current === monitor) monitorRef.current = null
          return
        }
        updatePhase('listening')
      })
      .catch((err) => {
        if (cancelled || cleanedUpRef.current || !openRef.current) return
        if (monitorRef.current === monitor) monitorRef.current = null
        void monitor.stop?.()
        updatePhase('listening')
        pushCapsule({
          role: 'assistant',
          text: err?.message || '未获得麦克风权限，无法开启语音对话',
          streaming: false,
        })
        autoCloseTimerRef.current = window.setTimeout(() => {
          autoCloseTimerRef.current = null
          exitSession()
        }, UNAVAILABLE_AUTO_CLOSE_MS)
      })

    const handleVisibilityChange = () => {
      if (document.hidden && !cleanedUpRef.current) {
        exitSession()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      cleanupResources()
    }
  }, [open, cleanupResources, exitSession, handleSpeechStart, handleUtteranceReady, pushCapsule, updatePhase])

  return {
    phase,
    capsules,
    isSpeaking,
    exitSession,
  }
}
