import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_VAD_CONFIG,
  computeRms,
  createSilenceVadState,
  evaluateVadFrame,
  trimSilenceSamples,
  createWavRecorder,
} from '../src/utils/aiMedia.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

function runFrames(state, frames) {
  let cur = state
  let last = null
  const actions = []
  for (const frame of frames) {
    last = evaluateVadFrame(cur, frame)
    cur = last.nextState
    if (last.action !== 'none') actions.push(last.action)
  }
  return { state: cur, last, actions }
}

function makeFrames(count, rms, frameDurationMs = 100) {
  return Array.from({ length: count }, () => ({ rms, frameDurationMs }))
}

function makeAudioBuffer(amplitude, length = 4096) {
  const data = new Float32Array(length)
  data.fill(amplitude)
  return {
    getChannelData: () => data,
  }
}

function installFakeAudioEnv({ hangClose = false } = {}) {
  const prevWindow = globalThis.window
  const prevNavigator = globalThis.navigator
  let nextTimerId = 1
  const timers = new Map()
  const clearedTimers = []
  const tracks = []
  const processorBufferSizes = []
  let activeProcessor = null

  const fakeWindow = {
    AudioContext: class FakeAudioContext {
      constructor() {
        this.state = 'running'
        this.sampleRate = 16000
        this.destination = {}
      }
      resume() {
        return Promise.resolve()
      }
      close() {
        this.state = 'closed'
        if (hangClose) return new Promise(() => {})
        return Promise.resolve()
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} }
      }
      createScriptProcessor(bufferSize) {
        processorBufferSizes.push(bufferSize)
        activeProcessor = {
          onaudioprocess: null,
          connect() {},
          disconnect() {},
        }
        return activeProcessor
      }
      createGain() {
        return { gain: { value: 1 }, connect() {}, disconnect() {} }
      }
    },
    setTimeout(fn, delay) {
      const id = nextTimerId++
      timers.set(id, { id, fn, delay, type: 'timeout' })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
      clearedTimers.push(id)
    },
    setInterval(fn, delay) {
      const id = nextTimerId++
      timers.set(id, { id, fn, delay, type: 'interval' })
      return id
    },
    clearInterval(id) {
      timers.delete(id)
      clearedTimers.push(id)
    },
  }

  const fakeNavigator = {
    mediaDevices: {
      getUserMedia: async () => {
        const track = {
          stopped: false,
          stop() {
            this.stopped = true
          },
        }
        tracks.push(track)
        return {
          getTracks: () => [track],
        }
      },
    },
  }

  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true })
  Object.defineProperty(globalThis, 'navigator', { value: fakeNavigator, configurable: true })

  return {
    timers,
    clearedTimers,
    tracks,
    processorBufferSizes,
    emitFrame(amplitude, length = 2048) {
      activeProcessor?.onaudioprocess?.({ inputBuffer: makeAudioBuffer(amplitude, length) })
    },
    fireAllTimeouts() {
      const snapshot = [...timers.values()].filter((t) => t.type === 'timeout')
      for (const item of snapshot) {
        if (timers.has(item.id)) {
          timers.delete(item.id)
          item.fn()
        }
      }
    },
    restore() {
      if (prevWindow === undefined) {
        delete globalThis.window
      } else {
        Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true })
      }
      if (prevNavigator === undefined) {
        delete globalThis.navigator
      } else {
        Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true })
      }
    },
  }
}

test('computeRms：空数组、全零与已知振幅', () => {
  assert.equal(computeRms(null), 0)
  assert.equal(computeRms(new Float32Array(0)), 0)
  assert.equal(computeRms(new Float32Array([0, 0, 0, 0])), 0)
  assert.ok(Math.abs(computeRms(new Float32Array([0.5, -0.5, 0.5, -0.5])) - 0.5) < 1e-6)
  assert.ok(Math.abs(computeRms(new Float32Array([0, 1, 0, -1])) - Math.SQRT1_2) < 1e-6)
})

test('VAD 纯函数：开口持续超过阈值后静音满 1.2s 自动停录且不重复触发', () => {
  const initial = createSilenceVadState()
  assert.equal(DEFAULT_VAD_CONFIG.silenceAutoStopMs, 1200)
  // 200ms 人声（> 160ms）-> hasSpoken = true
  const afterSpeech = runFrames(initial, makeFrames(2, 0.08, 100))
  assert.equal(afterSpeech.state.hasSpoken, true)
  assert.equal(afterSpeech.state.silenceMs, 0)
  assert.deepEqual(afterSpeech.actions, [])

  // 1100ms 静音（尚未满 1200ms）
  const beforeStop = runFrames(afterSpeech.state, makeFrames(11, 0.004, 100))
  assert.equal(beforeStop.state.triggered, false)
  assert.deepEqual(beforeStop.actions, [])
  assert.ok(beforeStop.last.silenceProgress > 0.9 && beforeStop.last.silenceProgress < 1)

  // 再 100ms 静音（累计 1200ms >= 1200ms）-> auto_stop
  const stopped = evaluateVadFrame(beforeStop.state, { rms: 0.004, frameDurationMs: 100 })
  assert.equal(stopped.action, 'auto_stop')
  assert.equal(stopped.nextState.triggered, true)
  assert.equal(stopped.silenceProgress, 1)

  // 后续帧不再重复触发
  const extra = evaluateVadFrame(stopped.nextState, { rms: 0.002, frameDurationMs: 500 })
  assert.equal(extra.action, 'none')
  assert.equal(extra.nextState, stopped.nextState)
  // 原状态未被突变
  assert.equal(initial.elapsedMs, 0)
  assert.equal(initial.hasSpoken, false)
})

