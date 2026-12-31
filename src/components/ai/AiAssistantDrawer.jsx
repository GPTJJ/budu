import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AudioLines,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  File,
  FileSpreadsheet,
  FileText,
  History,
  Image as ImageIcon,
  ImagePlus,
  Keyboard,
  Loader2,
  MessageSquarePlus,
  Mic,
  Pencil,
  Pin,
  Plus,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import youbaiOrbImg from '../../assets/youbai-orb.png'
import {
  OverlayFooter,
  OverlayHeader,
  OverlayScrim,
  OverlayScrollRegion,
  useOverlayPresence,
} from '../overlay/OverlayPrimitives'
import { api } from '../../utils/api'
import {
  applyFallbackResultToMessages,
  applyStreamEventToMessages,
  settleStreamingMessages,
  streamAiChat,
} from '../../utils/aiSse'
import { compressImageToDataUrl, createWavRecorder, isAudioRecordingSupported, runVoiceTranscribeFlow } from '../../utils/aiMedia'
import { downloadFile } from '../../utils/downloadFile'
import { usePrivacyMode } from '../../visibility'
import AiActionProposalCard from './AiActionProposalCard'
import AiBriefingCard from './AiBriefingCard'
import AiChartCard from './AiChartCard'

const CLIENT_TIMEOUT_MS = 105000
const TRANSCRIBE_TIMEOUT_MS = 25000
const MAX_INPUT_CHARS = 1000
const MAX_HISTORY_ASSISTANT_CHARS = 4000
const MAX_ATTACHMENTS = 2
const MAX_FILE_BYTES = 5 * 1024 * 1024
const ALLOWED_DOC_EXTS = new Set(['xlsx', 'xls', 'csv', 'tsv', 'txt'])
const MAX_RECORD_SECONDS = 60
const EXIT_DURATION_MS = 220
const AUTO_RESUME_MAX_MS = 12 * 60 * 60 * 1000

function getShanghaiDateKey(value) {
  const dt = value ? new Date(value) : new Date()
  if (Number.isNaN(dt.getTime())) return ''
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dt)
  } catch {
    return new Date(dt.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  }
}

function formatConversationTime(iso) {
  if (!iso) return ''
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  const todayKey = getShanghaiDateKey(Date.now())
  const targetKey = getShanghaiDateKey(dt)
  const hhmm = dt.toLocaleTimeString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  if (targetKey === todayKey) return hhmm
  const md = dt.toLocaleDateString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
  })
  return `${md} ${hhmm}`
}

function shouldAutoResumeConversation(conv, nowMs = Date.now()) {
  if (!conv?.id || !conv?.lastMessageAt) return false
  const lastMs = new Date(conv.lastMessageAt).getTime()
  if (!Number.isFinite(lastMs)) return false
  if (nowMs - lastMs > AUTO_RESUME_MAX_MS) return false
  return getShanghaiDateKey(lastMs) === getShanghaiDateKey(nowMs)
}

function getFileExt(name) {
  const s = String(name || '').trim()
  const idx = s.lastIndexOf('.')
  if (idx <= 0 || idx === s.length - 1) return ''
  return s.slice(idx + 1).toLowerCase()
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('文件读取失败，请重试'))
    reader.readAsDataURL(file)
  })
}

function formatRecordTimer(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0))
  const mm = String(Math.floor(s / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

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
  get_mp_coupons: '小程序优惠券',
  get_sweet_card_and_service_queue: '甜意卡与邮寄开票',
  get_archive_assets_summary: 'budu 档案馆摘要',
  get_store_transfers: '门店调拨记录',
  generate_export_file: '生成导出文件',
  propose_daily_inventory_count: '生成盘点确认卡',
  propose_daily_cash_count: '生成现金盘点确认卡',
  propose_store_waste: '生成门店报损确认卡',
  propose_transfer_draft: '生成调拨草稿确认卡',
  propose_reimbursement_draft: '生成报销草稿确认卡',
}

function toExportApiPath(rawPath) {
  const s = String(rawPath || '').trim()
  if (/^\/api\/v2\/ai\/exports\/exp-[a-f0-9]+$/i.test(s)) return s
  if (/^\/v2\/ai\/exports\/exp-[a-f0-9]+$/i.test(s)) return `/api${s}`
  return ''
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('文件转换失败'))
    reader.readAsDataURL(blob)
  })
}

