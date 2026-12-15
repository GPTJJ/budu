import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Banknote,
  CalendarDays,
  CalendarRange,
  CheckCircle2,
  ChevronRight,
  RefreshCw,
  Truck,
} from 'lucide-react'
import { api } from '../../utils/api'
import { hasInventoryTransferAll } from '../../../shared/accountPermissions'
import { buildTransferPrefillPayload } from './dailyInventoryReplenishment'
import DailyInventoryHistoryPreview from './DailyInventoryHistoryPreview'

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

function formatYuanCompact(cents, { signed = false } = {}) {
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

export default function DailyInventoryOverviewTab({
  user,
  onJumpToStore,
  onJumpToCash,
  canCreateTransfer = false,
  onCreateTransfer,
}) {
  const [date, setDate] = useState(shanghaiTodayStr())
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [alertFilter, setAlertFilter] = useState('all') // 'all' | 'out' | 'low'
  const [focusStoreRequest, setFocusStoreRequest] = useState(null)
  const historySectionRef = useRef(null)

  const canTransferForStore = (targetStoreKey) => {
    if (!canCreateTransfer || !onCreateTransfer) return false
    if (hasInventoryTransferAll(user)) return true
    return Array.isArray(user?.storeKeys) && user.storeKeys.includes(targetStoreKey)
  }

  const load = useCallback(async (targetDate) => {
    setLoading(true)
    setError('')
    try {
      const res = await api(`/v2/daily-inventory/overview?date=${encodeURIComponent(targetDate)}`)
      setData(res)
    } catch (e) {
      setError(e.message || '加载盘点总览失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load(date)
  }, [date, load])

  const handleJumpToHistory = (targetStoreKey) => {
    setFocusStoreRequest({ storeKey: targetStoreKey, seq: Date.now() })
    requestAnimationFrame(() => {
      historySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  const handleGenerateTransfer = (storeSummary) => {
    if (!storeSummary || !canTransferForStore(storeSummary.storeKey)) return
    const storeAlerts = (data?.alerts || []).filter((a) => a.storeKey === storeSummary.storeKey)
    const payload = buildTransferPrefillPayload({
      storeKey: storeSummary.storeKey,
      storeName: storeSummary.storeName,
      date: data?.date || date,
      alertEntries: storeAlerts,
    })
    if (payload.items.length === 0) return
    onCreateTransfer(payload)
  }

  const allAlerts = data?.alerts || []
  const alerts = allAlerts.filter((a) => alertFilter === 'all' || a.severity === alertFilter)
  const storesWithTransferableAlerts = (data?.stores || []).filter(
    (s) => s.transferableAlertCount > 0 && canTransferForStore(s.storeKey),
  )

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4 pb-28">
      {/* 顶部日期选择 */}
      <div className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm">
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <CalendarDays className="h-4 w-4 shrink-0 text-budu-500" />
          <span className="shrink-0 text-xs font-semibold text-slate-500">查看日期</span>
          <input
            type="date"
            max={shanghaiTodayStr()}
            value={date}
            onChange={(e) => e.target.value && setDate(e.target.value)}
            className="h-11 min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 text-sm font-semibold text-slate-800 outline-none focus:border-budu-400 focus:bg-white"
          />
        </label>
        <button
          type="button"
          onClick={() => load(date)}
          className="inline-flex h-11 items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-600 active:bg-slate-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {error && <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-600">{error}</div>}

      {/* 多店完成状态卡片 */}
      <section className="space-y-2.5">
        <h3 className="px-1 text-xs font-bold text-slate-400">门店盘点完成度（点击查看明细或直接生成补货调拨单）</h3>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {(data?.stores || []).map((s) => {
            const hasAlerts = s.outCount > 0 || s.lowCount > 0
            const transferableCount = Number(s.transferableAlertCount || 0)
            const allowedTransfer = canTransferForStore(s.storeKey)
            return (
              <div
                key={s.storeKey}
                data-testid={`overview-store-card-${s.storeKey}`}
                className="flex flex-col rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm"
              >
                <button
                  type="button"
                  onClick={() => onJumpToStore?.(s.storeKey, date)}
                  className="w-full text-left transition active:opacity-80"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[15px] font-bold text-slate-800">{s.storeName}</span>
                    {s.status === 'submitted' ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-700">
                        <CheckCircle2 className="h-3 w-3" />已提交
                      </span>
                    ) : s.status === 'draft' ? (
                      <span className="shrink-0 rounded-lg bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">草稿中</span>
                    ) : (
                      <span className="shrink-0 rounded-lg bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500">未盘点</span>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <span className="tabular-nums">进度 {s.filledCount}/{s.totalItems}</span>
                    {s.counterName && <span>· {s.counterName}</span>}
                    <span className="ml-auto inline-flex items-center text-[11px] font-semibold text-budu-600">
                      详情 <ChevronRight className="h-3.5 w-3.5" />
                    </span>
                  </div>
                  {hasAlerts && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                      {s.outCount > 0 && <span className="rounded bg-rose-50 px-1.5 py-0.5 font-bold text-rose-600">缺货 {s.outCount}</span>}
                      {s.lowCount > 0 && <span className="rounded bg-sky-50 px-1.5 py-0.5 font-bold text-sky-700">偏低 {s.lowCount}</span>}
                      {s.nonTransferableAlertCount > 0 && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-500">
                          非调拨 {s.nonTransferableAlertCount}
                        </span>
                      )}
                    </div>
                  )}
                  {Object.keys(s.catSums || {}).length > 0 && s.filledCount > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 border-t border-slate-50 pt-2 text-[11px] text-slate-500">
                      {Object.entries(s.catSums).map(([k, v]) => (
                        <span key={k} className="rounded bg-slate-50 px-1.5 py-0.5 tabular-nums">
                          {k} <strong className="text-slate-700">{v}</strong>
                        </span>
                      ))}
                    </div>
                  )}
                </button>

                {/* 门店每日现金盘点状态条（点击直达现金盘点 Tab） */}
                {(() => {
                  const cash = s.cash || { status: 'none' }
                  const diff = cash.diffCents
                  const diffBadgeCls = diff > 0
                    ? 'text-emerald-700 bg-emerald-50'
                    : diff < 0
                      ? 'text-rose-600 bg-rose-50'
                      : 'text-slate-600 bg-slate-100'
                  return (
                    <button
                      type="button"
                      data-testid={`overview-cash-row-${s.storeKey}`}
                      onClick={() => onJumpToCash?.(s.storeKey, date)}
                      className="mt-2.5 flex min-h-11 w-full flex-col justify-center rounded-xl border border-slate-100 bg-slate-50/80 px-2.5 py-2 text-left transition active:bg-slate-100"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 tabular-nums">
                          <Banknote className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                          <span className="font-bold text-slate-700">现金：</span>
                          {cash.status === 'completed' ? (
                            <>
                              <span className="text-slate-600">早 {formatYuanCompact(cash.openingCents)}</span>
                              <span className="text-slate-300">·</span>
                              <span className="text-slate-600">晚 {formatYuanCompact(cash.closingCents)}</span>
                              <span className={`rounded px-1.5 py-0.5 font-bold ${diffBadgeCls}`}>
                                差 {formatYuanCompact(diff, { signed: true })}
                              </span>
                            </>
                          ) : cash.status === 'opening_only' ? (
                            <span className="text-amber-700 font-semibold">
                              早 {formatYuanCompact(cash.openingCents)} · 晚班待盘
                            </span>
                          ) : cash.status === 'closing_only' ? (
                            <span className="text-indigo-700 font-semibold">
                              早班待盘 · 晚 {formatYuanCompact(cash.closingCents)}
                            </span>
                          ) : (
                            <span className="text-slate-400">未盘</span>
                          )}
                        </div>
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      </div>
                      {cash.diffReason && (
                        <p className="mt-1 truncate pl-5 text-[11px] text-slate-500">
                          原因：{cash.diffReason}
                        </p>
                      )}
                    </button>
                  )
                })()}

                {/* 周期明细快捷入口 */}
                <button
                  type="button"
                  data-testid={`overview-history-btn-${s.storeKey}`}
                  onClick={() => handleJumpToHistory(s.storeKey)}
                  className="mt-2 flex min-h-11 w-full items-center justify-between rounded-xl border border-slate-100 bg-white px-2.5 text-xs font-semibold text-slate-600 transition active:bg-slate-50"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <CalendarRange className="h-3.5 w-3.5 text-budu-500" />
                    <span>周期明细（近7天库存与现金）</span>
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                </button>

                {hasAlerts && (
                  <div className="mt-3 border-t border-slate-100 pt-2.5">
                    {transferableCount > 0 && allowedTransfer ? (
                      <button
                        type="button"
                        data-testid={`overview-transfer-btn-${s.storeKey}`}
                        onClick={() => handleGenerateTransfer(s)}
                        className="flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-budu-500 px-3 text-xs font-bold text-white shadow-sm transition active:scale-[0.99] active:opacity-90"
                      >
                        <Truck className="h-4 w-4 shrink-0" />
                        <span>生成补货调拨单（可补 {transferableCount} 项）</span>
                        <ArrowRight className="h-3.5 w-3.5 shrink-0" />
                      </button>
                    ) : transferableCount === 0 ? (
                      <button
                        type="button"
                        disabled
                        data-testid={`overview-transfer-disabled-${s.storeKey}`}
                        className="flex min-h-11 w-full cursor-not-allowed items-center justify-center rounded-xl bg-slate-100 px-3 text-xs font-semibold text-slate-400"
                      >
                        暂无可走门店调拨的预警项
                      </button>
                    ) : null}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>

      {/* 缺货与偏低汇总红榜 */}
      <section className="overflow-hidden rounded-2xl border border-slate-100 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-3">
          <div className="flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4 text-rose-500" />
            <h3 className="text-sm font-bold text-slate-800">缺货与偏低预警汇总</h3>
          </div>
          <div className="flex gap-1">
            {[
              { key: 'all', label: `全部 (${allAlerts.length})` },
              { key: 'out', label: '仅缺货' },
              { key: 'low', label: '仅偏低' },
            ].map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setAlertFilter(f.key)}
                className={`min-h-9 rounded-full px-2.5 text-[11px] font-semibold ${
                  alertFilter === f.key ? 'bg-rose-500 text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {/* 预警汇总区一键发起补货调拨快捷条 */}
        {storesWithTransferableAlerts.length > 0 && (
          <div
            data-testid="overview-alerts-transfer-bar"
            className="flex flex-wrap items-center gap-2 border-b border-slate-100 bg-budu-50/50 px-3.5 py-2.5"
          >
            <span className="text-[11px] font-bold text-budu-700">快捷补货：</span>
            {storesWithTransferableAlerts.map((s) => (
              <button
                key={s.storeKey}
                type="button"
                data-testid={`overview-alerts-transfer-btn-${s.storeKey}`}
                onClick={() => handleGenerateTransfer(s)}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-budu-500 px-3 text-xs font-bold text-white shadow-sm active:opacity-90"
              >
                <Truck className="h-3.5 w-3.5 shrink-0" />
                <span>生成补货调拨单 · {s.storeName}（{s.transferableAlertCount}）</span>
              </button>
            ))}
          </div>
        )}

        {alerts.length === 0 ? (
          <p className="px-4 py-8 text-center text-xs text-slate-400">当日暂无缺货或偏低预警项</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {alerts.map((a) => {
              const rep = a.replenishment
              const isOut = a.severity === 'out'
              return (
                <div
                  key={`${a.storeKey}-${a.itemId}`}
                  data-testid={`overview-alert-row-${a.storeKey}-${a.itemId}`}
                  className="flex items-start justify-between gap-2.5 px-3.5 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="break-words text-sm font-semibold text-slate-800">{a.itemName}</p>
                      {rep?.transferable ? (
                        <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700">
                          可调拨
                        </span>
                      ) : (
                        <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-400">
                          {rep?.nonTransferReason || '不可调拨'}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-400">
                      {a.storeName} · {a.categoryName}
                      {rep?.transferable && a.inventoryItem?.name && a.inventoryItem.name !== a.itemName
                        ? ` · SKU：${a.inventoryItem.name}`
                        : ''}
                    </p>
                    {rep?.suggestionLabel && (
                      <p className={`mt-1 text-xs font-bold ${isOut ? 'text-rose-600' : 'text-sky-700'}`}>
                        {rep.suggestionLabel}
                      </p>
                    )}
                  </div>
                  <span className={`shrink-0 rounded-lg px-2 py-1 text-xs font-bold tabular-nums ${
                    isOut ? 'bg-rose-100 text-rose-600' : 'bg-sky-100 text-sky-700'
                  }`}>
                    {a.valueText}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 单店周期查看与导出（库存矩阵 + 现金按日卡片 + 仅导出 Excel） */}
      <DailyInventoryHistoryPreview
        stores={data?.stores || []}
        focusStoreRequest={focusStoreRequest}
        sectionRef={historySectionRef}
      />
    </div>
  )
}