test('VAD 纯函数：未开口或极短杂音不提前误停', () => {
  const initial = createSilenceVadState()
  // 5s 静音不误停
  const silent5s = runFrames(initial, makeFrames(50, 0.003, 100))
  assert.equal(silent5s.state.hasSpoken, false)
  assert.deepEqual(silent5s.actions, [])

  // 80ms 瞬时咔嗒声（< 160ms）后再 2.5s 静音，仍未开口且未触发 auto_stop
  const clickRes = evaluateVadFrame(initial, { rms: 0.12, frameDurationMs: 80 })
  assert.equal(clickRes.nextState.hasSpoken, false)
  assert.equal(clickRes.action, 'none')
  const afterClick = runFrames(clickRes.nextState, makeFrames(25, 0.003, 100))
  assert.equal(afterClick.state.hasSpoken, false)
  assert.equal(afterClick.state.speechActiveMs, 0)
  assert.deepEqual(afterClick.actions, [])
})

test('VAD 纯函数：句间短停顿重置静音计时，说完后满阈值才停录', () => {
  let state = createSilenceVadState()
  // 第一句 300ms
  state = runFrames(state, makeFrames(3, 0.09, 100)).state
  assert.equal(state.hasSpoken, true)

  // 句间换气 900ms（< 1200ms）
  const pause = runFrames(state, makeFrames(9, 0.005, 100))
  assert.deepEqual(pause.actions, [])
  assert.equal(pause.state.silenceMs, 900)

  // 继续说话 200ms -> 静音计时清零
  const resumed = evaluateVadFrame(pause.state, { rms: 0.085, frameDurationMs: 200 })
  assert.equal(resumed.action, 'none')
  assert.equal(resumed.nextState.silenceMs, 0)

  // 再次停顿 1200ms -> 触发 auto_stop
  const finalStop = runFrames(resumed.nextState, makeFrames(12, 0.004, 100))
  assert.deepEqual(finalStop.actions, ['auto_stop'])
})

test('VAD 纯函数：连续 8s 未检测到有效人声触发超时取消', () => {
  const initial = createSilenceVadState()
  assert.equal(DEFAULT_VAD_CONFIG.noSpeechTimeoutMs, 8000)

  const justBefore = runFrames(initial, makeFrames(79, 0.005, 100))
  assert.deepEqual(justBefore.actions, [])
  assert.equal(justBefore.state.triggered, false)

  const atTimeout = evaluateVadFrame(justBefore.state, { rms: 0.005, frameDurationMs: 100 })
  assert.equal(atTimeout.action, 'no_speech_timeout')
  assert.equal(atTimeout.nextState.triggered, true)

  const afterTimeout = evaluateVadFrame(atTimeout.nextState, { rms: 0.005, frameDurationMs: 500 })
  assert.equal(afterTimeout.action, 'none')
})

test('VAD 纯函数：环境底噪自适应（门店底噪不误判为持续说话）', () => {
  // 模拟 iOS 门店持续底噪 0.018
  const initial = createSilenceVadState()
  const ambient = runFrames(initial, makeFrames(20, 0.018, 100))
  assert.equal(ambient.state.hasSpoken, false)
  assert.deepEqual(ambient.actions, [])
  assert.ok(ambient.state.noiseFloor !== null && ambient.state.noiseFloor > 0.015)

  // 真实人声 0.08 持续 200ms -> 正常标记开口
  const spoken = runFrames(ambient.state, makeFrames(2, 0.08, 100))
  assert.equal(spoken.state.hasSpoken, true)
  assert.deepEqual(spoken.actions, [])

  // 回落到门店底噪 0.018（低于自适应静音阈值 floor * 1.35 ≈ 0.0243）-> 正常累积静音并停录
  const quietAgain = runFrames(spoken.state, makeFrames(12, 0.018, 100))
  assert.deepEqual(quietAgain.actions, ['auto_stop'])
})

