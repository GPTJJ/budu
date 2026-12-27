import { useEffect, useRef, useState } from 'react'
import { EyeOff, RotateCcw, Send, Sparkles, Square, X } from 'lucide-react'
import {
  OverlayFooter,
  OverlayHeader,
  OverlayPanel,
  OverlayScrollRegion,
  OverlayViewport,
} from '../overlay/OverlayPrimitives'
import { api } from '../../utils/api'
import { usePrivacyMode } from '../../visibility'

const CLIENT_TIMEOUT_MS = 55000
const MAX_INPUT_CHARS = 1000
const MAX_HISTORY_ASSISTANT_CHARS = 4000

function renderInlineBold(text, keyPrefix) {
  const parts = String(text || '').split(/(\*\*[^*]+\*\*)/g)
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-ink">{part.slice(2, -2)}</strong>
    }
    return part
  })
}

function renderAssistantContent(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n')
  const blocks = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed) {
      if (blocks.length > 0 && blocks[blocks.length - 1].type !== 'spacer') {
        blocks.push({ type: 'spacer', key: `sp-${i}` })
      }
      continue
    }
    // 跳过 Markdown 表格分隔行（例如 | --- | :---: |）
    if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-') && trimmed.includes('|')) {
      continue
    }
    // 若模型仍输出竖线表格行，降级为紧凑“字段 · 字段”行，避免手机端裸露 |
    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.split('|').length >= 4) {
      const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim()).filter(Boolean)
      if (cells.length > 0) {
        blocks.push({ type: 'text', key: `tb-${i}`, text: cells.join(' · ') })
      }
      continue
    }
    const headingMatch = trimmed.match(/^#{1,4}\s+(.*)$/)
    if (headingMatch) {
      blocks.push({ type: 'heading', key: `h-${i}`, text: headingMatch[1] })
      continue
    }
    const numberedMatch = trimmed.match(/^(\d+)[.)、]\s+(.*)$/)
    if (numberedMatch) {
      blocks.push({ type: 'numbered', key: `ol-${i}`, marker: `${numberedMatch[1]}.`, text: numberedMatch[2] })
      continue
    }
    const bulletMatch = trimmed.match(/^[-*•]\s+(.*)$/)
    if (bulletMatch) {
      blocks.push({ type: 'bullet', key: `ul-${i}`, text: bulletMatch[1] })
      continue
    }
    blocks.push({ type: 'text', key: `p-${i}`, text: trimmed })
  }
  while (blocks.length > 0 && blocks[blocks.length - 1].type === 'spacer') blocks.pop()

  return (
    <div className="space-y-1">
      {blocks.map((block) => {
        if (block.type === 'spacer') return <div key={block.key} className="h-1" />
        if (block.type === 'heading') {
          return <p key={block.key} className="pt-0.5 text-[13px] font-semibold text-ink">{renderInlineBold(block.text, block.key)}</p>
        }
        if (block.type === 'numbered') {
          return (
            <div key={block.key} className="flex items-start gap-1.5">
              <span className="shrink-0 font-semibold tabular-nums text-ink-secondary">{block.marker}</span>
              <span className="min-w-0 flex-1 break-words">{renderInlineBold(block.text, block.key)}</span>
            </div>
          )
        }
        if (block.type === 'bullet') {
          return (
            <div key={block.key} className="flex items-start gap-1.5">
              <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-budu-400" aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">{renderInlineBold(block.text, block.key)}</span>
            </div>
          )
        }
        return <p key={block.key} className="break-words">{renderInlineBold(block.text, block.key)}</p>
      })}
    </div>
  )
}

const QUICK_PROMPTS = [
  '今日各门店营收和订单汇总',
  '昨日各门店营收对比',
  '近 7 天热销单品 TOP 10',
  '今日盘点进度与糖果缺货/在途',
  '今天各门店排班与值班时间',
  '当前待审批事项与库存预警',
]

const MP_QUICK_PROMPT = '小程序今日成交与待发货概况'
const ARCHIVE_QUICK_PROMPT = '哪些证照 30 天内到期或已过期'
const PAYROLL_QUICK_PROMPT = '本月员工薪酬与人效汇总'

