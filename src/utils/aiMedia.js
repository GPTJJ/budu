// buduAI 浏览器端媒体工具：
// 1. 纯 Web Audio API 采集并编码 16kHz 单声道 16-bit PCM WAV（兼容 iOS PWA，规避 MediaRecorder audio/mp4 被 ASR 拒收）。
// 2. Canvas 等比压缩图片至最长边 <= 1280px、JPEG 0.8 质量（超 1.5 MB 自动降质重压）。

const TARGET_SAMPLE_RATE = 16000
const DEFAULT_MAX_SECONDS = 60
const DEFAULT_MAX_EDGE = 1280
const DEFAULT_JPEG_QUALITY = 0.8
const DEFAULT_MAX_BASE64_BYTES = Math.floor(1.5 * 1024 * 1024)

function mergeFloat32Chunks(chunks, totalLength) {
  const merged = new Float32Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  return merged
}

export function downsampleBuffer(samples, inputRate, outputRate = TARGET_SAMPLE_RATE) {
  if (!samples.length) return new Float32Array(0)
  if (!inputRate || inputRate <= outputRate) return samples
  const ratio = inputRate / outputRate
  const outputLength = Math.max(1, Math.round(samples.length / ratio))
  const output = new Float32Array(outputLength)
  let offsetResult = 0
  let offsetBuffer = 0
  while (offsetResult < outputLength) {
    const nextOffsetBuffer = Math.min(samples.length, Math.round((offsetResult + 1) * ratio))
    let sum = 0
    let count = 0
    for (let i = offsetBuffer; i < nextOffsetBuffer; i += 1) {
      sum += samples[i]
      count += 1
    }
    output[offsetResult] = count > 0 ? sum / count : 0
    offsetResult += 1
    offsetBuffer = nextOffsetBuffer
  }
  return output
}

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i += 1) {
    view.setUint8(offset + i, str.charCodeAt(i))
  }
}

export function encodePcmWavBlob(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const numChannels = 1
  const bitsPerSample = 16
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8)
  const blockAlign = numChannels * (bitsPerSample / 8)
  const dataSize = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

export function isAudioRecordingSupported() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  const hasGetUserMedia = Boolean(navigator.mediaDevices?.getUserMedia)
  const hasAudioCtx = Boolean(window.AudioContext || window.webkitAudioContext)
  return hasGetUserMedia && hasAudioCtx
}

/** 根据语音转写结果决定派发动作（纯函数，便于回归单测锁死两条分支）。 */
export function resolveVoiceTranscribeOutcome({
  text,
  autoSendQuickCount = false,
  isOpen = true,
  maxChars = 1000,
} = {}) {
  const clean = String(text || '').trim()
  if (!clean) {
    return { action: 'empty' }
  }
  if (autoSendQuickCount) {
    if (!isOpen) return { action: 'ignore' }
    const prefix = /盘点|现金/.test(clean)
      ? `【极速盘点】${clean}`
      : `【极速盘点】请按以下口述生成今日每日盘点待确认卡：${clean}`
    return {
      action: 'auto_send',
      prompt: prefix.slice(0, maxChars),
    }
  }
  return {
    action: 'fill_input',
    text: clean,
  }
}

/**
 * 执行语音转写并派发结果：
 * 严格不在 try 块内早退 return，确保 finally 复位状态后必然执行极速盘点自动发送。
 */
export async function runVoiceTranscribeFlow({
  transcribe,
  autoSendQuickCount = false,
  getIsOpen = () => true,
  maxChars = 1000,
  onFinally,
  onEmpty,
  onFillInput,
  onAutoSend,
  onError,
} = {}) {
  let pendingAutoSendPrompt = ''
  try {
    const text = await transcribe()
    const outcome = resolveVoiceTranscribeOutcome({
      text,
      autoSendQuickCount,
      isOpen: getIsOpen(),
      maxChars,
    })
    if (outcome.action === 'empty') {
      onEmpty?.()
    } else if (outcome.action === 'fill_input') {
      onFillInput?.(outcome.text)
    } else if (outcome.action === 'auto_send') {
      pendingAutoSendPrompt = outcome.prompt
    }
  } catch (err) {
    onError?.(err)
  } finally {
    onFinally?.()
  }
  if (pendingAutoSendPrompt && getIsOpen()) {
    await onAutoSend?.(pendingAutoSendPrompt)
  }
}

