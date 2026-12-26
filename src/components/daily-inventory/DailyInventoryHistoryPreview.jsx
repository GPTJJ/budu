import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpDown,
  Banknote,
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ClipboardList,
  Download,
  FileSpreadsheet,
  Filter,
  Moon,
  RefreshCw,
  Sun,
  UserRound,
} from 'lucide-react'
import { api } from '../../utils/api'

const CASH_DENOMINATIONS = [100, 50, 20, 10, 5, 1]
const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function shanghaiTodayStr() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

function addDaysStr(dateStr, delta) {
  const d = new Date(`${dateStr}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + delta)
  return d.toISOString().slice(0, 10)
}

function computePresetRange(preset, todayStr) {
  if (preset === '7d') {
    return { from: addDaysStr(todayStr, -6), to: todayStr }
  }
  const [yStr, mStr] = todayStr.split('-')
  const year = Number(yStr)
  const month = Number(mStr) // 1..12
  if (preset === 'this_month') {
    return { from: `${yStr}-${mStr}-01`, to: todayStr }
  }
  if (preset === 'last_month') {
    const firstOfLast = new Date(Date.UTC(year, month - 2, 1))
    const lastOfLast = new Date(Date.UTC(year, month - 1, 0))
    return {
      from: firstOfLast.toISOString().slice(0, 10),
      to: lastOfLast.toISOString().slice(0, 10),
    }
  }
  return { from: addDaysStr(todayStr, -6), to: todayStr }
}

function formatDateHead(dateStr) {
  if (!dateStr) return { md: '', wk: '' }
  const d = new Date(`${dateStr}T00:00:00.000Z`)
  const md = dateStr.slice(5).replace('-', '/')
  const wk = Number.isNaN(d.getTime()) ? '' : WEEKDAY_ZH[d.getUTCDay()]
  return { md, wk }
}

function formatYuan(cents, { signed = false } = {}) {
  if (cents === null || cents === undefined) return '—'
  const absYuan = Math.abs(cents) / 100
  const numStr = Number.isInteger(absYuan)
    ? absYuan.toLocaleString('zh-CN')
    : absYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (signed) {
    if (cents > 0) return `+¥${numStr}`
    if (cents < 0) return `-¥${numStr}`
    return '¥0'
  }
  return `${cents < 0 ? '-' : ''}¥${numStr}`
}

function formatTimeHM(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

function daySpanBetween(fromStr, toStr) {
  if (!fromStr || !toStr) return 0
  const a = new Date(`${fromStr}T00:00:00.000Z`).getTime()
  const b = new Date(`${toStr}T00:00:00.000Z`).getTime()
  if (Number.isNaN(a) || Number.isNaN(b) || a > b) return 0
  return Math.floor((b - a) / 86400000) + 1
}

function cellSeverityCls(severity) {
  if (severity === 'out') return 'bg-rose-50 text-rose-600 font-extrabold'
  if (severity === 'low') return 'bg-sky-50 text-sky-700 font-bold'
  if (severity === 'ok') return 'bg-slate-50/70 text-slate-700 font-semibold'
  return 'bg-white text-slate-300 font-normal'
}

export default function DailyInventoryHistoryPreview({
  stores = [],
  focusStoreRequest = null,
  sectionRef = null,
}) {
  const today = useMemo(() => shanghaiTodayStr(), [])
  const initial7d = useMemo(() => computePresetRange('7d', today), [today])

  const [storeKey, setStoreKey] = useState('')
  const [viewType, setViewType] = useState('inventory') // 'inventory' | 'cash'
  const [preset, setPreset] = useState('7d') // '7d' | 'this_month' | 'last_month' | 'custom'
  const [from, setFrom] = useState(initial7d.from)
  const [to, setTo] = useState(initial7d.to)

  // 库存预览专用过滤、排序与分类折叠状态（默认全部收起）
  const [itemFilter, setItemFilter] = useState('all') // 'all' | 'alert'
  const [dateOrder, setDateOrder] = useState('desc') // 'desc' 最新在前 | 'asc' 按时间正序
  const [expandedCategories, setExpandedCategories] = useState({})
  const [alertCollapsed, setAlertCollapsed] = useState({})

  // 现金预览单日展开状态
  const [expandedDates, setExpandedDates] = useState({})

  const [preview, setPreview] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)

  // 默认选中第一家门店
  useEffect(() => {
    if (!storeKey && stores.length > 0) {
      setStoreKey(stores[0].storeKey || stores[0].key || '')
    }
  }, [stores, storeKey])

  // 响应门店卡片上的「周期明细」快捷入口
  useEffect(() => {
    if (!focusStoreRequest?.storeKey) return
    const next7d = computePresetRange('7d', shanghaiTodayStr())
    setStoreKey(focusStoreRequest.storeKey)
    setPreset('7d')
    setFrom(next7d.from)
    setTo(next7d.to)
    setItemFilter('all')
    setDateOrder('desc')
    setExpandedCategories({})
    setAlertCollapsed({})
  }, [focusStoreRequest])

  const fetchPreview = useCallback(async (sk, f, tStr, tp) => {
    if (!sk || !f || !tStr) return
    setLoading(true)
    setError('')
    try {
      const qs = new URLSearchParams({ storeKey: sk, from: f, to: tStr, type: tp })
      const res = await api(`/v2/daily-inventory/history-preview?${qs.toString()}`)
      setPreview(res)
    } catch (e) {
      setPreview(null)
      setError(e.message || '加载周期预览失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!storeKey || !from || !to) return
    if (from > to) {
      setPreview(null)
      setError('开始日期不能晚于结束日期')
      return
    }
    fetchPreview(storeKey, from, to, viewType)
  }, [storeKey, from, to, viewType, fetchPreview])

  const handleSelectPreset = (nextPreset) => {
    setPreset(nextPreset)
    if (nextPreset !== 'custom') {
      const range = computePresetRange(nextPreset, shanghaiTodayStr())
      setFrom(range.from)
      setTo(range.to)
    }
  }

  const handleExportExcel = async () => {
    if (!storeKey || exporting || !from || !to || from > to) return
    setExporting(true)
    setError('')
    try {
      const qs = new URLSearchParams({ storeKey, from, to, format: 'xlsx' })
      const endpoint = viewType === 'cash'
        ? `/api/v2/daily-inventory/cash/export?${qs.toString()}`
        : `/api/v2/daily-inventory/export?${qs.toString()}`
      const resp = await fetch(endpoint, { credentials: 'include' })
      if (!resp.ok) {
        const j = await resp.json().catch(() => ({}))
        throw new Error(j.error || '导出 Excel 失败')
      }
      const blob = await resp.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const prefix = viewType === 'cash' ? '每日现金盘点' : '每日盘点'
      a.download = `${prefix}-${storeKey}-${from}_${to}.xlsx`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError(e.message || '导出 Excel 失败')
    } finally {
      setExporting(false)
    }
  }

  const invData = preview?.type === 'inventory' ? preview : null
  const cashData = preview?.type === 'cash' ? preview : null

  const orderedDates = useMemo(() => {
    const list = invData?.dates || []
    return dateOrder === 'desc' ? [...list].reverse() : list
  }, [invData, dateOrder])

  const invCounts = useMemo(() => {
    let total = 0
    let alert = 0
    for (const cat of invData?.categories || []) {
      for (const it of cat.items || []) {
        total += 1
        if (it.hasAlertInRange) alert += 1
      }
    }
    return { total, alert }
  }, [invData])

  const visibleCategories = useMemo(() => {
    if (!invData?.categories) return []
    return invData.categories
      .map((cat) => {
        const allItems = cat.items || []
        const alertCount = allItems.filter((it) => it.hasAlertInRange).length
        const items = itemFilter === 'alert'
          ? allItems.filter((it) => it.hasAlertInRange)
          : allItems
        return { ...cat, items, alertCount }
      })
      .filter((cat) => cat.items.length > 0)
  }, [invData, itemFilter])

  const isCategoryExpanded = useCallback(
    (catId) => (itemFilter === 'alert' ? !alertCollapsed[catId] : Boolean(expandedCategories[catId])),
    [itemFilter, alertCollapsed, expandedCategories],
  )

  const allCategoriesExpanded = useMemo(
    () => visibleCategories.length > 0 && visibleCategories.every((cat) => isCategoryExpanded(cat.id)),
    [visibleCategories, isCategoryExpanded],
  )

  const handleToggleCategory = (catId) => {
    if (itemFilter === 'alert') {
      setAlertCollapsed((prev) => ({ ...prev, [catId]: !prev[catId] }))
    } else {
      setExpandedCategories((prev) => ({ ...prev, [catId]: !prev[catId] }))
    }
  }

  const handleToggleAllCategories = () => {
    if (itemFilter === 'alert') {
      if (allCategoriesExpanded) {
        const next = {}
        for (const cat of visibleCategories) next[cat.id] = true
        setAlertCollapsed(next)
      } else {
        setAlertCollapsed({})
      }
      return
    }
    if (allCategoriesExpanded) {
      setExpandedCategories({})
    } else {
      const next = {}
      for (const cat of visibleCategories) next[cat.id] = true
      setExpandedCategories(next)
    }
  }

  const handleSelectItemFilter = (nextFilter) => {
    setItemFilter(nextFilter)
    if (nextFilter === 'alert') {
      // 点击「仅看缺货/偏低」自动展开全部命中分类；切回「全部品项」自动恢复用户手动展开状态
      setAlertCollapsed({})
    }
  }

  const spanDays = daySpanBetween(from, to)

  const toggleCashDate = (d) => {
    setExpandedDates((prev) => ({ ...prev, [d]: !prev[d] }))
  }

  return (
    <section
      ref={sectionRef}
      data-testid="history-preview-section"
      className="min-w-0 space-y-3 overflow-hidden rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm sm:p-4"
    >
      {/* 标题栏 + 单个「导出 Excel」按钮（已移除重复 CSV 导出按钮） */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileSpreadsheet className="h-4 w-4 shrink-0 text-budu-600" />
          <h3 className="truncate text-sm font-bold text-slate-800">单店周期查看与导出</h3>
        </div>
        <button
          type="button"
          data-testid="history-export-xlsx-btn"
          disabled={exporting || !storeKey || from > to}
          onClick={handleExportExcel}
          className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1.5 rounded-xl bg-budu-500 px-3.5 text-xs font-bold text-white shadow-sm transition active:scale-[0.99] active:opacity-90 disabled:opacity-50"
        >
          <Download className="h-4 w-4 shrink-0" />
          <span>{exporting ? '导出中…' : '导出 Excel (.xlsx)'}</span>
        </button>
      </div>

      {/* 门店选择 + 库存/现金明细分段切换 */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <select
          aria-label="选择周期查看门店"
          data-testid="history-store-select"
          value={storeKey}
          onChange={(e) => setStoreKey(e.target.value)}
          className="h-11 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm font-bold text-slate-800 outline-none focus:border-budu-400 focus:bg-white"
        >
          {stores.map((s) => {
            const k = s.storeKey || s.key
            return (
              <option key={k} value={k}>
                {s.storeName || s.name}
              </option>
            )
          })}
        </select>

        <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
          {[
            { key: 'inventory', label: '库存明细', icon: ClipboardList },
            { key: 'cash', label: '现金明细', icon: Banknote },
          ].map((opt) => {
            const Icon = opt.icon
            const active = viewType === opt.key
            return (
              <button
                key={opt.key}
                type="button"
                data-testid={`history-type-${opt.key}`}
                onClick={() => setViewType(opt.key)}
                className={`inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg text-xs font-bold transition ${
                  active ? 'bg-white text-budu-600 shadow-sm' : 'text-slate-500'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{opt.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* 快捷周期胶囊：近7天 / 本月 / 上月 / 自定义 */}
      <div className="grid grid-cols-4 gap-1.5">
        {[
          { key: '7d', label: '近7天' },
          { key: 'this_month', label: '本月' },
          { key: 'last_month', label: '上月' },
          { key: 'custom', label: '自定义' },
        ].map((p) => {
          const active = preset === p.key
          return (
            <button
              key={p.key}
              type="button"
              data-testid={`history-preset-${p.key}`}
              onClick={() => handleSelectPreset(p.key)}
              className={`min-h-11 whitespace-nowrap rounded-xl border text-xs font-bold transition ${
                active
                  ? 'border-budu-500 bg-budu-50 text-budu-700'
                  : 'border-slate-200 bg-white text-slate-600 active:bg-slate-50'
              }`}
            >
              {p.label}
            </button>
          )
        })}
      </div>

      {/* 自定义日期选择 */}
      {preset === 'custom' && (
        <div className="grid grid-cols-1 gap-2 min-[380px]:grid-cols-2">
          <label className="block min-w-0 space-y-1">
            <span className="block text-[11px] font-semibold text-slate-500">开始日期</span>
            <input
              type="date"
              data-testid="history-from-input"
              max={today}
              value={from}
              onChange={(e) => e.target.value && setFrom(e.target.value)}
              className="h-11 w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-800 outline-none focus:border-budu-400 focus:bg-white sm:text-sm"
            />
          </label>
          <label className="block min-w-0 space-y-1">
            <span className="block text-[11px] font-semibold text-slate-500">结束日期</span>
            <input
              type="date"
              data-testid="history-to-input"
              max={today}
              value={to}
              onChange={(e) => e.target.value && setTo(e.target.value)}
              className="h-11 w-full min-w-0 rounded-xl border border-slate-200 bg-slate-50 px-2.5 text-xs font-semibold text-slate-800 outline-none focus:border-budu-400 focus:bg-white sm:text-sm"
            />
          </label>
        </div>
      )}

      {/* 当前周期范围信息与刷新 */}
      <div className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
        <div className="flex min-w-0 items-center gap-1.5 tabular-nums">
          <CalendarDays className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">
            {from} 至 {to}
            {spanDays > 0 ? `（共 ${spanDays} 天）` : ''}
          </span>
        </div>
        <button
          type="button"
          aria-label="刷新周期预览"
          onClick={() => fetchPreview(storeKey, from, to, viewType)}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 active:bg-slate-200/60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <div
          data-testid="history-preview-error"
          className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs font-medium text-rose-700"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      )}

      {loading && !preview && (
        <div className="py-10 text-center text-xs text-slate-400">正在加载周期在线预览…</div>
      )}

      {/* ================= 库存周期在线预览 ================= */}
      {viewType === 'inventory' && invData && (
        <div className="space-y-2.5">
          {/* 过滤胶囊 + 全部展开/收起 + 日期排序切换 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="history-inv-filter-all"
                onClick={() => handleSelectItemFilter('all')}
                className={`inline-flex min-h-10 items-center gap-1 rounded-full px-3 text-xs font-bold transition ${
                  itemFilter === 'all'
                    ? 'bg-slate-800 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                全部品项 ({invCounts.total})
              </button>
              <button
                type="button"
                data-testid="history-inv-filter-alert"
                onClick={() => handleSelectItemFilter('alert')}
                className={`inline-flex min-h-10 items-center gap-1 rounded-full px-3 text-xs font-bold transition ${
                  itemFilter === 'alert'
                    ? 'bg-rose-500 text-white shadow-sm'
                    : 'bg-rose-50 text-rose-600'
                }`}
              >
                <Filter className="h-3 w-3" />
                仅看缺货/偏低 ({invCounts.alert})
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {visibleCategories.length > 0 && (
                <button
                  type="button"
                  data-testid="history-inv-toggle-all-cats"
                  onClick={handleToggleAllCategories}
                  className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-600 active:bg-slate-50"
                >
                  {allCategoriesExpanded ? (
                    <>
                      <ChevronsDownUp className="h-3.5 w-3.5 text-slate-400" />
                      <span>全部收起</span>
                    </>
                  ) : (
                    <>
                      <ChevronsUpDown className="h-3.5 w-3.5 text-slate-400" />
                      <span>全部展开</span>
                    </>
                  )}
                </button>
              )}

              <button
                type="button"
                data-testid="history-inv-order-toggle"
                onClick={() => setDateOrder((o) => (o === 'desc' ? 'asc' : 'desc'))}
                className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-600 active:bg-slate-50"
              >
                <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" />
                <span>{dateOrder === 'desc' ? '最新在前' : '按时间正序'}</span>
              </button>
            </div>
          </div>

          {visibleCategories.length === 0 ? (
            <div
              data-testid="history-inv-empty"
              className="rounded-xl border border-dashed border-slate-200 px-4 py-10 text-center text-xs text-slate-400"
            >
              {itemFilter === 'alert' ? '该周期内暂无缺货或偏低品项' : '该门店暂无启用的盘点品项'}
            </div>
          ) : (
            <div
              data-testid="history-inventory-scroll"
              className="w-full max-w-full max-h-[65dvh] overflow-auto overscroll-contain rounded-xl border border-slate-200/80 sm:max-h-[68vh]"
            >
              <table className="w-max min-w-full border-separate border-spacing-0 text-xs">
                <thead>
                  <tr>
                    <th className="sticky top-0 left-0 z-30 w-[138px] min-w-[138px] max-w-[152px] border-b border-r border-slate-200 bg-slate-50 px-2.5 py-2 text-left text-[11px] font-bold text-slate-600 shadow-[4px_0_8px_-4px_rgba(15,23,42,0.12)]">
                      品项 / 单位
                    </th>
                    {orderedDates.map((d) => {
                      const { md, wk } = formatDateHead(d)
                      const meta = invData.sheetsByDate?.[d] || { status: 'none', counterName: '' }
                      const shortCounter = meta.status === 'submitted'
                        ? (meta.counterName || '已盘').slice(0, 4)
                        : meta.status === 'draft'
                          ? '草稿'
                          : '未盘'
                      return (
                        <th
                          key={d}
                          data-testid={`history-inv-date-col-${d}`}
                          className="sticky top-0 z-20 min-w-[66px] border-b border-r border-slate-200/90 bg-slate-50 px-2 py-2 text-center last:border-r-0"
                        >
                          <div className="whitespace-nowrap font-bold tabular-nums text-slate-700">{md}</div>
                          <div className="text-[10px] font-medium text-slate-400">{wk}</div>
                          <div
                            className={`mt-0.5 truncate text-[10px] font-semibold ${
                              meta.status === 'submitted'
                                ? 'text-emerald-700'
                                : meta.status === 'draft'
                                  ? 'text-amber-600'
                                  : 'text-slate-300'
                            }`}
                            title={meta.counterName || shortCounter}
                          >
                            {shortCounter}
                          </div>
                        </th>
                      )
                    })}
                  </tr>
                </thead>
                <tbody>
                  {visibleCategories.map((cat) => (
                    <CategoryMatrixRows
                      key={cat.id}
                      cat={cat}
                      orderedDates={orderedDates}
                      expanded={isCategoryExpanded(cat.id)}
                      onToggle={() => handleToggleCategory(cat.id)}
                      showSumRow={Boolean(cat.showSum) && itemFilter === 'all'}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 色标图例 */}
          <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-400">
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded bg-rose-100 ring-1 ring-rose-300" /> 缺货
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded bg-sky-100 ring-1 ring-sky-300" /> 偏低
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded bg-slate-100 ring-1 ring-slate-200" /> 正常 / 充足
            </span>
            <span className="ml-auto">表格可左右滑动查看各日数据</span>
          </div>
        </div>
      )}

      {/* ================= 现金周期在线预览 ================= */}
      {viewType === 'cash' && cashData && (
        <div className="space-y-3">
          {/* 顶部 3 格紧凑汇总条 */}
          <div
            data-testid="history-cash-summary"
            className="grid grid-cols-3 gap-2"
          >
            <div className="rounded-xl bg-slate-50 px-2.5 py-2.5 text-center">
              <p className="text-[11px] font-semibold text-slate-500">已盘天数</p>
              <p className="mt-1 text-base font-extrabold tabular-nums text-slate-800">
                {cashData.summary?.recordedDays ?? 0} 天
              </p>
              <p className="mt-0.5 text-[10px] text-slate-400">
                双班 {cashData.summary?.completedDays ?? 0} 天
              </p>
            </div>

            <div className="rounded-xl bg-slate-50 px-2.5 py-2.5 text-center">
              <p className="text-[11px] font-semibold text-slate-500">累计净差额</p>
              <p
                className={`mt-1 truncate text-base font-extrabold tabular-nums ${
                  (cashData.summary?.totalDiffCents || 0) > 0
                    ? 'text-emerald-600'
                    : (cashData.summary?.totalDiffCents || 0) < 0
                      ? 'text-rose-600'
                      : 'text-slate-600'
                }`}
              >
                {formatYuan(cashData.summary?.totalDiffCents ?? 0, { signed: true })}
              </p>
              <p className="mt-0.5 text-[10px] text-slate-400">晚班 − 早班</p>
            </div>

            <div className="rounded-xl bg-slate-50 px-2.5 py-2.5 text-center">
              <p className="text-[11px] font-semibold text-slate-500">有差额天数</p>
              <p className="mt-1 text-base font-extrabold tabular-nums text-slate-800">
                {cashData.summary?.diffDays ?? 0} 天
              </p>
              <p className="mt-0.5 text-[10px] text-slate-400">非零差额日</p>
            </div>
          </div>

          {(cashData.rows || []).length === 0 ? (
            <div
              data-testid="history-cash-empty"
              className="rounded-xl border border-dashed border-slate-200 px-4 py-10 text-center text-xs text-slate-400"
            >
              该周期内暂无现金盘点记录
            </div>
          ) : (
            <div className="space-y-2">
              {cashData.rows.map((r) => {
                const { md, wk } = formatDateHead(r.date)
                const open = Boolean(expandedDates[r.date])
                const diff = r.diffCents
                const diffCls = diff === null || diff === undefined
                  ? 'bg-slate-100 text-slate-400'
                  : diff > 0
                    ? 'bg-emerald-50 text-emerald-700'
                    : diff < 0
                      ? 'bg-rose-50 text-rose-600'
                      : 'bg-slate-100 text-slate-600'
                return (
                  <div
                    key={r.date}
                    data-testid={`history-cash-card-${r.date}`}
                    className="overflow-hidden rounded-2xl border border-slate-100 bg-slate-50/50"
                  >
                    <button
                      type="button"
                      data-testid={`history-cash-toggle-${r.date}`}
                      onClick={() => toggleCashDate(r.date)}
                      className="flex min-h-12 w-full flex-col gap-1.5 px-3 py-2.5 text-left transition active:bg-slate-100/70"
                    >
                      <div className="flex w-full items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-extrabold tabular-nums text-slate-800">
                            {md} {wk}
                          </span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${
                              r.status === 'completed'
                                ? 'bg-emerald-50 text-emerald-700'
                                : r.status === 'opening_only'
                                  ? 'bg-amber-50 text-amber-700'
                                  : 'bg-indigo-50 text-indigo-700'
                            }`}
                          >
                            {r.status === 'completed' ? '双班完成' : r.status === 'opening_only' ? '仅早班' : '仅晚班'}
                          </span>
                        </div>
                        <ChevronDown
                          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs tabular-nums">
                        <span className="text-slate-600">
                          早 <strong className="text-slate-800">{formatYuan(r.openingCents)}</strong>
                        </span>
                        <span className="text-slate-300">·</span>
                        <span className="text-slate-600">
                          晚 <strong className="text-slate-800">{formatYuan(r.closingCents)}</strong>
                        </span>
                        {diff !== null && diff !== undefined && (
                          <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-extrabold ${diffCls}`}>
                            差 {formatYuan(diff, { signed: true })}
                          </span>
                        )}
                      </div>

                      {r.diffReason && (
                        <p className="truncate text-[11px] text-slate-500">
                          原因：{r.diffReason}
                        </p>
                      )}
                    </button>

                    {open && (
                      <div
                        data-testid={`history-cash-detail-${r.date}`}
                        className="space-y-2.5 border-t border-slate-200/70 bg-white px-3 py-3"
                      >
                        <ShiftBreakdownBlock
                          title="早班开档"
                          icon={Sun}
                          iconCls="text-amber-600"
                          cents={r.openingCents}
                          breakdown={r.openingBreakdown}
                          userName={r.openingUserName}
                          submittedAt={r.openingSubmittedAt}
                        />
                        <ShiftBreakdownBlock
                          title="晚班闭店"
                          icon={Moon}
                          iconCls="text-indigo-600"
                          cents={r.closingCents}
                          breakdown={r.closingBreakdown}
                          userName={r.closingUserName}
                          submittedAt={r.closingSubmittedAt}
                        />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function CategoryMatrixRows({ cat, orderedDates, expanded, onToggle, showSumRow }) {
  return (
    <>
      {/* 分类标题行（左侧 sticky 固定展开/收起按钮；收起时 showSum 分类直接展示每日合计） */}
      <tr data-testid={`history-inv-cat-row-${cat.code}`}>
        <td className="sticky left-0 z-10 w-[138px] min-w-[138px] max-w-[152px] border-b border-r border-slate-200 bg-slate-100 px-2 py-1 shadow-[4px_0_8px_-4px_rgba(15,23,42,0.12)]">
          <button
            type="button"
            data-testid={`history-inv-cat-toggle-${cat.code}`}
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex min-h-10 w-full items-center gap-1.5 rounded-lg px-1 py-1 text-left transition active:bg-slate-200/70"
          >
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-600" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-extrabold text-slate-800" title={cat.name}>
                {cat.name}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1">
                <span className="text-[10px] font-medium text-slate-500 tabular-nums">
                  {cat.items.length} 项
                </span>
                {cat.alertCount > 0 && (
                  <span
                    data-testid={`history-inv-cat-alert-${cat.code}`}
                    className="rounded bg-rose-100 px-1 py-0.5 text-[9px] font-extrabold leading-none text-rose-600 tabular-nums"
                  >
                    异常 {cat.alertCount}
                  </span>
                )}
              </div>
            </div>
          </button>
        </td>
        {orderedDates.map((d) => {
          if (!expanded && cat.showSum) {
            const sum = cat.sumsByDate?.[d]
            return (
              <td
                key={d}
                data-testid={`history-inv-cat-collapsed-sum-${cat.code}-${d}`}
                className={`border-b border-r border-slate-200/70 px-1.5 py-2 text-center tabular-nums last:border-r-0 ${
                  sum !== null && sum !== undefined
                    ? 'bg-amber-50/75 font-extrabold text-amber-900'
                    : 'bg-slate-100/80 text-slate-300'
                }`}
              >
                {sum !== null && sum !== undefined ? sum : '—'}
              </td>
            )
          }
          if (!expanded) {
            let outCnt = 0
            let lowCnt = 0
            for (const it of cat.items) {
              const sev = it.valuesByDate?.[d]?.severity
              if (sev === 'out') outCnt += 1
              else if (sev === 'low') lowCnt += 1
            }
            return (
              <td
                key={d}
                className="border-b border-r border-slate-200/70 bg-slate-100/80 px-1.5 py-2 text-center text-[10px] tabular-nums last:border-r-0"
              >
                {outCnt > 0 ? (
                  <span className="rounded bg-rose-100 px-1 py-0.5 font-bold text-rose-600">缺{outCnt}</span>
                ) : lowCnt > 0 ? (
                  <span className="rounded bg-sky-100 px-1 py-0.5 font-bold text-sky-700">低{lowCnt}</span>
                ) : (
                  <span className="text-slate-300">—</span>
                )}
              </td>
            )
          }
          return (
            <td key={d} className="border-b border-r border-slate-200/70 bg-slate-100/80 px-2 py-1.5 last:border-r-0" />
          )
        })}
      </tr>

      {/* 展开后展示品项明细行 */}
      {expanded && cat.items.map((it) => (
        <tr key={it.id} data-testid={`history-inv-row-${it.id}`}>
          <td className="sticky left-0 z-10 w-[138px] min-w-[138px] max-w-[152px] border-b border-r border-slate-200/80 bg-white px-2.5 py-2 shadow-[4px_0_8px_-4px_rgba(15,23,42,0.12)]">
            <div className="truncate text-xs font-semibold text-slate-800" title={it.name}>
              {it.name}
            </div>
            <div className="text-[10px] text-slate-400">
              {it.inputType === 'level' ? '三档' : (it.unit || '数量')}
            </div>
          </td>
          {orderedDates.map((d) => {
            const cell = it.valuesByDate?.[d] || { value: null, text: '—', severity: 'empty' }
            return (
              <td
                key={d}
                className={`border-b border-r border-slate-100 px-1.5 py-2 text-center tabular-nums last:border-r-0 ${cellSeverityCls(cell.severity)}`}
              >
                {cell.text}
              </td>
            )
          })}
        </tr>
      ))}

      {/* 展开且 showSum 时底部展示加粗合计行 */}
      {expanded && showSumRow && (
        <tr data-testid={`history-inv-sum-${cat.code}`}>
          <td className="sticky left-0 z-10 border-b border-r border-slate-200 bg-amber-50/95 px-2.5 py-1.5 text-[11px] font-extrabold text-amber-800 shadow-[4px_0_8px_-4px_rgba(15,23,42,0.12)]">
            {cat.name} · 合计
          </td>
          {orderedDates.map((d) => {
            const sum = cat.sumsByDate?.[d]
            return (
              <td
                key={d}
                className="border-b border-r border-slate-100 bg-amber-50/50 px-1.5 py-1.5 text-center font-extrabold tabular-nums text-amber-900 last:border-r-0"
              >
                {sum !== null && sum !== undefined ? sum : '—'}
              </td>
            )
          })}
        </tr>
      )}
    </>
  )
}

function ShiftBreakdownBlock({ title, icon: Icon, iconCls, cents, breakdown, userName, submittedAt }) {
  const hasData = cents !== null && cents !== undefined
  return (
    <div className="space-y-1.5 rounded-xl bg-slate-50/70 p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
        <span className="inline-flex items-center gap-1 font-bold text-slate-700">
          <Icon className={`h-3.5 w-3.5 ${iconCls}`} />
          {title}
          <span className="tabular-nums text-slate-900">{hasData ? formatYuan(cents) : '未盘'}</span>
        </span>
        {hasData && (
          <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
            <UserRound className="h-3 w-3 text-slate-400" />
            {userName || '未知'}
            {submittedAt ? ` · ${formatTimeHM(submittedAt)}` : ''}
          </span>
        )}
      </div>

      {hasData && breakdown ? (
        <div className="grid grid-cols-3 gap-1.5">
          {CASH_DENOMINATIONS.map((denom) => {
            const count = Number(breakdown[String(denom)] || 0)
            return (
              <div
                key={denom}
                className={`rounded-lg px-2 py-1 text-[11px] tabular-nums ${
                  count > 0
                    ? 'bg-white font-bold text-slate-800 ring-1 ring-slate-200/80'
                    : 'bg-slate-100/70 text-slate-400'
                }`}
              >
                ¥{denom} × {count}
              </div>
            )
          })}
        </div>
      ) : (
        <p className="text-[11px] text-slate-400">当日该班次尚未提交点钞</p>
      )}
    </div>
  )
}
