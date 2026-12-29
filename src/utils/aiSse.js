// 柚白 SSE 流式消费与受控非流式降级工具（纯 ES Module，浏览器与 Node 单测共用）

/**
 * 解析 SSE 事件块：
 * - 同时兼容 `\r\n\r\n` 与 `\n\n` 分隔符。
 * - 自动忽略空行与 `:` 注释心跳行（如 `: ping`）。
 * - 支持跨 chunk 的半行/半块缓冲与多行 `data:` 拼接。
 */
export function createSseBlockParser(onEvent) {
  let buffer = ''

  const emitBlock = (rawBlock) => {
    if (!rawBlock) return
    const lines = rawBlock.split(/\r?\n/)
    let eventName = 'message'
    const dataLines = []
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() || 'message'
        continue
      }
      if (line.startsWith('data:')) {
        const val = line.slice(5)
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
      }
    }
    if (dataLines.length === 0) return
    const rawData = dataLines.join('\n')
    let parsed = rawData
    try {
      parsed = JSON.parse(rawData)
    } catch {
      /* 保留原始文本 */
    }
    onEvent?.(eventName, parsed)
  }

  return {
    push(text) {
      if (!text) return
      buffer += String(text)
      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match) break
        const block = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        emitBlock(block)
      }
    },
    flush() {
      const rest = buffer
      buffer = ''
      if (rest.trim()) emitBlock(rest)
    },
  }
}

/**
 * 受控降级判定（严禁乱重试）：
 * 仅在尚未收到任何 `meta` / `delta` 前，收到 404 / 405 / 501 或非 `text/event-stream` 的 2xx 响应时才回退非流式接口。
 * 普通网络异常（fetch failed / timeout / reset）或流已启动后的中断绝不自动重发，避免并发锁冲突与重复扣额。
 */
export function shouldFallbackToNonStream({
  status = 0,
  contentType = '',
  receivedMetaOrDelta = false,
  isNetworkError = false,
} = {}) {
  if (receivedMetaOrDelta) return false
  if (isNetworkError) return false
  if (status === 404 || status === 405 || status === 501) return true
  if (status >= 200 && status < 300) {
    return !String(contentType || '').toLowerCase().includes('text/event-stream')
  }
  return false
}

async function readJsonError(res, fallbackMsg) {
  let data = null
  try {
    data = await res.json()
  } catch {
    /* 非 JSON 响应体 */
  }
  const err = new Error((data && data.error) || fallbackMsg)
  err.status = res.status
  err.data = data
  return err
}

/**
 * 发起柚白 SSE 流式对话请求，支持跨 chunk UTF-8 流式解码与严格受控的非流式回退。
 */
export async function streamAiChat({
  url = '/api/v2/ai/chat/stream',
  fallbackUrl = '/api/v2/ai/chat',
  payload,
  signal,
  fetchImpl = globalThis.fetch,
  onEvent,
  onFallbackResult,
}) {
  let res
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal,
    })
  } catch (err) {
    // 网络异常或用户 AbortError 均绝不重发
    throw err
  }

  const contentType = res.headers?.get?.('content-type') || ''
  if (shouldFallbackToNonStream({ status: res.status, contentType, receivedMetaOrDelta: false, isNetworkError: false })) {
    res.body?.cancel?.().catch?.(() => {})
    const fbRes = await fetchImpl(fallbackUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    if (!fbRes.ok) {
      throw await readJsonError(fbRes, `请求失败（${fbRes.status}）`)
    }
    const data = await fbRes.json()
    onFallbackResult?.(data)
    return { mode: 'fallback', data }
  }

  if (!res.ok) {
    throw await readJsonError(res, `请求失败（${res.status}）`)
  }
  if (!res.body) {
    const err = new Error('流式响应体为空，请稍后重试')
    err.status = 502
    throw err
  }

  let receivedMetaOrDelta = false
  let receivedDone = false
  const decoder = new TextDecoder('utf-8')
  const parser = createSseBlockParser((eventName, data) => {
    if (eventName === 'meta' || eventName === 'delta') receivedMetaOrDelta = true
    if (eventName === 'done') receivedDone = true
    onEvent?.(eventName, data)
  })

  if (typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = typeof value === 'string' ? value : decoder.decode(value, { stream: true })
        parser.push(text)
      }
    } finally {
      reader.releaseLock?.()
    }
  } else if (typeof res.body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of res.body) {
      const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      parser.push(text)
    }
  }

  const tail = decoder.decode()
  if (tail) parser.push(tail)
  parser.flush()

  return { mode: 'stream', receivedMetaOrDelta, receivedDone }
}
