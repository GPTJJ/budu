import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  Clock,
  CopyCheck,
  History,
  Lock,
  Minus,
  Pencil,
  Plus,
  Save,
  Send,
  Truck,
  UserRound,
} from 'lucide-react'
import { api } from '../../utils/api'
import { t } from '../../utils/text'
import { hasInventoryTransferAll } from '../../../shared/accountPermissions'
import BuduSuccessFeedback from '../feedback/BuduSuccessFeedback'
import { OverlayPanel, OverlayViewport } from '../overlay/OverlayPrimitives'
import {
  buildTransferPrefillPayload,
  computeLiveReplenishment,
  normalizeDailyItemUnit,
} from './dailyInventoryReplenishment'

const LEVEL_OPTIONS = [
  { value: 2, label: '充足', activeCls: 'border-slate-700 bg-slate-700 text-white shadow-sm', idleCls: 'border-slate-200 bg-white text-slate-600' },
  { value: 1, label: '偏低', activeCls: 'border-blue-600 bg-blue-600 text-white shadow-sm', idleCls: 'border-slate-200 bg-white text-slate-600' },
  { value: 0, label: '缺货', activeCls: 'border-rose-500 bg-rose-500 text-white shadow-sm', idleCls: 'border-slate-200 bg-white text-slate-600' },
]

function levelText(val) {
  if (val === 2) return '充足'
  if (val === 1) return '偏低'
  if (val === 0) return '缺货'
  return ''
}

function shanghaiTodayStr() {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    return fmt.format(new Date())
  } catch {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
}

function isItemFilled(item, entry) {
  if (!entry) return false
  if (item.inputType === 'level') return entry.levelValue !== null && entry.levelValue !== undefined
  return entry.intValue !== null && entry.intValue !== undefined && entry.intValue !== ''
}

function isItemAlert(item, entry) {
  if (!isItemFilled(item, entry)) return null
  if (item.inputType === 'level') {
    if (entry.levelValue === 0) return 'out'
    if (entry.levelValue === 1) return 'low'
    return null
  }
  const n = Number(entry.intValue)
  if (n === 0) return 'out'
  const thr = item.lowThreshold ?? 0
  if (n <= thr) return 'low'
  return null
}

