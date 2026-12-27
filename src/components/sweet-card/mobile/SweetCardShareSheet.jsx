import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, Download, Loader2, MessageCircle, X } from 'lucide-react'
import { formatCents } from '../../../utils/pos'
import {
  buildSharePath, copyText, isWechatMiniProgramWebview, navigateInsideMiniProgram,
  openWeixinScheme, requestClaimQrCode, requestClaimShareLink, shareCopy, shareFailureMessage, SWEET_CARD_DEFAULT_NOTE,
} from '../../../utils/sweetCardShare'
import { composeSweetCardPoster } from '../../../utils/sweetCardPoster'
import { OverlayScrim, useOverlayPresence } from '../../overlay/OverlayPrimitives'

function dataUrlToFile(dataUrl, name) {
  const bytes = Uint8Array.from(atob(dataUrl.split(',')[1] || ''), (c) => c.charCodeAt(0))
  return new File([bytes], name, { type: 'image/png' })
}

/**
 * 双模转发：点击「转发给微信好友」时先判定运行环境。
 * 环境 A：页面运行在小程序 web-view 内 → wx.miniProgram.navigateTo 原生转赠页（由 open-type=share 发卡片）。
 * 环境 B：普通浏览器 / Safari / PWA → 复用现有领取凭证生成带官方小程序码的 PNG 海报（真实 <img>，可长按保存/转发）。
 * 备用：折叠区内按需（展开时才请求）生成微信 URL Scheme / 短链并复制文案。
 */