export const DEFAULT_VAD_CONFIG = {
  speechThreshold: 0.022, // 基础人声 RMS 阈值
  silenceThreshold: 0.015, // 基础静音 RMS 阈值（带滞回）
  minSpeechMs: 160, // 持续超过阈值 >150ms 才标记 hasSpoken = true
  silenceAutoStopMs: 1200, // 开口后连续静音 1.2s 自动停录转写
  noSpeechTimeoutMs: 8000, // 未检测到有效人声 8s 自动取消防挂起
  maxNoiseFloor: 0.025, // 底噪估计上限，避免高噪环境吞掉正常语音
  speechNoiseMultiplier: 2.0, // 自适应人声阈值 = max(speechThreshold, noiseFloor * 2.0)
  silenceNoiseMultiplier: 1.35, // 自适应静音阈值 = max(silenceThreshold, noiseFloor * 1.35)
}

export function computeRms(samples) {
  if (!samples || !samples.length) return 0
  let sumSquares = 0
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]
    sumSquares += v * v
  }
  return Math.sqrt(sumSquares / samples.length)
}

/** 裁切音频首尾连续静音，首尾各保留保护垫（默认 200ms）；全静音输入原样保留不清空。 */
export function trimSilenceSamples(
  samples,
  sampleRate = TARGET_SAMPLE_RATE,
  { threshold = 0.012, windowMs = 20, padMs = 200, minKeepMs = 250 } = {},
) {
  if (!samples || !samples.length) return new Float32Array(0)
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : TARGET_SAMPLE_RATE
  const windowSamples = Math.max(1, Math.round((sr * windowMs) / 1000))
  const padSamples = Math.max(0, Math.round((sr * padMs) / 1000))
  const minKeepSamples = Math.min(samples.length, Math.max(1, Math.round((sr * minKeepMs) / 1000)))
  const totalWindows = Math.ceil(samples.length / windowSamples)

  let firstActive = -1
  let lastActive = -1
  for (let w = 0; w < totalWindows; w += 1) {
    const start = w * windowSamples
    const end = Math.min(samples.length, start + windowSamples)
    let sumSq = 0
    for (let i = start; i < end; i += 1) {
      const v = samples[i]
      sumSq += v * v
    }
    const rms = Math.sqrt(sumSq / (end - start))
    if (rms >= threshold) {
      if (firstActive === -1) firstActive = w
      lastActive = w
    }
  }

  if (firstActive === -1) {
    return samples
  }

  let startIdx = Math.max(0, firstActive * windowSamples - padSamples)
  let endIdx = Math.min(samples.length, (lastActive + 1) * windowSamples + padSamples)

  if (endIdx - startIdx < minKeepSamples) {
    const mid = Math.floor((startIdx + endIdx) / 2)
    startIdx = Math.max(0, mid - Math.floor(minKeepSamples / 2))
    endIdx = Math.min(samples.length, startIdx + minKeepSamples)
    if (endIdx - startIdx < minKeepSamples) {
      startIdx = Math.max(0, endIdx - minKeepSamples)
    }
  }

  if (startIdx === 0 && endIdx === samples.length) {
    return samples
  }
  return samples.subarray(startIdx, endIdx)
}

export function createSilenceVadState(options = {}) {
  return {
    elapsedMs: 0,
    hasSpoken: false,
    speechActiveMs: 0,
    silenceMs: 0,
    noiseFloor: null,
    triggered: false,
    config: { ...DEFAULT_VAD_CONFIG, ...options },
  }
}

