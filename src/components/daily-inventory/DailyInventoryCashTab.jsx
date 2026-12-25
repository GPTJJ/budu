import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Banknote,
  Building2,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  Copy,
  History,
  Info,
  Lock,
  Minus,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Send,
  Sun,
  UserRound,
} from 'lucide-react'
import { api } from '../../utils/api'
import { t } from '../../utils/text'
import BuduSuccessFeedback from '../feedback/BuduSuccessFeedback'
import { OverlayPanel, OverlayViewport } from '../overlay/OverlayPrimitives'

const CASH_DENOMINATIONS = [100, 50, 20, 10, 5, 1]

const DENOM_BADGE_CLS = {
  100: 'bg-rose-50 text-rose-700 ring-1 ring-rose-200/80',
  50: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80',
  20: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200/80',
  10: 'bg-sky-50 text-sky-700 ring-1 ring-sky-200/80',
  5: 'bg-violet-50 text-violet-700 ring-1 ring-violet-200/80',
  1: 'bg-slate-100 text-slate-700 ring-1 ring-slate-200/80',
}

const QUICK_DIFF_REASONS = [
  '当日现金收款',
  '现金采购/支出',
  '现金存入/交回总部',
  '找零/长短款',
]

const EMPTY_BREAKDOWN = { '100': 0, '50': 0, '20': 0, '10': 0, '5': 0, '1': 0 }

function shanghaiTodayStr() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
  } catch {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
}

function toBreakdownState(raw) {
  const out = { ...EMPTY_BREAKDOWN }
  if (!raw || typeof raw !== 'object') return out
  for (const d of CASH_DENOMINATIONS) {
    const k = String(d)
    const n = Number(raw[k] ?? 0)
    out[k] = Number.isInteger(n) && n >= 0 ? n : 0
  }
  return out
}

function calcBreakdownStats(bd) {
  let cents = 0
  let totalCount = 0
  for (const d of CASH_DENOMINATIONS) {
    const raw = bd?.[String(d)]
    const n = raw === '' || raw === null || raw === undefined ? 0 : Math.max(0, Math.min(9999, Math.trunc(Number(raw) || 0)))
    totalCount += n
    cents += d * n * 100
  }
  return { cents, totalCount }
}

function toPayloadBreakdown(bd) {
  const out = {}
  for (const d of CASH_DENOMINATIONS) {
    const k = String(d)
    const raw = bd?.[k]
    out[k] = raw === '' || raw === null || raw === undefined ? 0 : Math.max(0, Math.min(9999, Math.trunc(Number(raw) || 0)))
  }
  return out
}

function formatYuan(cents, { signed = false } = {}) {
  if (cents === null || cents === undefined) return '—'
  const absYuan = Math.abs(cents) / 100
  const numStr = Number.isInteger(absYuan) ? absYuan.toLocaleString('zh-CN') : absYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (signed) {
    if (cents > 0) return `+¥${numStr}`
    if (cents < 0) return `-¥${numStr}`
    return '¥0'
  }
  return `${cents < 0 ? '-' : ''}¥${numStr}`
}

function formatTimeShort(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return iso
  }
}

function DenominationCounter({
  prefix,
  breakdown,
  disabled,
  onStep,
  onChangeCount,
}) {
  const { cents, totalCount } = useMemo(() => calcBreakdownStats(breakdown), [breakdown])

  return (
    <div className="space-y-2">
      <div className="divide-y divide-slate-100 rounded-2xl border border-slate-100 bg-slate-50/40">
        {CASH_DENOMINATIONS.map((denom) => {
          const key = String(denom)
          const rawVal = breakdown[key]
          const numericVal = rawVal === '' || rawVal === null || rawVal === undefined ? 0 : Number(rawVal) || 0
          const subtotalYuan = denom * numericVal

          return (
            <div
              key={key}
              data-testid={`${prefix}-denom-row-${key}`}
              className="flex items-center justify-between gap-2 px-2.5 py-2 sm:px-3"
            >
              <span
                className={`inline-flex h-9 w-14 shrink-0 items-center justify-center rounded-xl text-xs font-extrabold tabular-nums sm:w-16 sm:text-sm ${DENOM_BADGE_CLS[denom]}`}
              >
                ¥{denom}
              </span>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={disabled || numericVal <= 0}
                  aria-label={`${prefix === 'opening' ? '早班' : '晚班'}¥${denom}减一张`}
                  data-testid={`${prefix}-denom-minus-${key}`}
                  onClick={() => onStep(key, -1)}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 transition active:scale-95 active:bg-slate-100 disabled:opacity-35"
                >
                  <Minus className="h-4 w-4" />
                </button>
                <input
                  type="number"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  min={0}
                  max={9999}
                  disabled={disabled}
                  aria-label={`${prefix === 'opening' ? '早班' : '晚班'}¥${denom}张数`}
                  data-testid={`${prefix}-denom-input-${key}`}
                  value={rawVal === null || rawVal === undefined ? '' : rawVal}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => onChangeCount(key, e.target.value)}
                  className="h-11 w-14 rounded-xl border border-slate-200 bg-white text-center text-sm font-bold tabular-nums text-slate-800 outline-none [appearance:textfield] focus:border-budu-400 disabled:bg-slate-100 disabled:text-slate-500 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none sm:w-16"
                />
                <button
                  type="button"
                  disabled={disabled || numericVal >= 9999}
                  aria-label={`${prefix === 'opening' ? '早班' : '晚班'}¥${denom}加一张`}
                  data-testid={`${prefix}-denom-plus-${key}`}
                  onClick={() => onStep(key, 1)}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 transition active:scale-95 active:bg-slate-100 disabled:opacity-35"
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>

              <div className="min-w-0 flex-1 text-right">
                <span
                  data-testid={`${prefix}-denom-sub-${key}`}
                  className={`block truncate text-xs font-bold tabular-nums sm:text-sm ${
                    subtotalYuan > 0 ? 'text-slate-800' : 'text-slate-400'
                  }`}
                >
                  ¥{subtotalYuan.toLocaleString('zh-CN')}
                </span>
              </div>
            </div>
          )
        })}
      </div>

      {/* 底部点钞自动汇总 */}
      <div
        data-testid={`${prefix}-total-bar`}
        className="flex items-center justify-between gap-2 rounded-2xl bg-slate-900 px-3.5 py-2.5 text-white"
      >
        <span className="text-xs font-medium text-slate-300">点钞自动汇总</span>
        <div className="flex items-baseline gap-1.5 tabular-nums">
          <span data-testid={`${prefix}-total-amount`} className="text-lg font-extrabold tracking-tight">
            {formatYuan(cents)}
          </span>
          <span className="text-[11px] text-slate-300">（共 {totalCount} 张）</span>
        </div>
      </div>
    </div>
  )
}

