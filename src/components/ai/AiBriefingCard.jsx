import { useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronUp, RefreshCw, Sparkles } from 'lucide-react'

function formatYuan(value, masked) {
  if (masked) return '****'
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
  const num = Number(value)
  return `¥${num.toLocaleString('zh-CN', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`
}

function formatPctBadge(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) return null
  const num = Number(pct)
  const up = num >= 0
  return {
    text: `${up ? '+' : ''}${num.toFixed(1)}%`,
    cls: up ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700',
  }
}

const SEVERITY_STYLE = {
  high: 'border-rose-200/80 bg-rose-50/70 text-rose-800 hover:bg-rose-100/70',
  medium: 'border-amber-200/80 bg-amber-50/70 text-amber-800 hover:bg-amber-100/70',
  info: 'border-sky-200/80 bg-sky-50/70 text-sky-800 hover:bg-sky-100/70',
}

const SEVERITY_DOT = {
  high: 'bg-rose-500',
  medium: 'bg-amber-500',
  info: 'bg-sky-500',
}

export default function AiBriefingCard({
  briefing = null,
  loading = false,
  error = '',
  mode = 't1',
  onModeChange,
  onRefresh,
  onDeepDive,
  privacyMode = false,
}) {
  const [collapsed, setCollapsed] = useState(false)

  // 首帧尚未拉取或无任何可见版块时静默不渲染，消除空壳闪烁。
  if (!loading && !error && (!briefing || !briefing.hasAnySection)) {
    return null
  }

  const sections = briefing?.sections || {}
  const sales = sections.sales
  const inventoryCash = sections.inventoryCash
  const stockAlerts = sections.stockAlerts
  const miniprogram = sections.miniprogram
  const approvals = sections.approvals
  const anomalies = Array.isArray(briefing?.anomalies) ? briefing.anomalies.slice(0, 4) : []
  const pctBadge = sales?.available ? formatPctBadge(sales.compareRevenuePct) : null
  const masked = Boolean(privacyMode)

  const hasOpsAlertsTile = Boolean(approvals || stockAlerts)

  return (
    <div
      data-testid="ai-briefing-card"
      className="w-full overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-[0_1px_3px_rgba(15,23,42,0.04)]"
    >
      {/* 顶栏 */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-budu-500" />
          <span className="truncate text-[12.5px] font-semibold text-ink">经营晨报</span>
          {briefing?.date && (
            <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-ink-tertiary">
              {briefing.date.slice(5)}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-[10.5px] font-medium">
            <button
              type="button"
              data-testid="ai-briefing-mode-t1"
              onClick={() => onModeChange?.('t1')}
              className={`rounded-md px-2 py-0.5 transition ${
                mode === 't1' ? 'bg-white text-ink shadow-xs' : 'text-ink-tertiary hover:text-ink'
              }`}
            >
              昨日
            </button>
            <button
              type="button"
              data-testid="ai-briefing-mode-t0"
              onClick={() => onModeChange?.('t0')}
              className={`rounded-md px-2 py-0.5 transition ${
                mode === 't0' ? 'bg-white text-ink shadow-xs' : 'text-ink-tertiary hover:text-ink'
              }`}
            >
              今日
            </button>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => onRefresh?.()}
            className="grid h-6 w-6 place-items-center rounded-md text-ink-tertiary transition hover:bg-slate-100 hover:text-ink disabled:opacity-50"
            aria-label="刷新经营晨报"
            title="强制刷新"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="grid h-6 w-6 place-items-center rounded-md text-ink-tertiary transition hover:bg-slate-100 hover:text-ink"
            aria-label={collapsed ? '展开经营晨报' : '折叠经营晨报'}
            title={collapsed ? '展开' : '折叠'}
          >
            {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="space-y-2.5 p-3">
          {error ? (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-800">
              <span className="min-w-0 truncate">{error}</span>
              <button
                type="button"
                onClick={() => onRefresh?.()}
                className="shrink-0 rounded-md bg-white px-2 py-0.5 font-semibold text-amber-800 shadow-xs hover:bg-amber-100/60"
              >
                重试
              </button>
            </div>
          ) : loading && !briefing ? (
            <div className="grid grid-cols-2 gap-2">
              <div className="h-[62px] animate-pulse rounded-xl bg-slate-100/80" />
              <div className="h-[62px] animate-pulse rounded-xl bg-slate-100/80" />
            </div>
          ) : (
            <>
              {/* 核心指标 2 列紧凑网格（仅渲染后端返回的非空版块） */}
              <div className="grid grid-cols-2 gap-2">
                {sales && (
                  <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50/70 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-[10.5px] font-medium text-ink-tertiary">营收实收</span>
                      {pctBadge && (
                        <span className={`shrink-0 rounded px-1 py-0.2 text-[9.5px] font-semibold tabular-nums ${pctBadge.cls}`}>
                          {pctBadge.text}
                        </span>
                      )}
                    </div>
                    {sales.available === false ? (
                      <p className="mt-1 text-[11px] text-ink-tertiary">暂不可用</p>
                    ) : (
                      <>
                        <p className="mt-0.5 truncate text-[14px] font-bold leading-tight tabular-nums text-ink">
                          {formatYuan(sales.revenueYuan, masked)}
                        </p>
                        <p className="mt-0.5 truncate text-[10px] tabular-nums text-ink-tertiary">
                          {sales.orderCount ?? '—'} 单
                          {sales.topStore ? ` · 榜首 ${sales.topStore.storeName}` : ` · ${sales.scopeLabel || ''}`}
                        </p>
                      </>
                    )}
                  </div>
                )}

                {inventoryCash && (
                  <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50/70 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-[10.5px] font-medium text-ink-tertiary">盘点与现金</span>
                      {inventoryCash.available !== false && inventoryCash.cashDiffStores > 0 && (
                        <span className="shrink-0 rounded bg-rose-50 px-1 py-0.2 text-[9.5px] font-semibold text-rose-700">
                          差额
                        </span>
                      )}
                    </div>
                    {inventoryCash.available === false ? (
                      <p className="mt-1 text-[11px] text-ink-tertiary">暂不可用</p>
                    ) : (
                      <>
                        <p className="mt-0.5 truncate text-[14px] font-bold leading-tight tabular-nums text-ink">
                          {inventoryCash.submittedCount}/{inventoryCash.totalStores}
                          <span className="ml-1 text-[10.5px] font-normal text-ink-tertiary">店已交</span>
                        </p>
                        <p className="mt-0.5 truncate text-[10px] tabular-nums text-ink-tertiary">
                          缺货 {inventoryCash.outCount} · 偏低 {inventoryCash.lowCount}
                          {inventoryCash.cashDiffStores > 0
                            ? ` · 差额${masked ? '****' : `¥${Number(inventoryCash.cashTotalDiffYuan || 0).toFixed(0)}`}`
                            : inventoryCash.cashPendingStores > 0
                              ? ` · 现金待完 ${inventoryCash.cashPendingStores} 店`
                              : ' · 现金齐'}
                        </p>
                      </>
                    )}
                  </div>
                )}

                {miniprogram && (
                  <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50/70 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-[10.5px] font-medium text-ink-tertiary">小程序成交</span>
                      {miniprogram.available !== false && miniprogram.wechatShippingIssueCount > 0 && (
                        <span className="shrink-0 rounded bg-amber-50 px-1 py-0.2 text-[9.5px] font-semibold tabular-nums text-amber-700">
                          待发 {miniprogram.wechatShippingIssueCount}
                        </span>
                      )}
                    </div>
                    {miniprogram.available === false ? (
                      <p className="mt-1 text-[11px] text-ink-tertiary">暂不可用</p>
                    ) : (
                      <>
                        <p className="mt-0.5 truncate text-[14px] font-bold leading-tight tabular-nums text-ink">
                          {formatYuan(miniprogram.paidYuan, masked)}
                        </p>
                        <p className="mt-0.5 truncate text-[10px] tabular-nums text-ink-tertiary">
                          {miniprogram.paidOrders} 单 · 券带动 {formatYuan(miniprogram.couponDrivenYuan, masked)}
                        </p>
                      </>
                    )}
                  </div>
                )}

                {hasOpsAlertsTile && (
                  <div className="min-w-0 rounded-xl border border-slate-100 bg-slate-50/70 px-2.5 py-2">
                    <span className="block truncate text-[10.5px] font-medium text-ink-tertiary">
                      {approvals && stockAlerts ? '待审批 / 低库存' : approvals ? '待审批事项' : '台账低库存'}
                    </span>
                    <p className="mt-0.5 truncate text-[14px] font-bold leading-tight tabular-nums text-ink">
                      {approvals ? (approvals.available === false ? '—' : `${approvals.pendingCount} 笔`) : ''}
                      {approvals && stockAlerts ? ' / ' : ''}
                      {stockAlerts ? (stockAlerts.available === false ? '—' : `${stockAlerts.count} 项`) : ''}
                    </p>
                    <p className="mt-0.5 truncate text-[10px] tabular-nums text-ink-tertiary">
                      {approvals?.available !== false && approvals?.overdue48hCount > 0
                        ? `超 48h 滞留 ${approvals.overdue48hCount} 笔`
                        : stockAlerts?.available !== false && stockAlerts?.items?.[0]
                          ? `${stockAlerts.items[0].storeName}·${stockAlerts.items[0].itemName}`
                          : '当前状态平稳'}
                    </p>
                  </div>
                )}
              </div>

              {/* 异常雷达区 */}
              {anomalies.length > 0 && (
                <div className="space-y-1.5" data-testid="ai-briefing-anomalies">
                  {anomalies.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onDeepDive?.(item.deepDivePrompt)}
                      className={`flex w-full items-start gap-2 rounded-xl border px-2.5 py-1.5 text-left transition ${SEVERITY_STYLE[item.severity] || SEVERITY_STYLE.info}`}
                    >
                      <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${SEVERITY_DOT[item.severity] || SEVERITY_DOT.info}`} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[11px] font-semibold leading-snug">{item.title}</p>
                        {item.detail && (
                          <p className="truncate text-[10px] leading-snug opacity-80">{item.detail}</p>
                        )}
                      </div>
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" />
                    </button>
                  ))}
                </div>
              )}

              {/* 底部深度解读入口 */}
              {briefing?.deepDivePrompt && (
                <button
                  type="button"
                  data-testid="ai-briefing-deep-dive"
                  onClick={() => onDeepDive?.(briefing.deepDivePrompt)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-budu-50/90 px-3 py-1.5 text-[11.5px] font-semibold text-budu-700 transition hover:bg-budu-100/80"
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  <span>让柚白深度解读</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