/** 评估单帧 RMS 音量并推进静音检测状态（纯函数，不修改入参 state）。 */
export function evaluateVadFrame(state, { rms = 0, frameDurationMs = 0 } = {}) {
  const cfg = state.config || DEFAULT_VAD_CONFIG
  if (state.triggered) {
    return {
      nextState: state,
      action: 'none',
      hasSpoken: state.hasSpoken,
      isSilentAfterSpeech: false,
      silenceProgress: state.hasSpoken ? 1 : 0,
    }
  }

  const dt = Math.max(0, Number(frameDurationMs) || 0)
  const level = Math.max(0, Number(rms) || 0)
  const floor = state.noiseFloor ?? 0
  const effectiveSpeechThreshold = Math.min(0.06, Math.max(cfg.speechThreshold, floor * cfg.speechNoiseMultiplier))
  const effectiveSilenceThreshold = Math.min(0.04, Math.max(cfg.silenceThreshold, floor * cfg.silenceNoiseMultiplier))

  const elapsedMs = state.elapsedMs + dt
  let { hasSpoken, speechActiveMs, silenceMs, noiseFloor } = state
  let triggered = false
  let action = 'none'

  if (!hasSpoken) {
    if (level >= effectiveSpeechThreshold) {
      speechActiveMs += dt
      if (speechActiveMs >= cfg.minSpeechMs) {
        hasSpoken = true
        silenceMs = 0
      }
    } else {
      speechActiveMs = 0
      const clamped = Math.min(level, cfg.maxNoiseFloor)
      noiseFloor = noiseFloor === null ? clamped : (noiseFloor * 0.85 + clamped * 0.15)
      if (elapsedMs >= cfg.noSpeechTimeoutMs) {
        action = 'no_speech_timeout'
        triggered = true
      }
    }
  } else if (level >= effectiveSpeechThreshold) {
    // 句间短停顿后继续说话，重置静音计时
    silenceMs = 0
  } else if (level < effectiveSilenceThreshold || silenceMs > 0) {
    // 低于静音阈值，或处于滞回带且已进入静音阶段
    silenceMs += dt
    if (silenceMs >= cfg.silenceAutoStopMs) {
      action = 'auto_stop'
      triggered = true
    }
  } else {
    // 处于滞回带且尚未进入静音（语音尾音）
    silenceMs = 0
  }

  const nextState = {
    elapsedMs,
    hasSpoken,
    speechActiveMs,
    silenceMs,
    noiseFloor,
    triggered,
    config: cfg,
  }
  const silenceProgress = hasSpoken
    ? (action === 'auto_stop' ? 1 : Math.min(1, silenceMs / cfg.silenceAutoStopMs))
    : 0

  return {
    nextState,
    action,
    hasSpoken,
    isSilentAfterSpeech: hasSpoken && silenceMs > 0,
    silenceProgress,
  }
}