function formatTimeShort(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN', {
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

export default function DailyInventoryCountTab({
  user,
  storeKey: controlledStoreKey,
  onStoreChange,
  initialStoreKey = '',
  initialDate = '',
  registerNavigationGuard,
  canCreateTransfer = false,
  onCreateTransfer,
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
  const [banner, setBanner] = useState('')
  const [values, setValues] = useState({}) // { [itemId]: { intValue: number|null, levelValue: number|null, note: string } }
  const [dirty, setDirty] = useState(false)
  const [filterMode, setFilterMode] = useState('all') // 'all' | 'unfilled' | 'alert'
  const [expanded, setExpanded] = useState({})
  const [busy, setBusy] = useState('') // '' | 'copy' | 'draft' | 'submit' | 'revise'
  const [earlyModal, setEarlyModal] = useState(null) // { earliestTime, currentTime, message }
  const [unfilledModal, setUnfilledModal] = useState(null) // { unfilledCount }
  const [leaveModal, setLeaveModal] = useState(null) // { nextAction }
  const [reviseMode, setReviseMode] = useState(false)
  const [reviseReason, setReviseReason] = useState('')
  const [auditsOpen, setAuditsOpen] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const catRefs = useRef({})
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty

  // 同步外部跳转（例如从总览点击某门店进入；受控模式下已由父组件统一管理）
  useEffect(() => {
    if (initialStoreKey && !onStoreChange) setLocalStoreKey(initialStoreKey)
  }, [initialStoreKey, onStoreChange])
  useEffect(() => {
    if (initialDate) setDate(initialDate)
  }, [initialDate])

  // 注册 Dashboard 导航守卫（防止未保存退出）
  useEffect(() => {
    if (!registerNavigationGuard) return undefined
    registerNavigationGuard((action) => {
      if (!dirtyRef.current) return action()
      setLeaveModal({ nextAction: action })
      return undefined
    })
    return () => registerNavigationGuard(null)
  }, [registerNavigationGuard])

  const loadSheet = useCallback(async (targetStore, targetDate) => {
    setLoading(true)
    setError('')
    setBanner('')
    setReviseMode(false)
    setReviseReason('')
    try {
      const qs = new URLSearchParams()
      if (targetStore) qs.set('storeKey', targetStore)
      if (targetDate) qs.set('date', targetDate)
      const res = await api(`/v2/daily-inventory/sheet?${qs.toString()}`)
      setData(res)
      if (res.storeKey && res.storeKey !== targetStore) setStoreKey(res.storeKey)
      const nextVals = {}
      for (const cat of res.categories || []) {
        for (const it of cat.items || []) {
          nextVals[it.id] = {
            intValue: it.intValue ?? null,
            levelValue: it.levelValue ?? null,
            note: it.note || '',
          }
        }
      }
      setValues(nextVals)
      setDirty(false)
    } catch (e) {
      setError(e.message || '加载盘点单失败')
      setData(null)
    } finally {
      setLoading(false)
    }
  }, [setStoreKey])

  useEffect(() => {
    setExpanded({})
    loadSheet(storeKey, date)
  }, [storeKey, date, loadSheet])

  const requestChange = (fn) => {
    if (!dirty) return fn()
    setLeaveModal({ nextAction: fn })
  }

  const allItems = useMemo(
    () => (data?.categories || []).flatMap((cat) => cat.items || []),
    [data],
  )

  const stats = useMemo(() => {
    let total = 0
    let filled = 0
    let out = 0
    let low = 0
    for (const it of allItems) {
      total += 1
      const entry = values[it.id]
      if (isItemFilled(it, entry)) {
        filled += 1
        const alert = isItemAlert(it, entry)
        if (alert === 'out') out += 1
        else if (alert === 'low') low += 1
      }
    }
    return {
      total,
      filled,
      unfilled: Math.max(0, total - filled),
      out,
      low,
      alertTotal: out + low,
      pct: total > 0 ? Math.round((filled / total) * 100) : 0,
    }
  }, [allItems, values])

  const alertSummary = useMemo(() => {
    const entries = []
    let transferableCount = 0
    let nonTransferableCount = 0
    for (const it of allItems) {
      const entry = values[it.id]
      const rep = computeLiveReplenishment(it, entry)
      if (!rep) continue
      entries.push({
        itemId: it.id,
        itemName: it.name,
        unit: it.unit,
        inputType: it.inputType,
        value: rep.actualValue,
        inventoryItem: it.inventoryItem,
        replenishment: rep,
      })
      if (rep.transferable) transferableCount += 1
      else nonTransferableCount += 1
    }
    return {
      entries,
      total: entries.length,
      transferableCount,
      nonTransferableCount,
    }
  }, [allItems, values])

  const canTransferForCurrentStore = Boolean(
    canCreateTransfer
    && onCreateTransfer
    && data?.storeKey
    && (hasInventoryTransferAll(user) || (Array.isArray(user?.storeKeys) && user.storeKeys.includes(data.storeKey))),
  )

  const handleGenerateTransfer = () => {
    if (!data || !canTransferForCurrentStore || alertSummary.transferableCount === 0) return
    const payload = buildTransferPrefillPayload({
      storeKey: data.storeKey,
      storeName: data.storeName,
      date: data.date,
      alertEntries: alertSummary.entries,
    })
    if (payload.items.length === 0) return
    onCreateTransfer(payload)
  }

  const perms = data?.permissions || {}
  const editable = Boolean(perms.canEdit || (perms.canRevise && reviseMode))

  const updateInt = (itemId, nextVal) => {
    if (!editable) return
    setValues((prev) => ({
      ...prev,
      [itemId]: { ...(prev[itemId] || { levelValue: null, note: '' }), intValue: nextVal },
    }))
    setDirty(true)
  }

  const stepInt = (itemId, delta) => {
    if (!editable) return
    setValues((prev) => {
      const cur = prev[itemId]?.intValue
      const base = cur === null || cur === undefined || cur === '' ? 0 : Number(cur)
      const next = Math.max(0, Math.min(999999, base + delta))
      return {
        ...prev,
        [itemId]: { ...(prev[itemId] || { levelValue: null, note: '' }), intValue: next },
      }
    })
    setDirty(true)
  }

  const updateLevel = (itemId, levelVal) => {
    if (!editable) return
    setValues((prev) => ({
      ...prev,
      [itemId]: { ...(prev[itemId] || { intValue: null, note: '' }), levelValue: levelVal },
    }))
    setDirty(true)
  }

  const buildPayloadRecords = () =>
    allItems.map((it) => {
      const entry = values[it.id] || {}
      return {
        itemId: it.id,
        intValue: it.inputType === 'integer' ? (entry.intValue === '' ? null : entry.intValue ?? null) : null,
        levelValue: it.inputType === 'level' ? (entry.levelValue ?? null) : null,
        note: entry.note || '',
      }
    })

  const handleCopyPrevious = async () => {
    if (!data || busy) return
    setBusy('copy')
    setError('')
    try {
      const res = await api('/v2/daily-inventory/copy-previous', {
        method: 'POST',
        body: JSON.stringify({ storeKey: data.storeKey, date: data.date }),
      })
      const copiedMap = new Map((res.records || []).map((r) => [r.itemId, r]))
      setValues((prev) => {
        const next = { ...prev }
        for (const it of allItems) {
          const c = copiedMap.get(it.id)
          if (c) {
            next[it.id] = {
              intValue: c.intValue ?? null,
              levelValue: c.levelValue ?? null,
              note: next[it.id]?.note || '',
            }
          }
        }
        return next
      })
      setDirty(data.sheet?.status === 'submitted')
      setBanner(`已沿用 ${res.sourceDate} 盘点数据（共 ${res.copiedCount} 项），请核对有变动的品项后提交`)
    } catch (e) {
      setError(e.message || '沿用昨日数据失败')
    } finally {
      setBusy('')
    }
  }

  const handleSaveDraft = async () => {
    if (!data || busy) return
    setBusy('draft')
    setError('')
    try {
      await api('/v2/daily-inventory/draft', {
        method: 'POST',
        body: JSON.stringify({
          storeKey: data.storeKey,
          date: data.date,
          records: buildPayloadRecords(),
        }),
      })
      await loadSheet(data.storeKey, data.date)
      setDirty(false)
      setBanner('草稿已保存，随时可继续核对提交')
    } catch (e) {
      setError(e.message || '保存草稿失败')
    } finally {
      setBusy('')
    }
  }

  const executeSubmit = async ({ earlyConfirmed = false } = {}) => {
    if (!data || busy) return
    setBusy('submit')
    setError('')
    try {
      const res = await api('/v2/daily-inventory/submit', {
        method: 'POST',
        body: JSON.stringify({
          storeKey: data.storeKey,
          date: data.date,
          records: buildPayloadRecords(),
          earlyConfirmed,
        }),
      })
      setEarlyModal(null)
      setUnfilledModal(null)
      setDirty(false)
      setFeedback({
        title: res.action === 'same_day_edit' ? t('当日盘点修改已保存') : t('今日盘点已提交'),
        description: `${data.storeName} · ${data.date}`,
      })
      await loadSheet(data.storeKey, data.date)
    } catch (e) {
      const errCode = e.data?.code || e.code
      if (errCode === 'EARLY_CONFIRM_REQUIRED' || e.status === 409) {
        setUnfilledModal(null)
        setEarlyModal({
          earliestTime: e.data?.earliestTime || data.earliestTime || '21:45',
          message: e.message || `当前早于本店规定盘点时间（${data.earliestTime}），确认提前提交？`,
        })
      } else {
        setError(e.message || '提交盘点失败')
      }
    } finally {
      setBusy('')
    }
  }

  const handleClickSubmit = () => {
    if (!data || busy) return
    if (stats.filled === 0) {
      setError('请至少填写 1 项盘点数据后再提交')
      return
    }
    if (stats.unfilled > 0) {
      setUnfilledModal({ unfilledCount: stats.unfilled })
      return
    }
    executeSubmit({ earlyConfirmed: false })
  }

  const handleReviseSubmit = async () => {
    if (!data || busy) return
    const reason = reviseReason.trim()
    if (reason.length < 2) {
      setError('受控修正必须填写不少于 2 个字的修正原因')
      return
    }
    setBusy('revise')
    setError('')
    try {
      await api('/v2/daily-inventory/revise', {
        method: 'POST',
        body: JSON.stringify({
          storeKey: data.storeKey,
          date: data.date,
          reason,
          records: buildPayloadRecords(),
        }),
      })
      setDirty(false)
      setReviseMode(false)
      setReviseReason('')
      setFeedback({
        title: t('管理员修正已保存'),
        description: `${data.storeName} · ${data.date}（已写入审计留痕）`,
      })
      await loadSheet(data.storeKey, data.date)
    } catch (e) {
      setError(e.message || '受控修正失败')
    } finally {
      setBusy('')
    }
  }

  const jumpToCategory = (catId) => {
    setExpanded((prev) => ({ ...prev, [catId]: true }))
    requestAnimationFrame(() => {
      const el = catRefs.current[catId]
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    })
  }

  const showCopyBanner = Boolean(
    data &&
      editable &&
      data.previousDate &&
      data.sheet?.status !== 'submitted' &&
      stats.filled === 0,
  )

  return (
    <div className="mx-auto w-full max-w-2xl pb-44 lg:pb-28">
      {/* 紧凑顶部控制卡：门店 + 日期 + 盘点人 + 进度 + 筛选 */}
      <div className="rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm">
        <div className="grid grid-cols-2 gap-2.5">
          <label className="block min-w-0">
            <span className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-400">
              <Building2 className="h-3.5 w-3.5 text-budu-500" />
              盘点门店
            </span>
            <select
              data-testid="daily-inv-store-select"
              value={storeKey}
              onChange={(e) => {
                const next = e.target.value
                requestChange(() => setStoreKey(next))
              }}
              className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 text-sm font-semibold text-slate-800 outline-none focus:border-budu-400 focus:bg-white"
            >
              {(data?.stores || []).map((s) => (
                <option key={s.key} value={s.key}>{s.name}</option>
              ))}
            </select>
          </label>
          <label className="block min-w-0">
            <span className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-400">
              <CalendarDays className="h-3.5 w-3.5 text-budu-500" />
              盘点日期
            </span>
            <input
              data-testid="daily-inv-date-input"
              type="date"
              max={shanghaiTodayStr()}
              value={date}
              onChange={(e) => {
                const next = e.target.value
                if (!next) return
                requestChange(() => setDate(next))
              }}
              className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 text-sm font-semibold text-slate-800 outline-none focus:border-budu-400 focus:bg-white"
            />
          </label>
        </div>

        {/* 状态与盘点人只读条 */}
        {data && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5 text-xs">
            <span className="inline-flex items-center gap-1 rounded-lg bg-slate-50 px-2 py-1 text-slate-600">
              <UserRound className="h-3.5 w-3.5 text-slate-400" />
              盘点人：<strong className="font-semibold text-slate-800">{data.sheet?.counterName || user?.displayName || user?.username}</strong>
            </span>
            <span className="inline-flex items-center gap-1 rounded-lg bg-slate-50 px-2 py-1 text-slate-500">
              <Clock className="h-3.5 w-3.5 text-slate-400" />
              {data.earliestTime} 后盘点
            </span>
            {data.sheet?.status === 'submitted' ? (
              <span className="ml-auto inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2 py-1 font-semibold text-emerald-700">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {perms.isLockedByDate ? '已提交·已锁定' : '已提交'}
              </span>
            ) : data.sheet?.status === 'draft' ? (
              <span className="ml-auto rounded-lg bg-amber-50 px-2 py-1 font-semibold text-amber-700">草稿中</span>
            ) : (
              <span className="ml-auto rounded-lg bg-slate-100 px-2 py-1 font-semibold text-slate-500">未盘点</span>
            )}
          </div>
        )}

        {/* 填写进度条 + 快捷筛选胶囊 */}
        {data && stats.total > 0 && (
          <div className="mt-3 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-700">
                已填 <span className="tabular-nums text-budu-600">{stats.filled}</span> / {stats.total}
              </span>
              <span className="tabular-nums text-slate-400">
                {stats.unfilled > 0 ? `剩余 ${stats.unfilled} 项` : '已全部核对'}
                {stats.alertTotal > 0 ? ` · 预警 ${stats.alertTotal}` : ''}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-budu-500 transition-all duration-300"
                style={{ width: `${stats.pct}%` }}
              />
            </div>
            <div className="flex items-center gap-1.5 pt-0.5">
              {[
                { key: 'all', label: `全部 (${stats.total})` },
                { key: 'unfilled', label: `未填 (${stats.unfilled})` },
                { key: 'alert', label: `缺货/偏低 (${stats.alertTotal})` },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setFilterMode(f.key)}
                  className={`min-h-9 rounded-full px-3 text-xs font-semibold transition ${
                    filterMode === f.key
                      ? 'bg-budu-500 text-white shadow-sm'
                      : 'bg-slate-100 text-slate-600 active:bg-slate-200'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 异常 / 提示 / 锁定状态条 */}
      {error && (
        <div className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-600">
          {error}
        </div>
      )}
      {banner && (
        <div className="mt-3 flex items-center gap-2 rounded-xl border border-budu-200 bg-budu-50/80 px-3.5 py-2.5 text-xs font-medium text-budu-700">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-budu-500" />
          <span>{banner}</span>
        </div>
      )}
      {data && perms.lockReason && !reviseMode && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-800">
          <span className="flex items-center gap-1.5 font-medium">
            <Lock className="h-4 w-4 shrink-0 text-amber-600" />
            {perms.lockReason}
          </span>
          {perms.canRevise && (
            <button
              type="button"
              data-testid="daily-inv-open-revise"
              onClick={() => setReviseMode(true)}
              className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-violet-600 px-3 text-xs font-semibold text-white active:opacity-85"
            >
              <Pencil className="h-3.5 w-3.5" />
              开启管理员修正
            </button>
          )}
        </div>
      )}

      {/* 一键沿用昨日数据（当日空白时醒目展示） */}
      {showCopyBanner && (
        <div className="mt-3 rounded-2xl border border-budu-200 bg-gradient-to-r from-budu-50 to-amber-50/60 p-3.5 shadow-sm">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-800">一键沿用昨日盘点</p>
              <p className="mt-0.5 text-xs text-slate-500">
                带入 {data.previousDate} 已提交数据到草稿，仅改有变动的品项即可
              </p>
            </div>
            <button
              type="button"
              data-testid="daily-inv-copy-prev"
              onClick={handleCopyPrevious}
              disabled={Boolean(busy)}
              className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl bg-budu-500 px-3.5 text-xs font-bold text-white shadow-sm active:opacity-85 disabled:opacity-50"
            >
              <CopyCheck className="h-4 w-4" />
              {busy === 'copy' ? '沿用中…' : '一键沿用'}
            </button>
          </div>
        </div>
      )}

      {/* 缺货/偏低预警摘要条 + 一键生成补货调拨单 */}
      {data && alertSummary.total > 0 && (
        <div
          data-testid="count-alert-transfer-card"
          className="mt-3 rounded-2xl border border-rose-200/80 bg-gradient-to-r from-rose-50/90 to-amber-50/50 p-3.5 shadow-sm"
        >
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-sm font-bold text-slate-800">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-500" />
                <span>
                  缺货 {stats.out} 项 · 偏低 {stats.low} 项
                </span>
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                {alertSummary.transferableCount > 0
                  ? `其中 ${alertSummary.transferableCount} 项可一键带入门店调拨${alertSummary.nonTransferableCount > 0 ? `（${alertSummary.nonTransferableCount} 项非调拨/未关联品将自动跳过）` : ''}`
                  : '当前预警项均为非调拨合作品或未关联商品中心 SKU'}
              </p>
            </div>
            {alertSummary.transferableCount > 0 && canTransferForCurrentStore ? (
              <button
                type="button"
                data-testid="count-create-transfer-btn"
                onClick={handleGenerateTransfer}
                className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-budu-500 px-4 text-xs font-bold text-white shadow-sm transition active:scale-[0.99] active:opacity-90"
              >
                <Truck className="h-4 w-4 shrink-0" />
                <span>生成补货调拨单（{alertSummary.transferableCount}）</span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              </button>
            ) : alertSummary.transferableCount === 0 ? (
              <button
                type="button"
                disabled
                data-testid="count-create-transfer-disabled"
                className="inline-flex min-h-11 shrink-0 cursor-not-allowed items-center justify-center rounded-xl bg-white/80 px-3.5 text-xs font-semibold text-slate-400 ring-1 ring-slate-200"
              >
                暂无可走门店调拨的预警项
              </button>
            ) : null}
          </div>
        </div>
      )}

      {/* 顶部吸顶分类横向快捷导航条 */}
      {data && (data.categories || []).length > 0 && (
        <div className="sticky top-0 z-20 -mx-3 mt-3 border-b border-slate-100 bg-canvas/95 px-3 py-2 backdrop-blur sm:-mx-0 sm:rounded-xl sm:border sm:px-2">
          <div className="flex gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {(data.categories || []).map((cat) => {
              const catItems = cat.items || []
              const catFilled = catItems.filter((it) => isItemFilled(it, values[it.id])).length
              const catSum = cat.showSum
                ? catItems.reduce((acc, it) => acc + (it.inputType === 'integer' ? Number(values[it.id]?.intValue || 0) : 0), 0)
                : null
              const allDone = catItems.length > 0 && catFilled === catItems.length
              return (
                <button
                  key={cat.id}
                  type="button"
                  data-testid={`cat-pill-${cat.code}`}
                  onClick={() => jumpToCategory(cat.id)}
                  className={`inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition active:scale-95 ${
                    allDone
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  <span>{cat.name}</span>
                  <span className="tabular-nums text-[11px] opacity-75">
                    {catFilled}/{catItems.length}
                  </span>
                  {cat.showSum && catFilled > 0 && (
                    <span className="rounded bg-budu-50 px-1 py-0.5 text-[10px] font-bold tabular-nums text-budu-600">
                      合{catSum}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* 加载态 */}
      {loading && (
        <div className="mt-4 space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-28 animate-pulse rounded-2xl bg-white p-4 shadow-sm" />
          ))}
        </div>
      )}

      {/* 单列分类卡片列表 */}
      {!loading && data && (
        <div className="mt-3 space-y-3">
          {(data.categories || []).map((cat) => {
            const catItems = cat.items || []
            const filteredItems = catItems.filter((it) => {
              const entry = values[it.id]
              if (filterMode === 'unfilled') return !isItemFilled(it, entry)
              if (filterMode === 'alert') return Boolean(isItemAlert(it, entry))
              return true
            })
            if (filteredItems.length === 0) return null

            const isCollapsed = !expanded[cat.id]
            const catFilled = catItems.filter((it) => isItemFilled(it, values[it.id])).length
            const catSum = cat.showSum
              ? catItems.reduce((acc, it) => acc + (it.inputType === 'integer' ? Number(values[it.id]?.intValue || 0) : 0), 0)
              : null

            return (
              <section
                key={cat.id}
                id={`dic-cat-${cat.id}`}
                ref={(el) => { catRefs.current[cat.id] = el }}
                className="scroll-mt-16 overflow-hidden rounded-2xl border border-slate-100 bg-white shadow-sm"
              >
                {/* 分类头部 */}
                <button
                  type="button"
                  data-testid={`cat-toggle-${cat.code}`}
                  aria-expanded={!isCollapsed}
                  onClick={() => setExpanded((prev) => ({ ...prev, [cat.id]: !prev[cat.id] }))}
                  className="flex min-h-[52px] w-full items-center justify-between gap-2 bg-slate-50/70 px-3.5 py-2.5 text-left active:bg-slate-100"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-[15px] font-bold text-slate-800">{cat.name}</h3>
                      <span className="rounded-md bg-white px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-slate-500 ring-1 ring-slate-200/70">
                        {catFilled}/{catItems.length}
                      </span>
                      {cat.showSum && (
                        <span
                          data-testid={`cat-sum-${cat.code}`}
                          className="rounded-md bg-budu-50 px-2 py-0.5 text-xs font-bold tabular-nums text-budu-700"
                        >
                          合计 {catSum}
                        </span>
                      )}
                    </div>
                  </div>
                  <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${isCollapsed ? '-rotate-90' : ''}`} />
                </button>

                {/* 口径提示条 */}
                {!isCollapsed && cat.hintText && (
                  <div className="border-y border-amber-100 bg-amber-50/70 px-3.5 py-2 text-[11px] font-medium leading-4 text-amber-800">
                    {cat.hintText}
                  </div>
                )}

                {/* 品项行列表 */}
                {!isCollapsed && (
                  <div className="divide-y divide-slate-100">
                    {filteredItems.map((it) => {
                      const entry = values[it.id] || { intValue: null, levelValue: null, note: '' }
                      const filled = isItemFilled(it, entry)
                      const liveRep = computeLiveReplenishment(it, entry)
                      const alert = liveRep?.urgency || null
                      const isLevel = it.inputType === 'level'

                      let diffText = ''
                      let diffCls = ''
                      if (!isLevel && filled && it.prevIntValue !== null && it.prevIntValue !== undefined) {
                        const diff = Number(entry.intValue) - Number(it.prevIntValue)
                        if (diff > 0) {
                          diffText = `+${diff}`
                          diffCls = 'bg-emerald-50 text-emerald-700'
                        } else if (diff < 0) {
                          diffText = `${diff}`
                          diffCls = 'bg-amber-50 text-amber-700'
                        }
                      } else if (isLevel && filled && it.prevLevelValue !== null && it.prevLevelValue !== undefined && entry.levelValue !== it.prevLevelValue) {
                        diffText = '已变'
                        diffCls = 'bg-amber-50 text-amber-700'
                      }

                      const prevRefText = isLevel
                        ? (it.prevLevelValue !== null && it.prevLevelValue !== undefined ? `昨日 ${levelText(it.prevLevelValue)}` : '')
                        : (it.prevIntValue !== null && it.prevIntValue !== undefined ? `昨日 ${it.prevIntValue}` : '')
                      const displayUnit = normalizeDailyItemUnit(it)
                      const inTransitQty = Number(it.inTransitQty || 0)
                      const hasInTransit = Number.isFinite(inTransitQty) && inTransitQty > 0
                      const inTransitText = it.inTransitQtyText || String(inTransitQty)
                      const inTransitUnit = it.inTransitUnit || displayUnit

                      return (
                        <div
                          key={it.id}
                          data-testid={`daily-inv-row-${it.id}`}
                          className={`flex min-h-[60px] items-center justify-between gap-2 px-3.5 py-3 transition ${
                            alert === 'out'
                              ? 'bg-rose-50/50'
                              : alert === 'low'
                                ? 'bg-sky-50/40'
                                : diffText
                                  ? 'bg-amber-50/25'
                                  : ''
                          }`}
                        >
                          {/* 左侧品项信息：品名 / 状态标签（缺货建议 + 采购在途）/ 辅助参考行分层避免 390px 裁切遮挡 */}
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                              <span className="break-words text-[15px] font-semibold leading-5 text-slate-800">
                                {it.name}
                              </span>
                              {displayUnit && (
                                <span className="shrink-0 text-[11px] leading-4 text-slate-400">({displayUnit})</span>
                              )}
                              {!filled && (
                                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium leading-4 text-slate-400">
                                  未填
                                </span>
                              )}
                            </div>
                            {(liveRep || hasInTransit) && (
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                {liveRep && (
                                  <span
                                    data-testid={`daily-inv-suggestion-${it.id}`}
                                    className={`inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-bold leading-4 ${
                                      alert === 'out'
                                        ? 'bg-rose-100 text-rose-600'
                                        : 'bg-sky-100 text-sky-700'
                                    }`}
                                  >
                                    {liveRep.suggestionLabel}
                                  </span>
                                )}
                                {hasInTransit && (
                                  <span
                                    data-testid={`daily-inv-intransit-${it.id}`}
                                    className="inline-flex shrink-0 items-center whitespace-nowrap rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold leading-4 tabular-nums text-indigo-700 ring-1 ring-inset ring-indigo-200/80"
                                  >
                                    在途 {inTransitText}{inTransitUnit ? ` ${inTransitUnit}` : ''}
                                  </span>
                                )}
                              </div>
                            )}
                            {(prevRefText || diffText || (liveRep && !liveRep.transferable)) && (
                              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] leading-4 text-slate-400">
                                {prevRefText && (
                                  <span data-testid={`daily-inv-prev-${it.id}`} className="tabular-nums">
                                    {prevRefText}
                                  </span>
                                )}
                                {diffText && (
                                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold leading-4 tabular-nums ${diffCls}`}>
                                    {diffText}
                                  </span>
                                )}
                                {liveRep && !liveRep.transferable && (
                                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium leading-4 text-slate-400">
                                    {liveRep.nonTransferReason}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>

                          {/* 右侧单手友好录入控件 */}
                          {isLevel ? (
                            <div className="flex shrink-0 items-center gap-1" role="radiogroup" aria-label={it.name}>
                              {LEVEL_OPTIONS.map((opt) => {
                                const selected = entry.levelValue === opt.value
                                return (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    disabled={!editable}
                                    onClick={() => updateLevel(it.id, opt.value)}
                                    className={`min-h-[44px] min-w-[46px] select-none rounded-xl border px-2 text-xs font-bold transition-transform active:scale-95 disabled:opacity-60 ${
                                      selected ? opt.activeCls : opt.idleCls
                                    }`}
                                  >
                                    {opt.label}
                                  </button>
                                )
                              })}
                            </div>
                          ) : (
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                aria-label={`减少 ${it.name}`}
                                disabled={!editable}
                                onClick={() => stepInt(it.id, -1)}
                                className="grid h-11 w-11 select-none place-items-center rounded-xl border border-slate-200 bg-slate-50 text-slate-600 transition active:scale-95 active:bg-slate-200 disabled:opacity-40"
                              >
                                <Minus className="h-4 w-4" />
                              </button>
                              <input
                                type="number"
                                inputMode="numeric"
                                pattern="[0-9]*"
                                min="0"
                                max="999999"
                                disabled={!editable}
                                aria-label={it.name}
                                value={entry.intValue === null || entry.intValue === undefined ? '' : entry.intValue}
                                placeholder="—"
                                onFocus={(e) => e.target.select()}
                                onChange={(e) => {
                                  const raw = e.target.value.trim()
                                  if (raw === '') return updateInt(it.id, null)
                                  const cleaned = raw.replace(/[^\d]/g, '')
                                  if (cleaned === '') return updateInt(it.id, null)
                                  updateInt(it.id, Math.min(999999, parseInt(cleaned, 10)))
                                }}
                                className="h-11 w-14 rounded-xl border border-slate-200 bg-white text-center text-base font-bold tabular-nums text-slate-800 outline-none focus:border-budu-400 focus:ring-2 focus:ring-budu-100 disabled:bg-slate-50 disabled:text-slate-500"
                              />
                              <button
                                type="button"
                                aria-label={`增加 ${it.name}`}
                                disabled={!editable}
                                onClick={() => stepInt(it.id, 1)}
                                className="grid h-11 w-11 select-none place-items-center rounded-xl border border-budu-200 bg-budu-50 text-budu-600 transition active:scale-95 active:bg-budu-100 disabled:opacity-40"
                              >
                                <Plus className="h-4 w-4" />
                              </button>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {/* 开启合计的大类底部汇总条 */}
                {!isCollapsed && cat.showSum && (
                  <div className="flex items-center justify-between border-t border-slate-100 bg-budu-50/40 px-3.5 py-2 text-xs font-bold text-budu-700">
                    <span>{cat.name} · 自动合计</span>
                    <span className="text-sm tabular-nums">{catSum}</span>
                  </div>
                )}
              </section>
            )
          })}

          {filterMode !== 'all' &&
            (data.categories || []).every((cat) =>
              (cat.items || []).every((it) => {
                const entry = values[it.id]
                if (filterMode === 'unfilled') return isItemFilled(it, entry)
                if (filterMode === 'alert') return !isItemAlert(it, entry)
                return false
              }),
            ) && (
              <div className="rounded-2xl border border-slate-100 bg-white px-4 py-12 text-center text-sm text-slate-400">
                {filterMode === 'unfilled' ? '太棒了，所有品项均已填写！' : '当前无缺货或偏低预警项'}
              </div>
            )}

          {/* 留痕审计记录（折叠展示） */}
          {(data.audits || []).length > 0 && (
            <div className="overflow-hidden rounded-2xl border border-slate-100 bg-white shadow-sm">
              <button
                type="button"
                onClick={() => setAuditsOpen((v) => !v)}
                className="flex min-h-12 w-full items-center justify-between px-3.5 py-2.5 text-left text-xs font-semibold text-slate-600"
              >
                <span className="flex items-center gap-1.5">
                  <History className="h-4 w-4 text-slate-400" />
                  操作留痕记录（{data.audits.length}）
                </span>
                <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${auditsOpen ? 'rotate-180' : ''}`} />
              </button>
              {auditsOpen && (
                <div className="divide-y divide-slate-100 border-t border-slate-100 px-3.5 py-1">
                  {data.audits.map((a) => (
                    <div key={a.id} className="py-2.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-700">
                          {{ submit: '首次提交', same_day_edit: '当日修改', admin_revise: '管理员受控修正' }[a.action] || a.action}
                          {' · '}{a.operatorName || '系统'}
                        </span>
                        <span className="tabular-nums text-[11px] text-slate-400">{formatTimeShort(a.createdAt)}</span>
                      </div>
                      {a.reason && <p className="mt-1 text-[11px] text-slate-500">原因：{a.reason}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 底部吸顶操作条（移动端严格位于 MobileBottomNav 之上，零遮挡） */}
      {data && editable && (
        <div
          data-testid="daily-inv-action-bar"
          className="glass-bar-bottom fixed inset-x-0 bottom-[calc(5.15rem+env(safe-area-inset-bottom))] z-30 px-3 py-2.5 lg:bottom-0 lg:left-64 lg:px-6 lg:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          <div className="mx-auto max-w-2xl">
            {reviseMode ? (
              <div className="space-y-2">
                <input
                  data-testid="daily-inv-revise-reason"
                  value={reviseReason}
                  onChange={(e) => setReviseReason(e.target.value)}
                  placeholder="必填：请输入修正原因（至少 2 个字）"
                  maxLength={200}
                  className="h-10 w-full rounded-xl border border-violet-200 bg-violet-50/40 px-3 text-sm text-slate-800 outline-none focus:border-violet-400 focus:bg-white"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setReviseMode(false)
                      setReviseReason('')
                      loadSheet(data.storeKey, data.date)
                    }}
                    className="min-h-11 shrink-0 rounded-xl border border-slate-200 px-4 text-sm font-semibold text-slate-600"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="daily-inv-revise-submit"
                    disabled={Boolean(busy)}
                    onClick={handleReviseSubmit}
                    className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 text-sm font-semibold text-white shadow-sm active:opacity-85 disabled:opacity-50"
                  >
                    <Save className="h-4 w-4" />
                    {busy === 'revise' ? '保存修正中…' : '保存受控修正'}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2.5">
                {data.sheet?.status !== 'submitted' && (
                  <button
                    type="button"
                    data-testid="daily-inv-draft-btn"
                    disabled={Boolean(busy)}
                    onClick={handleSaveDraft}
                    className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-600 active:bg-slate-50 disabled:opacity-40"
                  >
                    <Save className="h-4 w-4" />
                    {busy === 'draft' ? '暂存中…' : '暂存草稿'}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="daily-inv-submit-btn"
                  disabled={Boolean(busy)}
                  onClick={handleClickSubmit}
                  className="flex min-h-11 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-budu-500 px-3 text-[13px] font-bold text-white shadow-sm transition active:opacity-85 disabled:opacity-50 sm:text-sm"
                >
                  <Send className="h-4 w-4 shrink-0" />
                  {busy === 'submit'
                    ? '提交中…'
                    : data.sheet?.status === 'submitted'
                      ? '保存当日修改'
                      : stats.unfilled > 0
                        ? `提交盘点 (剩 ${stats.unfilled} 未填)`
                        : '提交今日盘点'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 未填完二次提醒弹窗 */}
      {unfilledModal && (
        <OverlayViewport className="fixed inset-0 z-[110] flex items-center justify-center p-4">
          <div className="budu-overlay-backdrop absolute inset-0 bg-slate-900/45" onClick={() => setUnfilledModal(null)} />
          <OverlayPanel role="dialog" aria-modal="true" aria-label="未填完确认" className="relative w-full max-w-sm rounded-3xl bg-white p-5 shadow-xl">
            <div className="flex items-center gap-2 text-amber-600">
              <AlertTriangle className="h-5 w-5" />
              <h3 className="text-base font-bold text-slate-800">还有 {unfilledModal.unfilledCount} 项未填</h3>
            </div>
            <p className="mt-2.5 text-sm leading-6 text-slate-500">
              你可以先点「筛出未填项」补全，也可以确认直接提交当前已填写的 {stats.filled} 项盘点数据。
            </p>
            <div className="mt-4 grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setFilterMode('unfilled')
                  setUnfilledModal(null)
                }}
                className="min-h-11 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600"
              >
                筛出未填项
              </button>
              <button
                type="button"
                onClick={() => executeSubmit({ earlyConfirmed: false })}
                className="min-h-11 rounded-xl bg-budu-500 text-sm font-semibold text-white"
              >
                仍然提交
              </button>
            </div>
          </OverlayPanel>
        </OverlayViewport>
      )}

      {/* 早于门店最早盘点时间软提醒弹窗 */}
      {earlyModal && (
        <OverlayViewport className="fixed inset-0 z-[115] flex items-center justify-center p-4">
          <div className="budu-overlay-backdrop absolute inset-0 bg-slate-900/45" onClick={() => setEarlyModal(null)} />
          <OverlayPanel role="dialog" aria-modal="true" aria-label="提前盘点确认" className="relative w-full max-w-sm rounded-3xl bg-white p-5 shadow-xl">
            <div className="flex items-center gap-2 text-amber-600">
              <Clock className="h-5 w-5" />
              <h3 className="text-base font-bold text-slate-800">早于规定盘点时间</h3>
            </div>
            <p className="mt-2.5 text-sm leading-6 text-slate-600">
              {earlyModal.message || `当前早于本店规定盘点时间（${earlyModal.earliestTime}），确认提前提交？`}
            </p>
            <div className="mt-4 grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setEarlyModal(null)}
                className="min-h-11 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600"
              >
                稍后再提交
              </button>
              <button
                type="button"
                data-testid="daily-inv-early-confirm"
                onClick={() => executeSubmit({ earlyConfirmed: true })}
                className="min-h-11 rounded-xl bg-amber-500 text-sm font-semibold text-white"
              >
                确认提前提交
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
            <h3 className="text-base font-bold text-slate-800">有未保存的盘点修改</h3>
            <p className="mt-2 text-sm text-slate-500">直接离开将丢失当前未保存的录入内容，确认继续离开吗？</p>
            <div className="mt-4 grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setLeaveModal(null)}
                className="min-h-11 rounded-xl border border-slate-200 text-sm font-semibold text-slate-600"
              >
                留下保存
              </button>
              <button
                type="button"
                onClick={() => {
                  const fn = leaveModal.nextAction
                  dirtyRef.current = false
                  setDirty(false)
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
