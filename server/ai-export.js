// 柚白安全文件导出模块（零落盘、零入库、进程内 TTL 缓存 + 严格 ownerUserId 归属校验）
// - Excel (.xlsx)：复用 xlsx@^0.18.5
// - PDF (.pdf)：复用 playwright-core + 容器内置 Chromium 与 Noto Sans CJK 中文字体
import crypto from 'node:crypto'
import * as XLSX from 'xlsx'

export const EXPORT_TTL_MS = 30 * 60 * 1000
export const MAX_EXPORT_ENTRIES = 50
export const MAX_EXPORT_ROWS = 500
export const MAX_EXPORT_COLS = 30
export const MAX_EXPORT_BYTES = 5 * 1024 * 1024

const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const MIME_PDF = 'application/pdf'

function sanitizeText(val, max = 500) {
  if (val === null || val === undefined) return ''
  const s = String(val).replace(/\r\n/g, '\n')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function sanitizeFilenameBase(title) {
  const raw = String(title || '柚白导出报表')
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .slice(0, 60)
  return raw || '柚白导出报表'
}

function sanitizeSheetName(name) {
  const raw = String(name || '明细')
    .trim()
    .replace(/[\\/?*[\]:]+/g, '_')
    .slice(0, 31)
  return raw || '明细'
}

function estimateDisplayWidth(text) {
  const s = String(text ?? '')
  let w = 0
  for (let i = 0; i < s.length; i += 1) {
    w += s.charCodeAt(i) > 0x7f ? 2 : 1
  }
  return w
}

function normalizeSingleSheet({ name, columns: rawCols, rows: rawRows }, defaultName = '明细') {
  const sheetName = sanitizeSheetName(name || defaultName)
  const colsInput = Array.isArray(rawCols) ? rawCols : []
  if (colsInput.length === 0) {
    const err = new Error('导出文件至少需要 1 个表头列')
    err.status = 400
    throw err
  }
  if (colsInput.length > MAX_EXPORT_COLS) {
    const err = new Error(`导出列数不能超过 ${MAX_EXPORT_COLS} 列`)
    err.status = 400
    throw err
  }
  const columns = colsInput.map((c, idx) => sanitizeText(c, 60).trim() || `列${idx + 1}`)

  const rowsInput = Array.isArray(rawRows) ? rawRows : []
  if (rowsInput.length === 0) {
    const err = new Error('导出文件至少需要 1 行数据')
    err.status = 400
    throw err
  }
  if (rowsInput.length > MAX_EXPORT_ROWS) {
    const err = new Error(`单次导出最多支持 ${MAX_EXPORT_ROWS} 行数据`)
    err.status = 400
    throw err
  }

  const rows = rowsInput.map((row) => {
    if (Array.isArray(row)) {
      return columns.map((_, idx) => {
        const cell = row[idx]
        if (typeof cell === 'number' && Number.isFinite(cell)) return cell
        return sanitizeText(cell, 300)
      })
    }
    if (row && typeof row === 'object') {
      return columns.map((colName) => {
        const cell = row[colName]
        if (typeof cell === 'number' && Number.isFinite(cell)) return cell
        return sanitizeText(cell, 300)
      })
    }
    return columns.map((_, idx) => (idx === 0 ? sanitizeText(row, 300) : ''))
  })

  return { name: sheetName, columns, rows }
}

function normalizeTableArgs(args = {}) {
  const format = String(args.format || 'xlsx').trim().toLowerCase()
  if (format !== 'xlsx' && format !== 'pdf') {
    const err = new Error('仅支持导出 xlsx 或 pdf 格式文件')
    err.status = 400
    throw err
  }
  const title = sanitizeText(args.title || '柚白数据报表', 80).trim() || '柚白数据报表'
  const fallbackSheetName = sanitizeSheetName(args.sheetName || '明细')

  let sheets
  if (Array.isArray(args.sheets) && args.sheets.length > 0) {
    if (args.sheets.length > 3) {
      const err = new Error('单份文件最多支持 3 个工作表')
      err.status = 400
      throw err
    }
    sheets = args.sheets.map((sh, idx) => normalizeSingleSheet(sh || {}, idx === 0 ? fallbackSheetName : `Sheet${idx + 1}`))
  } else {
    sheets = [normalizeSingleSheet({ name: fallbackSheetName, columns: args.columns, rows: args.rows }, fallbackSheetName)]
  }

  const rawSummary = Array.isArray(args.summaryRows) ? args.summaryRows : []
  const summaryRows = rawSummary.slice(0, 50).map((row) => {
    if (Array.isArray(row)) {
      return row.slice(0, MAX_EXPORT_COLS).map((cell) => (
        typeof cell === 'number' && Number.isFinite(cell) ? cell : sanitizeText(cell, 300)
      ))
    }
    return [sanitizeText(row, 300)]
  })

  const totalRowCount = sheets.reduce((sum, s) => sum + s.rows.length, 0)
  return { format, title, sheetName: sheets[0].name, sheets, summaryRows, totalRowCount }
}

export function buildXlsxBuffer({ title, sheetName = '明细', columns, rows, sheets, summaryRows = [] }) {
  const wb = XLSX.utils.book_new()
  const resolvedSheets = Array.isArray(sheets) && sheets.length > 0
    ? sheets
    : [{ name: sanitizeSheetName(sheetName), columns: columns || [], rows: rows || [] }]
  const usedNames = new Set()

  for (const sh of resolvedSheets) {
    let safeName = sanitizeSheetName(sh.name || '明细')
    let suffix = 2
    while (usedNames.has(safeName)) {
      safeName = sanitizeSheetName(`${String(sh.name || '明细').slice(0, 27)}_${suffix}`)
      suffix += 1
    }
    usedNames.add(safeName)

    const ws = XLSX.utils.aoa_to_sheet([sh.columns, ...sh.rows])
    const colWidths = sh.columns.map((col, idx) => {
      let maxW = estimateDisplayWidth(col)
      for (let r = 0; r < Math.min(sh.rows.length, 200); r += 1) {
        maxW = Math.max(maxW, estimateDisplayWidth(sh.rows[r]?.[idx]))
      }
      return { wch: Math.min(Math.max(maxW + 3, 10), 48) }
    })
    ws['!cols'] = colWidths
    XLSX.utils.book_append_sheet(wb, ws, safeName)
  }

  if (Array.isArray(summaryRows) && summaryRows.length > 0 && !usedNames.has('汇总')) {
    const sumSheet = XLSX.utils.aoa_to_sheet([[title || '汇总'], ...summaryRows])
    const maxCols = summaryRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 1), 1)
    sumSheet['!cols'] = Array.from({ length: maxCols }, (_, idx) => {
      let maxW = 10
      for (const r of summaryRows) {
        maxW = Math.max(maxW, estimateDisplayWidth(Array.isArray(r) ? r[idx] : r))
      }
      return { wch: Math.min(maxW + 4, 52) }
    })
    XLSX.utils.book_append_sheet(wb, sumSheet, '汇总')
  }

  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }))
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function buildPdfHtml({ title, sheetName = '明细', columns, rows, sheets, summaryRows = [] }) {
  const resolvedSheets = Array.isArray(sheets) && sheets.length > 0
    ? sheets
    : [{ name: sheetName, columns: columns || [], rows: rows || [] }]
  const landscape = resolvedSheets.some((sh) => sh.columns.length > 6)
  const totalRows = resolvedSheets.reduce((sum, s) => sum + s.rows.length, 0)
  const sectionsHtml = resolvedSheets.map((sh) => {
    const theadCells = sh.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')
    const tbodyRows = sh.rows
      .map((r) => `<tr>${sh.columns.map((_, idx) => `<td>${escapeHtml(r?.[idx] ?? '')}</td>`).join('')}</tr>`)
      .join('')
    const heading = resolvedSheets.length > 1 ? `<h2>${escapeHtml(sh.name)}（${sh.rows.length} 行）</h2>` : ''
    return `<section>${heading}<table><thead><tr>${theadCells}</tr></thead><tbody>${tbodyRows}</tbody></table></section>`
  }).join('\n  ')
  const summaryHtml = summaryRows.length > 0
    ? `<section class="summary"><h2>汇总</h2><table><tbody>${
        summaryRows.map((r) => {
          const cells = Array.isArray(r) ? r : [r]
          return `<tr>${cells.map((c) => `<td>${escapeHtml(c ?? '')}</td>`).join('')}</tr>`
        }).join('')
      }</tbody></table></section>`
    : ''
  const nowStr = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Noto Sans CJK SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #18181b;
    font-size: 10px;
    line-height: 1.45;
  }
  header {
    border-bottom: 1.5px solid #e4e4e7;
    padding-bottom: 8px;
    margin-bottom: 12px;
  }
  h1 { margin: 0 0 4px; font-size: 16px; font-weight: 700; color: #09090b; }
  .meta { color: #71717a; font-size: 9.5px; }
  h2 { margin: 12px 0 6px; font-size: 12px; font-weight: 600; color: #18181b; }
  table { width: 100%; border-collapse: collapse; table-layout: auto; }
  th, td {
    border: 1px solid #e4e4e7;
    padding: 5px 6px;
    text-align: left;
    vertical-align: top;
    word-break: break-word;
  }
  th { background: #f4f4f5; font-weight: 600; color: #27272a; }
  tbody tr:nth-child(even) td { background: #fafafa; }
  .summary { margin-top: 12px; page-break-inside: avoid; }
  .summary table { width: auto; min-width: 240px; }
</style>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">${resolvedSheets.length > 1 ? `${resolvedSheets.length} 个工作表` : escapeHtml(resolvedSheets[0].name)} · 共 ${totalRows} 行 · 由柚白生成（${escapeHtml(nowStr)} 北京时间）</div>
  </header>
  ${sectionsHtml}
  ${summaryHtml}
</body>
</html>`
}

async function defaultRenderPdfHtml(html, { landscape = false } = {}) {
  const { chromium } = await import('playwright-core')
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'domcontentloaded' })
    const pdf = await page.pdf({
      format: 'A4',
      landscape,
      printBackground: true,
      margin: { top: '12mm', right: '10mm', bottom: '12mm', left: '10mm' },
    })
    return Buffer.from(pdf)
  } finally {
    await browser.close()
  }
}

export async function buildPdfBuffer(tableSpec, { renderPdfHtml = defaultRenderPdfHtml } = {}) {
  const html = buildPdfHtml(tableSpec)
  const resolvedSheets = Array.isArray(tableSpec.sheets) && tableSpec.sheets.length > 0
    ? tableSpec.sheets
    : [{ columns: tableSpec.columns || [] }]
  const landscape = resolvedSheets.some((sh) => sh.columns.length > 6)
  return renderPdfHtml(html, { landscape })
}

export function createAiExportStore({
  nowMs = () => Date.now(),
  ttlMs = EXPORT_TTL_MS,
  maxEntries = MAX_EXPORT_ENTRIES,
  renderPdfHtml = defaultRenderPdfHtml,
} = {}) {
  const entries = new Map()

  function pruneExpired() {
    const now = nowMs()
    for (const [id, entry] of entries.entries()) {
      if (entry.expiresAt <= now) entries.delete(id)
    }
  }

  function evictIfNeeded() {
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) break
      entries.delete(oldestKey)
    }
  }

  return {
    async generate(user, rawArgs = {}) {
      const ownerUserId = String(user?.id || '').trim()
      if (!ownerUserId) {
        const err = new Error('未登录或登录已过期')
        err.status = 401
        throw err
      }
      const spec = normalizeTableArgs(rawArgs)
      const buffer = spec.format === 'pdf'
        ? await buildPdfBuffer(spec, { renderPdfHtml })
        : buildXlsxBuffer(spec)

      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        const err = new Error('文件生成失败，请重试')
        err.status = 500
        throw err
      }
      if (buffer.length > MAX_EXPORT_BYTES) {
        const err = new Error('生成文件超过 5 MB 上限，请缩小筛选范围后重试')
        err.status = 400
        throw err
      }

      pruneExpired()
      evictIfNeeded()

      const id = `exp-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
      const mimeType = spec.format === 'pdf' ? MIME_PDF : MIME_XLSX
      const filename = `${sanitizeFilenameBase(spec.title)}.${spec.format}`
      const createdAt = nowMs()
      entries.set(id, {
        id,
        ownerUserId,
        title: spec.title,
        filename,
        format: spec.format,
        mimeType,
        sizeBytes: buffer.length,
        rowCount: spec.totalRowCount,
        buffer,
        createdAt,
        expiresAt: createdAt + ttlMs,
      })

      return {
        id,
        title: spec.title,
        filename,
        format: spec.format,
        mimeType,
        sizeBytes: buffer.length,
        rowCount: spec.totalRowCount,
        downloadPath: `/api/v2/ai/exports/${id}`,
        expiresAt: new Date(createdAt + ttlMs).toISOString(),
      }
    },

    has(exportId, user) {
      pruneExpired()
      const id = String(exportId || '').trim()
      const entry = entries.get(id)
      if (!entry) return false
      const requesterId = String(user?.id || '').trim()
      return Boolean(requesterId && entry.ownerUserId === requesterId)
    },

    get(exportId, user) {
      pruneExpired()
      const id = String(exportId || '').trim()
      const entry = entries.get(id)
      if (!entry) return { ok: false, status: 404, error: '导出文件不存在或已过期' }
      const requesterId = String(user?.id || '').trim()
      if (!requesterId || entry.ownerUserId !== requesterId) {
        return { ok: false, status: 403, error: '无权下载该导出文件' }
      }
      return { ok: true, entry }
    },

    size() {
      pruneExpired()
      return entries.size
    },
  }
}
