import { SWEET_CARD_DEFAULT_NOTE } from './sweetCardShare.js'

/**
 * 甜意卡海报：纯浏览器 Canvas 合成 PNG。
 * 只使用系统字体与 data URL 小程序码，不加载任何跨域资源，canvas 不会被污染。
 */
export const POSTER_WIDTH = 900
export const POSTER_HEIGHT = 1280
const FONT = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif'

export function maskPublicCardNo(publicCardNo) {
  const text = String(publicCardNo || '').trim()
  return text ? `****${text.slice(-4)}` : '****'
}

export function validityText(validityType, expiresAt) {
  if (validityType === 'LONG_TERM') return '长期有效'
  const date = expiresAt ? new Date(expiresAt) : null
  if (date && !Number.isNaN(date.getTime())) {
    const pad = (n) => String(n).padStart(2, '0')
    return `有效期至 ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  return validityType === 'THREE_YEARS' ? '有效期 3 年' : validityType === 'ONE_YEAR' ? '有效期 1 年' : ''
}

/** 按像素宽度逐字换行（兼容中文无空格），超过 maxLines 行时末行以省略号截断。 */
export function wrapText(measure, text, maxWidth, maxLines) {
  const chars = Array.from(String(text || '').replace(/\s+/g, ' ').trim())
  const lines = []
  let line = ''
  let index = 0
  for (; index < chars.length; index += 1) {
    const next = line + chars[index]
    if (line && measure(next) > maxWidth) {
      if (lines.length === maxLines - 1) break
      lines.push(line.trimEnd())
      line = chars[index] === ' ' ? '' : chars[index]
    } else line = next
  }
  if (index < chars.length) {
    let last = line
    while (last && measure(`${last}…`) > maxWidth) last = Array.from(last).slice(0, -1).join('')
    line = `${last}…`
  }
  if (line) lines.push(line)
  return lines
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('小程序码图片加载失败'))
    image.src = src
  })
}

export async function composeSweetCardPoster({ card, qrDataUrl, amountText }) {
  if (!/^data:image\/(png|jpeg);base64,/.test(String(qrDataUrl || ''))) throw new Error('小程序码图片不可用')
  const qr = await loadImage(qrDataUrl)
  const canvas = document.createElement('canvas')
  canvas.width = POSTER_WIDTH
  canvas.height = POSTER_HEIGHT
  const ctx = canvas.getContext('2d')
  const W = POSTER_WIDTH
  const cx = W / 2
  const measureWith = (font) => (t) => { ctx.font = font; return ctx.measureText(t).width }

  // 背景：玫瑰酒红渐变 + 暖白下半部
  const bg = ctx.createLinearGradient(0, 0, W, POSTER_HEIGHT)
  bg.addColorStop(0, '#9E345B'); bg.addColorStop(1, '#681B38')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, W, POSTER_HEIGHT)
  ctx.fillStyle = 'rgba(255,255,255,0.06)'
  ctx.beginPath(); ctx.arc(W - 80, 120, 260, 0, Math.PI * 2); ctx.fill()
  ctx.beginPath(); ctx.arc(60, 640, 200, 0, Math.PI * 2); ctx.fill()

  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'

  // 顶部品牌
  ctx.fillStyle = 'rgba(255,255,255,0.72)'
  ctx.font = `700 28px ${FONT}`
  ctx.fillText('budu SWEET CARD · 甜意卡', cx, 96)

  // 面额
  const amount = String(amountText || '').trim() || '¥0.00'
  ctx.fillStyle = '#FFF8F0'
  let size = 150
  while (size > 70) { ctx.font = `900 ${size}px ${FONT}`; if (ctx.measureText(amount).width <= W - 120) break; size -= 6 }
  ctx.fillText(amount, cx, 250)

  // 受赠人
  let y = 250
  const label = String(card?.recipientLabel || '').trim()
  if (label) {
    y += 64
    ctx.fillStyle = '#FFE3EA'
    ctx.font = `700 34px ${FONT}`
    const lines = wrapText(measureWith(ctx.font), `赠予 ${label}`, W - 160, 1)
    ctx.fillText(lines[0] || '', cx, y)
  }

  // 祝福语（最多 3 行）
  const note = String(card?.recipientNote || '').trim() || SWEET_CARD_DEFAULT_NOTE
  ctx.fillStyle = 'rgba(255,255,255,0.88)'
  ctx.font = `400 30px ${FONT}`
  y += 58
  for (const line of wrapText(measureWith(ctx.font), note, W - 200, 3)) {
    ctx.fillText(line, cx, y)
    y += 44
  }

  // 白色圆角卡片 + 小程序码（四周留白 ≥ 40px）
  const panelW = 640, panelH = 610
  const panelX = (W - panelW) / 2
  const panelY = 530
  ctx.save()
  ctx.shadowColor = 'rgba(40,0,15,0.35)'; ctx.shadowBlur = 40; ctx.shadowOffsetY = 12
  ctx.fillStyle = '#FFFFFF'
  roundRect(ctx, panelX, panelY, panelW, panelH, 44)
  ctx.fill()
  ctx.restore()
  const qrSize = 460
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(qr, panelX + (panelW - qrSize) / 2, panelY + 36, qrSize, qrSize)
  ctx.fillStyle = '#681B38'
  ctx.font = `800 30px ${FONT}`
  ctx.fillText('微信长按识别或扫一扫领取甜意卡', cx, panelY + panelH - 40)

  // 底部信息
  ctx.fillStyle = 'rgba(255,255,255,0.78)'
  ctx.font = `500 26px ${FONT}`
  const validity = validityText(card?.validityType, card?.expiresAt)
  ctx.fillText(`卡号 ${maskPublicCardNo(card?.publicCardNo)}${validity ? ` · ${validity}` : ''}`, cx, panelY + panelH + 56)
  ctx.fillStyle = 'rgba(255,255,255,0.6)'
  ctx.font = `400 24px ${FONT}`
  ctx.fillText('领取码 7 天内有效，请尽快领取', cx, panelY + panelH + 98)

  return canvas.toDataURL('image/png')
}