export default function DailyInventoryCashTab({
  storeKey: controlledStoreKey,
  onStoreChange,
  initialStoreKey = '',
  initialDate = '',
  registerNavigationGuard,
}) {
  const [localStoreKey, setLocalStoreKey] = useState(initialStoreKey)
  const storeKey = controlledStoreKey !== undefined && onStoreChange ? controlledStoreKey : localStoreKey
  const setStoreKey = useCallback(
    (next) => {
      if (onStoreChange) onStoreChange(next)
      else setLocalStoreKey(next)
    },
    [onStoreChange],
  )
  const [date, setDate] = useState(initialDate || shanghaiTodayStr())
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('') // '' | 'opening' | 'closing' | 'revise'

  const [openingBd, setOpeningBd] = useState({ ...EMPTY_BREAKDOWN })
  const [closingBd, setClosingBd] = useState({ ...EMPTY_BREAKDOWN })
  const [diffReason, setDiffReason] = useState('')
  const [openingDirty, setOpeningDirty] = useState(false)
  const [closingDirty, setClosingDirty] = useState(false)
  const [copiedFromOpening, setCopiedFromOpening] = useState(false)
  const [copyModalOpen, setCopyModalOpen] = useState(false)
  const [leaveModal, setLeaveModal] = useState(null)

  const [reviseMode, setReviseMode] = useState(false)
  const [reviseOpeningEnabled, setReviseOpeningEnabled] = useState(false)
  const [reviseClosingEnabled, setReviseClosingEnabled] = useState(false)
  const [reviseReason, setReviseReason] = useState('')
  const [auditsOpen, setAuditsOpen] = useState(false)
  const [feedback, setFeedback] = useState(null)

  const dirtyRef = useRef(false)
  dirtyRef.current = Boolean(openingDirty || closingDirty)

  useEffect(() => {
    if (initialStoreKey && !onStoreChange) setLocalStoreKey(initialStoreKey)
  }, [initialStoreKey, onStoreChange])
  useEffect(() => {
    if (initialDate) setDate(initialDate)
  }, [initialDate])

  useEffect(() => {
    if (!registerNavigationGuard) return undefined
    registerNavigationGuard((action) => {
      if (!dirtyRef.current) return action()
      setLeaveModal({ nextAction: action })
      return undefined
    })
    return () => registerNavigationGuard(null)
  }, [registerNavigationGuard])

  const loadCash = useCallback(async (targetStore, targetDate) => {
    setLoading(true)
    setError('')
    setReviseMode(false)
    setReviseReason('')
    setCopiedFromOpening(false)
    try {
      const qs = new URLSearchParams()
      if (targetStore) qs.set('storeKey', targetStore)
      if (targetDate) qs.set('date', targetDate)
      const res = await api(`/v2/daily-inventory/cash?${qs.toString()}`)
      setData(res)
      if (res.storeKey && res.storeKey !== targetStore) setStoreKey(res.storeKey)
      const cc = res.cashCount
      setOpeningBd(toBreakdownState(cc?.openingBreakdown))
      setClosingBd(toBreakdownState(cc?.closingBreakdown))
      setDiffReason(cc?.diffReason || '')
      setOpeningDirty(false)
      setClosingDirty(false)
      setReviseOpeningEnabled(cc?.openingCents !== null && cc?.openingCents !== undefined)
      setReviseClosingEnabled(cc?.closingCents !== null && cc?.closingCents !== undefined)
    } catch (e) {
      setError(e.message || '加载现金盘点失败')
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [setStoreKey])

  useEffect(() => {
    loadCash(storeKey, date)
  }, [storeKey, date, loadCash])

  const requestChange = (fn) => {
    if (!dirtyRef.current) return fn()
    setLeaveModal({ nextAction: fn })
  }

  const cashCount = data?.cashCount || null
  const perms = data?.permissions || {}
  const prevClosing = data?.previousClosing || null
  const hasSavedOpening = cashCount?.openingCents !== null && cashCount?.openingCents !== undefined
  const hasSavedClosing = cashCount?.closingCents !== null && cashCount?.closingCents !== undefined

  const openingEditable = Boolean(perms.canEditOpening || (perms.canRevise && reviseMode))
  const closingEditable = Boolean(perms.canEditClosing || (perms.canRevise && reviseMode))

  const openingStats = useMemo(() => calcBreakdownStats(openingBd), [openingBd])
  const closingStats = useMemo(() => calcBreakdownStats(closingBd), [closingBd])

  const effectiveOpeningCents = useMemo(() => {
    if (reviseMode) return reviseOpeningEnabled ? openingStats.cents : null
    if (hasSavedOpening || openingDirty) return openingStats.cents
    return null
  }, [reviseMode, reviseOpeningEnabled, hasSavedOpening, openingDirty, openingStats.cents])

  const effectiveClosingCents = useMemo(() => {
    if (reviseMode) return reviseClosingEnabled ? closingStats.cents : null
    if (hasSavedClosing || closingDirty) return closingStats.cents
    return null
  }, [reviseMode, reviseClosingEnabled, hasSavedClosing, closingDirty, closingStats.cents])

  const liveDiffCents = useMemo(() => {
    if (effectiveOpeningCents === null || effectiveClosingCents === null) return null
    return effectiveClosingCents - effectiveOpeningCents
  }, [effectiveOpeningCents, effectiveClosingCents])

  const prevClosingMismatch = useMemo(() => {
    if (!prevClosing || prevClosing.closingCents === null || prevClosing.closingCents === undefined) return false
    if (effectiveOpeningCents === null) return false
    return effectiveOpeningCents !== prevClosing.closingCents
  }, [prevClosing, effectiveOpeningCents])

  const handleStep = (shift, denomKey, delta) => {
    if (shift === 'opening' && !openingEditable) return
    if (shift === 'closing' && !closingEditable) return
    const setter = shift === 'opening' ? setOpeningBd : setClosingBd
    setter((prev) => {
      const cur = prev[denomKey] === '' || prev[denomKey] === null || prev[denomKey] === undefined ? 0 : Number(prev[denomKey]) || 0
      const next = Math.max(0, Math.min(9999, cur + delta))
      return { ...prev, [denomKey]: next }
    })
    if (shift === 'opening') {
      setOpeningDirty(true)
      if (reviseMode) setReviseOpeningEnabled(true)
    } else {
      setClosingDirty(true)
      if (reviseMode) setReviseClosingEnabled(true)
    }
  }

  const handleInputChange = (shift, denomKey, rawValue) => {
    if (shift === 'opening' && !openingEditable) return
    if (shift === 'closing' && !closingEditable) return
    const setter = shift === 'opening' ? setOpeningBd : setClosingBd
    const trimmed = String(rawValue ?? '').trim()
    if (trimmed === '') {
      setter((prev) => ({ ...prev, [denomKey]: '' }))
    } else if (/^\d+$/.test(trimmed)) {
      const n = Math.min(9999, Math.max(0, Number(trimmed)))
      setter((prev) => ({ ...prev, [denomKey]: n }))
    } else {
      return
    }
    if (shift === 'opening') {
      setOpeningDirty(true)
      if (reviseMode) setReviseOpeningEnabled(true)
    } else {
      setClosingDirty(true)
      if (reviseMode) setReviseClosingEnabled(true)
    }
  }

  const applyQuickReason = (tag) => {
    if (!openingEditable && !closingEditable) return
    setDiffReason((prev) => {
      const cur = String(prev || '').trim()
      if (!cur) return tag
      if (cur.includes(tag)) return cur
      return `${cur}；${tag}`.slice(0, 300)
    })
    setClosingDirty(true)
  }

  const handleConfirmCopyOpening = () => {
    if (!cashCount?.openingBreakdown) {
      setCopyModalOpen(false)
      return
    }
    setClosingBd(toBreakdownState(cashCount.openingBreakdown))
    setClosingDirty(true)
    setCopiedFromOpening(true)
    if (reviseMode) setReviseClosingEnabled(true)
    setCopyModalOpen(false)
  }

  const handleSubmitOpening = async () => {
    if (!data || busy || !perms.canEditOpening) return
    const nextDiff = hasSavedClosing ? cashCount.closingCents - openingStats.cents : null
    if (nextDiff !== null && nextDiff !== 0 && diffReason.trim().length < 2) {
      setError('修改早班后与晚班存在差额，请先填写不少于 2 个字的差额原因')
      return
    }
    setBusy('opening')
    setError('')
    try {
      const res = await api('/v2/daily-inventory/cash/opening', {
        method: 'POST',
        body: JSON.stringify({
          storeKey: data.storeKey,
          date: data.date,
          breakdown: toPayloadBreakdown(openingBd),
          ...(hasSavedClosing ? { diffReason: diffReason.trim() } : {}),
        }),
      })
      setOpeningDirty(false)
      setFeedback({
        title: res.action === 'opening_edit' ? t('早班现金修改已保存') : t('早班开档点钞已提交'),
        description: `${data.storeName} · ${data.date} · ${formatYuan(res.cashCount?.openingCents)}`,
      })
      await loadCash(data.storeKey, data.date)
    } catch (e) {
      setError(e.message || '提交早班开档点钞失败')
    } finally {
      setBusy('')
    }
  }

  const handleSubmitClosing = async () => {
    if (!data || busy || !perms.canEditClosing) return
    const nextDiff = hasSavedOpening ? closingStats.cents - cashCount.openingCents : null
    if (nextDiff !== null && nextDiff !== 0 && diffReason.trim().length < 2) {
      setError('晚班与早班存在差额，请填写不少于 2 个字的差额原因')
      return
    }
    setBusy('closing')
    setError('')
    try {
      const res = await api('/v2/daily-inventory/cash/closing', {
        method: 'POST',
        body: JSON.stringify({
          storeKey: data.storeKey,
          date: data.date,
          breakdown: toPayloadBreakdown(closingBd),
          diffReason: diffReason.trim(),
        }),
      })
      setClosingDirty(false)
      setCopiedFromOpening(false)
      setFeedback({
        title: res.action === 'closing_edit' ? t('晚班现金修改已保存') : t('晚班闭店点钞已提交'),
        description: `${data.storeName} · ${data.date} · ${formatYuan(res.cashCount?.closingCents)}`,
      })
      await loadCash(data.storeKey, data.date)
    } catch (e) {
      setError(e.message || '提交晚班闭店点钞失败')
    } finally {
      setBusy('')
    }
  }

  const handleSubmitRevise = async () => {
    if (!data || busy || !perms.canRevise) return
    if (reviseReason.trim().length < 2) {
      setError('受控修正必须填写不少于 2 个字的修正原因')
      return
    }
    if (!reviseOpeningEnabled && !reviseClosingEnabled) {
      setError('请至少勾选或修改早班或晚班点钞数据')
      return
    }
    if (liveDiffCents !== null && liveDiffCents !== 0 && diffReason.trim().length < 2) {
      setError('早晚班存在差额，请填写不少于 2 个字的差额原因')
      return
    }
    setBusy('revise')
    setError('')
    try {
      const payload = {
        storeKey: data.storeKey,
        date: data.date,
        reviseReason: reviseReason.trim(),
        diffReason: diffReason.trim(),
      }
      if (reviseOpeningEnabled) payload.openingBreakdown = toPayloadBreakdown(openingBd)
      if (reviseClosingEnabled) payload.closingBreakdown = toPayloadBreakdown(closingBd)
      await api('/v2/daily-inventory/cash/revise', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      setOpeningDirty(false)
      setClosingDirty(false)
      setReviseMode(false)
      setReviseReason('')
      setFeedback({
        title: t('管理员现金修正已保存'),
        description: `${data.storeName} · ${data.date}`,
      })
      await loadCash(data.storeKey, data.date)
    } catch (e) {
      setError(e.message || '受控修正失败')
    } finally {
      setBusy('')
    }
  }

  const diffColorCls = liveDiffCents === null
    ? 'text-slate-400'
    : liveDiffCents > 0
      ? 'text-emerald-600'
      : liveDiffCents < 0
        ? 'text-rose-600'
        : 'text-slate-600'

  const auditActionLabel = (action) => ({
    opening_submit: '早班首次提交',
    opening_edit: '早班当日修改',
    closing_submit: '晚班首次提交',
    closing_edit: '晚班当日修改',
    admin_revise: '管理员受控修正',
  }[action] || action)

  const stores = data?.stores || []

  return (
    <div className={`mx-auto w-full max-w-3xl space-y-3.5 ${reviseMode ? 'pb-48 lg:pb-24' : 'pb-28 lg:pb-8'}`}>
      {/* 顶部门店与日期选择 */}
      <div className="rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <Building2 className="h-4 w-4 shrink-0 text-budu-500" />
            {stores.length > 1 ? (
              <select
                aria-label="选择门店"
                data-testid="cash-store-select"
                value={storeKey}
                onChange={(e) => {
                  const next = e.target.value
                  requestChange(() => setStoreKey(next))
                }}
                className="h-11 min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 text-sm font-bold text-slate-800 outline-none focus:border-budu-400 focus:bg-white"
              >
                {stores.map((s) => (
                  <option key={s.key} value={s.key}>{s.name}</option>
                ))}
              </select>
            ) : (
              <span className="truncate text-sm font-bold text-slate-800">
                {data?.storeName || stores[0]?.name || '当前门店'}
              </span>
            )}
          </div>

          <label className="flex shrink-0 items-center gap-1.5">
            <CalendarDays className="h-4 w-4 shrink-0 text-slate-400" />
            <input
              type="date"
              aria-label="选择现金盘点日期"
              data-testid="cash-date-input"
              max={shanghaiTodayStr()}
              value={date}
              onChange={(e) => {
                const next = e.target.value
                if (!next) return
                requestChange(() => setDate(next))
              }}
              className="h-11 rounded-xl border border-slate-200 bg-slate-50 px-2.5 text-sm font-semibold text-slate-800 outline-none focus:border-budu-400 focus:bg-white"
            />
          </label>

          <button
            type="button"
            aria-label="刷新现金盘点"
            onClick={() => requestChange(() => loadCash(storeKey, date))}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 active:bg-slate-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* 隔日/未来锁定状态栏 */}
        {data && (perms.isLockedByDate || perms.isFutureDate) && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-800">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <Lock className="h-4 w-4 shrink-0 text-amber-600" />
              <span className="font-medium">{perms.lockReason}</span>
            </div>
            {perms.canRevise && !reviseMode && (
              <button
                type="button"
                data-testid="cash-enable-revise-btn"
                onClick={() => {
                  setReviseMode(true)
                  setReviseOpeningEnabled(hasSavedOpening || !hasSavedClosing)
                  setReviseClosingEnabled(hasSavedClosing)
                }}
                className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl bg-violet-600 px-3 text-xs font-bold text-white shadow-sm active:opacity-90"
              >
                <Pencil className="h-3.5 w-3.5" />
                管理员受控修正
              </button>
            )}
          </div>
        )}
      </div>

      {error && (
        <div
          data-testid="cash-error-banner"
          className="flex items-start gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      )}

      {loading && !data ? (
        <div className="rounded-2xl border border-slate-100 bg-white px-4 py-12 text-center text-sm text-slate-400">
          正在加载现金盘点数据…
        </div>
      ) : data ? (
        <>
          {/* 顶部三联汇总卡 */}
          <div
            data-testid="cash-summary-card"
            className="rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm"
          >
            <div className="grid grid-cols-3 gap-2">
              <div className="rounded-xl bg-amber-50/60 px-2.5 py-2.5 text-center">
                <p className="text-[11px] font-semibold text-amber-700">早班开档</p>
                <p
                  data-testid="cash-summary-opening"
                  className="mt-1 truncate text-base font-extrabold tabular-nums text-slate-800 sm:text-lg"
                >
                  {effectiveOpeningCents !== null ? formatYuan(effectiveOpeningCents) : '待盘'}
                </p>
                <p className="mt-0.5 truncate text-[10px] text-slate-400">
                  {hasSavedOpening ? (openingDirty ? '修改未存' : '已提交') : (openingDirty ? '点钞中' : '未提交')}
                </p>
              </div>

              <div className="rounded-xl bg-indigo-50/60 px-2.5 py-2.5 text-center">
                <p className="text-[11px] font-semibold text-indigo-700">晚班闭店</p>
                <p
                  data-testid="cash-summary-closing"
                  className="mt-1 truncate text-base font-extrabold tabular-nums text-slate-800 sm:text-lg"
                >
                  {effectiveClosingCents !== null ? formatYuan(effectiveClosingCents) : '待盘'}
                </p>
                <p className="mt-0.5 truncate text-[10px] text-slate-400">
                  {hasSavedClosing ? (closingDirty ? '修改未存' : '已提交') : (closingDirty ? '点钞中' : '未提交')}
                </p>
              </div>

              <div className="rounded-xl bg-slate-50 px-2.5 py-2.5 text-center">
                <p className="text-[11px] font-semibold text-slate-500">差额（晚-早）</p>
                <p
                  data-testid="cash-summary-diff"
                  className={`mt-1 truncate text-base font-extrabold tabular-nums sm:text-lg ${diffColorCls}`}
                >
                  {liveDiffCents !== null ? formatYuan(liveDiffCents, { signed: true }) : '—'}
                </p>
                <p className="mt-0.5 truncate text-[10px] text-slate-400">
                  {liveDiffCents === null ? '需早晚双班' : liveDiffCents === 0 ? '账实平齐' : '需填原因'}
                </p>
              </div>
            </div>

            {/* 上次闭店结余参考（温和提示，不阻断提交） */}
            {prevClosing && (
              <div
                data-testid="cash-prev-closing-hint"
                className={`mt-2.5 flex items-start gap-2 rounded-xl px-3 py-2 text-xs ${
                  prevClosingMismatch
                    ? 'border border-amber-200 bg-amber-50/70 text-amber-800'
                    : 'bg-slate-50 text-slate-500'
                }`}
              >
                <Info className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${prevClosingMismatch ? 'text-amber-600' : 'text-slate-400'}`} />
                <div className="min-w-0 flex-1 leading-5">
                  <span>
                    上次闭店（{prevClosing.date}）结余 <strong className="tabular-nums">{formatYuan(prevClosing.closingCents)}</strong>
                  </span>
                  {prevClosingMismatch ? (
                    <span className="font-semibold">
                      ，与今日早班（{formatYuan(effectiveOpeningCents)}）相差 {formatYuan(effectiveOpeningCents - prevClosing.closingCents, { signed: true })}，请确认交接无误（不阻断提交）
                    </span>
                  ) : effectiveOpeningCents !== null ? (
                    <span> · 与今日早班金额一致</span>
                  ) : null}
                </div>
              </div>
            )}
          </div>

          {/* 卡片 1：早班开档点钞 */}
          <section
            data-testid="cash-opening-card"
            className="space-y-3 rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
                  <Sun className="h-4 w-4" />
                </span>
                <div>
                  <h3 className="text-sm font-bold text-slate-800">早班开档点钞</h3>
                  <p className="text-[11px] text-slate-400">开店清点钱箱各面额张数 · 无时间门禁限制</p>
                </div>
              </div>

              {reviseMode ? (
                <label className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-violet-50 px-2.5 text-xs font-semibold text-violet-700">
                  <input
                    type="checkbox"
                    checked={reviseOpeningEnabled}
                    onChange={(e) => setReviseOpeningEnabled(e.target.checked)}
                    className="h-4 w-4 accent-violet-600"
                  />
                  包含早班修正
                </label>
              ) : hasSavedOpening ? (
                <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-700">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  已提交
                </span>
              ) : (
                <span className="rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-500">
                  待盘点
                </span>
              )}
            </div>

            {hasSavedOpening && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
                <span className="inline-flex items-center gap-1 font-medium text-slate-700">
                  <UserRound className="h-3.5 w-3.5 text-slate-400" />
                  盘点人：{cashCount.openingUserName || '未知'}
                </span>
                {cashCount.openingSubmittedAt && (
                  <span className="tabular-nums">提交时间：{formatTimeShort(cashCount.openingSubmittedAt)}</span>
                )}
              </div>
            )}

            {!reviseMode && perms.openingLockReason && !perms.isLockedByDate && !perms.isFutureDate && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500">
                {perms.openingLockReason}
              </div>
            )}

            <DenominationCounter
              prefix="opening"
              breakdown={openingBd}
              disabled={!openingEditable || (reviseMode && !reviseOpeningEnabled)}
              onStep={(k, d) => handleStep('opening', k, d)}
              onChangeCount={(k, v) => handleInputChange('opening', k, v)}
            />

            {/* 若晚班已盘且修改早班导致存在差额，就地提供差额原因输入避免无法提交 */}
            {!reviseMode && perms.canEditOpening && hasSavedClosing && (cashCount.closingCents - openingStats.cents) !== 0 && (
              <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/50 p-3">
                <p className="text-xs font-semibold text-amber-800">
                  修改早班后当日差额为 {formatYuan(cashCount.closingCents - openingStats.cents, { signed: true })}，请确认差额原因（至少 2 字）：
                </p>
                <input
                  type="text"
                  value={diffReason}
                  onChange={(e) => setDiffReason(e.target.value)}
                  maxLength={300}
                  placeholder="请填写差额原因说明"
                  className="h-11 w-full rounded-xl border border-amber-200 bg-white px-3 text-sm text-slate-800 outline-none focus:border-budu-400"
                />
              </div>
            )}

            {!reviseMode && perms.canEditOpening && (
              <button
                type="button"
                disabled={Boolean(busy)}
                data-testid="cash-opening-submit"
                onClick={handleSubmitOpening}
                className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 text-sm font-bold text-white shadow-sm transition active:scale-[0.99] active:opacity-90 disabled:opacity-50"
              >
                <Send className="h-4 w-4 shrink-0" />
                {busy === 'opening'
                  ? '提交中…'
                  : hasSavedOpening
                    ? '保存早班开档修改'
                    : '提交早班开档点钞'}
              </button>
            )}
          </section>

          {/* 卡片 2：晚班闭店点钞 */}
          <section
            data-testid="cash-closing-card"
            className="space-y-3 rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
                  <Moon className="h-4 w-4" />
                </span>
                <div>
                  <h3 className="text-sm font-bold text-slate-800">晚班闭店点钞</h3>
                  <p className="text-[11px] text-slate-400">闭店清点钱箱 · 自动核算晚班减早班差额</p>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                {reviseMode ? (
                  <label className="inline-flex min-h-9 items-center gap-1.5 rounded-xl bg-violet-50 px-2.5 text-xs font-semibold text-violet-700">
                    <input
                      type="checkbox"
                      checked={reviseClosingEnabled}
                      onChange={(e) => setReviseClosingEnabled(e.target.checked)}
                      className="h-4 w-4 accent-violet-600"
                    />
                    包含晚班修正
                  </label>
                ) : hasSavedClosing ? (
                  <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-700">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    已提交
                  </span>
                ) : (
                  <span className="rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-500">
                    待盘点
                  </span>
                )}
              </div>
            </div>

            {hasSavedClosing && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
                <span className="inline-flex items-center gap-1 font-medium text-slate-700">
                  <UserRound className="h-3.5 w-3.5 text-slate-400" />
                  盘点人：{cashCount.closingUserName || '未知'}
                </span>
                {cashCount.closingSubmittedAt && (
                  <span className="tabular-nums">提交时间：{formatTimeShort(cashCount.closingSubmittedAt)}</span>
                )}
              </div>
            )}

            {/* 沿用早班张数入口（带强防呆弹窗，严禁静默覆盖） */}
            {hasSavedOpening && closingEditable && (!reviseMode || reviseClosingEnabled) && (
              <button
                type="button"
                data-testid="cash-copy-opening-btn"
                onClick={() => setCopyModalOpen(true)}
                className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 text-xs font-bold text-indigo-700 transition active:bg-indigo-100"
              >
                <Copy className="h-4 w-4 shrink-0" />
                沿用早班张数（需先实际清点再微调）
              </button>
            )}

            {copiedFromOpening && (
              <div
                data-testid="cash-copied-banner"
                className="flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                已带入早班张数，请核对实盘后再提交
              </div>
            )}

            {!reviseMode && perms.closingLockReason && !perms.isLockedByDate && !perms.isFutureDate && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500">
                {perms.closingLockReason}
              </div>
            )}

            <DenominationCounter
              prefix="closing"
              breakdown={closingBd}
              disabled={!closingEditable || (reviseMode && !reviseClosingEnabled)}
              onStep={(k, d) => handleStep('closing', k, d)}
              onChangeCount={(k, v) => handleInputChange('closing', k, v)}
            />

            {/* 晚班差额预览与原因说明 */}
            <div className="space-y-2.5 rounded-2xl border border-slate-100 bg-slate-50/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-700">当日现金差额（晚班 − 早班）</span>
                {liveDiffCents !== null ? (
                  <span
                    data-testid="cash-closing-diff-preview"
                    className={`rounded-lg px-2.5 py-0.5 text-sm font-extrabold tabular-nums ${
                      liveDiffCents > 0
                        ? 'bg-emerald-50 text-emerald-700'
                        : liveDiffCents < 0
                          ? 'bg-rose-50 text-rose-600'
                          : 'bg-slate-200/70 text-slate-600'
                    }`}
                  >
                    {formatYuan(liveDiffCents, { signed: true })}
                  </span>
                ) : (
                  <span className="text-xs text-slate-400">待早班录入后自动计算</span>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="cash-diff-reason" className="block text-xs font-semibold text-slate-600">
                  {liveDiffCents !== null && liveDiffCents !== 0 ? (
                    <>
                      <span className="mr-0.5 text-rose-500">*</span>
                      差额原因说明（差额不为 0 时必填，至少 2 个字）
                    </>
                  ) : (
                    '差额原因说明（差额为 0 时选填）'
                  )}
                </label>

                {closingEditable && (
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_DIFF_REASONS.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        data-testid={`cash-quick-reason-${tag}`}
                        onClick={() => applyQuickReason(tag)}
                        className="inline-flex min-h-10 items-center rounded-full border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-600 transition active:scale-95 active:border-budu-400 active:bg-budu-50 active:text-budu-700"
                      >
                        + {tag}
                      </button>
                    ))}
                  </div>
                )}

                <textarea
                  id="cash-diff-reason"
                  data-testid="cash-diff-reason-input"
                  rows={2}
                  disabled={!closingEditable && !(reviseMode && perms.canRevise)}
                  value={diffReason}
                  onChange={(e) => {
                    setDiffReason(e.target.value)
                    setClosingDirty(true)
                  }}
                  maxLength={300}
                  placeholder={
                    liveDiffCents !== null && liveDiffCents !== 0
                      ? '请说明现金增减原因（例如：当日现金收款 ¥120）'
                      : '选填：可备注当日现金收支或交接说明'
                  }
                  className={`w-full rounded-xl border px-3 py-2.5 text-sm text-slate-800 outline-none disabled:bg-slate-100 disabled:text-slate-500 ${
                    liveDiffCents !== null && liveDiffCents !== 0 && diffReason.trim().length < 2
                      ? 'border-rose-300 bg-white focus:border-rose-400'
                      : 'border-slate-200 bg-white focus:border-budu-400'
                  }`}
                />
              </div>
            </div>

            {!reviseMode && perms.canEditClosing && (
              <button
                type="button"
                disabled={Boolean(busy)}
                data-testid="cash-closing-submit"
                onClick={handleSubmitClosing}
                className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-budu-500 px-4 text-sm font-bold text-white shadow-sm transition active:scale-[0.99] active:opacity-90 disabled:opacity-50"
              >
                <Send className="h-4 w-4 shrink-0" />
                {busy === 'closing'
                  ? '提交中…'
                  : hasSavedClosing
                    ? '保存晚班闭店修改'
                    : '提交晚班闭店点钞'}
              </button>
            )}
          </section>

          {/* 当日操作审计留痕（折叠） */}
          {(data.audits || []).length > 0 && (
            <div className="overflow-hidden rounded-2xl border border-slate-100 bg-white shadow-sm">
              <button
                type="button"
                onClick={() => setAuditsOpen((v) => !v)}
                className="flex min-h-12 w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-semibold text-slate-600"
              >
                <span className="flex items-center gap-1.5">
                  <History className="h-4 w-4 text-slate-400" />
                  现金盘点审计留痕（{data.audits.length}）
                </span>
                <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${auditsOpen ? 'rotate-180' : ''}`} />
              </button>
              {auditsOpen && (
                <div className="divide-y divide-slate-100 border-t border-slate-100 px-3.5 py-1">
                  {data.audits.map((a) => (
                    <div key={a.id} className="py-2.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-700">
                          {auditActionLabel(a.action)} · {a.operatorName || '系统'}
                        </span>
                        <span className="tabular-nums text-[11px] text-slate-400">{formatTimeShort(a.createdAt)}</span>
                      </div>
                      {a.afterJson && (
                        <p className="mt-1 tabular-nums text-[11px] text-slate-500">
                          早班 {formatYuan(a.afterJson.openingCents)} · 晚班 {formatYuan(a.afterJson.closingCents)}
                          {a.afterJson.diffCents !== null && a.afterJson.diffCents !== undefined
                            ? ` · 差额 ${formatYuan(a.afterJson.diffCents, { signed: true })}`
                            : ''}
                        </p>
                      )}
                      {a.reason && <p className="mt-0.5 text-[11px] text-slate-500">说明：{a.reason}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      ) : null}

      {/* 管理员受控修正吸顶栏（位于 MobileBottomNav 上方，零遮挡） */}
      {data && reviseMode && perms.canRevise && (
        <div
          data-testid="cash-revise-bar"
          className="fixed inset-x-0 bottom-[calc(5.15rem+env(safe-area-inset-bottom))] z-30 border-t border-slate-200/80 bg-white/95 px-3 py-2.5 shadow-[0_-4px_16px_rgba(15,23,42,0.06)] backdrop-blur lg:bottom-0 lg:left-64 lg:px-6 lg:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <div className="mx-auto max-w-2xl space-y-2">
            <input
              data-testid="cash-revise-reason"
              value={reviseReason}
              onChange={(e) => setReviseReason(e.target.value)}
              placeholder="必填：请输入管理员修正原因（至少 2 个字）"
              maxLength={200}
              className="h-10 w-full rounded-xl border border-violet-200 bg-violet-50/40 px-3 text-sm text-slate-800 outline-none focus:border-violet-400 focus:bg-white"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setReviseMode(false)
                  setReviseReason('')
                  loadCash(data.storeKey, data.date)
                }}
                className="min-h-11 shrink-0 rounded-xl border border-slate-200 px-4 text-sm font-semibold text-slate-600"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="cash-revise-submit"
                disabled={Boolean(busy)}
                onClick={handleSubmitRevise}
                className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 text-sm font-bold text-white shadow-sm active:opacity-85 disabled:opacity-50"
              >
                <Save className="h-4 w-4" />
                {busy === 'revise' ? '保存修正中…' : '保存管理员受控修正'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 防呆二次确认弹窗：沿用早班张数 */}
      {copyModalOpen && (
        <OverlayViewport className="fixed inset-0 z-[115] flex items-center justify-center p-4">
          <div className="budu-overlay-backdrop absolute inset-0 bg-slate-900/45" onClick={() => setCopyModalOpen(false)} />
          <OverlayPanel
            role="dialog"
            aria-modal="true"
            aria-label="确认沿用早班张数"
            data-testid="cash-copy-confirm-modal"
            className="relative w-full max-w-sm rounded-3xl bg-white p-5 shadow-xl"
          >
            <div className="flex items-center gap-2 text-amber-600">
              <Banknote className="h-5 w-5 shrink-0" />
              <h3 className="text-base font-bold text-slate-800">确认沿用早班张数？</h3>
            </div>
            <p className="mt-2.5 text-sm leading-6 text-slate-600">
              请务必先对钱箱逐档实际点钞，仅将早班张数作为基准微调，切勿未清点直接沿用提交。
            </p>
            <div className="mt-5 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                data-testid="cash-copy-cancel-btn"
                onClick={() => setCopyModalOpen(false)}
                className="min-h-11 flex-1 rounded-xl border border-slate-200 px-3 text-sm font-semibold text-slate-600 active:bg-slate-50"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="cash-copy-confirm-btn"
                onClick={handleConfirmCopyOpening}
                className="min-h-11 flex-1 rounded-xl bg-indigo-600 px-3 text-sm font-bold text-white shadow-sm active:opacity-90"
              >
                我已实际清点，带入微调
              </button>
            </div>
          </OverlayPanel>
        </OverlayViewport>
      )}

      {/* 未保存离开拦截弹窗 */}
      {leaveModal && (
        <OverlayViewport className="fixed inset-0 z-[120] flex items-center justify-center p-4">
          <div className="budu-overlay-backdrop absolute inset-0 bg-slate-900/45" onClick={() => setLeaveModal(null)} />
          <OverlayPanel role="dialog" aria-modal="true" aria-label="未保存提醒" className="relative w-full max-w-sm rounded-3xl bg-white p-5 shadow-xl">
            <h3 className="text-base font-bold text-slate-800">有未提交的现金点钞修改</h3>
            <p className="mt-2 text-sm text-slate-500">直接离开将丢失当前未提交的点钞张数，确认继续离开吗？</p>
            <div className="mt-4 grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setLeaveModal(null)}
                className="min-h-11 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600"
              >
                留下提交
              </button>
              <button
                type="button"
                onClick={() => {
                  const fn = leaveModal.nextAction
                  dirtyRef.current = false
                  setOpeningDirty(false)
                  setClosingDirty(false)
                  setLeaveModal(null)
                  fn?.()
                }}
                className="min-h-11 rounded-xl bg-rose-500 text-sm font-semibold text-white"
              >
                放弃并离开
              </button>
            </div>
          </OverlayPanel>
        </OverlayViewport>
      )}

      <BuduSuccessFeedback
        open={Boolean(feedback)}
        title={feedback?.title}
        description={feedback?.description}
        onClose={() => setFeedback(null)}
      />
    </div>
  )
}