const TOOL_LABELS = {
  get_sales_summary: '门店营收汇总',
  get_daily_inventory_status: '每日盘点与糖果在途',
  get_pending_approvals_and_alerts: '待审批与库存预警',
  get_top_selling_products: '热销单品排行',
  get_schedule_shifts: '门店排班与值班',
  get_staff_payroll_and_roi: '员工薪酬与人效',
  get_miniprogram_overview_and_orders: '小程序成交与商品',
  get_sweet_card_and_service_queue: '甜意卡与邮寄开票',
  get_archive_assets_summary: 'budu 档案馆摘要',
}

export default function AiAssistantDrawer({
  open = true,
  remainingToday = null,
  dailyLimit = null,
  canViewPayroll = false,
  canViewMpConsole = false,
  canViewAssetCenter = false,
  onRemainingChange,
  onClose,
}) {
  const quickPrompts = [
    ...QUICK_PROMPTS,
    ...(canViewMpConsole ? [MP_QUICK_PROMPT] : []),
    ...(canViewAssetCenter ? [ARCHIVE_QUICK_PROMPT] : []),
    ...(canViewPayroll ? [PAYROLL_QUICK_PROMPT] : []),
  ]
  const { effectivePrivacy } = usePrivacyMode()
  const [messages, setMessages] = useState([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const abortRef = useRef(null)
  const scrollEndRef = useRef(null)
  const textareaRef = useRef(null)

  const abortInFlight = () => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
  }

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        abortInFlight()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose])

  useEffect(() => () => abortInFlight(), [])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [messages, loading, error])

  const sendMessage = async (rawText) => {
    const content = String(rawText ?? input).trim()
    if (!content || loading) return
    if (content.length > MAX_INPUT_CHARS) {
      setError(`单条提问不能超过 ${MAX_INPUT_CHARS} 字`)
      return
    }
    setError('')
    setInput('')
    const userMsg = { id: `u-${Date.now()}`, role: 'user', content }
    const nextHistory = [...messages, userMsg]
    setMessages(nextHistory)
    setLoading(true)

    const controller = new AbortController()
    abortRef.current = controller
    const timeoutId = window.setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS)

    try {
      const payload = {
        messages: nextHistory.slice(-10).map((m) => ({
          role: m.role,
          content: m.role === 'assistant' && m.content.length > MAX_HISTORY_ASSISTANT_CHARS
            ? `${m.content.slice(0, MAX_HISTORY_ASSISTANT_CHARS - 1)}…`
            : m.content,
        })),
      }
      const data = await api('/v2/ai/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (typeof data?.remainingToday === 'number') {
        onRemainingChange?.(data.remainingToday)
      }
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: String(data?.reply || '暂无可展示的结果'),
          toolsUsed: Array.isArray(data?.toolsUsed) ? data.toolsUsed : [],
        },
      ])
    } catch (err) {
      if (err?.name === 'AbortError') {
        setError('已停止或请求超时，请重试')
      } else {
        setError(err?.message || 'AI 助手请求失败，请稍后重试')
      }
    } finally {
      window.clearTimeout(timeoutId)
      if (abortRef.current === controller) abortRef.current = null
      setLoading(false)
    }
  }

  const handleClose = () => {
    abortInFlight()
    onClose?.()
  }

  const handleClear = () => {
    if (loading) abortInFlight()
    setMessages([])
    setError('')
    setLoading(false)
  }

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage()
    }
  }

  if (!open) return null

  return (
    <OverlayViewport
      role="dialog"
      aria-modal="true"
      aria-label="AI 经营助手"
      data-swipe-back-ignore="true"
      data-pull-to-refresh-ignore="true"
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/35 backdrop-blur-[2px]"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      <OverlayPanel className="flex h-full w-full max-w-md flex-col bg-white shadow-2xl sm:border-l sm:border-slate-200/80">
        <OverlayHeader className="flex flex-col gap-2 border-b border-slate-200/70 bg-white px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-budu-50 text-budu-600">
                <Sparkles className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-sm font-bold text-ink">AI 经营助手</h2>
                <p className="truncate text-[11px] text-ink-tertiary">
                  只读数据查询
                  {typeof remainingToday === 'number' && typeof dailyLimit === 'number'
                    ? ` · 今日剩余 ${remainingToday}/${dailyLimit}`
                    : ''}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {messages.length > 0 && (
                <button
                  type="button"
                  onClick={handleClear}
                  className="grid h-9 w-9 place-items-center rounded-lg text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
                  aria-label="清空对话"
                  title="清空对话"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
              )}
              <button
                type="button"
                onClick={handleClose}
                className="grid h-9 w-9 place-items-center rounded-lg text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
                aria-label="关闭 AI 助手"
                title="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {effectivePrivacy && (
            <div className="flex items-center gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-800">
              <EyeOff className="h-3.5 w-3.5 shrink-0" />
              <span>当前处于防窥模式，回答可能包含经营金额，请注意周围环境。</span>
            </div>
          )}
        </OverlayHeader>

        <OverlayScrollRegion
          data-swipe-back-ignore="true"
          data-pull-to-refresh-ignore="true"
          className="flex flex-1 flex-col gap-3 px-4 py-4"
        >
          {messages.length === 0 ? (
            <div className="flex flex-1 flex-col justify-center gap-4 py-4">
              <div className="text-center">
                <p className="text-sm font-semibold text-ink">想先看哪项经营数据？</p>
                <p className="mt-1 text-xs text-ink-tertiary">
                  所有查询实时走现有只读口径，不会修改任何业务数据。
                </p>
              </div>
              <div className="flex flex-col gap-2">
                {quickPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    disabled={loading}
                    onClick={() => void sendMessage(prompt)}
                    className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-3.5 py-2.5 text-left text-xs font-medium text-ink transition hover:border-budu-300 hover:bg-budu-50/60 hover:text-budu-700 disabled:opacity-50"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[88%] break-words rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed ${
                    msg.role === 'user'
                      ? 'whitespace-pre-wrap bg-budu-500 text-white shadow-sm'
                      : 'border border-slate-200/80 bg-slate-50/80 text-ink'
                  }`}
                >
                  {msg.role === 'assistant' ? renderAssistantContent(msg.content) : msg.content}
                </div>
                {msg.role === 'assistant' && Array.isArray(msg.toolsUsed) && msg.toolsUsed.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1 px-1">
                    {msg.toolsUsed.map((name) => (
                      <span
                        key={name}
                        className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-ink-tertiary"
                      >
                        已查询：{TOOL_LABELS[name] || name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}

          {loading && (
            <div className="flex items-start">
              <div className="inline-flex items-center gap-2 rounded-2xl border border-slate-200/80 bg-slate-50/80 px-3.5 py-2.5 text-xs text-ink-secondary">
                <span className="h-2 w-2 animate-pulse rounded-full bg-budu-500" />
                正在查询数据并汇总…
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}
          <div ref={scrollEndRef} />
        </OverlayScrollRegion>

        <OverlayFooter className="border-t border-slate-200/70 bg-white px-3 pt-2.5 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
          <div className="flex items-end gap-2">
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              maxLength={MAX_INPUT_CHARS}
              rows={2}
              placeholder="输入想查询的经营问题（Enter 发送）"
              className="min-h-[44px] flex-1 resize-none rounded-xl border border-slate-200/90 bg-slate-50/70 px-3 py-2 text-sm text-ink outline-none transition placeholder:text-ink-tertiary focus:border-budu-400 focus:bg-white"
            />
            {loading ? (
              <button
                type="button"
                onClick={abortInFlight}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-rose-200 bg-rose-50 text-rose-600 transition hover:bg-rose-100"
                aria-label="停止生成"
                title="停止"
              >
                <Square className="h-4 w-4 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!input.trim()}
                onClick={() => void sendMessage()}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-budu-500 text-white shadow-sm transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="发送提问"
                title="发送"
              >
                <Send className="h-4 w-4" />
              </button>
            )}
          </div>
        </OverlayFooter>
      </OverlayPanel>
    </OverlayViewport>
  )
}