function GeneratedFileCard({ file, onPreview }) {
  const [downloading, setDownloading] = useState(false)
  const [cardError, setCardError] = useState('')
  const [runtimeExpired, setRuntimeExpired] = useState(Boolean(file?.expired))
  const isPdf = file?.format === 'pdf'
  const url = toExportApiPath(file?.downloadPath)
  const isExpired = runtimeExpired || Boolean(file?.expired)

  useEffect(() => {
    setRuntimeExpired(Boolean(file?.expired))
  }, [file?.id, file?.expired])

  const handleDownload = async () => {
    if (!url || downloading || isExpired) return
    setDownloading(true)
    setCardError('')
    try {
      const res = await fetch(url, { credentials: 'same-origin' })
      if (!res.ok) {
        if (res.status === 404) {
          setRuntimeExpired(true)
          return
        }
        let msg = `下载失败（${res.status}）`
        try {
          const j = await res.json()
          if (j?.error) msg = j.error
        } catch {}
        throw new Error(msg)
      }
      const blob = await res.blob()
      const dataUrl = await blobToDataUrl(blob)
      await downloadFile({
        dataUrl,
        name: file?.filename || `export.${file?.format || 'xlsx'}`,
        mimeType: file?.mimeType || blob.type || undefined,
      })
    } catch (err) {
      setCardError(err?.message || '下载失败，请稍后重试')
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div
      data-testid="generated-file-card"
      data-expired={isExpired ? 'true' : 'false'}
      className={`rounded-xl border p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] ${
        isExpired ? 'border-slate-200/80 bg-slate-50/90 opacity-85' : 'border-slate-200/90 bg-white'
      }`}
    >
      <div className="flex items-start gap-2.5">
        <span
          className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${
            isExpired
              ? 'bg-slate-200/70 text-slate-500'
              : (isPdf ? 'bg-rose-50 text-rose-600' : 'bg-emerald-50 text-emerald-600')
          }`}
        >
          {isPdf ? <FileText className="h-4 w-4" /> : <FileSpreadsheet className="h-4 w-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="min-w-0 break-words text-[12px] font-semibold leading-snug text-ink">
            {file?.filename || file?.title || '导出文件'}
          </p>
          <p className="mt-0.5 text-[10.5px] text-ink-tertiary">
            {[
              isPdf ? 'PDF 文档' : 'Excel 表格',
              typeof file?.rowCount === 'number' ? `${file.rowCount} 行` : '',
              formatBytes(file?.sizeBytes),
            ].filter(Boolean).join(' · ')}
          </p>
        </div>
      </div>
      {isExpired ? (
        <p className="mt-2 rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] text-ink-tertiary">
          文件已过期，请让柚白重新生成。
        </p>
      ) : url ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onPreview?.(file)}
            className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-ink transition hover:bg-slate-50"
          >
            <Eye className="h-3 w-3" />
            预览
          </button>
          <button
            type="button"
            disabled={downloading}
            onClick={() => void handleDownload()}
            className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-budu-200 bg-budu-50/70 px-2.5 py-1 text-[11px] font-medium text-budu-700 transition hover:bg-budu-100/80 disabled:opacity-50"
          >
            <Download className="h-3 w-3" />
            {downloading ? '加载中…' : '下载'}
          </button>
        </div>
      ) : null}
      {cardError && <p className="mt-1.5 text-[11px] text-rose-600">{cardError}</p>}
    </div>
  )
}

function GeneratedFilePreviewModal({ file, onClose }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [blob, setBlob] = useState(null)
  const [pdfUrl, setPdfUrl] = useState('')
  const [sheets, setSheets] = useState([])
  const [activeSheetIdx, setActiveSheetIdx] = useState(0)
  const [downloading, setDownloading] = useState(false)
  const isPdf = file?.format === 'pdf'
  const url = toExportApiPath(file?.downloadPath)

  useEffect(() => {
    if (!url) {
      setError('文件链接无效')
      setLoading(false)
      return undefined
    }
    let cancelled = false
    let localPdfUrl = ''
    setLoading(true)
    setError('')
    setBlob(null)
    setSheets([])
    setActiveSheetIdx(0)
    fetch(url, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) {
          let msg = `加载失败（${res.status}）`
          try {
            const j = await res.json()
            if (j?.error) msg = j.error
          } catch {}
          throw new Error(msg)
        }
        return res.blob()
      })
      .then(async (fetchedBlob) => {
        if (cancelled) return
        setBlob(fetchedBlob)
        if (isPdf) {
          localPdfUrl = URL.createObjectURL(fetchedBlob)
          setPdfUrl(localPdfUrl)
        } else {
          const XLSX = await import('xlsx')
          const buf = await fetchedBlob.arrayBuffer()
          if (cancelled) return
          const wb = XLSX.read(buf, { type: 'array' })
          const parsedSheets = (wb.SheetNames || []).map((name) => {
            const ws = wb.Sheets[name]
            const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
            return {
              name,
              rows: aoa.slice(0, 101), // 表头 + 最多前 100 行
              truncated: aoa.length > 101,
              totalRows: aoa.length,
            }
          })
          setSheets(parsedSheets)
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || '文件预览失败，请尝试下载查看')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      if (localPdfUrl) URL.revokeObjectURL(localPdfUrl)
      setPdfUrl('')
    }
  }, [url, isPdf])

  const handleDownload = async () => {
    if (!url || downloading) return
    setDownloading(true)
    setError('')
    try {
      let targetBlob = blob
      if (!targetBlob) {
        const res = await fetch(url, { credentials: 'same-origin' })
        if (!res.ok) throw new Error(`下载失败（${res.status}）`)
        targetBlob = await res.blob()
      }
      const dataUrl = await blobToDataUrl(targetBlob)
      await downloadFile({
        dataUrl,
        name: file?.filename || `export.${file?.format || 'xlsx'}`,
        mimeType: file?.mimeType || targetBlob.type || undefined,
      })
    } catch (err) {
      setError(err?.message || '下载失败，请稍后重试')
    } finally {
      setDownloading(false)
    }
  }

  const currentSheet = sheets[activeSheetIdx] || null

  const previewModal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${file?.filename || '导出文件'}`}
      data-budu-overlay-root
      data-testid="ai-export-preview-modal"
      data-state="open"
      className="budu-overlay-viewport budu-motion-backdrop z-[70] flex items-center justify-center p-3 sm:p-4"
      onClick={(event) => event.stopPropagation()}
    >
      <OverlayScrim
        state="open"
        style={{
          WebkitBackdropFilter: 'none',
          backdropFilter: 'none',
          background: 'rgba(18, 22, 28, 0.36)',
        }}
        onClick={(event) => {
          event.stopPropagation()
          onClose?.()
        }}
      />
      <div
        data-state="open"
        className="budu-motion-modal flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 px-4 py-3">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-ink">{file?.filename || file?.title || '导出预览'}</h3>
            <p className="truncate text-[11px] text-ink-tertiary">
              {[
                isPdf ? 'PDF 文档' : 'Excel 表格',
                typeof file?.rowCount === 'number' ? `${file.rowCount} 行` : '',
                formatBytes(file?.sizeBytes),
              ].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={downloading}
              onClick={() => void handleDownload()}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-ink transition hover:bg-slate-100 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {downloading ? '加载中…' : '下载'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="grid h-8 w-8 place-items-center rounded-lg text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
              aria-label="关闭预览"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-auto bg-slate-50 p-3">
          {loading ? (
            <p className="py-14 text-center text-xs text-ink-tertiary">文件加载中…</p>
          ) : error ? (
            <div className="py-12 text-center">
              <p className="text-xs text-rose-600">{error}</p>
              <button
                type="button"
                disabled={downloading}
                onClick={() => void handleDownload()}
                className="mt-3 inline-flex items-center gap-1 rounded-lg bg-budu-500 px-3 py-1.5 text-xs font-medium text-white"
              >
                <Download className="h-3.5 w-3.5" />
                下载查看
              </button>
            </div>
          ) : isPdf ? (
            <div className="flex w-full flex-col gap-2">
              {pdfUrl ? (
                <iframe
                  title={file?.filename || 'PDF 预览'}
                  src={pdfUrl}
                  className="h-[60vh] w-full rounded-lg bg-white"
                  style={{ border: 0 }}
                />
              ) : null}
              <p className="text-center text-[10.5px] text-ink-tertiary">若 iOS 内嵌翻页受限，请点击右上角「下载」查看或保存到文件。</p>
            </div>
          ) : currentSheet ? (
            <div className="flex flex-col gap-2">
              {sheets.length > 1 && (
                <div className="flex flex-wrap gap-1.5">
                  {sheets.map((s, idx) => (
                    <button
                      key={s.name}
                      type="button"
                      onClick={() => setActiveSheetIdx(idx)}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                        idx === activeSheetIdx
                          ? 'bg-budu-500 text-white'
                          : 'border border-slate-200 bg-white text-ink-secondary hover:bg-slate-100'
                      }`}
                    >
                      {s.name}
                    </button>
                  ))}
                </div>
              )}
              <div className="overflow-auto rounded-xl border border-slate-200 bg-white">
                <table className="min-w-full border-collapse text-left text-[11px]">
                  <tbody>
                    {currentSheet.rows.map((row, rIdx) => (
                      <tr key={rIdx} className={rIdx === 0 ? 'bg-slate-100 font-semibold text-ink' : 'border-t border-slate-100 text-ink-secondary'}>
                        {(Array.isArray(row) ? row : []).map((cell, cIdx) => (
                          <td key={cIdx} className="whitespace-nowrap px-2.5 py-1.5">
                            {cell === null || cell === undefined ? '' : String(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {currentSheet.truncated && (
                <p className="text-center text-[10.5px] text-ink-tertiary">
                  当前仅预览前 100 行数据（共 {currentSheet.totalRows - 1} 行），请下载查看完整文件。
                </p>
              )}
            </div>
          ) : (
            <p className="py-12 text-center text-xs text-ink-tertiary">工作表为空</p>
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(previewModal, document.body) : previewModal
}

function toApiPath(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  if (s.startsWith('/api/v2/asset-center/')) return s.slice(4)
  if (s.startsWith('/v2/asset-center/')) return s
  return ''
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

async function copyTextSafe(text) {
  const value = String(text || '')
  if (!value) return false
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    /* 降级 execCommand */
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = value
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-9999px'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  } catch {
    return false
  }
}

function statusBadgeMeta(card) {
  if (card?.isPermanent) {
    return { label: '永久有效', className: 'bg-emerald-50 text-emerald-700 border-emerald-200/80' }
  }
  if (card?.status === 'expired') {
    return { label: '已过期', className: 'bg-rose-50 text-rose-700 border-rose-200/80' }
  }
  if (card?.status === 'expiring') {
    const days = typeof card.daysLeft === 'number' ? ` · ${card.daysLeft}天` : ''
    return { label: `即将到期${days}`, className: 'bg-amber-50 text-amber-800 border-amber-200/80' }
  }
  return null
}

function ArchiveCardIcon({ fileKind }) {
  if (fileKind === 'pdf') {
    return (
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-rose-50 text-rose-600">
        <FileText className="h-4 w-4" />
      </span>
    )
  }
  if (fileKind === 'image') {
    return (
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-sky-50 text-sky-600">
        <ImageIcon className="h-4 w-4" />
      </span>
    )
  }
  return (
    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-600">
      <File className="h-4 w-4" />
    </span>
  )
}

function ArchiveCardItem({ card, onPreview }) {
  const [copiedKey, setCopiedKey] = useState('')
  const [downloading, setDownloading] = useState(false)
  const [cardError, setCardError] = useState('')
  const copyTimerRef = useRef(null)

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
  }, [])

  const handleCopy = async (key, text) => {
    const ok = await copyTextSafe(text)
    if (!ok) {
      setCardError('复制失败，请长按手动复制')
      return
    }
    setCardError('')
    setCopiedKey(key)
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(''), 2000)
  }

  const handleDownload = async () => {
    const path = toApiPath(card?.downloadPath)
    if (!path || downloading) return
    setDownloading(true)
    setCardError('')
    try {
      const d = await api(path)
      await downloadFile({
        dataUrl: d.dataUrl,
        name: d.name || card.name || 'archive-file',
        mimeType: d.fileType || card.mimeType || undefined,
      })
    } catch (err) {
      setCardError(err?.message || '下载失败，请稍后重试')
    } finally {
      setDownloading(false)
    }
  }

  const badge = statusBadgeMeta(card)
  const sizeText = formatBytes(card?.sizeBytes)
  const metaParts = [card?.categoryLabel, card?.storeName, card?.expiryDate ? `到期 ${card.expiryDate}` : '', sizeText].filter(Boolean)

  return (
    <div className="rounded-xl border border-slate-200/90 bg-white p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      <div className="flex items-start gap-2.5">
        <ArchiveCardIcon fileKind={card?.fileKind} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 break-words text-[12px] font-semibold leading-snug text-ink">{card?.name || '未命名文件'}</p>
            {badge && (
              <span className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}>
                {badge.label}
              </span>
            )}
          </div>
          {metaParts.length > 0 && (
            <p className="mt-0.5 break-words text-[10.5px] text-ink-tertiary">{metaParts.join(' · ')}</p>
          )}
        </div>
      </div>

      {card?.licenseNo && (
        <div className="mt-2 rounded-lg bg-slate-50 px-2 py-1.5 text-[11px] text-ink">
          <span className="text-ink-tertiary">税号/证件号：</span>
          <span className="select-all break-all font-mono font-medium">{card.licenseNo}</span>
        </div>
      )}

      {card?.invoiceInfo && (
        <div className="mt-1.5 rounded-lg bg-slate-50 px-2 py-1.5 text-[11px] leading-snug text-ink-secondary">
          <p className="select-all whitespace-pre-wrap break-words">{card.invoiceInfo}</p>
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {card?.licenseNo && (
          <button
            type="button"
            onClick={() => void handleCopy('license', card.licenseNo)}
            className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-budu-200 bg-budu-50/70 px-2.5 py-1 text-[11px] font-medium text-budu-700 transition hover:bg-budu-100/80"
          >
            {copiedKey === 'license' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copiedKey === 'license' ? '已复制' : '复制税号/证件号'}
          </button>
        )}
        {card?.invoiceInfo && (
          <button
            type="button"
            onClick={() => void handleCopy('invoice', card.invoiceInfo)}
            className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-ink transition hover:bg-slate-100"
          >
            {copiedKey === 'invoice' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copiedKey === 'invoice' ? '已复制' : '复制信息'}
          </button>
        )}
        {card?.hasFile && toApiPath(card?.downloadPath) && (
          <>
            <button
              type="button"
              onClick={() => onPreview?.(card)}
              className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-ink transition hover:bg-slate-50"
            >
              <Eye className="h-3 w-3" />
              预览
            </button>
            <button
              type="button"
              disabled={downloading}
              onClick={() => void handleDownload()}
              className="inline-flex min-h-[30px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-ink transition hover:bg-slate-50 disabled:opacity-50"
            >
              <Download className="h-3 w-3" />
              {downloading ? '加载中…' : '下载'}
            </button>
          </>
        )}
      </div>

      {cardError && (
        <p className="mt-1.5 text-[11px] text-rose-600">{cardError}</p>
      )}
    </div>
  )
}

function ArchivePreviewModal({ card, onClose }) {
  const [data, setData] = useState(null)
  const [blobUrl, setBlobUrl] = useState('')
  const [error, setError] = useState('')
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    const path = toApiPath(card?.previewPath || card?.downloadPath)
    if (!path) {
      setError('预览路径无效')
      return undefined
    }
    let cancelled = false
    setData(null)
    setError('')
    api(path)
      .then((res) => {
        if (!cancelled) setData(res)
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || '文件加载失败')
      })
    return () => {
      cancelled = true
    }
  }, [card])

  useEffect(() => {
    if (!data?.dataUrl || card?.fileKind !== 'pdf') return undefined
    let revoked = false
    let localUrl = ''
    fetch(data.dataUrl)
      .then((r) => r.blob())
      .then((blob) => {
        if (revoked) return
        localUrl = URL.createObjectURL(blob)
        setBlobUrl(localUrl)
      })
      .catch(() => {
        if (!revoked) setError('PDF 预览渲染失败，请点击下载查看')
      })
    return () => {
      revoked = true
      if (localUrl) URL.revokeObjectURL(localUrl)
      setBlobUrl('')
    }
  }, [data, card?.fileKind])

  const handleDownload = async () => {
    if (downloading) return
    setDownloading(true)
    setError('')
    try {
      const payload = data || await api(toApiPath(card?.downloadPath))
      await downloadFile({
        dataUrl: payload.dataUrl,
        name: payload.name || card?.name || 'archive-file',
        mimeType: payload.fileType || card?.mimeType || undefined,
      })
    } catch (err) {
      setError(err?.message || '下载失败，请稍后重试')
    } finally {
      setDownloading(false)
    }
  }

  const archiveModal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${card?.name || '文件'}`}
      data-budu-overlay-root
      data-testid="ai-archive-preview-modal"
      data-state="open"
      className="budu-overlay-viewport budu-motion-backdrop z-[70] flex items-center justify-center p-3 sm:p-4"
      onClick={(event) => event.stopPropagation()}
    >
      <OverlayScrim
        state="open"
        style={{
          WebkitBackdropFilter: 'none',
          backdropFilter: 'none',
          background: 'rgba(18, 22, 28, 0.36)',
        }}
        onClick={(event) => {
          event.stopPropagation()
          onClose?.()
        }}
      />
      <div
        data-state="open"
        className="budu-motion-modal flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 px-4 py-3">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-ink">{card?.name || '文件预览'}</h3>
            <p className="truncate text-[11px] text-ink-tertiary">
              {[card?.categoryLabel, card?.storeName, formatBytes(card?.sizeBytes)].filter(Boolean).join(' · ')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={downloading}
              onClick={() => void handleDownload()}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-ink transition hover:bg-slate-100 disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {downloading ? '加载中…' : '下载'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="grid h-8 w-8 place-items-center rounded-lg text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
              aria-label="关闭预览"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="grid min-h-[260px] flex-1 place-items-center overflow-auto bg-slate-50 p-3">
          {error ? (
            <div className="text-center">
              <p className="text-xs text-rose-600">{error}</p>
              <button
                type="button"
                disabled={downloading}
                onClick={() => void handleDownload()}
                className="mt-3 inline-flex items-center gap-1 rounded-lg bg-budu-500 px-3 py-1.5 text-xs font-medium text-white"
              >
                <Download className="h-3.5 w-3.5" />
                下载查看
              </button>
            </div>
          ) : !data ? (
            <p className="text-xs text-ink-tertiary">文件加载中…</p>
          ) : card?.fileKind === 'image' ? (
            <img
              src={data.dataUrl}
              alt={card?.name || '预览图片'}
              style={{ outline: 'none', border: 0, boxShadow: 'none' }}
              className="max-h-[65vh] max-w-full rounded-lg object-contain"
            />
          ) : card?.fileKind === 'pdf' ? (
            <div className="flex w-full flex-col gap-2">
              {blobUrl ? (
                <iframe
                  title={card?.name || 'PDF 预览'}
                  src={blobUrl}
                  className="h-[58vh] w-full rounded-lg bg-white"
                  style={{ border: 0 }}
                />
              ) : (
                <p className="py-12 text-center text-xs text-ink-tertiary">PDF 渲染中…</p>
              )}
              <p className="text-center text-[10.5px] text-ink-tertiary">若 iOS 内嵌翻页受限，请点击右上角「下载」查看或保存到文件。</p>
            </div>
          ) : (
            <div className="text-center">
              <p className="text-xs text-ink-secondary">该格式暂不支持内嵌预览</p>
              <button
                type="button"
                disabled={downloading}
                onClick={() => void handleDownload()}
                className="mt-3 inline-flex items-center gap-1 rounded-lg bg-budu-500 px-3 py-1.5 text-xs font-medium text-white"
              >
                <Download className="h-3.5 w-3.5" />
                下载查看
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(archiveModal, document.body) : archiveModal
}

export default function AiAssistantDrawer({
  open = true,
  origin = null,
  allowed = true,
  serviceEnabled = true,
  remainingToday = null,
  dailyLimit = null,
  canViewPayroll = false,
  canViewMpConsole = false,
  canViewAssetCenter = false,
  canViewSalesReport = false,
  canViewAllStores = false,
  quickPrompts: serverQuickPrompts = null,
  onRemainingChange,
  onNavigateApproval,
  onClose,
  onExited,
}) {
  const { rendered, dataState: phase } = useOverlayPresence(open, EXIT_DURATION_MS, { onExited })
  const [transformOrigin, setTransformOrigin] = useState('88% 96%')
  const viewportRef = useRef(null)
  const panelRef = useRef(null)

  const fallbackQuickPrompts = [
    ...(canViewSalesReport
      ? (canViewAllStores
          ? [
              { id: 'fb_sales_all', label: '昨日各店营收对比', prompt: '昨日各门店营收对比' },
              { id: 'fb_top_all', label: '近 7 天热销 TOP 10', prompt: '近 7 天热销单品 TOP 10' },
            ]
          : [
              { id: 'fb_sales_own', label: '本店昨日营收与满减', prompt: '本店昨日营收与满100减6情况' },
              { id: 'fb_top_own', label: '本店近 7 天热销 TOP 10', prompt: '本店近 7 天热销单品 TOP 10' },
            ])
      : []),
    ...(canViewMpConsole ? [{ id: 'fb_mp', label: MP_QUICK_PROMPT, prompt: MP_QUICK_PROMPT }] : []),
    ...(canViewAssetCenter ? [{ id: 'fb_arc', label: ARCHIVE_QUICK_PROMPT, prompt: ARCHIVE_QUICK_PROMPT }] : []),
    ...(canViewPayroll ? [{ id: 'fb_pay', label: PAYROLL_QUICK_PROMPT, prompt: PAYROLL_QUICK_PROMPT }] : []),
  ]
  const quickPrompts = Array.isArray(serverQuickPrompts)
    ? serverQuickPrompts
    : fallbackQuickPrompts
  const { effectivePrivacy } = usePrivacyMode()
  const [messages, setMessages] = useState([])
  const [suggestedFollowUps, setSuggestedFollowUps] = useState([])
  const [conversations, setConversations] = useState([])
  const [conversationsLoading, setConversationsLoading] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [activeConversationId, setActiveConversationId] = useState(null)
  const [activeConversationTitle, setActiveConversationTitle] = useState('')
  const [resumeCandidate, setResumeCandidate] = useState(null)
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [hasMoreMessages, setHasMoreMessages] = useState(false)
  const [oldestSeq, setOldestSeq] = useState(null)
  const [renamingId, setRenamingId] = useState(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deletingId, setDeletingId] = useState(null)
  const [pendingProposals, setPendingProposals] = useState([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [previewCard, setPreviewCard] = useState(null)
  const [previewExportFile, setPreviewExportFile] = useState(null)
  const [pendingImages, setPendingImages] = useState([])
  const [pendingFiles, setPendingFiles] = useState([])
  const [menuOpen, setMenuOpen] = useState(false)
  const [compressingImages, setCompressingImages] = useState(false)
  const [readingFiles, setReadingFiles] = useState(false)
  const [voiceQuickCountMode, setVoiceQuickCountMode] = useState(false)
  const [voicePhase, setVoicePhase] = useState('idle') // 'idle' | 'requesting_permission' | 'recording' | 'transcribing'
  const [recordingSeconds, setRecordingSeconds] = useState(0)
  const [vadStatus, setVadStatus] = useState('listening') // 'listening' | 'speaking' | 'silence_countdown'
  const [transcribeReason, setTranscribeReason] = useState('') // '' | 'silence' | 'max_duration' | 'manual'
  const [holdCancelIntent, setHoldCancelIntent] = useState(false)
  const [holdHint, setHoldHint] = useState('')
  const requestingMic = voicePhase === 'requesting_permission'
  const recording = voicePhase === 'recording'
  const transcribing = voicePhase === 'transcribing'
  const [briefingMode, setBriefingMode] = useState('t1')
  const [briefing, setBriefing] = useState(null)
  const [briefingLoading, setBriefingLoading] = useState(false)
  const [briefingError, setBriefingError] = useState('')
  const abortRef = useRef(null)
  const briefingAbortRef = useRef(null)
  const briefingReqIdRef = useRef(0)
  const requestGenRef = useRef(0)
  const transcribeAbortRef = useRef(null)
  const recorderRef = useRef(null)
  const voicePhaseRef = useRef('idle')
  const holdSessionIdRef = useRef(0)
  const holdPointerIdRef = useRef(null)
  const holdStartYRef = useRef(0)
  const holdCancelIntentRef = useRef(false)
  const holdReleasedDuringAuthRef = useRef(false)
  const openRef = useRef(open)
  const fileInputRef = useRef(null)
  const docInputRef = useRef(null)
  const menuWrapRef = useRef(null)
  const scrollEndRef = useRef(null)
  const textareaRef = useRef(null)
  const bootCheckedRef = useRef(false)

  const totalPendingAttachments = pendingImages.length + pendingFiles.length

  const updateVoicePhase = (next) => {
    voicePhaseRef.current = next
    setVoicePhase(next)
  }

  useEffect(() => {
    openRef.current = open
  }, [open])

  const cancelActiveMedia = () => {
    holdSessionIdRef.current += 1
    holdPointerIdRef.current = null
    holdReleasedDuringAuthRef.current = true
    holdCancelIntentRef.current = false
    setHoldCancelIntent(false)
    if (recorderRef.current) {
      const active = recorderRef.current
      recorderRef.current = null
      void active.cancel()
    }
    if (transcribeAbortRef.current) {
      transcribeAbortRef.current.abort()
      transcribeAbortRef.current = null
    }
    updateVoicePhase('idle')
    setRecordingSeconds(0)
    setVadStatus('listening')
    setTranscribeReason('')
  }

  useEffect(() => {
    const forceReleaseIfActive = () => {
      const phase = voicePhaseRef.current
      if (phase === 'requesting_permission' || phase === 'recording') {
        cancelActiveMedia()
      }
    }
    const onWindowBlur = () => {
      const phase = voicePhaseRef.current
      if (phase === 'recording') {
        cancelActiveMedia()
        return
      }
      // iOS Safari / 微信首次弹系统麦克风权限框会触发 window.blur：
      // 按住说话态仅标记授权期间已松手（待授权落地后安全释放并提示再次按住），轻点录音授权不被打断。
      if (phase === 'requesting_permission' && holdPointerIdRef.current !== null) {
        holdPointerIdRef.current = null
        holdReleasedDuringAuthRef.current = true
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        forceReleaseIfActive()
      }
    }
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('pagehide', forceReleaseIfActive)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('pagehide', forceReleaseIfActive)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  const abortInFlight = () => {
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    cancelActiveMedia()
  }

  // 会话切换 / 新对话 / 关闭抽屉 / 卸载：先递增请求代次作废旧流回调，再中止底层连接并收口残留流式态。
  const invalidateAndAbortInFlight = () => {
    requestGenRef.current += 1
    abortInFlight()
    setMessages((prev) => settleStreamingMessages(prev))
    setLoading(false)
  }

  useEffect(() => {
    if (!open && rendered) {
      invalidateAndAbortInFlight()
    }
  }, [open, rendered])

  useLayoutEffect(() => {
    if (!rendered) return
    const el = panelRef.current
    if (!el || !origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.y)) {
      setTransformOrigin('88% 96%')
      return
    }
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const ox = Math.max(0, Math.min(rect.width, origin.x - rect.left))
    const oy = Math.max(0, Math.min(rect.height, origin.y - rect.top))
    setTransformOrigin(`${Math.round(ox)}px ${Math.round(oy)}px`)
  }, [rendered, origin])

  useEffect(() => {
    if (!rendered) return undefined
    const vv = window.visualViewport
    const syncViewport = () => {
      const el = viewportRef.current
      if (!el) return
      const height = vv ? vv.height : window.innerHeight
      el.style.setProperty('--youbai-vvh', `${Math.round(height)}px`)
      if (vv && Number.isFinite(vv.offsetTop) && vv.height < window.innerHeight - 1) {
        el.style.top = `${Math.round(vv.offsetTop)}px`
        el.style.bottom = 'auto'
        el.style.height = `${Math.round(vv.height)}px`
      } else {
        el.style.top = ''
        el.style.bottom = ''
        el.style.height = ''
      }
    }
    syncViewport()
    vv?.addEventListener('resize', syncViewport)
    vv?.addEventListener('scroll', syncViewport)
    window.addEventListener('resize', syncViewport)
    return () => {
      vv?.removeEventListener('resize', syncViewport)
      vv?.removeEventListener('scroll', syncViewport)
      window.removeEventListener('resize', syncViewport)
    }
  }, [rendered])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (previewExportFile) {
          setPreviewExportFile(null)
          return
        }
        if (previewCard) {
          setPreviewCard(null)
          return
        }
        if (menuOpen) {
          setMenuOpen(false)
          return
        }
        if (historyOpen) {
          setHistoryOpen(false)
          return
        }
        invalidateAndAbortInFlight()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onClose, previewCard, previewExportFile, menuOpen, historyOpen])

  useEffect(() => {
    if (!menuOpen) return undefined
    const onPointerDown = (event) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [menuOpen])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 112)}px`
  }, [input])

  const cancelBriefingRequest = () => {
    briefingReqIdRef.current += 1
    if (briefingAbortRef.current) {
      briefingAbortRef.current.abort()
      briefingAbortRef.current = null
    }
    setBriefingLoading(false)
  }

  const fetchBriefing = async (targetMode = briefingMode, { refresh = false } = {}) => {
    if (!open || !allowed || !serviceEnabled) return
    cancelBriefingRequest()
    const myReqId = briefingReqIdRef.current
    const controller = new AbortController()
    briefingAbortRef.current = controller
    setBriefingLoading(true)
    setBriefingError('')
    try {
      const qs = new URLSearchParams({ mode: targetMode })
      if (refresh) qs.set('refresh', '1')
      const res = await api(`/v2/ai/briefing?${qs.toString()}`, { signal: controller.signal })
      if (briefingReqIdRef.current !== myReqId) return
      if (res?.ok) {
        setBriefing(res)
      } else {
        setBriefingError(res?.error || '经营晨报暂时不可用')
      }
    } catch (err) {
      if (briefingReqIdRef.current !== myReqId || err?.name === 'AbortError') return
      setBriefingError(err?.message || '经营晨报加载失败，请稍后重试')
    } finally {
      if (briefingReqIdRef.current === myReqId) {
        if (briefingAbortRef.current === controller) briefingAbortRef.current = null
        setBriefingLoading(false)
      }
    }
  }

  const isWelcomeEmpty = messages.length === 0 && !messagesLoading

  useEffect(() => {
    if (!open || !allowed || !serviceEnabled || !isWelcomeEmpty) {
      cancelBriefingRequest()
      return undefined
    }
    void fetchBriefing(briefingMode, { refresh: false })
    return () => {
      cancelBriefingRequest()
    }
  }, [open, allowed, serviceEnabled, isWelcomeEmpty, briefingMode]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    requestGenRef.current += 1
    abortInFlight()
    cancelBriefingRequest()
  }, [])

  // 跨刷新/重开抽屉自动恢复本人未过期的待确认提案卡，并按懒创建规则初始化会话列表
  const loadConversationsList = async () => {
    setConversationsLoading(true)
    try {
      const res = await api('/v2/ai/conversations?limit=30')
      const rows = Array.isArray(res?.conversations) ? res.conversations : []
      setConversations(rows)
      return rows
    } catch {
      return []
    } finally {
      setConversationsLoading(false)
    }
  }

  const loadConversationMessages = async (convId, { beforeSeq = null, appendOlder = false } = {}) => {
    if (!convId) return
    if (!appendOlder) {
      invalidateAndAbortInFlight()
      setSuggestedFollowUps([])
    }
    const myLoadGen = requestGenRef.current
    setMessagesLoading(true)
    setError('')
    try {
      const qs = beforeSeq ? `?limit=30&beforeSeq=${encodeURIComponent(String(beforeSeq))}` : '?limit=30'
      const res = await api(`/v2/ai/conversations/${encodeURIComponent(convId)}/messages${qs}`)
      if (requestGenRef.current !== myLoadGen) return
      const loaded = Array.isArray(res?.messages) ? res.messages : []
      if (res?.conversation) {
        setActiveConversationId(res.conversation.id)
        setActiveConversationTitle(res.conversation.title || '新对话')
      }
      setHasMoreMessages(Boolean(res?.hasMore))
      setOldestSeq(res?.oldestSeq ?? null)
      setMessages((prev) => {
        if (!appendOlder) return loaded
        const existingIds = new Set(prev.map((m) => m.id))
        const older = loaded.filter((m) => !existingIds.has(m.id))
        return [...older, ...prev]
      })
    } catch (err) {
      if (requestGenRef.current !== myLoadGen) return
      if (!appendOlder) {
        setActiveConversationId(null)
        setActiveConversationTitle('')
      }
      setError(err?.message || '加载历史消息失败')
    } finally {
      if (requestGenRef.current === myLoadGen) {
        setMessagesLoading(false)
      }
    }
  }

  useEffect(() => {
    if (!open || !allowed || !serviceEnabled) {
      if (!open) bootCheckedRef.current = false
      return undefined
    }
    let cancelled = false
    api('/v2/ai/actions?status=PENDING')
      .then((res) => {
        if (cancelled) return
        const rows = Array.isArray(res?.proposals) ? res.proposals : []
        setPendingProposals(rows)
      })
      .catch(() => {
        /* 静默失败：不影响正常对话查询 */
      })

    if (!bootCheckedRef.current) {
      bootCheckedRef.current = true
      loadConversationsList().then((rows) => {
        if (cancelled || rows.length === 0) return
        // 按 lastMessageAt 找真正最近活跃的会话（非按置顶排序第一条）
        const latest = [...rows].sort((a, b) => new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime())[0]
        if (!latest?.id) return
        if (shouldAutoResumeConversation(latest)) {
          setResumeCandidate(null)
          void loadConversationMessages(latest.id)
        } else {
          // 懒创建：默认停在新对话态，不调 POST 创建空壳会话
          setActiveConversationId(null)
          setActiveConversationTitle('')
          setMessages([])
          setResumeCandidate(latest)
        }
      })
    }
    return () => {
      cancelled = true
    }
  }, [open, allowed, serviceEnabled])

  const handleProposalStatusChange = (updatedProposal) => {
    if (!updatedProposal?.id) return
    setPendingProposals((prev) => prev
      .map((item) => (item.id === updatedProposal.id ? updatedProposal : item))
      .filter((item) => item.status === 'PENDING' || item.id === updatedProposal.id))
    setMessages((prev) => prev.map((msg) => {
      if (!Array.isArray(msg.actionProposals) || msg.actionProposals.length === 0) return msg
      const hasMatch = msg.actionProposals.some((p) => p.id === updatedProposal.id)
      if (!hasMatch) return msg
      return {
        ...msg,
        actionProposals: msg.actionProposals.map((p) => (p.id === updatedProposal.id ? updatedProposal : p)),
      }
    }))
  }

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' })
  }, [messages, loading, error, pendingImages.length, pendingFiles.length, recording, transcribing])

  const handleImagePick = async (event) => {
    const fileList = Array.from(event.target.files || [])
    event.target.value = ''
    setMenuOpen(false)
    if (fileList.length === 0) return
    const remainingSlots = MAX_ATTACHMENTS - (pendingImages.length + pendingFiles.length)
    if (remainingSlots <= 0) {
      setError(`单次最多上传 ${MAX_ATTACHMENTS} 个附件`)
      return
    }
    if (fileList.length > remainingSlots) {
      setError(`单次最多上传 ${MAX_ATTACHMENTS} 个附件，已仅处理前 ${remainingSlots} 个`)
    } else {
      setError('')
    }
    const targets = fileList.slice(0, remainingSlots)
    setCompressingImages(true)
    try {
      const compressed = []
      for (const file of targets) {
        const result = await compressImageToDataUrl(file)
        compressed.push({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: String(file.name || 'image.jpg'),
          dataUrl: result.dataUrl,
        })
      }
      if (compressed.length > 0) {
        setPendingImages((prev) => [...prev, ...compressed].slice(0, MAX_ATTACHMENTS))
      }
    } catch (err) {
      setError(err?.message || '图片处理失败，请重试')
    } finally {
      setCompressingImages(false)
    }
  }

  const handleDocPick = async (event) => {
    const fileList = Array.from(event.target.files || [])
    event.target.value = ''
    setMenuOpen(false)
    if (fileList.length === 0) return
    const remainingSlots = MAX_ATTACHMENTS - (pendingImages.length + pendingFiles.length)
    if (remainingSlots <= 0) {
      setError(`单次最多上传 ${MAX_ATTACHMENTS} 个附件`)
      return
    }
    if (fileList.length > remainingSlots) {
      setError(`单次最多上传 ${MAX_ATTACHMENTS} 个附件，已仅处理前 ${remainingSlots} 个`)
    } else {
      setError('')
    }
    const targets = fileList.slice(0, remainingSlots)
    setReadingFiles(true)
    try {
      const nextFiles = []
      for (const file of targets) {
        const name = String(file.name || '').trim()
        const ext = getFileExt(name)
        if (!ALLOWED_DOC_EXTS.has(ext)) {
          throw new Error('仅支持 .xlsx / .xls / .csv / .tsv / .txt 格式文件')
        }
        if ((Number(file.size) || 0) > MAX_FILE_BYTES) {
          throw new Error(`单文件大小不能超过 5 MB（${name}）`)
        }
        const data = await readFileAsDataUrl(file)
        nextFiles.push({
          id: `doc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name,
          ext,
          sizeBytes: Number(file.size) || 0,
          data,
        })
      }
      if (nextFiles.length > 0) {
        setPendingFiles((prev) => [...prev, ...nextFiles].slice(0, MAX_ATTACHMENTS))
      }
    } catch (err) {
      setError(err?.message || '文件读取失败，请重试')
    } finally {
      setReadingFiles(false)
    }
  }

  const removePendingImage = (id) => {
    setPendingImages((prev) => prev.filter((img) => img.id !== id))
  }

  const removePendingFile = (id) => {
    setPendingFiles((prev) => prev.filter((file) => file.id !== id))
  }

  const uploadWavAndFillInput = async (blob, { autoSendQuickCount = false } = {}) => {
    const controller = new AbortController()
    transcribeAbortRef.current = controller
    const timeoutId = window.setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS)
    updateVoicePhase('transcribing')
    setHoldHint('')
    setError('')
    await runVoiceTranscribeFlow({
      autoSendQuickCount,
      getIsOpen: () => openRef.current,
      maxChars: MAX_INPUT_CHARS,
      transcribe: async () => {
        const formData = new FormData()
        formData.append('file', blob, 'recording.wav')
        const res = await fetch('/api/v2/ai/transcribe', {
          method: 'POST',
          credentials: 'same-origin',
          body: formData,
          signal: controller.signal,
        })
        let data = null
        try {
          data = await res.json()
        } catch {
          /* 空响应体 */
        }
        if (!res.ok) {
          throw new Error(data?.error || `语音转写失败（${res.status}）`)
        }
        return data?.text
      },
      onEmpty: () => {
        setError('未识别到清晰语音，请靠近麦克风重试')
      },
      onFillInput: (text) => {
        setInput((prev) => {
          const merged = prev.trim() ? `${prev.trim()} ${text}` : text
          return merged.slice(0, MAX_INPUT_CHARS)
        })
        window.setTimeout(() => textareaRef.current?.focus?.(), 0)
      },
      onFinally: () => {
        window.clearTimeout(timeoutId)
        if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null
        setTranscribeReason('')
        updateVoicePhase('idle')
      },
      onAutoSend: async (prompt) => {
        // 避开 React state 异步刷新导致的旧 transcribing 闭包拦截；后端仍必走 propose_* 审批卡，严禁直写库存。
        await sendMessage(prompt, { bypassTranscribingCheck: true })
      },
      onError: (err) => {
        if (err?.name === 'AbortError') {
          setError('语音转写超时或已取消，请重试')
        } else {
          setError(err?.message || '语音转写失败，请重试')
        }
      },
    })
  }

  const stopRecordingAndTranscribe = async ({ autoSendQuickCount = false, reason = 'manual' } = {}) => {
    const active = recorderRef.current
    if (!active) return
    recorderRef.current = null
    holdPointerIdRef.current = null
    holdCancelIntentRef.current = false
    setHoldCancelIntent(false)
    setVadStatus('listening')
    setTranscribeReason(reason)
    // 直接进入 transcribing，消除 WAV 编码短窗闪烁回 idle 造成的重复按下竞态。
    updateVoicePhase('transcribing')
    setRecordingSeconds(0)
    try {
      const result = await active.stop()
      if (!result?.blob) {
        setTranscribeReason('')
        updateVoicePhase('idle')
        return
      }
      await uploadWavAndFillInput(result.blob, { autoSendQuickCount })
    } catch (err) {
      setTranscribeReason('')
      updateVoicePhase('idle')
      setError(err?.message || '录音失败，请重试')
    }
  }

  const cancelRecording = () => {
    holdSessionIdRef.current += 1
    holdPointerIdRef.current = null
    holdReleasedDuringAuthRef.current = true
    holdCancelIntentRef.current = false
    setHoldCancelIntent(false)
    setVadStatus('listening')
    setTranscribeReason('')
    const active = recorderRef.current
    recorderRef.current = null
    updateVoicePhase('idle')
    setRecordingSeconds(0)
    if (active) {
      void active.cancel()
    }
  }

  const finishHoldRecording = async (sessionId, cancelled) => {
    if (holdSessionIdRef.current !== sessionId) return
    if (cancelled) {
      cancelRecording()
      setHoldHint('已取消本次语音')
      return
    }
    await stopRecordingAndTranscribe({ autoSendQuickCount: true })
  }

  const handleHoldPointerDown = async (event) => {
    if (event.button !== undefined && event.button !== 0) return
    if (loading || compressingImages || readingFiles || voicePhaseRef.current !== 'idle') return
    if (!isAudioRecordingSupported()) {
      setError('当前浏览器不支持按住录音，请改用文字输入或轻点麦克风兼容模式')
      return
    }
    event.preventDefault()
    try {
      event.currentTarget?.setPointerCapture?.(event.pointerId)
    } catch {
      /* 部分 WebView 不支持 pointer capture */
    }
    const sessionId = ++holdSessionIdRef.current
    holdPointerIdRef.current = event.pointerId
    holdStartYRef.current = event.clientY
    holdCancelIntentRef.current = false
    setHoldCancelIntent(false)
    holdReleasedDuringAuthRef.current = false
    setHoldHint('')
    setError('')
    updateVoicePhase('requesting_permission')

    const recorder = createWavRecorder({
      maxSeconds: MAX_RECORD_SECONDS,
      onTick: (sec) => {
        if (holdSessionIdRef.current === sessionId) setRecordingSeconds(sec)
      },
      onAutoStop: () => {
        void finishHoldRecording(sessionId, false)
      },
    })
    recorderRef.current = recorder

    try {
      const startRes = await recorder.start()
      if (holdSessionIdRef.current !== sessionId || startRes?.aborted) {
        if (recorderRef.current === recorder) recorderRef.current = null
        await recorder.cancel()
        if (holdSessionIdRef.current === sessionId) {
          updateVoicePhase('idle')
          setRecordingSeconds(0)
        }
        return
      }
      // iOS Safari / 微信首次弹出麦克风授权窗时会打断按住手势并触发 pointercancel/pointerup：
      // 授权落地后立刻释放音轨并回到 idle，避免死循环或幽灵录音。
      if (holdReleasedDuringAuthRef.current) {
        if (recorderRef.current === recorder) recorderRef.current = null
        await recorder.cancel()
        updateVoicePhase('idle')
        setRecordingSeconds(0)
        setHoldHint('麦克风已就绪，请再次按住说话')
        return
      }
      updateVoicePhase('recording')
      setRecordingSeconds(0)
    } catch (err) {
      if (recorderRef.current === recorder) recorderRef.current = null
      if (holdSessionIdRef.current === sessionId) {
        holdPointerIdRef.current = null
        updateVoicePhase('idle')
        setRecordingSeconds(0)
        setError(err?.message || '无法开启麦克风，请重试或改用轻点录音')
      }
    }
  }

  const handleHoldPointerMove = (event) => {
    if (voicePhaseRef.current !== 'recording') return
    if (holdPointerIdRef.current !== null && holdPointerIdRef.current !== event.pointerId) return
    const shouldCancel = (holdStartYRef.current - event.clientY) >= 56
    if (shouldCancel !== holdCancelIntentRef.current) {
      holdCancelIntentRef.current = shouldCancel
      setHoldCancelIntent(shouldCancel)
    }
  }

  const handleHoldPointerUp = (event) => {
    if (holdPointerIdRef.current !== null && holdPointerIdRef.current !== event.pointerId) return
    holdPointerIdRef.current = null
    if (voicePhaseRef.current === 'requesting_permission') {
      holdReleasedDuringAuthRef.current = true
      return
    }
    if (voicePhaseRef.current === 'recording') {
      void finishHoldRecording(holdSessionIdRef.current, holdCancelIntentRef.current)
    }
  }

  const handleHoldPointerCancel = (event) => {
    if (holdPointerIdRef.current !== null && holdPointerIdRef.current !== event.pointerId) return
    holdPointerIdRef.current = null
    if (voicePhaseRef.current === 'requesting_permission') {
      // 首次权限弹窗触发的 pointercancel 仅标记松开，不重入、不弹报错死循环。
      holdReleasedDuringAuthRef.current = true
      return
    }
    if (voicePhaseRef.current === 'recording') {
      cancelRecording()
      setHoldHint('录音已中断，请重试')
    }
  }

  const handleMicClick = async () => {
    if (loading || voicePhaseRef.current === 'transcribing' || voicePhaseRef.current === 'requesting_permission') return
    if (voicePhaseRef.current === 'recording') {
      await stopRecordingAndTranscribe({ autoSendQuickCount: false })
      return
    }
    if (!isAudioRecordingSupported()) {
      setError('当前浏览器不支持录音，请改用文字输入')
      return
    }
    const sessionId = ++holdSessionIdRef.current
    holdPointerIdRef.current = null
    holdReleasedDuringAuthRef.current = false
    setHoldHint('')
    setError('')
    setVadStatus('listening')
    setTranscribeReason('')
    updateVoicePhase('requesting_permission')
    const recorder = createWavRecorder({
      maxSeconds: MAX_RECORD_SECONDS,
      vad: true,
      onTick: (sec) => {
        if (holdSessionIdRef.current === sessionId) setRecordingSeconds(sec)
      },
      onVadChange: ({ hasSpoken, isSilentAfterSpeech, silenceProgress }) => {
        if (holdSessionIdRef.current !== sessionId || voicePhaseRef.current !== 'recording') return
        if (!hasSpoken) {
          setVadStatus('listening')
        } else if (isSilentAfterSpeech && silenceProgress >= 0.25) {
          setVadStatus('silence_countdown')
        } else {
          setVadStatus('speaking')
        }
      },
      onAutoStop: ({ reason } = {}) => {
        if (holdSessionIdRef.current === sessionId && voicePhaseRef.current === 'recording') {
          void stopRecordingAndTranscribe({ autoSendQuickCount: false, reason: reason || 'max_duration' })
        }
      },
      onNoSpeechTimeout: () => {
        if (holdSessionIdRef.current === sessionId && voicePhaseRef.current === 'recording') {
          cancelRecording()
          setHoldHint('未检测到语音，已自动取消')
        }
      },
    })
    recorderRef.current = recorder
    try {
      const startRes = await recorder.start()
      if (holdSessionIdRef.current !== sessionId || startRes?.aborted) {
        if (recorderRef.current === recorder) recorderRef.current = null
        await recorder.cancel()
        if (holdSessionIdRef.current === sessionId) {
          updateVoicePhase('idle')
          setRecordingSeconds(0)
        }
        return
      }
      updateVoicePhase('recording')
      setRecordingSeconds(0)
    } catch (err) {
      if (recorderRef.current === recorder) recorderRef.current = null
      if (holdSessionIdRef.current === sessionId) {
        updateVoicePhase('idle')
        setRecordingSeconds(0)
        setError(err?.message || '无法开启麦克风，请重试')
      }
    }
  }

  const sendMessage = async (rawText, { bypassTranscribingCheck = false } = {}) => {
    const isQuickPrompt = typeof rawText === 'string'
    const rawImages = isQuickPrompt ? [] : pendingImages
    const rawFiles = isQuickPrompt ? [] : pendingFiles
    const trimmed = String(rawText ?? input).trim()
    const voiceBusy = bypassTranscribingCheck ? false : (transcribing || requestingMic)
    if ((!trimmed && rawImages.length === 0 && rawFiles.length === 0) || loading || voiceBusy || compressingImages || readingFiles) return
    if (!bypassTranscribingCheck && recording) return
    if (trimmed.length > MAX_INPUT_CHARS) {
      setError(`单条提问不能超过 ${MAX_INPUT_CHARS} 字`)
      return
    }
    const defaultPrompt = rawFiles.length > 0 && rawImages.length === 0 ? '请帮我分析上传的文件内容' : '请分析图片内容'
    const content = trimmed || defaultPrompt
    const imageUrls = rawImages.map((img) => img.dataUrl)
    const fileMetas = rawFiles.map((f) => ({ id: f.id, name: f.name, ext: f.ext, sizeBytes: f.sizeBytes }))
    const filePayload = rawFiles.map((f) => ({ name: f.name, data: f.data }))
    setError('')
    setMenuOpen(false)
    if (!isQuickPrompt) {
      setInput('')
      setPendingImages([])
      setPendingFiles([])
    }
    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content,
      ...(imageUrls.length > 0 ? { images: imageUrls, attachments: { imageCount: imageUrls.length, files: fileMetas } } : {}),
      ...(imageUrls.length === 0 && fileMetas.length > 0 ? { files: fileMetas, attachments: { imageCount: 0, files: fileMetas } } : {}),
    }
    const placeholderId = `a-stream-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const placeholderMsg = {
      id: placeholderId,
      role: 'assistant',
      content: '',
      streaming: true,
      statusStage: 'thinking',
      statusText: '正在思考…',
      toolsUsed: [],
      archiveCards: [],
      generatedFiles: [],
      chartCards: [],
      actionProposals: [],
    }
    const nextHistory = [...messages, userMsg]
    setMessages([...nextHistory, placeholderMsg])
    setSuggestedFollowUps([])
    setResumeCandidate(null)
    setLoading(true)

    const controller = new AbortController()
    abortRef.current = controller
    const myGen = ++requestGenRef.current
    const isCurrentGen = () => requestGenRef.current === myGen
    const timeoutId = window.setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS)

    const targetMsgId = placeholderId
    let streamErrorMessage = ''
    let gotDone = false

    const syncConversationMeta = (conversationId, conversationTitle, messageDelta = 2) => {
      if (!isCurrentGen() || !conversationId) return
      setActiveConversationId(conversationId)
      if (conversationTitle) setActiveConversationTitle(conversationTitle)
      const nowIso = new Date().toISOString()
      setConversations((prev) => {
        const exists = prev.find((c) => c.id === conversationId)
        const updatedItem = exists
          ? { ...exists, title: conversationTitle || exists.title, lastMessageAt: nowIso, messageCount: (exists.messageCount || 0) + messageDelta }
          : { id: conversationId, title: conversationTitle || content.slice(0, 24), pinned: false, messageCount: messageDelta, lastMessageAt: nowIso }
        const rest = prev.filter((c) => c.id !== conversationId)
        return [updatedItem, ...rest].sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime()))
      })
    }

    try {
      // 历史 messages 仅发送纯文本（后端有 conversationId 时以 DB 历史为权威），不重复回传旧图 base64 或原文件。
      const payload = {
        ...(activeConversationId ? { conversationId: activeConversationId } : {}),
        message: content,
        messages: nextHistory.slice(-10).map((m) => ({
          role: m.role,
          content: m.role === 'assistant' && m.content.length > MAX_HISTORY_ASSISTANT_CHARS
            ? `${m.content.slice(0, MAX_HISTORY_ASSISTANT_CHARS - 1)}…`
            : m.content,
        })),
        ...(imageUrls.length > 0 ? { images: imageUrls } : {}),
        ...(filePayload.length > 0 ? { files: filePayload } : {}),
      }

      await streamAiChat({
        url: '/api/v2/ai/chat/stream',
        fallbackUrl: '/api/v2/ai/chat',
        payload,
        signal: controller.signal,
        onEvent: (eventName, data) => {
          if (!isCurrentGen()) return
          if (eventName === 'meta') {
            if (typeof data?.remainingToday === 'number') onRemainingChange?.(data.remainingToday)
            if (data?.conversationId) {
              syncConversationMeta(data.conversationId, data.conversationTitle || '', 2)
            }
            return
          }
          if (eventName === 'status' || eventName === 'reset_draft' || eventName === 'delta') {
            setMessages((prev) => applyStreamEventToMessages(prev, targetMsgId, eventName, data))
            return
          }
          if (eventName === 'side_channel') {
            setMessages((prev) => applyStreamEventToMessages(prev, targetMsgId, 'side_channel', data))
            if (Array.isArray(data?.suggestedFollowUps)) {
              setSuggestedFollowUps(data.suggestedFollowUps)
            }
            return
          }
          if (eventName === 'done') {
            gotDone = true
            if (typeof data?.remainingToday === 'number') onRemainingChange?.(data.remainingToday)
            setMessages((prev) => applyStreamEventToMessages(prev, targetMsgId, 'done', data))
            return
          }
          if (eventName === 'error') {
            if (gotDone) return
            streamErrorMessage = String(data?.message || 'AI 助手请求失败，请稍后重试')
            setMessages((prev) => applyStreamEventToMessages(prev, targetMsgId, 'error', data))
          }
        },
        onFallbackResult: (data) => {
          if (!isCurrentGen()) return
          gotDone = true
          if (typeof data?.remainingToday === 'number') onRemainingChange?.(data.remainingToday)
          if (data?.conversationId) {
            syncConversationMeta(data.conversationId, data.conversationTitle || '', 2)
          }
          setMessages((prev) => applyFallbackResultToMessages(prev, targetMsgId, data))
          if (Array.isArray(data?.suggestedFollowUps)) {
            setSuggestedFollowUps(data.suggestedFollowUps)
          }
        },
      })

      if (!isCurrentGen()) return
      if (streamErrorMessage && !gotDone) {
        setError(streamErrorMessage)
      } else if (!gotDone) {
        setMessages((prev) => settleStreamingMessages(prev, targetMsgId))
        setError('连接提前中断，请稍后重试')
      }
    } catch (err) {
      if (!isCurrentGen() || gotDone) return
      setMessages((prev) => settleStreamingMessages(prev, targetMsgId))
      if (err?.name === 'AbortError') {
        setError('已停止或请求超时，已生成的内容已保留')
      } else {
        setError(err?.message || 'AI 助手请求失败，请稍后重试')
      }
    } finally {
      window.clearTimeout(timeoutId)
      if (isCurrentGen()) {
        if (abortRef.current === controller) abortRef.current = null
        setLoading(false)
      }
    }
  }

  const handleClose = () => {
    invalidateAndAbortInFlight()
    setHistoryOpen(false)
    onClose?.()
  }

  // 懒创建：新建对话仅置空 activeConversationId，不调 POST 创建空壳记录
  const handleNewConversation = () => {
    invalidateAndAbortInFlight()
    setMessagesLoading(false)
    setActiveConversationId(null)
    setActiveConversationTitle('')
    setMessages([])
    setSuggestedFollowUps([])
    setHasMoreMessages(false)
    setOldestSeq(null)
    setPendingImages([])
    setPendingFiles([])
    setMenuOpen(false)
    setHistoryOpen(false)
    setInput('')
    setError('')
    setLoading(false)
  }

  const handleTogglePin = async (conv) => {
    if (!conv?.id) return
    try {
      const res = await api(`/v2/ai/conversations/${encodeURIComponent(conv.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ pinned: !conv.pinned }),
      })
      if (res?.conversation) {
        setConversations((prev) => prev
          .map((c) => (c.id === conv.id ? res.conversation : c))
          .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime())))
      }
    } catch (err) {
      setError(err?.message || '更新置顶状态失败')
    }
  }

  const handleSaveRename = async (convId) => {
    const clean = renameDraft.trim()
    if (!clean) {
      setRenamingId(null)
      return
    }
    try {
      const res = await api(`/v2/ai/conversations/${encodeURIComponent(convId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: clean }),
      })
      if (res?.conversation) {
        setConversations((prev) => prev.map((c) => (c.id === convId ? res.conversation : c)))
        if (activeConversationId === convId) setActiveConversationTitle(res.conversation.title)
        if (resumeCandidate?.id === convId) setResumeCandidate(res.conversation)
      }
      setRenamingId(null)
    } catch (err) {
      setError(err?.message || '重命名失败')
    }
  }

  const handleDeleteConversation = async (convId) => {
    try {
      await api(`/v2/ai/conversations/${encodeURIComponent(convId)}`, { method: 'DELETE' })
      setConversations((prev) => prev.filter((c) => c.id !== convId))
      if (resumeCandidate?.id === convId) setResumeCandidate(null)
      if (activeConversationId === convId) {
        setSuggestedFollowUps([])
        handleNewConversation()
      }
      setDeletingId(null)
    } catch (err) {
      setError(err?.message || '删除对话失败')
    }
  }

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage()
    }
  }

  const msgProposalIds = new Set(
    messages.flatMap((m) => (Array.isArray(m.actionProposals) ? m.actionProposals.map((p) => p?.id).filter(Boolean) : [])),
  )
  const recoveredPendingProposals = pendingProposals.filter((p) => p?.id && !msgProposalIds.has(p.id))

  if (!rendered) return null

  return (
    <>
      <div
        ref={viewportRef}
        role="dialog"
        aria-modal="true"
        aria-label="柚白"
        data-budu-overlay-root
        data-testid="ai-assistant-dialog"
        data-state={phase}
        data-swipe-back-ignore="true"
        data-pull-to-refresh-ignore="true"
        className="budu-overlay-viewport youbai-backdrop"
      >
        <div
          aria-hidden="true"
          data-testid="ai-assistant-scrim"
          className="youbai-backdrop__scrim"
          onClick={() => {
            if (open) handleClose()
          }}
        />
        <section
          ref={panelRef}
          data-testid="ai-assistant-panel"
          data-state={phase}
          className="budu-overlay-panel youbai-window flex flex-col"
          style={{ transformOrigin }}
        >
          <OverlayHeader className="flex flex-col gap-2 border-b border-slate-200/60 bg-[#FFFEFB]/70 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                data-testid="ai-drawer-orb-wrap"
                data-thinking={loading || transcribing ? 'true' : 'false'}
                className="relative inline-flex h-[38px] w-[38px] shrink-0 items-center justify-center"
              >
                <span
                  aria-hidden="true"
                  data-testid="ai-drawer-orb-halo"
                  className="youbai-drawer-orb-halo"
                />
                <img
                  src={youbaiOrbImg}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  data-testid="ai-drawer-orb"
                  className="youbai-drawer-orb-spin relative z-[1] h-[38px] w-[38px] select-none object-contain border-0 bg-transparent [box-shadow:none] [outline:none] [filter:none]"
                  style={{
                    background: 'transparent',
                    border: 0,
                    boxShadow: 'none',
                    outline: 'none',
                    outlineOffset: 0,
                    filter: 'none',
                  }}
                />
              </span>
              <div className="min-w-0">
                <h2 className="truncate text-sm font-bold text-ink">
                  {activeConversationTitle || '柚白'}
                </h2>
                <p className="truncate text-[11px] text-ink-tertiary">
                  {activeConversationTitle ? '柚白 · ' : 'budu 经营中枢'}
                  {allowed && typeof remainingToday === 'number' && typeof dailyLimit === 'number'
                    ? (activeConversationTitle ? `今日剩余 ${remainingToday}/${dailyLimit}` : ` · 今日剩余 ${remainingToday}/${dailyLimit}`)
                    : (activeConversationTitle ? 'budu 经营中枢' : '')}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {allowed && serviceEnabled && (
                <>
                  <button
                    type="button"
                    data-testid="ai-history-toggle-btn"
                    onClick={() => {
                      const next = !historyOpen
                      setHistoryOpen(next)
                      if (next) void loadConversationsList()
                    }}
                    className={`grid h-9 w-9 place-items-center rounded-lg transition ${
                      historyOpen ? 'bg-budu-50 text-budu-700' : 'text-ink-secondary hover:bg-slate-100 hover:text-ink'
                    }`}
                    aria-label="历史对话"
                    title="历史对话"
                  >
                    <History className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    data-testid="ai-new-conversation-btn"
                    onClick={handleNewConversation}
                    className="grid h-9 w-9 place-items-center rounded-lg text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
                    aria-label="新对话"
                    title="新对话"
                  >
                    <MessageSquarePlus className="h-4 w-4" />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={handleClose}
                className="grid h-9 w-9 place-items-center rounded-lg text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
                aria-label="关闭柚白"
                title="关闭"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {allowed && serviceEnabled && effectivePrivacy && (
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
          {!allowed ? (
            <div data-testid="ai-assistant-unauthorized" className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
              <div className="grid h-14 w-14 place-items-center rounded-full bg-budusky-50 text-2xl" aria-hidden="true">🔒</div>
              <p className="text-[15px] font-bold text-ink">暂未开通柚白使用权限</p>
              <p className="max-w-[260px] text-xs leading-6 text-ink-secondary">
                暂未开通柚白使用权限，如需使用请联系管理员在「账号授权」中开通。
              </p>
            </div>
          ) : !serviceEnabled ? (
            <div data-testid="ai-assistant-disabled" className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
              <div className="grid h-14 w-14 place-items-center rounded-full bg-slate-100 text-2xl" aria-hidden="true">⏳</div>
              <p className="text-[15px] font-bold text-ink">柚白服务暂未启用</p>
              <p className="max-w-[260px] text-xs leading-6 text-ink-secondary">
                当前服务端尚未开启或完成配置，请稍后再试。
              </p>
            </div>
          ) : historyOpen ? (
            <div data-testid="ai-history-panel" className="flex flex-1 flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-ink-secondary">历史对话</p>
                <button
                  type="button"
                  onClick={handleNewConversation}
                  className="inline-flex items-center gap-1 rounded-lg bg-budu-500 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-budu-600"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新对话
                </button>
              </div>
              {conversationsLoading ? (
                <p className="py-10 text-center text-xs text-ink-tertiary">正在加载会话…</p>
              ) : conversations.length === 0 ? (
                <p className="py-10 text-center text-xs text-ink-tertiary">暂无历史对话，发送首条消息后会自动保存。</p>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {conversations.map((conv) => {
                    const isActive = conv.id === activeConversationId
                    const isRenaming = renamingId === conv.id
                    const isDeleting = deletingId === conv.id
                    return (
                      <div
                        key={conv.id}
                        className={`rounded-xl border px-3 py-2 transition ${
                          isActive
                            ? 'border-budu-300 bg-budu-50/70'
                            : 'border-slate-200/80 bg-white hover:border-slate-300'
                        }`}
                      >
                        {isRenaming ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={renameDraft}
                              maxLength={40}
                              autoFocus
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleSaveRename(conv.id)
                                if (e.key === 'Escape') setRenamingId(null)
                              }}
                              className="h-8 min-w-0 flex-1 rounded-lg border border-budu-300 bg-white px-2 text-xs text-ink outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => void handleSaveRename(conv.id)}
                              className="rounded-lg bg-budu-500 px-2 py-1 text-[11px] font-medium text-white"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => setRenamingId(null)}
                              className="rounded-lg px-1.5 py-1 text-[11px] text-ink-secondary"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setHistoryOpen(false)
                                setResumeCandidate(null)
                                void loadConversationMessages(conv.id)
                              }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <p className="flex items-center gap-1 truncate text-[12.5px] font-semibold text-ink">
                                {conv.pinned && <Pin className="h-3 w-3 shrink-0 text-budu-600" />}
                                <span className="truncate">{conv.title || '新对话'}</span>
                              </p>
                              <p className="mt-0.5 text-[10.5px] text-ink-tertiary tabular-nums">
                                {formatConversationTime(conv.lastMessageAt)}
                                {typeof conv.messageCount === 'number' && conv.messageCount > 0 ? ` · ${conv.messageCount} 条` : ''}
                              </p>
                            </button>
                            <div className="flex shrink-0 items-center gap-0.5">
                              {isDeleting ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteConversation(conv.id)}
                                    className="rounded-md bg-rose-600 px-2 py-1 text-[10.5px] font-semibold text-white"
                                  >
                                    删除
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setDeletingId(null)}
                                    className="rounded-md px-1.5 py-1 text-[10.5px] text-ink-secondary"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleTogglePin(conv)}
                                    aria-label={conv.pinned ? '取消置顶' : '置顶'}
                                    title={conv.pinned ? '取消置顶' : '置顶'}
                                    className={`grid h-7 w-7 place-items-center rounded-lg transition hover:bg-slate-100 ${
                                      conv.pinned ? 'text-budu-600' : 'text-ink-tertiary'
                                    }`}
                                  >
                                    <Pin className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setDeletingId(null)
                                      setRenamingId(conv.id)
                                      setRenameDraft(conv.title || '')
                                    }}
                                    aria-label="重命名"
                                    title="重命名"
                                    className="grid h-7 w-7 place-items-center rounded-lg text-ink-tertiary transition hover:bg-slate-100 hover:text-ink"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRenamingId(null)
                                      setDeletingId(conv.id)
                                    }}
                                    aria-label="删除对话"
                                    title="删除对话"
                                    className="grid h-7 w-7 place-items-center rounded-lg text-ink-tertiary transition hover:bg-rose-50 hover:text-rose-600"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ) : (
            <>
              {recoveredPendingProposals.length > 0 && (
                <div
                  data-testid="ai-recovered-proposals"
                  className="flex flex-col gap-2 rounded-2xl border border-amber-200/90 bg-amber-50/90 p-2.5"
                >
                  <p className="px-0.5 text-[11px] font-semibold text-amber-900">
                    待确认录入（{recoveredPendingProposals.filter((p) => p.status === 'PENDING').length}）
                  </p>
                  {recoveredPendingProposals.map((proposal) => (
                    <div key={proposal.id} className="space-y-1">
                      <AiActionProposalCard
                        proposal={proposal}
                        onStatusChange={handleProposalStatusChange}
                        onNavigateApproval={onNavigateApproval}
                      />
                      {proposal.conversationId && proposal.conversationId !== activeConversationId && (
                        <button
                          type="button"
                          onClick={() => {
                            setResumeCandidate(null)
                            void loadConversationMessages(proposal.conversationId)
                          }}
                          className="px-1 text-[10.5px] font-medium text-budu-700 hover:underline"
                        >
                          查看所属对话 →
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {hasMoreMessages && oldestSeq && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={messagesLoading}
                    onClick={() => void loadConversationMessages(activeConversationId, { beforeSeq: oldestSeq, appendOlder: true })}
                    className="rounded-full border border-slate-200 bg-white px-3 py-1 text-[11px] font-medium text-ink-secondary transition hover:bg-slate-50 disabled:opacity-50"
                  >
                    {messagesLoading ? '加载中…' : '加载更早消息'}
                  </button>
                </div>
              )}
              {messagesLoading && messages.length === 0 ? (
                <p className="py-12 text-center text-xs text-ink-tertiary">正在恢复对话…</p>
              ) : messages.length === 0 ? (
            <div className="flex flex-1 flex-col gap-3 py-2">
              {resumeCandidate?.id && (
                <button
                  type="button"
                  data-testid="ai-resume-last-btn"
                  onClick={() => {
                    const targetId = resumeCandidate.id
                    setResumeCandidate(null)
                    void loadConversationMessages(targetId)
                  }}
                  className="rounded-xl border border-budu-200/90 bg-budu-50/70 px-3.5 py-2.5 text-left text-xs font-medium text-budu-800 transition hover:bg-budu-100/70"
                >
                  继续上次对话：《{resumeCandidate.title || '新对话'}》
                </button>
              )}
              {allowed && serviceEnabled && (
                <AiBriefingCard
                  briefing={briefing}
                  loading={briefingLoading}
                  error={briefingError}
                  mode={briefingMode}
                  onModeChange={(nextMode) => {
                    if (nextMode === 't0' || nextMode === 't1') setBriefingMode(nextMode)
                  }}
                  onRefresh={() => void fetchBriefing(briefingMode, { refresh: true })}
                  onDeepDive={(prompt) => void sendMessage(prompt)}
                  privacyMode={false}
                />
              )}
              <div className="text-center">
                <p className="text-sm font-semibold text-ink">想先看哪项经营数据？</p>
                <p className="mt-1 text-xs text-ink-tertiary">
                  查询实时走只读口径；盘点与现金录入均需通过确认卡核对点击后才落库。
                </p>
              </div>
              {quickPrompts.length > 0 && (
                <div className="flex flex-col gap-2">
                  {quickPrompts.map((item) => {
                    const isObj = item && typeof item === 'object'
                    const key = isObj ? (item.id || item.prompt) : String(item)
                    const promptText = isObj ? String(item.prompt || item.label || '') : String(item)
                    const labelText = isObj ? String(item.label || item.prompt || '') : String(item)
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={loading}
                        data-testid="ai-quick-prompt-chip"
                        onClick={() => void sendMessage(promptText)}
                        className="rounded-xl border border-slate-200/80 bg-slate-50/70 px-3.5 py-2.5 text-left text-xs font-medium text-ink transition hover:border-budu-300 hover:bg-budu-50/60 hover:text-budu-700 disabled:opacity-50"
                      >
                        {labelText}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          ) : (
            messages.map((msg, msgIndex) => (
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
                  {msg.role === 'user' && Array.isArray(msg.images) && msg.images.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-1.5">
                      {msg.images.map((url, idx) => (
                        <img
                          key={`${msg.id}-img-${idx}`}
                          src={url}
                          alt={`已发送图片 ${idx + 1}`}
                          style={{ outline: 'none', border: 0, boxShadow: 'none' }}
                          className="h-16 w-16 rounded-lg object-cover"
                        />
                      ))}
                    </div>
                  )}
                  {msg.role === 'user' && (!Array.isArray(msg.images) || msg.images.length === 0) && Number(msg.attachments?.imageCount) > 0 && (
                    <p className="mb-1 inline-flex items-center gap-1 rounded-md bg-white/20 px-2 py-0.5 text-[10.5px] font-medium text-white">
                      <ImageIcon className="h-3 w-3" />
                      已附图片 ×{msg.attachments.imageCount}
                    </p>
                  )}
                  {msg.role === 'user' && Array.isArray(msg.files) && msg.files.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-1.5">
                      {msg.files.map((file) => (
                        <span
                          key={file.id || file.name}
                          className="inline-flex max-w-full items-center gap-1 rounded-lg bg-white/20 px-2 py-1 text-[11px] font-medium text-white"
                        >
                          {file.ext === 'txt' ? <FileText className="h-3.5 w-3.5 shrink-0" /> : <FileSpreadsheet className="h-3.5 w-3.5 shrink-0" />}
                          <span className="truncate">{file.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  {msg.role === 'assistant' && msg.streaming && msg.statusText && (
                    <div
                      data-testid="ai-stream-status"
                      data-stage={msg.statusStage || 'thinking'}
                      className={`${msg.content ? 'mb-1.5 ' : ''}inline-flex items-center gap-1.5 rounded-full bg-budu-50/90 px-2.5 py-0.5 text-[11px] font-medium text-budu-700`}
                    >
                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-budu-500" />
                      <span>{msg.statusText}</span>
                    </div>
                  )}
                  {msg.role === 'assistant'
                    ? (msg.content ? renderAssistantContent(msg.content) : null)
                    : msg.content}
                  {msg.role === 'assistant' && msg.streaming && msg.content && (
                    <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-budu-400 align-middle" aria-hidden="true" />
                  )}
                  {msg.role === 'assistant' && !msg.streaming && msg.status === 'ABORTED' && (
                    <p className="mt-1.5 text-[10.5px] font-medium text-ink-tertiary">（已停止生成）</p>
                  )}
                </div>
                {msg.role === 'assistant' && Array.isArray(msg.chartCards) && msg.chartCards.length > 0 && (
                  <div className="mt-2 flex w-[94%] max-w-full flex-col gap-2">
                    {msg.chartCards.map((card) => (
                      <AiChartCard key={card.id} card={card} privacyMode={false} />
                    ))}
                  </div>
                )}
                {msg.role === 'assistant' && Array.isArray(msg.archiveCards) && msg.archiveCards.length > 0 && (
                  <div className="mt-2 flex w-[92%] max-w-full flex-col gap-2">
                    {msg.archiveCards.map((card) => (
                      <ArchiveCardItem key={card.id} card={card} onPreview={setPreviewCard} />
                    ))}
                  </div>
                )}
                {msg.role === 'assistant' && Array.isArray(msg.generatedFiles) && msg.generatedFiles.length > 0 && (
                  <div className="mt-2 flex w-[92%] max-w-full flex-col gap-2">
                    {msg.generatedFiles.map((file) => (
                      <GeneratedFileCard key={file.id} file={file} onPreview={setPreviewExportFile} />
                    ))}
                  </div>
                )}
                {msg.role === 'assistant' && Array.isArray(msg.actionProposals) && msg.actionProposals.length > 0 && (
                  <div className="mt-2 flex w-[94%] max-w-full flex-col gap-2">
                    {msg.actionProposals.map((proposal) => (
                      <AiActionProposalCard
                        key={proposal.id}
                        proposal={proposal}
                        onStatusChange={handleProposalStatusChange}
                      />
                    ))}
                  </div>
                )}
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
                {msg.role === 'assistant'
                  && !msg.streaming
                  && (msg.status || 'COMPLETE') === 'COMPLETE'
                  && msgIndex === messages.length - 1
                  && Array.isArray(suggestedFollowUps)
                  && suggestedFollowUps.length > 0 && (
                    <div data-testid="ai-followup-chips" className="mt-2 flex w-[94%] flex-wrap gap-1.5">
                      {suggestedFollowUps.map((chip) => (
                        <button
                          key={chip.id || chip.prompt}
                          type="button"
                          disabled={loading}
                          onClick={() => void sendMessage(chip.prompt)}
                          className="rounded-full border border-budu-200/80 bg-budu-50/70 px-2.5 py-1 text-[11px] font-medium text-budu-700 transition hover:border-budu-300 hover:bg-budu-100/70 disabled:opacity-50"
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  )}
              </div>
            ))
          )}
            </>
          )}

          {loading && !messages.some((m) => m.streaming) && (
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

        {allowed && serviceEnabled && (
        <OverlayFooter className="border-t border-slate-200/60 bg-[#FFFEFB]/75 px-3 pt-2.5 pb-3">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(event) => void handleImagePick(event)}
          />
          <input
            ref={docInputRef}
            type="file"
            accept=".xlsx,.xls,.csv,.tsv,.txt,text/csv,text/plain,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            multiple
            className="hidden"
            onChange={(event) => void handleDocPick(event)}
          />

          {(pendingImages.length > 0 || pendingFiles.length > 0 || compressingImages || readingFiles) && (
            <div className="mb-2 flex flex-wrap items-center gap-2 px-1">
              {pendingImages.map((img) => (
                <div key={img.id} className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-slate-100">
                  <img
                    src={img.dataUrl}
                    alt={img.name}
                    style={{ outline: 'none', border: 0, boxShadow: 'none' }}
                    className="h-full w-full object-cover"
                  />
                  <button
                    type="button"
                    onClick={() => removePendingImage(img.id)}
                    aria-label="移除图片"
                    className="absolute right-0.5 top-0.5 grid h-5 w-5 place-items-center rounded-full bg-slate-900/70 text-white transition hover:bg-slate-900"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {pendingFiles.map((file) => (
                <div
                  key={file.id}
                  data-testid="pending-file-chip"
                  className="inline-flex max-w-[220px] items-center gap-1.5 rounded-xl border border-slate-200/90 bg-slate-50 px-2.5 py-1.5 text-[11px] text-ink"
                >
                  {file.ext === 'txt' ? (
                    <FileText className="h-4 w-4 shrink-0 text-slate-500" />
                  ) : (
                    <FileSpreadsheet className="h-4 w-4 shrink-0 text-emerald-600" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium leading-tight">{file.name}</p>
                    {file.sizeBytes > 0 && (
                      <p className="text-[10px] leading-tight text-ink-tertiary">{formatBytes(file.sizeBytes)}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => removePendingFile(file.id)}
                    aria-label={`移除文件 ${file.name}`}
                    className="grid h-5 w-5 shrink-0 place-items-center rounded-full text-ink-tertiary transition hover:bg-slate-200/70 hover:text-ink"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
              {(compressingImages || readingFiles) && (
                <span className="inline-flex items-center gap-1 text-[11px] text-ink-tertiary">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {compressingImages ? '正在压缩图片…' : '正在读取文件…'}
                </span>
              )}
            </div>
          )}

          {(requestingMic || recording || transcribing) && !voiceQuickCountMode && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-2xl border border-budu-200/80 bg-budu-50/70 px-3 py-1.5 text-xs text-budu-800">
              <div className="flex min-w-0 items-center gap-2">
                {requestingMic ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-budu-600" />
                    <span className="truncate font-medium">正在请求麦克风权限…</span>
                  </>
                ) : recording ? (
                  <>
                    <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-rose-500" />
                    <span className="truncate font-medium tabular-nums">
                      正在录音 {formatRecordTimer(recordingSeconds)} / {formatRecordTimer(MAX_RECORD_SECONDS)}
                      {' · '}
                      {vadStatus === 'silence_countdown'
                        ? '静音自动转写中…'
                        : vadStatus === 'speaking'
                          ? '说完自动转写'
                          : '请说话'}
                    </span>
                  </>
                ) : (
                  <>
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-budu-600" />
                    <span className="truncate font-medium">
                      {transcribeReason === 'silence' ? '静音自动转写中…' : '正在转写语音…'}
                    </span>
                  </>
                )}
              </div>
              {recording && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={cancelRecording}
                    className="rounded-lg px-2 py-1 text-[11px] font-medium text-ink-secondary transition hover:bg-white/80"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void stopRecordingAndTranscribe({ autoSendQuickCount: false, reason: 'manual' })}
                    className="rounded-lg bg-[#EA0029] px-2 py-1 text-[11px] font-medium text-white transition hover:opacity-90"
                  >
                    完成转写
                  </button>
                </div>
              )}
            </div>
          )}

          <div
            data-testid="ai-voice-mode-bar"
            className="mb-1.5 flex items-center justify-between gap-2 px-1"
          >
            <button
              type="button"
              data-testid="ai-quick-count-toggle"
              disabled={loading || requestingMic || recording || transcribing}
              onClick={() => {
                setVoiceQuickCountMode((prev) => !prev)
                setHoldHint('')
                setError('')
              }}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${
                voiceQuickCountMode
                  ? 'border-budu-300 bg-budu-50 text-budu-700'
                  : 'border-slate-200/90 bg-white text-ink-secondary hover:bg-slate-50 hover:text-ink'
              }`}
              title="切换按住说话极速盘点模式（松手直发生成确认卡，需人工确认后才会入库）"
            >
              <Mic className="h-3 w-3" />
              <span>{voiceQuickCountMode ? '极速盘点 · 松手发确认卡' : '极速盘点'}</span>
            </button>
            {holdHint && (
              <span className="truncate text-[10.5px] font-medium text-ink-tertiary">{holdHint}</span>
            )}
          </div>

          {voiceQuickCountMode ? (
            <div
              data-testid="ai-input-capsule"
              className="relative flex items-center gap-1.5 rounded-[24px] border border-slate-200/90 bg-white px-2 py-1.5 shadow-[0_2px_10px_rgba(15,23,42,0.06)]"
            >
              <button
                type="button"
                disabled={loading || requestingMic || recording || transcribing}
                onClick={() => {
                  setVoiceQuickCountMode(false)
                  setHoldHint('')
                }}
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-ink-secondary transition hover:bg-slate-100 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                aria-label="切回文字对话"
                title="切回文字对话"
              >
                <Keyboard className="h-5 w-5" />
              </button>

              <button
                type="button"
                data-testid="ai-hold-to-talk-btn"
                disabled={loading || transcribing || compressingImages || readingFiles}
                onContextMenu={(event) => event.preventDefault()}
                onPointerDown={(event) => void handleHoldPointerDown(event)}
                onPointerMove={handleHoldPointerMove}
                onPointerUp={handleHoldPointerUp}
                onPointerCancel={handleHoldPointerCancel}
                style={{
                  touchAction: 'none',
                  userSelect: 'none',
                  WebkitUserSelect: 'none',
                  WebkitTouchCallout: 'none',
                }}
                className={`flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full border text-[13px] font-semibold transition select-none disabled:cursor-not-allowed disabled:opacity-50 ${
                  requestingMic
                    ? 'border-amber-200 bg-amber-50 text-amber-800'
                    : recording && holdCancelIntent
                      ? 'border-rose-300 bg-rose-500 text-white'
                      : recording
                        ? 'border-budu-300 bg-budu-500 text-white shadow-inner'
                        : transcribing
                          ? 'border-budu-200 bg-budu-50 text-budu-700'
                          : 'border-slate-200 bg-slate-50 text-ink active:bg-slate-100'
                }`}
              >
                {requestingMic ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    <span className="truncate">正在请求麦克风权限…</span>
                  </>
                ) : recording && holdCancelIntent ? (
                  <span className="truncate">松开手指，取消发送</span>
                ) : recording ? (
                  <>
                    <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-white" />
                    <span className="truncate tabular-nums">
                      松开发送，上滑取消 · {formatRecordTimer(recordingSeconds)}
                    </span>
                  </>
                ) : transcribing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    <span className="truncate">转写中并生成确认卡…</span>
                  </>
                ) : (
                  <>
                    <Mic className="h-4 w-4 shrink-0" />
                    <span className="truncate">按住说话，松手直发盘点</span>
                  </>
                )}
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={loading || requestingMic || transcribing || compressingImages || readingFiles}
                  onClick={() => void handleMicClick()}
                  className={`grid h-10 w-10 place-items-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    recording
                      ? 'bg-rose-50 text-rose-600 hover:bg-rose-100'
                      : 'text-ink-secondary hover:bg-slate-100 hover:text-ink'
                  }`}
                  aria-label={recording ? '停止录音并回填文字' : '轻点录音回填文字'}
                  title={recording ? '停止录音并回填文字' : '轻点录音回填文字（兼容兜底）'}
                >
                  {recording ? <Square className="h-3.5 w-3.5 fill-current" /> : <AudioLines className="h-5 w-5" />}
                </button>
                {loading && (
                  <button
                    type="button"
                    onClick={abortInFlight}
                    className="grid h-10 w-10 place-items-center rounded-full bg-rose-50 text-rose-600 transition hover:bg-rose-100"
                    aria-label="停止生成"
                    title="停止"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                  </button>
                )}
              </div>
            </div>
          ) : (
          <div
            data-testid="ai-input-capsule"
            className="relative flex items-end gap-1 rounded-[24px] border border-slate-200/90 bg-white px-2 py-1.5 shadow-[0_2px_10px_rgba(15,23,42,0.06)] transition focus-within:border-slate-300 focus-within:shadow-[0_4px_14px_rgba(15,23,42,0.09)]"
          >
            <div ref={menuWrapRef} className="relative shrink-0">
              <button
                type="button"
                disabled={loading || requestingMic || recording || transcribing || compressingImages || readingFiles}
                onClick={() => setMenuOpen((prev) => !prev)}
                className={`grid h-10 w-10 place-items-center rounded-full text-ink-secondary transition hover:bg-slate-100 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40 ${
                  menuOpen ? 'bg-slate-100 text-ink' : ''
                }`}
                aria-label="添加附件"
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                title="添加图片或表格文件"
              >
                <Plus className={`h-5 w-5 transition-transform duration-150 ${menuOpen ? 'rotate-45' : ''}`} />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  aria-label="添加附件菜单"
                  className="absolute bottom-full left-0 z-20 mb-2 w-52 rounded-2xl border border-slate-200/90 bg-white p-1.5 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={totalPendingAttachments >= MAX_ATTACHMENTS}
                    onClick={() => {
                      setMenuOpen(false)
                      fileInputRef.current?.click?.()
                    }}
                    className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-[13px] font-medium text-ink transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-sky-50 text-sky-600">
                      <ImagePlus className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate">拍照 / 上传图片</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={totalPendingAttachments >= MAX_ATTACHMENTS}
                    onClick={() => {
                      setMenuOpen(false)
                      docInputRef.current?.click?.()
                    }}
                    className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-[13px] font-medium text-ink transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-emerald-50 text-emerald-600">
                      <FileSpreadsheet className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1 truncate">上传表格 / 文件</span>
                  </button>
                </div>
              )}
            </div>

            <textarea
              ref={textareaRef}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              maxLength={MAX_INPUT_CHARS}
              rows={1}
              placeholder="问问柚白…"
              className="block max-h-[112px] min-h-[40px] min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent px-1.5 py-[9px] text-[14px] leading-[22px] text-ink outline-none placeholder:text-ink-tertiary"
            />

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={loading || requestingMic || transcribing || compressingImages || readingFiles}
                onClick={() => void handleMicClick()}
                className={`grid h-10 w-10 place-items-center rounded-full transition disabled:cursor-not-allowed disabled:opacity-40 ${
                  recording
                    ? 'bg-rose-50 text-rose-600 hover:bg-rose-100'
                    : 'text-ink-secondary hover:bg-slate-100 hover:text-ink'
                }`}
                aria-label={recording ? '停止录音并转写' : '语音输入'}
                title={recording ? '停止录音并转写' : '语音输入（最长 60 秒）'}
              >
                {recording ? <Square className="h-3.5 w-3.5 fill-current" /> : <AudioLines className="h-5 w-5" />}
              </button>
              {loading ? (
                <button
                  type="button"
                  onClick={abortInFlight}
                  className="grid h-10 w-10 place-items-center rounded-full bg-rose-50 text-rose-600 transition hover:bg-rose-100"
                  aria-label="停止生成"
                  title="停止"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={(!input.trim() && totalPendingAttachments === 0) || requestingMic || recording || transcribing || compressingImages || readingFiles}
                  onClick={() => void sendMessage()}
                  className={`grid h-10 w-10 place-items-center rounded-full transition disabled:cursor-not-allowed ${
                    (input.trim() || totalPendingAttachments > 0) && !requestingMic && !recording && !transcribing && !compressingImages && !readingFiles
                      ? 'bg-[#EA0029] text-white shadow-sm hover:opacity-90'
                      : 'bg-slate-100 text-ink-tertiary opacity-70'
                  }`}
                  aria-label="发送提问"
                  title="发送"
                >
                  <Send className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
          )}
        </OverlayFooter>
        )}
        </section>
      </div>
      {previewCard && <ArchivePreviewModal card={previewCard} onClose={() => setPreviewCard(null)} />}
      {previewExportFile && <GeneratedFilePreviewModal file={previewExportFile} onClose={() => setPreviewExportFile(null)} />}
    </>
  )
}