export function createWavRecorder({
  maxSeconds = DEFAULT_MAX_SECONDS,
  onTick,
  onAutoStop,
  vad = null,
  onVadChange,
  onNoSpeechTimeout,
} = {}) {
  let stream = null
  let audioCtx = null
  let sourceNode = null
  let processorNode = null
  let gainNode = null
  let tickTimer = null
  let autoStopTimer = null
  let noSpeechTimer = null
  let vadState = null
  let lastVadReportKey = ''
  let startedAt = 0
  let chunks = []
  let totalSamples = 0
  let inputSampleRate = TARGET_SAMPLE_RATE
  let stopped = false

  const release = async ({ awaitAudioCtxClose = true } = {}) => {
    if (tickTimer) {
      window.clearInterval(tickTimer)
      tickTimer = null
    }
    if (autoStopTimer) {
      window.clearTimeout(autoStopTimer)
      autoStopTimer = null
    }
    if (noSpeechTimer) {
      window.clearTimeout(noSpeechTimer)
      noSpeechTimer = null
    }
    vadState = null
    lastVadReportKey = ''
    try {
      if (processorNode) {
        processorNode.onaudioprocess = null
        processorNode.disconnect()
      }
      sourceNode?.disconnect()
      gainNode?.disconnect()
    } catch {
      /* 忽略已断开节点 */
    }
    processorNode = null
    sourceNode = null
    gainNode = null
    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop()
        } catch {
          /* 忽略 */
        }
      })
      stream = null
    }
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      try {
        if (ctx.state !== 'closed') {
          const closePromise = Promise.resolve(ctx.close()).catch(() => {})
          if (awaitAudioCtxClose) await closePromise
        }
      } catch {
        /* 忽略 */
      }
    }
  }

  const start = async () => {
    if (stopped) return { aborted: true }
    if (!isAudioRecordingSupported()) {
      throw new Error('当前浏览器不支持录音，请改用文字输入')
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    // 同步手势内预先创建并唤醒 AudioContext，避免 iOS Safari 经过异步授权弹窗后丢失手势上下文。
    try {
      audioCtx = new AudioCtx()
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {})
      }
    } catch {
      audioCtx = null
    }
    let acquiredStream = null
    try {
      acquiredStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      })
    } catch (err) {
      await release()
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        throw new Error('未获得麦克风权限，请在系统设置中允许访问麦克风')
      }
      if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
        throw new Error('未检测到可用麦克风设备')
      }
      throw new Error('无法启动麦克风，请重试')
    }

    // 若等待授权期间外部已取消（如 iOS 首次授权弹窗引发 pointercancel / 关抽屉 / 切后台），立刻停止音轨防红点泄露。
    if (stopped) {
      acquiredStream.getTracks().forEach((track) => {
        try {
          track.stop()
        } catch {
          /* 忽略 */
        }
      })
      await release()
      return { aborted: true }
    }

    stream = acquiredStream
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioCtx()
    }
    if (audioCtx.state === 'suspended') {
      let resumeTimer = null
      try {
        await Promise.race([
          audioCtx.resume(),
          new Promise((resolve) => {
            resumeTimer = window.setTimeout(resolve, 1500)
          }),
        ])
      } catch {
        /* 忽略 */
      } finally {
        if (resumeTimer) window.clearTimeout(resumeTimer)
      }
    }
    if (stopped) {
      await release()
      return { aborted: true }
    }
    inputSampleRate = audioCtx.sampleRate || TARGET_SAMPLE_RATE
    sourceNode = audioCtx.createMediaStreamSource(stream)
    processorNode = audioCtx.createScriptProcessor(2048, 1, 1)
    gainNode = audioCtx.createGain()
    gainNode.gain.value = 0

    chunks = []
    totalSamples = 0
    startedAt = Date.now()

    if (vad) {
      vadState = createSilenceVadState(typeof vad === 'object' ? vad : {})
      lastVadReportKey = ''
      noSpeechTimer = window.setTimeout(() => {
        if (stopped || !vadState || vadState.hasSpoken || vadState.triggered) return
        vadState = { ...vadState, triggered: true }
        onNoSpeechTimeout?.()
      }, vadState.config.noSpeechTimeoutMs)
    }

    processorNode.onaudioprocess = (event) => {
      if (stopped) return
      const input = event.inputBuffer.getChannelData(0)
      if (!input || input.length === 0) return
      chunks.push(new Float32Array(input))
      totalSamples += input.length

      if (vadState && !vadState.triggered) {
        const rms = computeRms(input)
        const frameDurationMs = (input.length / (inputSampleRate || TARGET_SAMPLE_RATE)) * 1000
        const evalRes = evaluateVadFrame(vadState, { rms, frameDurationMs })
        vadState = evalRes.nextState
        if (vadState.hasSpoken && noSpeechTimer) {
          window.clearTimeout(noSpeechTimer)
          noSpeechTimer = null
        }
        const bucket = Math.floor(evalRes.silenceProgress * 4)
        const reportKey = `${evalRes.hasSpoken ? 1 : 0}:${evalRes.isSilentAfterSpeech ? 1 : 0}:${bucket}`
        if (reportKey !== lastVadReportKey) {
          lastVadReportKey = reportKey
          onVadChange?.({
            hasSpoken: evalRes.hasSpoken,
            isSilentAfterSpeech: evalRes.isSilentAfterSpeech,
            silenceProgress: evalRes.silenceProgress,
          })
        }
        if (evalRes.action === 'auto_stop') {
          if (noSpeechTimer) {
            window.clearTimeout(noSpeechTimer)
            noSpeechTimer = null
          }
          onAutoStop?.({ reason: 'silence' })
        } else if (evalRes.action === 'no_speech_timeout') {
          if (noSpeechTimer) {
            window.clearTimeout(noSpeechTimer)
            noSpeechTimer = null
          }
          onNoSpeechTimeout?.()
        }
      }
    }

    sourceNode.connect(processorNode)
    processorNode.connect(gainNode)
    gainNode.connect(audioCtx.destination)

    onTick?.(0)
    tickTimer = window.setInterval(() => {
      const elapsed = Math.min(maxSeconds, Math.floor((Date.now() - startedAt) / 1000))
      onTick?.(elapsed)
    }, 250)
    autoStopTimer = window.setTimeout(() => {
      if (!stopped) onAutoStop?.({ reason: 'max_duration' })
    }, maxSeconds * 1000)
    return { aborted: false }
  }

  const stop = async () => {
    if (stopped) return null
    stopped = true
    const capturedChunks = chunks
    const capturedLength = totalSamples
    const capturedRate = inputSampleRate
    chunks = []
    totalSamples = 0
    await release({ awaitAudioCtxClose: false })

    if (capturedLength === 0) {
      throw new Error('未采集到有效语音，请靠近麦克风重试')
    }
    const merged = mergeFloat32Chunks(capturedChunks, capturedLength)
    const rawDurationSec = merged.length / (capturedRate || TARGET_SAMPLE_RATE)
    if (rawDurationSec < 0.15) {
      throw new Error('录音时间过短，请重试')
    }
    const resampled = downsampleBuffer(merged, capturedRate, TARGET_SAMPLE_RATE)
    const trimmed = trimSilenceSamples(resampled, TARGET_SAMPLE_RATE)
    const blob = encodePcmWavBlob(trimmed, TARGET_SAMPLE_RATE)
    return { blob, durationSec: trimmed.length / TARGET_SAMPLE_RATE, rawDurationSec }
  }

  const cancel = async () => {
    stopped = true
    chunks = []
    totalSamples = 0
    await release()
  }

  return { start, stop, cancel }
}

