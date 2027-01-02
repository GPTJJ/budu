import { useCallback, useEffect, useRef, useState } from 'react'
import { createContinuousVoiceMonitor, isAudioRecordingSupported } from '../utils/aiMedia'
import { streamAiChat } from '../utils/aiSse'

const TRANSCRIBE_TIMEOUT_MS = 25000
const STREAM_TIMEOUT_MS = 105000
const IDLE_SILENCE_TIMEOUT_MS = 60000
const MAX_HISTORY_MESSAGES = 10
const MAX_HISTORY_ASSISTANT_CHARS = 4000
const UNAVAILABLE_AUTO_CLOSE_MS = 8000

const TAIL_DISCLAIMER_RE = /(?:^|\n|\s*[。；;])\s*(?:数据覆盖说明|统计口径|口径说明|补充说明|免责声明|备注|注)[：:]/

function cleanMarkdownKeepLines(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#{1,4}\s+/gm, '')
    .replace(/^\|?[\s:|-]+\|?$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 格式化 Live 单槽位回复展示文本（纯函数，绝不修改传给后端或历史记录的原文）：
 * - rawText：保留段落换行的完整可读文本，供用户点击「展开全文」查看；
 * - compactText：默认收起态折叠尾部冗长口径说明（如「数据覆盖说明：...」）；
 * - hasFoldedTail：是否确实折叠了尾部口径说明。
 */
export function formatLiveReplyDisplay(raw) {
  const rawText = cleanMarkdownKeepLines(raw)
  if (!rawText) {
    return { rawText: '', compactText: '', hasFoldedTail: false }
  }
  const match = TAIL_DISCLAIMER_RE.exec(rawText)
  if (!match) {
    return { rawText, compactText: rawText, hasFoldedTail: false }
  }
  const cutIdx = match.index + (rawText[match.index] === '。' ? 1 : 0)
  const head = rawText
    .slice(0, cutIdx)
    .replace(/\n{2,}/g, '\n')
    .trim()
  if (!head) {
    return { rawText, compactText: rawText, hasFoldedTail: false }
  }
  return {
    rawText,
    compactText: head,
    hasFoldedTail: head.length < rawText.length,
  }
}

function getTestBridge() {
  if (typeof window === 'undefined') return null
  return window.__YOUBAI_LIVE_TEST_BRIDGE__ || null
}

/**
 * 「柚白」顶部连续语音 Live 状态机（单槽位回复版）：
 * idle -> requesting_permission -> listening -> transcribing -> streaming -> listening（循环），支持 exited。
 * - 不再渲染用户语音问句胶囊，也不维护 FIFO 多条历史队列；
 * - UI 永远只保留 1 条最新「柚白」回复（reply），原地平滑更新/重置领跑圆点；
 * - 后端多轮 conversationId 与内存 historyRef 照常维持。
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
  const [reply, setReply] = useState(null)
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
  const autoCloseTimerRef = useRef(null)
  const replySeqRef = useRef(0)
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

  const setNewReply = useCallback((rawContent, { id, streaming = false } = {}) => {
    const formatted = formatLiveReplyDisplay(rawContent)
    if (!formatted.rawText) return ''
    const finalId = id || `live-a-${Date.now()}-${++replySeqRef.current}`
    setReply({
      id: finalId,
      text: formatted.rawText,
      rawText: formatted.rawText,
      compactText: formatted.compactText,
      hasFoldedTail: formatted.hasFoldedTail,
      streaming: Boolean(streaming),
      revision: 1,
      createdAt: Date.now(),
    })
    return finalId
  }, [])

  const updateReplyById = useCallback((id, rawContent, { streaming = false } = {}) => {
    if (!id) return
    const formatted = formatLiveReplyDisplay(rawContent)
    setReply((prev) => {
      if (!prev || prev.id !== id) {
        if (!formatted.rawText) return prev
        return {
          id,
          text: formatted.rawText,
          rawText: formatted.rawText,
          compactText: formatted.compactText,
          hasFoldedTail: formatted.hasFoldedTail,
          streaming: Boolean(streaming),
          revision: 1,
          createdAt: Date.now(),
        }
      }
      const nextRaw = formatted.rawText || prev.rawText
      const nextCompact = formatted.compactText || prev.compactText
      const nextHasFolded = formatted.rawText ? formatted.hasFoldedTail : prev.hasFoldedTail
      const textChanged = nextRaw !== prev.rawText || nextCompact !== prev.compactText
      return {
        ...prev,
        text: nextRaw,
        rawText: nextRaw,
        compactText: nextCompact,
        hasFoldedTail: nextHasFolded,
        streaming: Boolean(streaming),
        revision: textChanged ? (prev.revision || 1) + 1 : prev.revision,
      }
    })
  }, [])

  const settleCurrentReply = useCallback(() => {
    setReply((prev) => {
      if (!prev || !prev.streaming) return prev
      return { ...prev, streaming: false }
    })
  }, [])

  const cleanupResources = useCallback(() => {
    requestGenRef.current += 1
    clearAutoCloseTimer()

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
  }, [clearAutoCloseTimer])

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

    const assistantReplyId = `live-a-${Date.now()}-${++replySeqRef.current}`
    let replyCreated = false
    let draftRaw = ''
    let gotDone = false
    let streamErrorMessage = ''

    const syncAssistantText = (nextText, streaming) => {
      const cleaned = cleanMarkdownKeepLines(nextText)
      if (!cleaned) return
      if (!replyCreated) {
        replyCreated = true
        setNewReply(nextText, { id: assistantReplyId, streaming })
      } else {
        updateReplyById(assistantReplyId, nextText, { streaming })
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
            syncAssistantText(draftRaw, true)
            return
          }
          if (eventName === 'done') {
            gotDone = true
            if (typeof data?.remainingToday === 'number') {
              onRemainingChangeRef.current?.(data.remainingToday)
            }
            const finalRaw = String(data?.reply || draftRaw || '暂无可展示的结果')
            draftRaw = finalRaw
            syncAssistantText(finalRaw, false)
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
          syncAssistantText(finalRaw, false)
          historyRef.current = [
            ...nextHistory,
            { role: 'assistant', content: finalRaw },
          ].slice(-MAX_HISTORY_MESSAGES)
        },
      })

      if (!isCurrentGen()) return
      if (streamErrorMessage && !gotDone) {
        if (replyCreated) {
          updateReplyById(assistantReplyId, draftRaw, { streaming: false })
        } else {
          setNewReply(streamErrorMessage, { streaming: false })
        }
      } else if (!gotDone) {
        if (replyCreated) {
          updateReplyById(assistantReplyId, draftRaw, { streaming: false })
        } else {
          setNewReply('连接提前中断，请再说一次', { streaming: false })
        }
      }
    } catch (err) {
      if (!isCurrentGen()) return
      if (err?.name === 'AbortError') {
        if (replyCreated) {
          updateReplyById(assistantReplyId, draftRaw, { streaming: false })
        }
        return
      }
      const message = err?.message || '网络波动，请再试一次'
      if (replyCreated) {
        updateReplyById(assistantReplyId, draftRaw, { streaming: false })
      } else {
        setNewReply(message, { streaming: false })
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
  }, [setNewReply, updateReplyById, updatePhase])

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
      // 不渲染用户语音问句胶囊，直接发起流式问答（多轮上下文由 historyRef + conversationId 维护）
      if (transcribeAbortRef.current === controller) {
        transcribeAbortRef.current = null
      }
      window.clearTimeout(timeoutId)
      await sendLiveQuery(text)
    } catch (err) {
      window.clearTimeout(timeoutId)
      if (!isCurrentGen()) return
      if (err?.name === 'AbortError') return
      setNewReply(err?.message || '没听清，请再说一次', { streaming: false })
      updatePhase('listening')
      monitorRef.current?.setMode?.('listening')
      monitorRef.current?.resetIdleTimer?.()
    } finally {
      window.clearTimeout(timeoutId)
      if (transcribeAbortRef.current === controller) {
        transcribeAbortRef.current = null
      }
    }
  }, [setNewReply, sendLiveQuery, updatePhase])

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
      settleCurrentReply()
      updatePhase('listening')
    }
  }, [settleCurrentReply, updatePhase])

  useEffect(() => {
    if (!open) {
      cleanedUpRef.current = false
      cleanupResources()
      setReply(null)
      updatePhase('idle')
      return undefined
    }

    cleanedUpRef.current = false
    setReply(null)
    setIsSpeaking(false)

    const bridge = getTestBridge()
    if (!allowedRef.current || !serviceEnabledRef.current) {
      updatePhase('listening')
      setNewReply(!allowedRef.current ? '暂未开通柚白使用权限' : 'AI 助手尚未启用，请稍后再试', { streaming: false })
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
      setNewReply('当前浏览器不支持连续语音，请轻点柚白改用文字对话', { streaming: false })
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
        setNewReply(err?.message || '录音异常，请重试', { streaming: false })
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
        setNewReply(err?.message || '未获得麦克风权限，无法开启语音对话', { streaming: false })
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
  }, [open, cleanupResources, exitSession, handleSpeechStart, handleUtteranceReady, setNewReply, updatePhase])

  return {
    phase,
    reply,
    isSpeaking,
    exitSession,
  }
}