test('trimSilenceSamples：裁切首尾静音并保留 200ms 保护垫，全静音输入不清空', () => {
  const sr = 16000
  assert.equal(trimSilenceSamples(new Float32Array(0), sr).length, 0)

  // 1s 开头静音 + 0.5s 语音 + 1.2s 尾部静音 = 2.7s（43200 samples）
  const clip = new Float32Array(Math.round(sr * 2.7))
  clip.fill(0.001)
  const speechStart = sr * 1
  const speechEnd = Math.round(sr * 1.5)
  clip.fill(0.08, speechStart, speechEnd)

  const trimmed = trimSilenceSamples(clip, sr)
  // 预期保留 0.2s + 0.5s + 0.2s = 0.9s（14400 samples）
  assert.equal(trimmed.length, 14400)
  assert.ok(trimmed[Math.round(sr * 0.25)] > 0.05)

  // 全静音输入：原样保留，绝不清空
  const allQuiet = new Float32Array(sr)
  allQuiet.fill(0.002)
  assert.equal(trimSilenceSamples(allQuiet, sr).length, allQuiet.length)
})

test('createWavRecorder：2048 缓冲、非阻塞 audioCtx.close() 且手动 stop/cancel 彻底清理', async () => {
  // 1. vad: true 时手动 stop 优先取消定时器、不阻塞挂起的 audioCtx.close()，并同步停音轨
  {
    const env = installFakeAudioEnv({ hangClose: true })
    const events = []
    try {
      const recorder = createWavRecorder({
        maxSeconds: 60,
        vad: true,
        onAutoStop: (meta) => events.push({ type: 'auto_stop', meta }),
        onNoSpeechTimeout: () => events.push({ type: 'no_speech_timeout' }),
      })
      const startRes = await recorder.start()
      assert.equal(startRes.aborted, false)
      assert.deepEqual(env.processorBufferSizes, [2048])
      // 采集 2 帧 2048 样本（256ms @ 16kHz）的语音，确保 durationSec >= 0.15
      env.emitFrame(0.08, 2048)
      env.emitFrame(0.08, 2048)
      assert.ok(env.timers.size > 0)

      const result = await recorder.stop()
      assert.ok(result?.blob)
      assert.equal(env.timers.size, 0)
      assert.equal(env.tracks[0].stopped, true)

      env.fireAllTimeouts()
      assert.deepEqual(events, [])
    } finally {
      env.restore()
    }
  }

  // 2. vad: true 时 cancel 彻底清理定时器与音轨，不触发任何回调
  {
    const env = installFakeAudioEnv()
    const events = []
    try {
      const recorder = createWavRecorder({
        maxSeconds: 60,
        vad: true,
        onAutoStop: () => events.push('auto_stop'),
        onNoSpeechTimeout: () => events.push('no_speech_timeout'),
      })
      await recorder.start()
      await recorder.cancel()
      assert.equal(env.timers.size, 0)
      assert.equal(env.tracks[0].stopped, true)
      env.fireAllTimeouts()
      assert.deepEqual(events, [])
    } finally {
      env.restore()
    }
  }

  // 3. 未传 vad（极速盘点按住说话模式）：持续静音不会触发 VAD 自动停录或 8s 超时
  {
    const env = installFakeAudioEnv()
    const events = []
    try {
      const recorder = createWavRecorder({
        maxSeconds: 60,
        onAutoStop: (meta) => events.push({ type: 'auto_stop', meta }),
        onNoSpeechTimeout: () => events.push({ type: 'no_speech_timeout' }),
      })
      await recorder.start()
      // 发射 40 帧静音（约 10.24s @ 16kHz）
      for (let i = 0; i < 40; i += 1) {
        env.emitFrame(0.001, 4096)
      }
      assert.deepEqual(events, [])
      await recorder.cancel()
    } finally {
      env.restore()
    }
  }
})

test('AiAssistantDrawer 护栏：仅普通点击录音启用 VAD，不影响按住说话极速盘点', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'src/components/ai/AiAssistantDrawer.jsx'), 'utf8')
  const holdIdx = src.indexOf('const handleHoldPointerDown = async')
  const moveIdx = src.indexOf('const handleHoldPointerMove =')
  const micIdx = src.indexOf('const handleMicClick = async')
  const sendIdx = src.indexOf('const sendMessage = async')

  assert.ok(holdIdx > 0 && moveIdx > holdIdx && micIdx > moveIdx && sendIdx > micIdx)

  const holdSection = src.slice(holdIdx, moveIdx)
  const micSection = src.slice(micIdx, sendIdx)

  assert.doesNotMatch(holdSection, /\bvad\s*:/)
  assert.doesNotMatch(holdSection, /onNoSpeechTimeout/)

  assert.match(micSection, /vad:\s*true/)
  assert.match(micSection, /onNoSpeechTimeout/)
  assert.match(micSection, /未检测到语音，已自动取消/)
  assert.match(src, /静音自动转写中…/)
  assert.match(src, /完成转写/)
  assert.match(src, /'Content-Type':\s*'audio\/wav'/)
})