/**
 * 连续语音监听与打断器（供顶部「柚白 Live」悬浮胶囊模式复用现有 VAD + WAV 编码链路）：
 * - listening 模式：持续维护 pre-roll 环形缓冲，开口后收集句内音频，连续静音 1200ms 自动打包 16kHz PCM WAV 触发 onUtteranceReady；累计未开口满 idleSilenceTimeoutMs（默认 60s）触发 onIdleTimeout。
 * - barge_in 模式：流式回复期间保持监听但不累计 60s 退出计时；检测到用户再次开口立刻携带 pre-roll 切回 listening 并回调 onSpeechStart({ interrupted: true })。
 * - paused 模式：转写中暂停断句与静音计时，保持 MediaStream 存活避免反复弹窗。
 */
export function createContinuousVoiceMonitor({
  vad = null,
  maxUtteranceSeconds = 45,
  idleSilenceTimeoutMs = 60000,
  preRollMs = 320,
  onSpeechStart,
  onUtteranceReady,
  onVadChange,
  onIdleTimeout,
  onError,
} = {}) {
  const safeMaxUtteranceSec = Math.max(5, Number(maxUtteranceSeconds) || 45)
  const safeIdleTimeoutMs = Math.max(100, Number(idleSilenceTimeoutMs) || 60000)
  const safePreRollMs = Math.max(0, Number(preRollMs) || 320)
  const vadOverrides = typeof vad === 'object' && vad ? vad : {}
  const baseVadConfig = {
    ...DEFAULT_VAD_CONFIG,
    ...vadOverrides,
    noSpeechTimeoutMs: Number.POSITIVE_INFINITY,
  }

  let stream = null
  let audioCtx = null
  let sourceNode = null
  let processorNode = null
  let gainNode = null
  let idleTimer = null
  let stopped = false
  let mode = 'listening' // 'listening' | 'barge_in' | 'paused'
  let inputSampleRate = TARGET_SAMPLE_RATE

  let vadState = createSilenceVadState(baseVadConfig)
  let lastVadReportKey = ''
  let preRollChunks = []
  let preRollSamples = 0
  let utteranceChunks = []
  let utteranceSamples = 0
  let utteranceStartedAt = 0

  const clearIdleTimer = () => {
    if (idleTimer) {
      window.clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  const armIdleTimer = () => {
    clearIdleTimer()
    if (stopped || mode !== 'listening' || vadState.hasSpoken) return
    idleTimer = window.setTimeout(() => {
      idleTimer = null
      if (stopped || mode !== 'listening' || vadState.hasSpoken) return
      mode = 'paused'
      onIdleTimeout?.()
    }, safeIdleTimeoutMs)
  }

  const resetVadState = () => {
    const prevFloor = vadState?.noiseFloor ?? null
    vadState = {
      ...createSilenceVadState(baseVadConfig),
      noiseFloor: prevFloor,
    }
    lastVadReportKey = ''
  }

  const clearUtterance = () => {
    utteranceChunks = []
    utteranceSamples = 0
    utteranceStartedAt = 0
  }

  const clearPreRoll = () => {
    preRollChunks = []
    preRollSamples = 0
  }

  const pushPreRoll = (chunk) => {
    if (safePreRollMs <= 0) return
    const maxPreRollSamples = Math.max(1, Math.round(((inputSampleRate || TARGET_SAMPLE_RATE) * safePreRollMs) / 1000))
    preRollChunks.push(chunk)
    preRollSamples += chunk.length
    while (preRollChunks.length > 1 && preRollSamples - preRollChunks[0].length >= maxPreRollSamples) {
      const removed = preRollChunks.shift()
      preRollSamples -= removed.length
    }
  }

  const promotePreRollToUtterance = () => {
    utteranceChunks = preRollChunks.slice()
    utteranceSamples = preRollSamples
    utteranceStartedAt = Date.now()
    clearPreRoll()
  }

  const emitUtterance = () => {
    if (utteranceSamples === 0) {
      clearUtterance()
      resetVadState()
      if (mode === 'listening') armIdleTimer()
      return
    }
    const capturedChunks = utteranceChunks
    const capturedLength = utteranceSamples
    const capturedRate = inputSampleRate || TARGET_SAMPLE_RATE
    clearUtterance()
    resetVadState()
    clearIdleTimer()
    mode = 'paused'

    const merged = mergeFloat32Chunks(capturedChunks, capturedLength)
    const rawDurationSec = merged.length / capturedRate
    if (rawDurationSec < 0.15) {
      mode = 'listening'
      armIdleTimer()
      return
    }
    try {
      const resampled = downsampleBuffer(merged, capturedRate, TARGET_SAMPLE_RATE)
      const trimmed = trimSilenceSamples(resampled, TARGET_SAMPLE_RATE)
      const blob = encodePcmWavBlob(trimmed, TARGET_SAMPLE_RATE)
      onUtteranceReady?.({
        blob,
        durationSec: trimmed.length / TARGET_SAMPLE_RATE,
        rawDurationSec,
      })
    } catch (err) {
      mode = 'listening'
      armIdleTimer()
      onError?.(err)
    }
  }

  const release = async () => {
    clearIdleTimer()
    clearPreRoll()
    clearUtterance()
    try {
      if (processorNode) {
        processorNode.onaudioprocess = null
        processorNode.disconnect()
      }
      sourceNode?.disconnect()
      gainNode?.disconnect()
    } catch {
      /* 忽略已断开节点 */
    }
    processorNode = null
    sourceNode = null
    gainNode = null
    if (stream) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop()
        } catch {
          /* 忽略 */
        }
      })
      stream = null
    }
    if (audioCtx) {
      const ctx = audioCtx
      audioCtx = null
      try {
        if (ctx.state !== 'closed') {
          await Promise.resolve(ctx.close()).catch(() => {})
        }
      } catch {
        /* 忽略 */
      }
    }
  }

  const setMode = (nextMode) => {
    if (stopped) return
    if (nextMode !== 'listening' && nextMode !== 'barge_in' && nextMode !== 'paused') return
    mode = nextMode
    if (nextMode === 'paused') {
      clearIdleTimer()
      clearUtterance()
      resetVadState()
      return
    }
    if (nextMode === 'barge_in') {
      clearIdleTimer()
      clearUtterance()
      resetVadState()
      return
    }
    // listening
    if (!vadState.hasSpoken) {
      resetVadState()
      armIdleTimer()
    }
  }

  const resetIdleTimer = () => {
    if (stopped) return
    if (mode === 'listening' && !vadState.hasSpoken) {
      armIdleTimer()
    }
  }

  const start = async () => {
    if (stopped) return { aborted: true }
    if (!isAudioRecordingSupported()) {
      throw new Error('当前浏览器不支持录音，请改用文字输入')
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    // 同步手势内预先创建并唤醒 AudioContext，兼顾 iOS Safari 手势上下文。
    try {
      audioCtx = new AudioCtx()
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {})
      }
    } catch {
      audioCtx = null
    }

    let acquiredStream = null
    try {
      acquiredStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      })
    } catch (err) {
      await release()
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        throw new Error('未获得麦克风权限，请在系统设置中允许访问麦克风')
      }
      if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
        throw new Error('未检测到可用麦克风设备')
      }
      throw new Error('无法启动麦克风，请重试')
    }

    if (stopped) {
      acquiredStream.getTracks().forEach((track) => {
        try {
          track.stop()
        } catch {
          /* 忽略 */
        }
      })
      await release()
      return { aborted: true }
    }

    stream = acquiredStream
    if (!audioCtx || audioCtx.state === 'closed') {
      audioCtx = new AudioCtx()
    }
    if (audioCtx.state === 'suspended') {
      let resumeTimer = null
      try {
        await Promise.race([
          audioCtx.resume(),
          new Promise((resolve) => {
            resumeTimer = window.setTimeout(resolve, 1500)
          }),
        ])
      } catch {
        /* 忽略 */
      } finally {
        if (resumeTimer) window.clearTimeout(resumeTimer)
      }
    }
    if (stopped) {
      await release()
      return { aborted: true }
    }

    inputSampleRate = audioCtx.sampleRate || TARGET_SAMPLE_RATE
    sourceNode = audioCtx.createMediaStreamSource(stream)
    processorNode = audioCtx.createScriptProcessor(2048, 1, 1)
    gainNode = audioCtx.createGain()
    gainNode.gain.value = 0

    clearPreRoll()
    clearUtterance()
    resetVadState()
    mode = 'listening'
    armIdleTimer()

    processorNode.onaudioprocess = (event) => {
      if (stopped || mode === 'paused') return
      const input = event.inputBuffer.getChannelData(0)
      if (!input || input.length === 0) return
      const copy = new Float32Array(input)
      const rms = computeRms(copy)
      const frameDurationMs = (copy.length / (inputSampleRate || TARGET_SAMPLE_RATE)) * 1000
      const wasSpoken = vadState.hasSpoken
      const evalRes = evaluateVadFrame(vadState, { rms, frameDurationMs })
      vadState = evalRes.nextState

      if (mode === 'barge_in') {
        pushPreRoll(copy)
        if (!wasSpoken && evalRes.hasSpoken) {
          promotePreRollToUtterance()
          mode = 'listening'
          clearIdleTimer()
          onSpeechStart?.({ interrupted: true })
          onVadChange?.({
            hasSpoken: true,
            isSilentAfterSpeech: false,
            silenceProgress: 0,
          })
        }
        return
      }

      // listening mode
      if (!evalRes.hasSpoken) {
        pushPreRoll(copy)
      } else if (!wasSpoken && evalRes.hasSpoken) {
        clearIdleTimer()
        promotePreRollToUtterance()
        utteranceChunks.push(copy)
        utteranceSamples += copy.length
        onSpeechStart?.({ interrupted: false })
      } else {
        utteranceChunks.push(copy)
        utteranceSamples += copy.length
      }

      const bucket = Math.floor(evalRes.silenceProgress * 4)
      const reportKey = `${evalRes.hasSpoken ? 1 : 0}:${evalRes.isSilentAfterSpeech ? 1 : 0}:${bucket}`
      if (reportKey !== lastVadReportKey) {
        lastVadReportKey = reportKey
        onVadChange?.({
          hasSpoken: evalRes.hasSpoken,
          isSilentAfterSpeech: evalRes.isSilentAfterSpeech,
          silenceProgress: evalRes.silenceProgress,
        })
      }

      if (evalRes.action === 'auto_stop') {
        emitUtterance()
        return
      }
      if (evalRes.hasSpoken && utteranceStartedAt > 0 && Date.now() - utteranceStartedAt >= safeMaxUtteranceSec * 1000) {
        emitUtterance()
      }
    }

    sourceNode.connect(processorNode)
    processorNode.connect(gainNode)
    gainNode.connect(audioCtx.destination)

    return { aborted: false }
  }

  const stop = async () => {
    if (stopped) return
    stopped = true
    await release()
  }

  return {
    start,
    stop,
    setMode,
    resetIdleTimer,
  }
}

