// 柚白纯内存表格/文本文件安全解析（零落盘、零入库、复用现有 xlsx 依赖）
import * as XLSX from 'xlsx'

const ALLOWED_EXTENSIONS = new Set(['xlsx', 'xls', 'csv', 'tsv', 'txt'])
const MAX_CHAT_FILES = 2
const MAX_FILE_BYTES = 5 * 1024 * 1024 // 5 MiB
const MAX_SHEETS_PER_FILE = 3
const MAX_ROWS_PER_SHEET = 120
const MAX_FILE_TEXT_CHARS = 12000

function getFileExtension(name) {
  const clean = String(name || '').trim()
  const dotIdx = clean.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === clean.length - 1) return ''
  return clean.slice(dotIdx + 1).toLowerCase()
}

function sanitizeFileName(name) {
  const raw = String(name || '').trim().replace(/[\r\n\t/\\]/g, '_')
  return raw.slice(0, 120) || 'file'
}

function stripBom(str) {
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function decodeBase64Payload(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  const commaIdx = s.indexOf(',')
  const base64Part = (s.startsWith('data:') && commaIdx >= 0) ? s.slice(commaIdx + 1) : s
  const compact = base64Part.replace(/\s+/g, '')
  if (!compact || !/^[A-Za-z0-9+/=]+$/.test(compact)) return null
  return Buffer.from(compact, 'base64')
}

function normalizeCellValue(val) {
  if (val === null || val === undefined) return ''
  const s = String(val).replace(/\r?\n/g, ' ').trim()
  return s.length > 80 ? `${s.slice(0, 79)}…` : s
}

function tryParseNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  const s = String(val ?? '').trim().replace(/,/g, '').replace(/^[¥￥]/, '')
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

function computeNumericSummaries(headerRow, dataRows) {
  if (!dataRows.length) return []
  const maxCols = Math.min(headerRow.length || 0, 20)
  const summaries = []
  for (let col = 0; col < maxCols; col += 1) {
    let nonEmpty = 0
    let numericCount = 0
    let sum = 0
    let min = Infinity
    let max = -Infinity
    for (const row of dataRows) {
      const raw = row?.[col]
      if (raw === null || raw === undefined || String(raw).trim() === '') continue
      nonEmpty += 1
      const num = tryParseNumber(raw)
      if (num !== null) {
        numericCount += 1
        sum += num
        if (num < min) min = num
        if (num > max) max = num
      }
    }
    if (nonEmpty >= 2 && numericCount / nonEmpty >= 0.6) {
      const label = normalizeCellValue(headerRow[col]) || `第${col + 1}列`
      summaries.push(`${label}: 有效${numericCount}条, 合计${round2(sum)}, 最小${round2(min)}, 最大${round2(max)}`)
    }
  }
  return summaries.slice(0, 12)
}

function formatSheetBlock(sheetName, aoa) {
  const nonEmptyRows = (Array.isArray(aoa) ? aoa : []).filter((row) =>
    Array.isArray(row) && row.some((cell) => cell !== null && cell !== undefined && String(cell).trim() !== ''),
  )
  if (nonEmptyRows.length === 0) return { text: '', truncated: false }

  const totalRows = nonEmptyRows.length
  const totalCols = nonEmptyRows.reduce((max, r) => Math.max(max, r.length), 0)
  const header = nonEmptyRows[0].slice(0, 24).map((c, idx) => normalizeCellValue(c) || `列${idx + 1}`)
  const dataRows = nonEmptyRows.slice(1)
  const shownDataRows = dataRows.slice(0, MAX_ROWS_PER_SHEET)
  const truncatedByRows = dataRows.length > MAX_ROWS_PER_SHEET

  const numericSummaries = computeNumericSummaries(header, dataRows)
  const lines = [
    `[Sheet: ${sheetName}] 总计 ${totalRows} 行（含表头）× ${totalCols} 列${truncatedByRows ? `（已截断：当前仅展示前 ${MAX_ROWS_PER_SHEET} 行数据）` : ''}`,
    `表头：${header.join(' | ')}`,
  ]
  if (numericSummaries.length > 0) {
    lines.push(`全表数值列基础汇总（共 ${dataRows.length} 行数据）：${numericSummaries.join('；')}`)
  }
  lines.push('数据行：')
  shownDataRows.forEach((row, idx) => {
    const cells = header.map((_, c) => normalizeCellValue(row?.[c]))
    lines.push(`${idx + 1}. ${cells.join(' | ')}`)
  })
  return { text: lines.join('\n'), truncated: truncatedByRows }
}

function parseSpreadsheetBuffer(buffer, ext, rawText = null) {
  const workbook = (ext === 'csv' || ext === 'tsv')
    ? XLSX.read(rawText, { type: 'string', raw: false })
    : XLSX.read(buffer, { type: 'buffer', raw: false })
  const sheetNames = Array.isArray(workbook.SheetNames) ? workbook.SheetNames : []
  if (sheetNames.length === 0) {
    return { text: '（表格为空，无可用工作表）', truncated: false }
  }
  const sections = [`全部工作表（共 ${sheetNames.length} 个）：${sheetNames.join('、')}`]
  let truncated = false
  let parsedCount = 0
  for (const name of sheetNames) {
    if (parsedCount >= MAX_SHEETS_PER_FILE) {
      truncated = true
      break
    }
    const sheet = workbook.Sheets?.[name]
    if (!sheet) continue
    const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false })
    const formatted = formatSheetBlock(name, aoa)
    if (!formatted.text) continue
    sections.push(formatted.text)
    if (formatted.truncated) truncated = true
    parsedCount += 1
  }
  if (parsedCount === 0) {
    return { text: '（所有工作表均为空）', truncated: false }
  }
  if (sheetNames.length > MAX_SHEETS_PER_FILE && truncated) {
    sections.push(`（提示：工作表超过 ${MAX_SHEETS_PER_FILE} 个，已截断仅解析前 ${MAX_SHEETS_PER_FILE} 个非空 Sheet）`)
  }
  return { text: sections.join('\n\n'), truncated }
}