export default function SweetCardShareSheet({ open, card, onClose, onPrepareCredential, onToast }) {
  const [stage, setStage] = useState('idle')
  const [error, setError] = useState('')
  const [link, setLink] = useState('')
  const [linkKind, setLinkKind] = useState('scheme')
  const [notice, setNotice] = useState('')
  const [copied, setCopied] = useState(false)
  const [posterUrl, setPosterUrl] = useState('')
  const [fallbackOpen, setFallbackOpen] = useState(false)
  const [linkStage, setLinkStage] = useState('idle')
  const [linkError, setLinkError] = useState('')
  const inMiniProgram = isWechatMiniProgramWebview()
  const cardId = card?.id || ''
  const amountText = card ? formatCents(card.initialAmountCents) : ''

  const cardRef = useRef(card)
  const onCloseRef = useRef(onClose)
  const onPrepareCredentialRef = useRef(onPrepareCredential)
  const activeRunRef = useRef(0)
  const miniTimerRef = useRef(null)
  const linkRunRef = useRef(0)
  cardRef.current = card
  onCloseRef.current = onClose
  onPrepareCredentialRef.current = onPrepareCredential

  const clearMiniTimer = useCallback(() => {
    if (miniTimerRef.current) {
      window.clearTimeout(miniTimerRef.current)
      miniTimerRef.current = null
    }
  }, [])

  const prepare = useCallback(async () => {
    const targetCard = cardRef.current
    if (!targetCard) return
    clearMiniTimer()
    const runId = ++activeRunRef.current
    const isStale = () => activeRunRef.current !== runId
    const currentAmountText = formatCents(targetCard.initialAmountCents)

    linkRunRef.current += 1
    setStage('preparing'); setError(''); setCopied(false); setLink(''); setNotice('')
    setPosterUrl(''); setFallbackOpen(false); setLinkStage('idle'); setLinkError('')
    try {
      let credentialId = targetCard.delivery?.activeClaimCredentialId || ''
      if (!credentialId && onPrepareCredentialRef.current) {
        credentialId = await onPrepareCredentialRef.current(targetCard)
      }
      if (isStale()) return
      if (!credentialId) {
        setStage('failed'); setError('这张卡还没有可用的领取凭据，请先在卡片详情生成电子卡。'); return
      }
      if (inMiniProgram) {
        // 环境 A 只跳「原生转发承载页」，不跳领取页、不带 auto 标记：发卡人不会误领。
        const target = buildSharePath(credentialId, {
          cardId: targetCard.id, amountText: currentAmountText, note: targetCard.recipientNote || SWEET_CARD_DEFAULT_NOTE,
        })
        if (!target) { setStage('failed'); setError('领取凭据引用无效，请重新生成电子卡。'); return }
        setStage('mini-ready')
        miniTimerRef.current = window.setTimeout(() => {
          miniTimerRef.current = null
          if (isStale()) return
          if (!navigateInsideMiniProgram(target)) { setStage('failed'); setError('小程序转发通道不可用，请改用外部浏览器转发。'); return }
          onCloseRef.current?.()
        }, 240)
        return
      }
      // 默认只出小程序码（复用现有凭证）并合成海报；微信链接放到折叠备用区按需请求。
      const qr = await requestClaimQrCode(targetCard.id)
      if (isStale()) return
      const poster = await composeSweetCardPoster({ card: targetCard, qrDataUrl: qr.qrDataUrl, amountText: currentAmountText })
      if (isStale()) return
      setPosterUrl(poster)
      if (qr.notice === 'CLAIM_RELEASE_PAGE_PENDING') setNotice(qr.noticeDetail || '小程序正式版还没更新到免密领取页，好友打开会看到旧版领取页')
      setStage('browser-ready')
    } catch (e) {
      if (isStale()) return
      setStage('failed')
      setError(shareFailureMessage(e))
    }
  }, [clearMiniTimer, inMiniProgram])

  useEffect(() => {
    if (open && cardId) {
      prepare()
    } else {
      activeRunRef.current += 1
      clearMiniTimer()
      linkRunRef.current += 1
      setStage('idle'); setError(''); setLink(''); setNotice(''); setCopied(false)
      setPosterUrl(''); setFallbackOpen(false); setLinkStage('idle'); setLinkError('')
    }
    return () => {
      activeRunRef.current += 1
      clearMiniTimer()
    }
  }, [open, cardId, prepare, clearMiniTimer])

  const loadFallbackLink = async () => {
    const targetCard = cardRef.current
    if (!targetCard) return
    const runId = ++linkRunRef.current
    const isStale = () => linkRunRef.current !== runId
    setLinkStage('loading'); setLinkError('')
    try {
      const share = await requestClaimShareLink(targetCard.id)
      if (isStale()) return
      setLink(share.link); setLinkKind(share.kind)
      if (share.notice === 'CLAIM_RELEASE_PAGE_PENDING') setNotice(share.noticeDetail || '小程序正式版还没更新到免密领取页，好友打开会看到旧版领取页')
      setLinkStage('ready')
    } catch (e) {
      if (isStale()) return
      setLinkStage('failed'); setLinkError(shareFailureMessage(e))
    }
  }

  const toggleFallback = () => {
    const next = !fallbackOpen
    setFallbackOpen(next)
    if (next && !link && linkStage !== 'loading') loadFallbackLink()
  }

  const savePoster = async () => {
    if (!posterUrl) return
    const name = `budu-sweet-card-${card?.publicCardNo ? String(card.publicCardNo).slice(-4) : 'poster'}.png`
    try {
      const file = dataUrlToFile(posterUrl, name)
      if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: 'budu 甜意卡' })
        onToast?.('可长按海报直接保存或转发给微信好友')
        return
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return
    }
    const a = document.createElement('a')
    a.href = posterUrl
    a.download = name
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    onToast?.('可长按海报直接保存或转发给微信好友')
  }

  const copyAndOpen = async () => {
    const text = shareCopy(amountText, link)
    const ok = await copyText(text)
    setCopied(ok)
    onToast?.(ok ? '文案与链接已复制，去微信粘贴发送吧' : '复制失败，请长按下方链接手动复制')
    if (ok) openWeixinScheme()
  }

  const copyLinkOnly = async () => {
    const ok = await copyText(link)
    setCopied(ok)
    onToast?.(ok ? '链接已复制' : '复制失败，请长按链接手动复制')
  }

  const { rendered, dataState } = useOverlayPresence(Boolean(open && card), 220)
  if (!rendered || !card) return null

  return (
    <div
      data-budu-overlay-root
      data-state={dataState}
      className="budu-overlay-viewport budu-motion-backdrop z-[150] flex items-end"
      role="dialog"
      aria-modal="true"
      aria-label="转发甜意卡"
    >
      <OverlayScrim state={dataState} onClick={onClose} />
      <div data-state={dataState} className="budu-motion-sheet max-h-[92vh] w-full overflow-y-auto rounded-t-[26px] bg-white shadow-modal" style={{ paddingBottom: 'max(14px, env(safe-area-inset-bottom))' }}>
        <div className="flex items-center justify-between px-4 py-3">
          <h2 className="text-[16px] font-black text-slate-900">转发给微信好友</h2>
          <button type="button" onClick={onClose} aria-label="关闭" className="grid h-9 w-9 place-items-center rounded-xl bg-slate-100 text-slate-400"><X className="h-4 w-4" /></button>
        </div>

        <div className="px-4">
          {stage !== 'browser-ready' && <div className="rounded-2xl bg-[linear-gradient(135deg,#9E345B,#681B38)] px-4 py-3.5 text-white">
            <p className="text-[10px] font-bold tracking-[0.22em] text-white/55">budu SWEET CARD · 甜意卡</p>
            <p className="mt-1 text-[24px] font-black leading-none tabular-nums">{amountText}</p>
            <p className="mt-1.5 text-[11px] text-white/65">{card.recipientNote || 'With a little sweetness, from budu.'}</p>
          </div>}

          <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2 text-[11px] leading-5 text-slate-500">
            当前环境：{inMiniProgram ? '微信小程序内（原生卡片转发）' : '手机浏览器 / PWA（甜意卡海报）'}
          </p>

          {stage === 'preparing' && <p className="mt-4 flex items-center justify-center gap-2 py-6 text-[13px] font-bold text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />正在生成甜意卡海报…</p>}

          {stage === 'mini-ready' && <p className="mt-4 flex items-center justify-center gap-2 py-6 text-[13px] font-bold text-emerald-600"><Check className="h-4 w-4" />正在打开原生转赠页…</p>}

          {stage === 'browser-ready' && <div className="mt-3 space-y-2">
            <img src={posterUrl} alt="甜意卡海报，长按可保存或转发给微信好友" className="mx-auto max-h-[52vh] w-auto rounded-2xl shadow-md" draggable={false} />
            <button type="button" onClick={savePoster} className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-[#07C160] text-[15px] font-black text-white">
              <Download className="h-[18px] w-[18px]" />保存甜意卡海报
            </button>
            {notice && (
              <p className="rounded-xl bg-amber-50 px-3 py-2 text-[11px] leading-4 text-amber-800">{notice}</p>
            )}
            <p className="text-center text-[10px] leading-4 text-slate-400">长按海报可保存或转发给微信好友；领取码 7 天内有效。</p>
            <button type="button" onClick={toggleFallback} aria-expanded={fallbackOpen} className="flex w-full items-center justify-center gap-1 py-1 text-[12px] font-bold text-slate-500">
              改用微信链接转发（备用）<ChevronDown className={`h-3.5 w-3.5 transition-transform ${fallbackOpen ? 'rotate-180' : ''}`} />
            </button>
            {fallbackOpen && <div className="space-y-2">
              {linkStage === 'loading' && <p className="flex items-center justify-center gap-2 py-3 text-[12px] font-bold text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />正在生成微信链接…</p>}
              {linkStage === 'failed' && <div className="space-y-2">
                <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2.5 text-[12px] font-bold text-rose-700">{linkError}</p>
                <button type="button" onClick={loadFallbackLink} className="h-10 w-full rounded-2xl bg-slate-900 text-[13px] font-black text-white">重试</button>
              </div>}
              {linkStage === 'ready' && <>
            <p className="rounded-xl bg-rose-50/70 px-3 py-2.5 text-[12px] leading-5 text-rose-800">
              {shareCopy(amountText, link)}
            </p>
            <div className="flex items-center gap-2 rounded-xl bg-slate-50 px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-[12px] font-mono text-slate-600">{link}</span>
              <button type="button" onClick={copyLinkOnly} className="shrink-0 rounded-lg bg-white px-2 py-1 text-[11px] font-bold text-slate-600 ring-1 ring-slate-200"><Copy className="mr-0.5 inline h-3 w-3" />链接</button>
            </div>
            <button type="button" onClick={copyAndOpen} className="mt-1 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-[#07C160] text-[15px] font-black text-white">
              <MessageCircle className="h-[18px] w-[18px]" />{copied ? '已复制 · 去微信粘贴' : '复制文案并打开微信'}
            </button>
                <p className="text-center text-[10px] leading-4 text-slate-400">
                  {linkKind === 'scheme'
                    ? '链接 7 天内有效；在微信聊天框内点击「weixin://」链接可直接拉起小程序领取页。'
                    : '短链 7 天内有效；微信内打开即直达领取页，无需输入任何激活码。'}
                </p>
              </>}
            </div>}
          </div>}

          {stage === 'failed' && <div className="mt-4 space-y-3">
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2.5 text-[12px] font-bold text-rose-700">{error}</p>
            <button type="button" onClick={prepare} className="h-11 w-full rounded-2xl bg-slate-900 text-[13px] font-black text-white">重试</button>
          </div>}
        </div>
      </div>
    </div>
  )
}