let sharedYoubaiChimeCtx = null

function getOrCreateYoubaiChimeContext() {
  if (typeof window === 'undefined') return null
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx) return null
  if (!sharedYoubaiChimeCtx || sharedYoubaiChimeCtx.state === 'closed') {
    sharedYoubaiChimeCtx = new AudioCtx()
  }
  return sharedYoubaiChimeCtx
}

/**
 * 在同步 pointerdown 手势内预热共享 AudioContext，避免 iOS Safari
 * 在 450ms setTimeout 长按回调内播放提示音时被自动播放策略拦截。
 */
export function primeYoubaiLiveAudio() {
  try {
    const ctx = getOrCreateYoubaiChimeContext()
    if (ctx && ctx.state === 'suspended') {
      const p = ctx.resume()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    }
  } catch {
    /* 静音/不支持环境静默兜底 */
  }
}

/**
 * 使用 Web Audio API 合成极短促轻柔的升调双音 chime（D5 -> A5，总时长约 240ms）。
 * 无外部音频文件依赖，任何异常/不支持/静音环境均静默兜底。
 */
export function playYoubaiLiveStartChime() {
  try {
    if (typeof window !== 'undefined') {
      window.__YOUBAI_LIVE_TEST_BRIDGE__?.onChime?.()
    }
  } catch {
    /* 测试观测回调不影响真实音效 */
  }
  try {
    const ctx = getOrCreateYoubaiChimeContext()
    if (!ctx) return
    const triggerNotes = () => {
      try {
        const now = ctx.currentTime
        const notes = [
          { freq: 587.33, start: 0, end: 0.13, peak: 0.055 }, // D5
          { freq: 880, start: 0.085, end: 0.25, peak: 0.065 }, // A5
        ]
        for (const note of notes) {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.setValueAtTime(note.freq, now + note.start)
          gain.gain.setValueAtTime(0.0001, now + note.start)
          gain.gain.linearRampToValueAtTime(note.peak, now + note.start + 0.016)
          gain.gain.exponentialRampToValueAtTime(0.0001, now + note.end)
          osc.connect(gain)
          gain.connect(ctx.destination)
          osc.start(now + note.start)
          osc.stop(now + note.end + 0.02)
        }
      } catch {
        /* ignore scheduling errors */
      }
    }
    if (ctx.state === 'suspended') {
      const p = ctx.resume()
      if (p && typeof p.then === 'function') {
        p.then(triggerNotes).catch(() => {})
      } else {
        triggerNotes()
      }
    } else {
      triggerNotes()
    }
  } catch {
    /* 静音/不支持环境静默兜底 */
  }
}

function loadImageFromObjectUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片读取失败，请换一张重试'))
    img.src = url
  })
}

export async function compressImageToDataUrl(
  file,
  { maxEdge = DEFAULT_MAX_EDGE, quality = DEFAULT_JPEG_QUALITY, maxBase64Bytes = DEFAULT_MAX_BASE64_BYTES } = {},
) {
  if (!file || typeof file !== 'object') {
    throw new Error('无效的图片文件')
  }
  const type = String(file.type || '')
  if (type && !type.startsWith('image/')) {
    throw new Error('仅支持选择图片文件')
  }
  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await loadImageFromObjectUrl(objectUrl)
    const srcWidth = img.naturalWidth || img.width || 0
    const srcHeight = img.naturalHeight || img.height || 0
    if (srcWidth <= 0 || srcHeight <= 0) {
      throw new Error('图片尺寸异常，请换一张重试')
    }
    const scale = Math.min(1, maxEdge / Math.max(srcWidth, srcHeight))
    const targetWidth = Math.max(1, Math.round(srcWidth * scale))
    const targetHeight = Math.max(1, Math.round(srcHeight * scale))

    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      throw new Error('当前设备不支持图片压缩')
    }
    ctx.fillStyle = '#FFFFFF'
    ctx.fillRect(0, 0, targetWidth, targetHeight)
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight)

    let dataUrl = canvas.toDataURL('image/jpeg', quality)
    let base64Len = dataUrl.length - (dataUrl.indexOf(',') + 1)
    if (base64Len > maxBase64Bytes) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.65)
      base64Len = dataUrl.length - (dataUrl.indexOf(',') + 1)
    }
    if (base64Len > maxBase64Bytes) {
      throw new Error('压缩后图片仍超过 1.5 MB，请选择更小的图片')
    }
    return {
      dataUrl,
      width: targetWidth,
      height: targetHeight,
      mimeType: 'image/jpeg',
    }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