function parseTextContent(rawText) {
  const lines = stripBom(String(rawText || '')).replace(/\r\n/g, '\n').split('\n').filter((line) => line.trim() !== '')
  const shown = lines.slice(0, MAX_ROWS_PER_SHEET)
  const truncatedByLines = lines.length > MAX_ROWS_PER_SHEET
  const body = shown.map((line, idx) => `${idx + 1}. ${line.trim()}`).join('\n')
  const header = `文本总非空行数：${lines.length}${truncatedByLines ? `（已截断：当前仅展示前 ${MAX_ROWS_PER_SHEET} 行）` : ''}`
  return { text: lines.length === 0 ? '（文件内容为空）' : `${header}\n${body}`, truncated: truncatedByLines }
}

function clampFileText(text, alreadyTruncated) {
  if (text.length <= MAX_FILE_TEXT_CHARS) return { text, truncated: alreadyTruncated }
  return {
    text: `${text.slice(0, MAX_FILE_TEXT_CHARS)}\n…（已截断：单文件文本超过 ${MAX_FILE_TEXT_CHARS} 字符上限）`,
    truncated: true,
  }
}

export function sanitizeAndParseChatFiles(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) {
    return { files: [], promptBlock: '' }
  }
  if (!Array.isArray(rawFiles)) {
    return { error: '文件参数格式无效' }
  }
  if (rawFiles.length === 0) {
    return { files: [], promptBlock: '' }
  }
  if (rawFiles.length > MAX_CHAT_FILES) {
    return { error: `单次最多上传 ${MAX_CHAT_FILES} 个文件` }
  }

  const metaList = []
  const blockParts = []

  for (const item of rawFiles) {
    if (!item || typeof item !== 'object') {
      return { error: '文件参数格式无效' }
    }
    const name = sanitizeFileName(item.name)
    const ext = getFileExtension(name)
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return { error: '仅支持 .xlsx / .xls / .csv / .tsv / .txt 格式文件' }
    }

    let parsed
    let bytes = 0
    if (item.data !== undefined && item.data !== null && String(item.data).trim() !== '') {
      const buf = decodeBase64Payload(item.data)
      if (!buf || buf.length === 0) {
        return { error: `文件「${name}」数据无效` }
      }
      if (buf.length > MAX_FILE_BYTES) {
        return { error: `单文件大小不能超过 5 MB（${name}）` }
      }
      bytes = buf.length
      try {
        if (ext === 'txt') {
          parsed = parseTextContent(buf.toString('utf8'))
        } else if (ext === 'csv' || ext === 'tsv') {
          parsed = parseSpreadsheetBuffer(buf, ext, stripBom(buf.toString('utf8')))
        } else {
          parsed = parseSpreadsheetBuffer(buf, ext)
        }
      } catch {
        return { error: `文件「${name}」解析失败，请确认文件未损坏` }
      }
    } else if (typeof item.text === 'string' && ['csv', 'tsv', 'txt'].includes(ext)) {
      const rawText = stripBom(item.text)
      bytes = Buffer.byteLength(rawText, 'utf8')
      if (bytes === 0) {
        return { error: `文件「${name}」内容为空` }
      }
      if (bytes > MAX_FILE_BYTES) {
        return { error: `单文件大小不能超过 5 MB（${name}）` }
      }
      try {
        parsed = ext === 'txt' ? parseTextContent(rawText) : parseSpreadsheetBuffer(null, ext, rawText)
      } catch {
        return { error: `文件「${name}」解析失败，请确认格式正确` }
      }
    } else {
      return { error: `文件「${name}」缺少内容数据` }
    }

    const clamped = clampFileText(parsed.text, parsed.truncated)
    metaList.push({ name, ext, bytes, truncated: clamped.truncated })
    blockParts.push(`--- 上传文件：${name}（.${ext}）${clamped.truncated ? ' [已截断]' : ''} ---\n${clamped.text}`)
  }

  return {
    files: metaList,
    promptBlock: blockParts.join('\n\n'),
  }
}
