// 柚白轻量原生 SVG 图表卡片（零第三方图表库依赖，严禁 import recharts）
// 支持 4 种图型：line / bar / stacked_bar / donut，适配 375px 手机端与 440px 桌面端抽屉。
import { useId, useState } from 'react'

const COLOR_HEX = Object.freeze({
  budu: '#EA0029',
  budusky: '#2F9AB8',
  grape: '#8550E4',
  amber: '#D97706',
  slate: '#64748B',
  muted: '#CBD5E1',
})

const PALETTE_LIST = ['#EA0029', '#2F9AB8', '#8550E4', '#D97706', '#64748B', '#94A3B8']

function resolveColor(colorKey, idx = 0) {
  if (colorKey && COLOR_HEX[colorKey]) return COLOR_HEX[colorKey]
  return PALETTE_LIST[idx % PALETTE_LIST.length]
}

function isCurrencyCard(card) {
  return card?.valueKind === 'currency' || card?.unit === 'yuan'
}

function displayValue(rawFormatted, fallbackValue, masked) {
  if (masked) return '****'
  if (rawFormatted !== undefined && rawFormatted !== null && String(rawFormatted) !== '') {
    return String(rawFormatted)
  }
  const n = Number(fallbackValue)
  return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '0'
}

function LineChartSvg({ card, masked }) {
  const gradId = useId().replace(/:/g, '_')
  const points = Array.isArray(card?.points) ? card.points : []
  const [activeIdx, setActiveIdx] = useState(null)

  if (points.length === 0) return null

  const width = 320
  const height = 132
  const padLeft = 10
  const padRight = 10
  const padTop = 18
  const padBottom = 26
  const innerW = width - padLeft - padRight
  const innerH = height - padTop - padBottom

  const vals = points.map((p) => (Number.isFinite(Number(p.value)) ? Number(p.value) : 0))
  const minVal = Math.min(0, ...vals)
  const maxVal = Math.max(...vals)
  const span = maxVal - minVal || 1

  const coords = points.map((pt, idx) => {
    const x = points.length === 1 ? padLeft + innerW / 2 : padLeft + (idx / (points.length - 1)) * innerW
    const y = padTop + innerH - ((vals[idx] - minVal) / span) * innerH
    return { x, y, pt, val: vals[idx], idx }
  })

  const peakIdx = vals.reduce((best, v, idx) => (v > vals[best] ? idx : best), 0)
  const peak = coords[peakIdx]
  const linePath = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ')
  const baselineY = padTop + innerH
  const areaPath = coords.length > 1
    ? `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${baselineY.toFixed(1)} L${coords[0].x.toFixed(1)},${baselineY.toFixed(1)} Z`
    : ''
  const selected = activeIdx !== null && coords[activeIdx] ? coords[activeIdx] : null

  return (
    <div className="w-full">
      {selected && (
        <div className="mb-1 flex items-center justify-between rounded-lg bg-budu-50/80 px-2 py-1 text-[10.5px] text-ink">
          <span className="font-medium text-ink-secondary">{selected.pt.label}</span>
          <span className="font-semibold tabular-nums text-budu-700">
            {displayValue(selected.pt.formatted, selected.val, masked)}
            {!masked && selected.pt.secondaryValue != null ? ` · ${selected.pt.secondaryValue} 单` : ''}
          </span>
        </div>
      )}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="block h-[132px] w-full select-none"
        role="img"
        aria-label={card?.title || '趋势折线图'}
      >
        <defs>
          <linearGradient id={`ai-line-grad-${gradId}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#EA0029" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#87D1E6" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <line
          x1={padLeft}
          y1={baselineY}
          x2={width - padRight}
          y2={baselineY}
          stroke="#E6E4DF"
          strokeWidth="1"
        />
        <line
          x1={padLeft}
          y1={padTop}
          x2={width - padRight}
          y2={padTop}
          stroke="#F1F5F9"
          strokeDasharray="3 3"
          strokeWidth="1"
        />
        {areaPath && <path d={areaPath} fill={`url(#ai-line-grad-${gradId})`} />}
        {coords.length > 1 && (
          <path
            d={linePath}
            fill="none"
            stroke="#EA0029"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {peak && (
          <g>
            <circle cx={peak.x} cy={peak.y} r="3.5" fill="#EA0029" />
            <text
              x={Math.min(Math.max(peak.x, 36), width - 36)}
              y={Math.max(11, peak.y - 7)}
              textAnchor="middle"
              fontSize="9.5"
              fontWeight="600"
              fill="#A8001E"
            >
              {masked ? '****' : `峰 ${displayValue(peak.pt.formatted, peak.val, false)}`}
            </text>
          </g>
        )}
        {coords.map((c) => {
          const isActive = activeIdx === c.idx
          return (
            <g
              key={`${c.idx}-${c.pt.label}`}
              className="cursor-pointer"
              onMouseEnter={() => setActiveIdx(c.idx)}
              onMouseLeave={() => setActiveIdx(null)}
              onClick={() => setActiveIdx((prev) => (prev === c.idx ? null : c.idx))}
            >
              <circle cx={c.x} cy={c.y} r="9" fill="transparent" />
              {(isActive || coords.length <= 10) && (
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={isActive ? 4 : 2.3}
                  fill={isActive ? '#EA0029' : '#FFFFFF'}
                  stroke="#EA0029"
                  strokeWidth="1.5"
                />
              )}
            </g>
          )
        })}
        <text x={padLeft} y={height - 8} textAnchor="start" fontSize="9.5" fill="#6E6E6E">
          {points[0].label}
        </text>
        {points.length > 1 && (
          <text x={width - padRight} y={height - 8} textAnchor="end" fontSize="9.5" fill="#6E6E6E">
            {points[points.length - 1].label}
          </text>
        )}
      </svg>
    </div>
  )
}

function BarChartList({ card, masked }) {
  const items = Array.isArray(card?.items) ? card.items : []
  if (items.length === 0) return null
  const rawMax = Math.max(0, ...items.map((it) => Math.abs(Number(it.value) || 0)))
  const maxAbs = rawMax > 0 ? rawMax : 1

  return (
    <div className="space-y-2">
      {items.map((item, idx) => {
        const val = Number(item.value) || 0
        const pct = Math.max(val !== 0 ? 4 : 0, Math.min(100, (Math.abs(val) / maxAbs) * 100))
        const isNegative = val < 0
        const barColor = isNegative ? '#64748B' : resolveColor(item.colorKey, idx)
        return (
          <div key={`${item.label}-${idx}`} className="min-w-0 space-y-0.5">
            <div className="flex items-baseline justify-between gap-2 text-[11px] leading-snug">
              <span className="min-w-0 flex-1 truncate font-medium text-ink">{item.label}</span>
              <span className="shrink-0 whitespace-nowrap font-semibold tabular-nums text-ink">
                {displayValue(item.formatted, val, masked)}
                {item.subLabel && (
                  <span className="ml-1 font-normal text-ink-tertiary">
                    {masked && card?.valueKind === 'currency' && item.subLabel.includes('¥') ? '****' : item.subLabel}
                  </span>
                )}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${pct.toFixed(1)}%`, backgroundColor: barColor }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}

function StackedBarChartList({ card, masked }) {
  const items = Array.isArray(card?.items) ? card.items : []
  if (items.length === 0) return null

  const legendMap = new Map()
  for (const item of items) {
    for (const seg of (Array.isArray(item.segments) ? item.segments : [])) {
      if (!legendMap.has(seg.label)) {
        legendMap.set(seg.label, {
          label: seg.label,
          color: resolveColor(seg.colorKey, legendMap.size),
        })
      }
    }
  }
  const legendItems = [...legendMap.values()]

  return (
    <div className="space-y-2.5">
      {items.map((item, idx) => {
        const segs = Array.isArray(item.segments) ? item.segments : []
        const sum = segs.reduce((s, seg) => s + Math.max(0, Number(seg.value) || 0), 0) || 1
        return (
          <div key={`${item.label}-${idx}`} className="min-w-0 space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-[11px] leading-snug">
              <span className="min-w-0 flex-1 truncate font-medium text-ink">{item.label}</span>
              <span className="shrink-0 whitespace-nowrap font-semibold tabular-nums text-ink">
                {displayValue(item.formatted, item.value, masked)}
                {item.subLabel && <span className="ml-1 font-normal text-ink-tertiary">{item.subLabel}</span>}
              </span>
            </div>
            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
              {segs.map((seg, sIdx) => {
                const v = Math.max(0, Number(seg.value) || 0)
                if (v <= 0) return null
                const widthPct = (v / sum) * 100
                return (
                  <div
                    key={`${seg.key || seg.label}-${sIdx}`}
                    title={`${seg.label}: ${masked ? '****' : v}`}
                    style={{
                      width: `${widthPct.toFixed(2)}%`,
                      backgroundColor: resolveColor(seg.colorKey, sIdx),
                    }}
                  />
                )
              })}
            </div>
          </div>
        )
      })}
      {legendItems.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 pt-0.5">
          {legendItems.map((lg) => (
            <span key={lg.label} className="inline-flex items-center gap-1 text-[10.5px] text-ink-secondary">
              <span className="h-2 w-2 shrink-0 rounded-sm" style={{ backgroundColor: lg.color }} />
              <span>{lg.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function DonutChartSvg({ card, masked }) {
  const items = Array.isArray(card?.items) ? card.items : []
  if (items.length === 0) return null

  const size = 96
  const strokeW = 14
  const r = (size - strokeW) / 2
  const circumference = 2 * Math.PI * r
  const total = items.reduce((s, it) => s + Math.max(0, Number(it.value) || 0), 0) || 1
  let offset = 0

  return (
    <div className="flex items-center gap-3">
      <div className="relative h-[96px] w-[96px] shrink-0">
        <svg viewBox={`0 0 ${size} ${size}`} className="h-full w-full -rotate-90" role="img" aria-label={card?.title || '占比环形图'}>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#F1F5F9" strokeWidth={strokeW} />
          {items.map((it, idx) => {
            const val = Math.max(0, Number(it.value) || 0)
            if (val <= 0) return null
            const dash = (val / total) * circumference
            const currentOffset = offset
            offset += dash
            return (
              <circle
                key={`${it.label}-${idx}`}
                cx={size / 2}
                cy={size / 2}
                r={r}
                fill="none"
                stroke={resolveColor(it.colorKey, idx)}
                strokeWidth={strokeW}
                strokeDasharray={`${dash.toFixed(2)} ${circumference.toFixed(2)}`}
                strokeDashoffset={(-currentOffset).toFixed(2)}
              />
            )
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-center">
          <span className="text-[10.5px] font-semibold leading-tight text-ink-secondary">
            {items.length} 项
          </span>
        </div>
      </div>
      <div className="min-w-0 flex-1 space-y-1.5">
        {items.map((it, idx) => (
          <div key={`${it.label}-${idx}`} className="flex items-center justify-between gap-2 text-[11px]">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: resolveColor(it.colorKey, idx) }} />
              <span className="truncate font-medium text-ink">{it.label}</span>
            </span>
            <span className="shrink-0 whitespace-nowrap tabular-nums text-ink-secondary">
              <strong className="font-semibold text-ink">{Number.isFinite(Number(it.pct)) ? Number(it.pct).toFixed(1) : '0.0'}%</strong>
              <span className="ml-1 text-[10px] text-ink-tertiary">
                {displayValue(it.formatted, it.value, masked)}
              </span>
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

export default function AiChartCard({ card, privacyMode = false }) {
  if (!card || typeof card !== 'object' || !card.chartType) return null
  const masked = Boolean(privacyMode) && isCurrencyCard(card)
  const summary = card.summaryMetric && typeof card.summaryMetric === 'object' ? card.summaryMetric : null

  return (
    <div
      data-testid="ai-chart-card"
      data-chart-id={card.id || ''}
      data-chart-type={card.chartType}
      className="w-full overflow-hidden rounded-xl border border-slate-200/90 bg-white p-3 shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-[12.5px] font-semibold leading-snug text-ink">{card.title}</p>
          {card.subtitle && (
            <p className="mt-0.5 truncate text-[10.5px] text-ink-tertiary">{card.subtitle}</p>
          )}
        </div>
        {summary && (
          <div className="shrink-0 text-right">
            <p className="text-[10px] leading-tight text-ink-tertiary">{summary.label}</p>
            <p className="text-[13px] font-bold leading-tight tabular-nums text-budu-600">
              {displayValue(summary.formatted, summary.value, masked)}
            </p>
          </div>
        )}
      </div>

      {card.chartType === 'line' && <LineChartSvg card={card} masked={masked} />}
      {card.chartType === 'bar' && <BarChartList card={card} masked={masked} />}
      {card.chartType === 'stacked_bar' && <StackedBarChartList card={card} masked={masked} />}
      {card.chartType === 'donut' && <DonutChartSvg card={card} masked={masked} />}

      {card.footnote && (
        <p className="mt-2 border-t border-slate-100 pt-1.5 text-[10px] leading-snug text-ink-tertiary">
          {card.footnote}
        </p>
      )}
    </div>
  )
}
