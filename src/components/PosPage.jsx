import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Banknote, Check, ChevronDown, Gift, Minus, Package, Plus, ReceiptText, Search, ShoppingCart, Trash2, WalletCards, X } from 'lucide-react'
import { api } from '../utils/api'
import LazyImage from './LazyImage'
import { allStores, isOperatingStore, closedStoreMessage } from '../utils/selectors'
import useOperatingStores from '../hooks/useOperatingStores'
import { loadUserData } from '../utils/userData'
import CameraScanner from './CameraScanner'
import { isValidAlipayAuthCode, isValidWechatAuthCode } from '../utils/cameraScanner'
import OrderRecordsPage from './OrderRecordsPage'
import useSwipeBack from '../hooks/useSwipeBack'
import usePosOffer from '../hooks/usePosOffer'
import { OverlayScrim, useOverlayPresence } from './overlay/OverlayPrimitives'
import PosOfferPanel from './PosOfferPanel'
import BuduWordmark from './brand/BuduWordmark'
import { hasExternalOrderCreate, hasExternalSettlementConfirm } from '../../shared/accountPermissions'
import { isExternalOrder, orderSourceLabel, platformOrderOptions } from '../utils/reportCenterPos'
import {
  clearPosTransaction,
  changeCartQuantity,
  createCheckoutKey,
  formatCents,
  giftLineKey,
  getSelectedPosStore,
  loadPosStoreSession,
  migratePosCart,
  normalLineKey,
  parseLineKey,
  saveCheckoutKey,
  savePendingOrder,
  savePosCart,
  saveSuccessOrder,
  setSelectedPosStore,
} from '../utils/pos'

const paymentLabels = { wechat: '微信支付', alipay: '支付宝', cash: '现金', 'sweet-card': 'budu 甜意卡', 'sweet-card+wechat': '甜意卡 + 微信', 'sweet-card+alipay': '甜意卡 + 支付宝', 'sweet-card+cash': '甜意卡 + 现金' }
const PRODUCTS_CACHE_TTL = 60 * 1000
const FULL_REDUCTION_THRESHOLD_CENTS = 10000n
const FULL_REDUCTION_AMOUNT_CENTS = 600n
const productsCacheKey = (userId) => `budu-pos-products:${userId}`

function parseCustomReductionInput(value) {
  const text = String(value ?? '').trim()
  if (!text) return { valid: true, cents: 0n, error: '' }
  if (!/^\d+(?:\.\d{0,2})?$/.test(text)) {
    return { valid: false, cents: 0n, error: '请输入正确金额（最多两位小数）' }
  }
  const [yuanPart, fracPart = ''] = text.split('.')
  const cents = BigInt(yuanPart) * 100n + BigInt(fracPart.padEnd(2, '0'))
  if (cents > 99999999999n) return { valid: false, cents: 0n, error: '减免金额超出允许范围' }
  return { valid: true, cents, error: '' }
}

function isIpadViewport() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  const userAgent = navigator.userAgent || ''
  const ipadDevice = /iPad/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1)
  return ipadDevice && window.innerWidth >= 768 && window.innerWidth <= 1366
}

function parseDiscountPercent(value) {
  const num = Number(String(value ?? '').trim())
  if (!Number.isFinite(num) || num < 0.1 || num > 10) return 100
  return Math.max(1, Math.min(100, Math.round(num * 10)))
}

function allowedStores(user, stores) {
  if (user.role === 'developer' || user.role === 'finance' || user.role === 'admin') return stores
  const allowed = new Set(user.storeKeys || [])
  return stores.filter((store) => allowed.has(store.key))
}

export default function PosPage({ user, onExit, scannerDecoderFactory, initialOrder = null }) {
  const stores = allowedStores(user, useOperatingStores())
  const [storeId, setStoreId] = useState(() => {
    // 旧待付单仍按保存归属打开查看/查单，不能把它改挂到新的营业门店。
    if (initialOrder?.storeId && allowedStores(user, allStores()).some((store) => store.key === initialOrder.storeId)) return initialOrder.storeId
    const saved = getSelectedPosStore(user.id)
    return stores.some((store) => store.key === saved) ? saved : stores[0]?.key || ''
  })
  const [products, setProducts] = useState([])
  const [cart, setCartState] = useState({})
  const cartRef = useRef(cart)
  // 同步草稿引用用于异步核价后的整车比对，保护尚未渲染的手工操作。
  const setCart = (update) => {
    const next = typeof update === 'function' ? update(cartRef.current) : update
    cartRef.current = next
    setCartState(next)
  }
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('全部')
  const [stage, setStage] = useState('loading')
  const [order, setOrder] = useState(null)
  const [payment, setPayment] = useState(null)
  const [checkoutKey, setCheckoutKeyState] = useState('')
  const [sessionLoaded, setSessionLoaded] = useState(false)
  const [loadingProducts, setLoadingProducts] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [paying, setPaying] = useState('')
  const [queryingPayment, setQueryingPayment] = useState(false)
  const [scannerChannel, setScannerChannel] = useState('')
  const [posConfig, setPosConfig] = useState(null)
  const [cashConfirm, setCashConfirm] = useState(false)
  const [sweetCardPreview, setSweetCardPreview] = useState(null)
  const [sweetCardToken, setSweetCardToken] = useState('')
  const [cartOpen, setCartOpen] = useState(false)
  const { rendered: cartRendered, dataState: cartState } = useOverlayPresence(cartOpen, 220)
  const [platformCheckout, setPlatformCheckout] = useState(null)
  const [showOrders, setShowOrders] = useState(false)
  const [resumedSession, setResumedSession] = useState(null)
  // Balls 礼盒搭配面板
  const [comboProduct, setComboProduct] = useState(null)
  const [comboSlots, setComboSlots] = useState([])
  const [comboActiveSlot, setComboActiveSlot] = useState(0)
  const [comboReady, setComboReady] = useState(false)
  const [discount, setDiscount] = useState('10')
  const [reductionMode, setReductionMode] = useState('none')
  const [customReduction, setCustomReduction] = useState('')
  const [remark, setRemark] = useState('')
  const [variantGroup, setVariantGroup] = useState(null)
  const [isDesktop, setIsDesktop] = useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1024px)').matches
      : true
  ))
  const [isIpad, setIsIpad] = useState(isIpadViewport)
  const [error, setError] = useState('')
  const canCreateExternalOrder = hasExternalOrderCreate(user)
  const canConfirmExternalSettlement = hasExternalSettlementConfirm(user)
  const canCompletePlatformOrder = canCreateExternalOrder && canConfirmExternalSettlement
  const storeOperating = stores.some((store) => store.key === storeId)
  const paymentStoreOperating = isOperatingStore(order?.storeId || storeId)

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const onChange = () => setIsDesktop(mq.matches)
    mq.addEventListener?.('change', onChange)
    setIsDesktop(mq.matches)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  useEffect(() => {
    const updateIpadViewport = () => setIsIpad(isIpadViewport())
    window.addEventListener('resize', updateIpadViewport)
    window.addEventListener('orientationchange', updateIpadViewport)
    updateIpadViewport()
    return () => {
      window.removeEventListener('resize', updateIpadViewport)
      window.removeEventListener('orientationchange', updateIpadViewport)
    }
  }, [])

  // POS 配置与「当前所选门店」强绑定：切换门店立即重置为 fail-closed（仅现金），
  // 并按新门店重新拉取；过期响应由 active 守卫丢弃（门店切换后旧响应不得覆盖新配置）。
  useEffect(() => {
    let active = true
    setPosConfig(null)
    const query = storeId ? `?storeId=${encodeURIComponent(storeId)}` : ''
    api(`/v2/pos/config${query}`)
      .then((data) => { if (active) setPosConfig(data) })
      .catch(() => { /* 配置读取失败时 fail closed：只保留现金，绝不回退为可用的模拟微信支付 */ })
    return () => { active = false }
  }, [user.id, storeId, order?.id])

  useEffect(() => {
    let active = true
    const cached = (() => {
      try {
        const raw = sessionStorage.getItem(productsCacheKey(user.id))
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (parsed && Array.isArray(parsed.rows) && Date.now() - parsed.at < PRODUCTS_CACHE_TTL) return parsed.rows
      } catch { /* 缓存损坏时忽略 */ }
      return null
    })()
    if (cached) {
      setProducts(cached)
      setLoadingProducts(false)
    }
    api('/v2/pos/products')
      .then((data) => {
        if (!active) return
        setProducts(data.rows || [])
        try {
          sessionStorage.setItem(productsCacheKey(user.id), JSON.stringify({ at: Date.now(), rows: data.rows || [] }))
        } catch { /* 存储失败不影响功能 */ }
      })
      .catch((e) => { if (active) setError(e.message) })
      .finally(() => { if (active) setLoadingProducts(false) })
    return () => { active = false }
  }, [user.id])

  useEffect(() => {
    if (!storeId && stores[0]) setStoreId(stores[0].key)
  }, [storeId, stores])

  useEffect(() => {
    if (!storeId) return
    let active = true
    setSessionLoaded(false)
    setSelectedPosStore(user.id, storeId)
    const session = loadPosStoreSession(user.id, storeId)
    setCart(migratePosCart(session.cart && typeof session.cart === 'object' ? session.cart : {}))
    setDiscount('10')
    setReductionMode('none')
    setCustomReduction('')
    setRemark('')
    setCheckoutKeyState(session.checkoutKey)
    setOrder(null)
    setPayment(null)
    setScannerChannel('')
    setPlatformCheckout(null)
    setError('')
    const initialOrderId = initialOrder?.storeId === storeId ? initialOrder.id : ''
    const restoreId = initialOrderId || session.successOrderId || session.pendingOrderId
    if (!restoreId) {
      setStage('ordering')
      setSessionLoaded(true)
      return
    }
    if (initialOrderId) {
      const sameCheckout = session.pendingOrderId === initialOrderId
        || (session.checkoutKey && session.checkoutKey === initialOrder?.checkoutKey)
      setResumedSession(sameCheckout ? null : {
        cart: migratePosCart(session.cart && typeof session.cart === 'object' ? session.cart : {}),
        checkoutKey: session.checkoutKey || '',
      })
    }
    setStage('loading')
    api(`/v2/pos/orders/${restoreId}`)
      .then((data) => {
        if (!active) return
        setOrder(data.order)
        setPayment(data.order.payments?.[0] || null)
        if (data.order.status === 'completed') {
          savePendingOrder(user.id, storeId, '')
          saveSuccessOrder(user.id, storeId, data.order.id)
          setCart({})
          setStage('success')
        } else {
          savePendingOrder(user.id, storeId, data.order.id)
          setStage('payment')
        }
      })
      .catch(() => {
        if (!active) return
        savePendingOrder(user.id, storeId, '')
        saveSuccessOrder(user.id, storeId, '')
        setStage('ordering')
      })
      .finally(() => { if (active) setSessionLoaded(true) })
    return () => { active = false }
  }, [storeId, user.id, initialOrder?.id, initialOrder?.storeId])

  useEffect(() => {
    if (sessionLoaded && storeId) {
      try { savePosCart(user.id, storeId, cartRef.current) }
      catch { offer.cartStorageFailed() }
    }
  }, [cart, sessionLoaded, storeId, user.id])

  const productMap = useMemo(() => new Map(products.map((product) => [product.productId, product])), [products])
  const categories = useMemo(() => {
    const rank = new Map()
    for (const product of products) {
      const name = product.posCategory || '其他'
      rank.set(name, Math.min(rank.get(name) ?? Number.POSITIVE_INFINITY, product.sortOrder || 0))
    }
    return ['全部', ...[...rank].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0], 'zh-CN')).map(([name]) => name)]
  }, [products])
  const visibleProducts = useMemo(() => {
    const q = query.trim().toLowerCase()
    return products.filter((product) => {
      if (category !== '全部' && product.posCategory !== category) return false
      return !q || [product.name, product.sku, product.barcode, product.variantName, product.productGroup?.name].some((value) => String(value || '').toLowerCase().includes(q))
    })
  }, [products, query, category])
  const catalogItems = useMemo(() => {
    const singles = []
    const grouped = new Map()
    for (const product of visibleProducts) {
      const group = product.productGroup?.isActive ? product.productGroup : null
      if (!group) {
        singles.push({ kind: 'product', key: `product:${product.productId}`, product, sortOrder: product.sortOrder })
        continue
      }
      const current = grouped.get(group.id) || { kind: 'group', key: `group:${group.id}`, group, members: [], sortOrder: group.sortOrder }
      current.members.push(product)
      grouped.set(group.id, current)
    }
    const items = [...singles]
    for (const item of grouped.values()) {
      if (item.members.length === 1) items.push({ kind: 'product', key: `product:${item.members[0].productId}`, product: item.members[0], sortOrder: item.members[0].sortOrder })
      else items.push(item)
    }
    return items.sort((a, b) => a.sortOrder - b.sortOrder || (a.kind === 'group' ? a.group.name : a.product.name).localeCompare((b.kind === 'group' ? b.group.name : b.product.name), 'zh-CN'))
  }, [visibleProducts])
  // Balls 礼盒：SKU 前缀识别 combo 商品；口味候选 = 同分类非 combo 商品
  const isComboProduct = (product) => /BUDU-CHOC-BALLS/i.test(String(product?.sku || ''))
  const comboFlavors = useMemo(() => products.filter((p) => p.posCategory === '巧克力豆' && !isComboProduct(p)), [products])
  const cartLines = useMemo(() => Object.entries(cart)
    .map(([key, quantity]) => {
      const { productId, gift } = parseLineKey(key)
      // combo 行 key 形如 `${productId}::n::bb,id1,id2,id3,id4`
      const comboPart = String(key).split('::')[2]
      const comboIds = comboPart && comboPart.startsWith('bb,') ? comboPart.split(',').slice(1) : []
      const comboNames = comboIds.map((id) => {
        const f = productMap.get(id)
        return f ? String(f.name).replace(/^巧克力豆\./, '') : id
      })
      return { key, product: productMap.get(productId), quantity: Number(quantity), gift, comboIds, comboNames }
    })
    .filter((line) => line.product && Number.isInteger(line.quantity) && line.quantity > 0), [cart, productMap])
  const cartCount = cartLines.reduce((sum, line) => sum + line.quantity, 0)
  const discountPercent = parseDiscountPercent(discount)
  const cartSubtotal = cartLines.reduce((sum, line) => (
    sum + BigInt(line.product.salePriceCents) * BigInt(line.quantity)
  ), 0n)
  const chargeableSubtotal = cartLines.reduce((sum, line) => (
    line.gift ? sum : sum + BigInt(line.product.salePriceCents) * BigInt(line.quantity)
  ), 0n)
  const afterPercentSubtotal = (chargeableSubtotal * BigInt(discountPercent) + 50n) / 100n
  const percentDiscountAmount = chargeableSubtotal - afterPercentSubtotal
  const giftDiscountAmount = cartSubtotal - chargeableSubtotal
  const canApplyFull100 = afterPercentSubtotal >= FULL_REDUCTION_THRESHOLD_CENTS
  const full100Shortfall = canApplyFull100 ? 0n : FULL_REDUCTION_THRESHOLD_CENTS - afterPercentSubtotal
  const customReductionParsed = parseCustomReductionInput(customReduction)
  const reductionCents = reductionMode === 'full100_6'
    ? (canApplyFull100 ? FULL_REDUCTION_AMOUNT_CENTS : 0n)
    : reductionMode === 'custom'
      ? (customReductionParsed.valid ? customReductionParsed.cents : 0n)
      : 0n
  const reductionError = (() => {
    if (reductionMode === 'custom') {
      if (!customReductionParsed.valid) return customReductionParsed.error
      if (customReductionParsed.cents > afterPercentSubtotal) return '减免金额不能超过折后金额'
      if (customReductionParsed.cents > 0n && afterPercentSubtotal - customReductionParsed.cents <= 0n) {
        return '实收金额需大于 ¥0.00'
      }
    }
    if (cartCount > 0 && afterPercentSubtotal - reductionCents <= 0n) {
      return '实收金额需大于 ¥0.00'
    }
    return ''
  })()
  const cartTotal = afterPercentSubtotal > reductionCents ? afterPercentSubtotal - reductionCents : 0n
  const cartDiscountAmount = cartSubtotal - cartTotal
  const hasOrderDiscountSummary = percentDiscountAmount > 0n || reductionCents > 0n || giftDiscountAmount > 0n
  const discountBreakdownText = useMemo(() => {
    if (!hasOrderDiscountSummary) return ''
    const parts = [`原价 ${formatCents(cartSubtotal)}`]
    if (giftDiscountAmount > 0n) parts.push(`赠品 -${formatCents(giftDiscountAmount)}`)
    if (percentDiscountAmount > 0n) parts.push(`折扣 -${formatCents(percentDiscountAmount)}`)
    if (reductionCents > 0n) parts.push(`减免 -${formatCents(reductionCents)}`)
    return parts.join(' · ')
  }, [hasOrderDiscountSummary, cartSubtotal, giftDiscountAmount, percentDiscountAmount, reductionCents])
  const checkoutBlocked = !storeOperating || !cartCount || submitting || Boolean(reductionError) || cartTotal <= 0n
  const mockMode = posConfig ? posConfig.mock : (order ? order.paymentMode === 'mock' : true)
  // 通道完全以服务端 /pos/config 为准；读取失败时 fail closed（仅现金）。
  const channels = posConfig?.channels?.length ? posConfig.channels : ['cash']

  const invalidateCheckout = () => {
    setCheckoutKeyState('')
    if (storeId) saveCheckoutKey(user.id, storeId, '')
  }
  useEffect(() => {
    if (reductionMode === 'full100_6' && !canApplyFull100) {
      setCheckoutKeyState('')
      if (storeId) saveCheckoutKey(user.id, storeId, '')
      setReductionMode('none')
    }
  }, [reductionMode, canApplyFull100, storeId, user.id])
  const offer = usePosOffer({ userId: user.id, storeId, cart, getCart: () => cartRef.current,
    setCart, setProducts, stage, sessionLoaded, submitting, discountPercent, reductionCents, order, invalidateCheckout })
  const closeCartPanel = () => {
    if (offer.view) offer.close()
    else setCartOpen(false)
  }
  const changeQuantity = (lineKey, delta) => {
    offer.cartEdited(lineKey)
    invalidateCheckout()
    setCart((current) => changeCartQuantity(current, lineKey, delta))
  }
  /** 商品点击加购：combo 商品（Balls 礼盒）打开搭配面板，其余直接 +1 */
  const addProduct = (product) => {
    if (isComboProduct(product)) {
      setComboProduct(product)
      setComboSlots(['', '', '', ''])
      setComboActiveSlot(0)
      setComboReady(false)
      return
    }
    changeQuantity(normalLineKey(product.productId), 1)
  }
  /** combo 行加减：同口味组合合并数量 */
  const changeComboQuantity = (line, delta) => {
    const key = comboLineKey(line.product.productId, line.comboIds)
    offer.cartEdited(key)
    invalidateCheckout()
    setCart((current) => changeCartQuantity(current, key, delta))
  }
  /** combo 行 key：productId::n::bb,id1,id2,id3,id4 */
  const comboLineKey = (productId, ids) => `${productId}::n::bb,${(ids || []).join(',')}`
  const removeLine = (lineKey) => {
    offer.cartEdited(lineKey)
    invalidateCheckout()
    setCart((current) => { const next = { ...current }; delete next[lineKey]; return next })
  }
  const clearCart = () => {
    if (cartCount && !window.confirm('确认清空当前订单中的全部商品吗？')) return
    invalidateCheckout()
    offer.resetDraft()
    setCart({})
  }
  const toggleGift = (line) => {
    offer.cartEdited(line.key)
    invalidateCheckout()
    setCart((current) => {
      const quantity = Number(current[line.key] || 0)
      if (!quantity) return current
      const next = { ...current }
      delete next[line.key]
      const target = line.gift ? normalLineKey(line.product.productId) : giftLineKey(line.product.productId)
      next[target] = Math.min(999, Number(next[target] || 0) + quantity)
      return next
    })
  }
  const setDiscountValue = (value) => {
    invalidateCheckout()
    setDiscount(value)
  }
  const selectReductionMode = (mode) => {
    invalidateCheckout()
    if (mode === 'full100_6' && !canApplyFull100) return
    setReductionMode(mode)
    if (mode !== 'custom') setCustomReduction('')
  }
  const setCustomReductionValue = (value) => {
    invalidateCheckout()
    setReductionMode('custom')
    setCustomReduction(value)
  }
  const setRemarkValue = (value) => {
    invalidateCheckout()
    setRemark(value)
  }

  const renderCartLine = (line) => {
    const { product, quantity, gift, comboNames } = line
    const giftQty = gift ? quantity : 0
    const isGift = gift
    const isCombo = Array.isArray(line.comboIds) && line.comboIds.length > 0
    const lineAmount = gift ? 0n : BigInt(product.salePriceCents) * BigInt(quantity)
    return (
      <div key={line.key} className="rounded-xl border border-slate-100 bg-slate-50 p-2.5">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-bold text-slate-800">
              {isCombo ? `Balls-礼盒（${(comboNames || []).join(' / ')}）` : product.name}
            </p>
            <p className="mt-1 text-xs tabular-nums text-ink-secondary">{formatCents(product.salePriceCents)} / {product.unit}{isGift && <span className="ml-1.5 rounded-full bg-budu-50 px-1.5 py-0.5 text-[11px] font-bold text-budu-700">赠 {giftQty}</span>}</p>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            <button onClick={() => toggleGift(line)} className={`flex min-h-11 shrink-0 select-none items-center gap-1 rounded-xl px-3 text-xs font-bold ${isGift ? 'bg-budu-500 text-white' : 'bg-slate-100 text-ink-secondary hover:text-budu-600'}`} aria-label={`赠送 ${product.name}`}><Gift className="h-3.5 w-3.5" />赠</button>
            <button onClick={() => removeLine(line.key)} className="grid h-11 w-11 shrink-0 select-none place-items-center rounded-xl text-ink-tertiary hover:bg-budu-50 hover:text-budu-600" aria-label={`删除 ${product.name}`}><Trash2 className="h-4 w-4" /></button>
          </div>
        </div>
        <div className="mt-2 flex items-center">
          <strong className={`text-sm tabular-nums ${isGift ? 'text-budu-600' : 'text-budu-600'}`}>{isGift ? (giftQty === quantity ? '¥0.00 赠送' : `${formatCents(lineAmount)} 赠${giftQty}`) : formatCents(lineAmount)}</strong>
          <div className="ml-auto flex items-center overflow-hidden rounded-xl border border-slate-200 bg-surface">
            <button onClick={() => (isCombo ? changeComboQuantity(line, -1) : changeQuantity(line.key, -1))} className="grid h-11 w-11 select-none place-items-center text-ink-secondary active:bg-slate-100" aria-label={`减少 ${product.name}`}><Minus className="h-4 w-4" /></button>
            <span className="min-w-8 select-none text-center text-sm font-bold tabular-nums text-ink">{quantity}</span>
            <button onClick={() => (isCombo ? changeComboQuantity(line, 1) : changeQuantity(line.key, 1))} className="grid h-11 w-11 select-none place-items-center text-budu-600 active:bg-budu-50" aria-label={`增加 ${product.name}`}><Plus className="h-4 w-4" /></button>
          </div>
        </div>
      </div>
    )
  }

  const renderDesktopCartLine = (line, index) => {
    const { product, quantity, gift, comboNames } = line
    const giftQty = gift ? quantity : 0
    const isGift = gift
    const isCombo = Array.isArray(line.comboIds) && line.comboIds.length > 0
    const lineAmount = gift ? 0n : BigInt(product.salePriceCents) * BigInt(quantity)
    return (
      <div key={line.key} className="group grid grid-cols-[20px_minmax(0,1fr)_96px_156px] items-center gap-1.5 border-b border-slate-100 px-3 py-2.5 hover:bg-slate-50">
        <span className="text-center text-xs font-semibold tabular-nums text-ink-tertiary">{index + 1}</span>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <p className="truncate text-[13px] font-bold text-ink">
              {isCombo ? `Balls-礼盒（${(comboNames || []).join(' / ')}）` : product.name}
            </p>
            {isGift && <span className="shrink-0 rounded bg-budu-50 px-1.5 py-0.5 text-[11px] font-bold text-budu-700">赠 {giftQty}</span>}
          </div>
          <p className="mt-0.5 truncate text-[11px] tabular-nums text-ink-secondary">{product.sku || '无 SKU'} · {formatCents(product.salePriceCents)}/{product.unit}</p>
        </div>
        <div className="flex h-9 items-center overflow-hidden rounded-lg border border-slate-200 bg-surface">
          <button onClick={() => (isCombo ? changeComboQuantity(line, -1) : changeQuantity(line.key, -1))} className="grid h-full w-8 select-none place-items-center text-ink-secondary active:bg-slate-100" aria-label={`减少 ${product.name}`}><Minus className="h-3 w-3" /></button>
          <span className="min-w-7 flex-1 select-none text-center text-xs font-bold tabular-nums text-ink">{quantity}</span>
          <button onClick={() => (isCombo ? changeComboQuantity(line, 1) : changeQuantity(line.key, 1))} className="grid h-full w-8 select-none place-items-center text-budu-600 active:bg-budu-50" aria-label={`增加 ${product.name}`}><Plus className="h-3 w-3" /></button>
        </div>
        <div className="flex items-center justify-end gap-1.5">
          <strong className={`min-w-0 truncate text-right text-xs tabular-nums ${isGift ? 'text-budu-600' : 'text-ink'}`}>{isGift ? (giftQty === quantity ? '¥0.00 赠送' : `${formatCents(lineAmount)} 赠${giftQty}`) : formatCents(lineAmount)}</strong>
          <div className="flex shrink-0 items-center gap-2.5">
            <button onClick={() => toggleGift(line)} className={`grid h-9 w-9 shrink-0 select-none place-items-center rounded-lg ${isGift ? 'bg-budu-500 text-white' : 'text-ink-tertiary hover:bg-budu-50 hover:text-budu-600'}`} aria-label={`赠送 ${product.name}`} title="赠送"><Gift className="h-4 w-4" /></button>
            <button onClick={() => removeLine(line.key)} className="grid h-9 w-9 shrink-0 select-none place-items-center rounded-lg text-ink-tertiary hover:bg-budu-50 hover:text-budu-600" aria-label={`删除 ${product.name}`} title="删除"><Trash2 className="h-4 w-4" /></button>
          </div>
        </div>
      </div>
    )
  }

  const renderDiscountControls = () => (
    <div className="space-y-2.5">
      <div>
        <p className="text-xs text-slate-400">折扣</p>
        <div className="mt-1 flex items-center gap-1.5 overflow-x-auto">
          {[['10', '不打折'], ['9', '9折'], ['8.5', '8.5折'], ['8', '8折']].map(([value, label]) => (
            <button key={value} type="button" onClick={() => setDiscountValue(value)} className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-semibold ${discount === value ? 'bg-budu-500 text-white' : 'bg-slate-100 text-slate-500'}`}>{label}</button>
          ))}
          <label className="relative shrink-0">
            <input value={discount} onChange={(e) => setDiscountValue(e.target.value)} inputMode="decimal" aria-label="折扣输入" className="h-10 w-16 rounded-lg border border-slate-200 bg-surface pl-2 pr-6 text-xs font-semibold tabular-nums outline-none focus:border-budu-500" />
            <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[11px] text-ink-secondary">折</span>
          </label>
        </div>
      </div>
      <div>
        <div className="flex items-center justify-between gap-2">
          <p className="shrink-0 text-xs text-slate-400">减免</p>
          {reductionError ? (
            <p role="alert" className="truncate text-[11px] font-semibold text-rose-600">{reductionError}</p>
          ) : cartCount > 0 && !canApplyFull100 ? (
            <p className="truncate text-[11px] tabular-nums text-slate-400">满¥100可用，差{formatCents(full100Shortfall)}</p>
          ) : null}
        </div>
        <div className="mt-1 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => selectReductionMode('none')}
            className={`shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-semibold ${reductionMode === 'none' ? 'bg-budu-500 text-white' : 'bg-slate-100 text-slate-500'}`}
          >
            不减免
          </button>
          <button
            type="button"
            disabled={!canApplyFull100}
            onClick={() => selectReductionMode('full100_6')}
            className={`shrink-0 rounded-lg px-2.5 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-300 ${reductionMode === 'full100_6' ? 'bg-budu-500 text-white' : 'bg-slate-100 text-slate-500'}`}
          >
            满100减6
          </button>
          <label className="relative min-w-0 flex-1 max-w-[132px]">
            <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-ink-secondary">¥</span>
            <input
              value={customReduction}
              onFocus={() => {
                if (reductionMode !== 'custom') selectReductionMode('custom')
              }}
              onChange={(e) => setCustomReductionValue(e.target.value)}
              inputMode="decimal"
              placeholder="自定义"
              aria-label="自定义减免金额"
              className={`h-9 w-full rounded-lg border bg-surface pl-5 pr-2 text-xs font-semibold tabular-nums outline-none ${reductionMode === 'custom' && reductionError ? 'border-rose-400 text-rose-700 focus:border-rose-500' : reductionMode === 'custom' ? 'border-budu-500 focus:border-budu-500' : 'border-slate-200 focus:border-budu-500'}`}
            />
          </label>
        </div>
      </div>
      <label className="block text-xs text-slate-400">备注<input value={remark} onChange={(e) => setRemarkValue(e.target.value)} placeholder="订单备注" className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-budu-400" /></label>
    </div>
  )

  const checkout = async () => {
    if (!storeOperating) return setError(closedStoreMessage(storeId))
    if (!storeId || cartLines.length === 0 || submitting) return
    if (reductionError || cartTotal <= 0n) return setError(reductionError || '实收金额需大于 ¥0.00')
    setSubmitting(true)
    setError('')
    let key = checkoutKey
    if (!key) {
      key = createCheckoutKey()
      setCheckoutKeyState(key)
      saveCheckoutKey(user.id, storeId, key)
    }
    offer.prepareCheckout(key)
    try {
      const data = await api('/v2/pos/orders', {
        method: 'POST',
        body: JSON.stringify({
          storeId,
          checkoutKey: key,
          items: cartLines.map((line) => ({
            productId: line.product.productId,
            quantity: line.quantity,
            gift: line.gift,
            ...(Array.isArray(line.comboIds) && line.comboIds.length > 0 ? { comboFlavorIds: line.comboIds } : {}),
          })),
          discountPercent,
          reductionCents: reductionCents.toString(),
          reductionCode: reductionCents > 0n
            ? (reductionMode === 'full100_6' ? 'FULL_100_MINUS_6' : (reductionMode === 'custom' ? 'CUSTOM' : ''))
            : '',
          remark,
        }),
      })
      setOrder(data.order)
      savePendingOrder(user.id, storeId, data.order.id)
      saveSuccessOrder(user.id, storeId, '')
      setStage(data.order.status === 'completed' ? 'success' : 'payment')
    } catch (e) {
      setError(e.message)
    } finally {
      setSubmitting(false)
    }
  }

  const openPlatformCheckout = () => {
    if (!storeOperating) return setError(closedStoreMessage(storeId))
    if (reductionError || cartTotal <= 0n) return setError(reductionError || '实收金额需大于 ¥0.00')
    if (!cartCount || submitting || !canCreateExternalOrder) return
    setCartOpen(false)
    setError('')
    setPlatformCheckout({ source: '', requestKey: '' })
  }

  const selectPlatformSource = (source) => {
    if (!canCompletePlatformOrder || submitting) return
    setError('')
    setPlatformCheckout({ source, requestKey: createCheckoutKey() })
  }

  const checkoutExternalOrder = async () => {
    if (!storeOperating) return setError(closedStoreMessage(storeId))
    if (!storeId || cartLines.length === 0 || submitting || !canCompletePlatformOrder || !platformCheckout?.source) return
    if (reductionError || cartTotal <= 0n) return setError(reductionError || '实收金额需大于 ¥0.00')
    setSubmitting(true)
    setError('')
    try {
      const data = await api('/v2/pos/external-orders', {
        method: 'POST',
        body: JSON.stringify({
          storeId,
          orderSource: platformCheckout.source,
          requestKey: platformCheckout.requestKey,
          confirm: true,
          items: cartLines.map((line) => ({
            productId: line.product.productId,
            quantity: line.quantity,
            gift: line.gift,
            ...(Array.isArray(line.comboIds) && line.comboIds.length > 0 ? { comboFlavorIds: line.comboIds } : {}),
          })),
          discountPercent,
          reductionCents: reductionCents.toString(),
          reductionCode: reductionCents > 0n
            ? (reductionMode === 'full100_6' ? 'FULL_100_MINUS_6' : (reductionMode === 'custom' ? 'CUSTOM' : ''))
            : '',
          remark,
        }),
      })
      setOrder(data.order)
      setPayment(null)
      setCart({})
      savePosCart(user.id, storeId, {})
      savePendingOrder(user.id, storeId, '')
      saveSuccessOrder(user.id, storeId, data.order.id)
      saveCheckoutKey(user.id, storeId, '')
      setCheckoutKeyState('')
      setPlatformCheckout(null)
      setStage('success')
    } catch (e) {
      setError(e.status >= 500 ? '平台订单记录失败，未写入 budu，请重新确认。' : e.message)
    } finally {
      setSubmitting(false)
    }
  }

  const completePayment = async (paymentMethod, authCode = '') => {
    if (!paymentStoreOperating) return setError(closedStoreMessage(order?.storeId || storeId, true))
    if (!order || paying) return
    if (['wechat', 'alipay'].includes(paymentMethod) && !authCode) {
      setError('请先扫描顾客付款码')
      return
    }
    setPaying(paymentMethod)
    setError('')
    try {
      const data = await api(`/v2/pos/orders/${order.id}/payments`, {
        method: 'POST',
        body: JSON.stringify({
          channel: paymentMethod,
          requestKey: `${order.id}:${paymentMethod}:${createCheckoutKey()}`,
          ...(authCode ? { authCode } : {}),
        }),
      })
      setOrder(data.order)
      setPayment(data.payment)
      if (data.order.status === 'completed' && data.order.paymentStatus === 'paid') {
        if (resumedSession === null) {
          setCart({})
          savePosCart(user.id, storeId, {})
        }
        savePendingOrder(user.id, storeId, '')
        saveSuccessOrder(user.id, storeId, data.order.id)
        saveCheckoutKey(user.id, storeId, '')
        setCheckoutKeyState('')
        setStage('success')
      } else if (['failed', 'timeout'].includes(data.payment.status)) {
        setError(data.payment.failureMessage || '支付未成功，可以重新选择支付方式')
      } else {
        setError('支付处理中，请稍后查询支付结果')
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setPaying('')
    }
  }

  const startPayment = (paymentMethod) => {
    if (!paymentStoreOperating) return setError(closedStoreMessage(order?.storeId || storeId, true))
    if (paying) return
    setError('')
    if (paymentMethod === 'cash') setCashConfirm(true)
    else setScannerChannel(paymentMethod)
  }

  const acceptScannedCode = (authCode) => {
    if (!paymentStoreOperating) return setError(closedStoreMessage(order?.storeId || storeId, true))
    const paymentMethod = scannerChannel
    setScannerChannel('')
    if (!paymentMethod) return
    if (String(authCode).startsWith('budu:sc:v1:')) {
      if (posConfig?.sweetCard?.enabled !== true) { setError(posConfig?.sweetCard?.reason || '当前门店暂未开启甜意卡'); return }
      setPaying('sweet-card')
      api(`/v2/pos/orders/${order.id}/sweet-card/inspect`, { method: 'POST', body: JSON.stringify({ token: authCode }) })
        .then((data) => { setSweetCardToken(authCode); setSweetCardPreview(data.card) })
        .catch((e) => setError(e.message))
        .finally(() => setPaying(''))
      return
    }
    // 真实微信付款码仅接受 18 位数字（前缀 10-15）；mock 模式保持向后兼容
    if (paymentMethod === 'wechat' && !mockMode && !isValidWechatAuthCode(authCode)) {
      setError('付款码无效，请重新扫描顾客的微信付款码')
      setScannerChannel('wechat')
      return
    }
    if (paymentMethod === 'alipay' && !mockMode && !isValidAlipayAuthCode(authCode)) {
      setError('付款码无效，请重新扫描顾客的支付宝付款码')
      setScannerChannel('alipay')
      return
    }
    completePayment(paymentMethod, authCode)
  }

  const confirmSweetCard = async () => {
    if (!paymentStoreOperating) return setError(closedStoreMessage(order?.storeId || storeId, true))
    if (!order || !sweetCardPreview || !sweetCardToken || paying) return
    setPaying('sweet-card'); setError('')
    try {
      const data = await api(`/v2/pos/orders/${order.id}/sweet-card/redeem`, { method: 'POST', body: JSON.stringify({ token: sweetCardToken, amountCents: sweetCardPreview.maximumRedeemableCents, requestKey: `${order.id}:sweet-card:${createCheckoutKey()}` }) })
      const nextOrder = { ...order, ...data.order, sweetCardRedemption: data.redemption }
      setOrder(nextOrder); setSweetCardPreview(null); setSweetCardToken('')
      if (nextOrder.status === 'completed') {
        setCart({}); savePosCart(user.id, storeId, {}); savePendingOrder(user.id, storeId, ''); saveSuccessOrder(user.id, storeId, nextOrder.id); setStage('success')
      }
    } catch (e) { setError(e.message) } finally { setPaying('') }
  }

  const queryCurrentPayment = async () => {
    if (!payment || queryingPayment) return
    setQueryingPayment(true)
    setError('')
    try {
      const data = await api(`/v2/pos/payments/${payment.id}/query`, { method: 'POST' })
      setPayment(data.payment)
      setOrder(data.order)
      if (data.order.status === 'completed' && data.order.paymentStatus === 'paid') {
        if (resumedSession === null) {
          setCart({})
          savePosCart(user.id, storeId, {})
        }
        savePendingOrder(user.id, storeId, '')
        saveSuccessOrder(user.id, storeId, data.order.id)
        setStage('success')
      } else {
        setError(data.payment.failureMessage || `当前支付状态：${data.payment.status}`)
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setQueryingPayment(false)
    }
  }

  const closeCurrentPayment = async () => {
    if (!payment || queryingPayment || paying) return
    setQueryingPayment(true)
    setError('')
    try {
      const data = await api(`/v2/pos/payments/${payment.id}/close`, { method: 'POST' })
      setPayment(data.payment)
      setOrder(data.order)
      setError(data.payment.status === 'closed'
        ? '当前支付已关闭，可以重新选择支付方式'
        : (data.payment.failureMessage || `当前支付状态：${data.payment.status}`))
    } catch (e) {
      setError(e.message)
    } finally {
      setQueryingPayment(false)
    }
  }

  // 支付处理中自动查询（防止回调延迟时员工重复扫码/重复扣款）
  useEffect(() => {
    if (stage !== 'payment' || !payment || !['created', 'pending'].includes(payment.status)) return
    let polls = 0
    const timer = window.setInterval(() => {
      polls += 1
      if (polls > 10) {
        window.clearInterval(timer)
        return
      }
      queryCurrentPayment()
    }, 3000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, payment?.id, payment?.status])

  const startNext = () => {
    offer.resetDraft()
    if (resumedSession !== null) {
      savePendingOrder(user.id, storeId, '')
      saveSuccessOrder(user.id, storeId, '')
      saveCheckoutKey(user.id, storeId, resumedSession.checkoutKey)
      savePosCart(user.id, storeId, resumedSession.cart)
      setCheckoutKeyState(resumedSession.checkoutKey)
      setCart(resumedSession.cart)
      setResumedSession(null)
      setOrder(null)
      setPayment(null)
      setScannerChannel('')
      setPlatformCheckout(null)
      setStage('ordering')
      return
    }
    clearPosTransaction(user.id, storeId)
    setCart({})
    setDiscount('10')
    setReductionMode('none')
    setCustomReduction('')
    setRemark('')
    setOrder(null)
    setPayment(null)
    setScannerChannel('')
    setPlatformCheckout(null)
    setCheckoutKeyState('')
    setQuery('')
    setCategory('全部')
    setStage('ordering')
    loadUserData().catch(() => {})
  }

  const handleExit = () => {
    // 未付款订单不残留：下次进入 POS 直接回到点单界面
    savePendingOrder(user.id, storeId, '')
    loadUserData().catch(() => {})
    onExit()
  }

  const confirmExit = () => {
    if (window.confirm('确定退出 POS 吗？')) {
      handleExit()
    }
  }

  const hasUnresolvedPayment = () => Boolean(payment && ['created', 'pending'].includes(payment.status))

  const returnToOrdering = () => {
    if (hasUnresolvedPayment()) {
      setError('存在未核对的支付，请先完成核对（继续核对，或取消并核对）')
      return
    }
    savePendingOrder(user.id, storeId, '')
    setScannerChannel('')
    setCashConfirm(false)
    setResumedSession(null)
    setStage('ordering')
  }

  const resumePendingOrder = async (selectedOrder) => {
    if (!selectedOrder || selectedOrder.status !== 'pending_payment') return
    setShowOrders(false)
    setError('')
    savePendingOrder(user.id, selectedOrder.storeId, selectedOrder.id)
    saveSuccessOrder(user.id, selectedOrder.storeId, '')
    const targetSession = loadPosStoreSession(user.id, selectedOrder.storeId)
    const sameCheckout = targetSession.pendingOrderId === selectedOrder.id
      || (targetSession.checkoutKey && targetSession.checkoutKey === selectedOrder.checkoutKey)
    setResumedSession(sameCheckout ? null : {
      cart: migratePosCart(targetSession.cart && typeof targetSession.cart === 'object' ? targetSession.cart : {}),
      checkoutKey: targetSession.checkoutKey || '',
    })
    if (selectedOrder.storeId !== storeId) {
      setStoreId(selectedOrder.storeId)
      return
    }
    try {
      const data = await api(`/v2/pos/orders/${selectedOrder.id}`)
      setOrder(data.order)
      setPayment(data.order.payments?.[0] || null)
      setStage('payment')
    } catch (e) {
      savePendingOrder(user.id, selectedOrder.storeId, '')
      setResumedSession(null)
      setError(e.message)
    }
  }

  useSwipeBack({
    enabled: stage !== 'loading' && stores.length > 0,
    allowInOverlay: Boolean(scannerChannel || cashConfirm || platformCheckout || cartOpen),
    onBack: () => {
      if (scannerChannel) setScannerChannel('')
      else if (cashConfirm) setCashConfirm(false)
      else if (platformCheckout) setPlatformCheckout(null)
      else if (offer.view) offer.close()
      else if (cartOpen) setCartOpen(false)
      else if (showOrders) setShowOrders(false)
      else if (stage === 'payment') returnToOrdering()
      else if (stage === 'success') startNext()
      else handleExit()
    },
  })

  if (stores.length === 0 && !order && !showOrders) {
    return <div className="grid min-h-[100dvh] place-items-center bg-slate-100 p-6"><div className="max-w-sm rounded-3xl bg-white p-8 text-center shadow-xl"><Package className="mx-auto h-10 w-10 text-slate-300" /><h2 className="mt-4 text-lg font-bold text-slate-800">没有可经营门店</h2><p className="mt-2 text-sm text-slate-400">暂无已核实的营业门店，不能新建订单。已有订单和本地草稿保留。</p><button onClick={() => setShowOrders(true)} className="mt-4 rounded-xl border border-slate-200 px-5 py-2.5 text-sm font-semibold text-slate-700">查看历史订单</button><button onClick={handleExit} className="mt-3 rounded-xl bg-budu-500 px-5 py-2.5 text-sm font-semibold text-white">返回系统</button></div></div>
  }

  if (showOrders) {
    return (
      <div className="h-screen h-[100dvh] overflow-y-auto bg-slate-100" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
        <div className="mx-auto w-full max-w-[1600px] p-3 sm:p-5 lg:p-6">
          <OrderRecordsPage user={user} onBack={() => setShowOrders(false)} onPay={resumePendingOrder} />
        </div>
      </div>
    )
  }

  if (stage === 'loading') {
    return <div className="grid min-h-[100dvh] place-items-center bg-slate-100 text-sm font-medium text-slate-400">正在恢复 POS 会话…</div>
  }

  if (stage === 'payment' && order) {
    const pendingPayment = payment && ['created', 'pending'].includes(payment.status)
    const remainingPayable = BigInt(order.payableAmount) - BigInt(order.sweetCardAmount || 0)
    const channelButton = (channel, label, icon, colorClass) => {
      const enabled = channels.includes(channel)
      return (
        <button
          key={channel}
          disabled={!paymentStoreOperating || Boolean(paying) || !enabled || Boolean(pendingPayment)}
          onClick={() => startPayment(channel)}
          className={`rounded-2xl border px-3 py-6 font-bold disabled:opacity-40 ${colorClass}`}
        >
          {icon}
          {paying === channel ? '处理中…' : enabled ? label : `${label} · 暂未开通`}
        </button>
      )
    }
    return (
      <>
        <div className="flex min-h-[100dvh] items-center justify-center bg-slate-100 p-6" style={{ paddingTop: 'max(24px, env(safe-area-inset-top))', paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}>
          <div className="w-full max-w-2xl rounded-[32px] bg-white p-8 shadow-2xl">
            <button onClick={returnToOrdering} className="flex items-center gap-2 text-sm font-semibold text-slate-400 hover:text-slate-700"><ArrowLeft className="h-4 w-4" />返回点单</button>
            <div className="mt-8 text-center"><p className="text-sm font-semibold text-slate-400">{mockMode ? '扫码模拟支付 · 不调用真实支付接口' : (channels.length === 1 && channels.includes('cash') ? '现金收款 · 当面确认后完成订单' : '请选择支付方式')}</p><h2 className="mt-3 text-2xl font-bold text-slate-900">{BigInt(order.sweetCardAmount || 0) > 0n ? '剩余应付' : '应付金额'}</h2><p className="mt-4 text-5xl font-black tracking-tight text-budu-600">{formatCents(remainingPayable)}</p>{BigInt(order.sweetCardAmount || 0) > 0n && <p className="mt-2 text-sm font-semibold text-emerald-600">甜意卡已抵扣 {formatCents(order.sweetCardAmount)}</p>}<p className="mt-3 text-xs text-slate-400">订单号 {order.orderNo}</p></div>
            {!paymentStoreOperating && <p role="status" className="mt-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-800">{closedStoreMessage(order.storeId, true)}</p>}{offer.paymentNotice && <div role="status" className="mt-6 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800">{offer.paymentNotice}</div>}
            {error && <div className="mt-6 rounded-xl bg-rose-50 px-4 py-3 text-center text-sm text-rose-600">{error}</div>}
            {pendingPayment && (
              <div className="mt-4 rounded-xl bg-amber-50 px-4 py-3 text-center text-sm font-semibold text-amber-700">
                {payment?.provider === 'wechat_pay'
                  ? '正在核对微信扣款结果，请勿再次扫码或改用其他支付方式'
                  : payment?.provider === 'alipay'
                    ? '正在核对支付宝扣款结果，请勿再次扫码或改用其他支付方式'
                    : '正在确认支付，请勿重复付款'}
              </div>
            )}
            {payment && !['success'].includes(payment.status) && (
              <div className="mx-auto mt-4 flex max-w-sm items-center justify-center gap-3">
                <button disabled={queryingPayment} onClick={queryCurrentPayment} className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-500 hover:bg-slate-50 disabled:opacity-50">
                  {queryingPayment ? '查询中…' : (payment?.provider === 'wechat_pay' ? '继续核对' : '查询支付结果')}
                </button>
                {pendingPayment && (
                  <button disabled={queryingPayment} onClick={closeCurrentPayment} className="rounded-xl border border-rose-200 px-4 py-2 text-sm font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-50">
                    {payment?.provider === 'wechat_pay' ? '取消并核对' : '关闭当前支付'}
                  </button>
                )}
              </div>
            )}
            <div className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 sm:gap-4">
              {posConfig?.sweetCard?.enabled === false && <p className="col-span-full text-sm text-slate-500">{posConfig.sweetCard.reason || '当前门店暂未开启甜意卡'}</p>}
              {posConfig?.sweetCard?.enabled === true && <button disabled={!paymentStoreOperating || Boolean(paying) || Boolean(pendingPayment) || BigInt(order.sweetCardAmount || 0) > 0n} onClick={() => setScannerChannel('sweet-card')} className="rounded-2xl border border-budu-200 bg-budu-50 px-3 py-6 font-bold text-budu-700 disabled:opacity-40"><Gift className="mx-auto mb-3 h-8 w-8" />甜意卡</button>}
              {channelButton('wechat', '微信扫码', <WalletCards className="mx-auto mb-3 h-8 w-8" />, 'border-emerald-200 bg-emerald-50 text-emerald-700')}
              {channelButton('alipay', '支付宝扫码', <WalletCards className="mx-auto mb-3 h-8 w-8" />, 'border-sky-200 bg-sky-50 text-sky-700')}
              {channelButton('cash', '现金收款', <Banknote className="mx-auto mb-3 h-8 w-8" />, 'border-amber-200 bg-amber-50 text-amber-700')}
            </div>
          </div>
        </div>
        {cashConfirm && (
          <div
            data-budu-overlay-root
            data-state="open"
            className="budu-overlay-viewport budu-motion-backdrop z-[110] grid place-items-center p-6"
            role="dialog"
            aria-modal="true"
            aria-label="现金收款确认"
          >
            <OverlayScrim state="open" onClick={() => setCashConfirm(false)} />
            <div data-state="open" className="budu-motion-modal w-full max-w-sm rounded-3xl bg-white p-7 text-center shadow-2xl">
              <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-amber-100"><Banknote className="h-7 w-7 text-amber-600" /></div>
              <h3 className="mt-4 text-xl font-black text-slate-900">现金收款确认</h3>
              <p className="mt-2 text-sm text-slate-500">请当面确认已收到顾客现金</p>
              <p className="mt-5 text-4xl font-black tracking-tight text-slate-900">{formatCents(remainingPayable)}</p>
              <p className="mt-2 text-xs text-slate-400">订单号 {order.orderNo}</p>
              <div className="mt-6 grid grid-cols-2 gap-3">
                <button onClick={() => setCashConfirm(false)} className="rounded-xl border border-slate-200 py-3 text-sm font-bold text-slate-500">取消</button>
                <button disabled={!paymentStoreOperating || Boolean(paying)} onClick={() => { setCashConfirm(false); completePayment('cash') }} className="rounded-xl bg-budu-500 py-3 text-sm font-bold text-white disabled:opacity-50">{paying === 'cash' ? '确认中…' : '确认收款'}</button>
              </div>
            </div>
          </div>
        )}
        {scannerChannel && (
          <>
            <CameraScanner channel={scannerChannel} onDetected={acceptScannedCode} onCancel={() => setScannerChannel('')} decoderFactory={scannerDecoderFactory} />
            {scannerChannel === 'wechat' && (
              <div className="pointer-events-none fixed inset-x-0 bottom-6 z-[120] flex justify-center">
                <p className="rounded-full bg-slate-900/85 px-5 py-2.5 text-sm font-semibold text-white shadow-xl">
                  请顾客输入微信支付密码，或等待扣款结果
                </p>
              </div>
            )}
          </>
        )}
        {sweetCardPreview && (
          <div
            data-budu-overlay-root
            data-state="open"
            className="budu-overlay-viewport budu-motion-backdrop z-[125] grid place-items-center p-4"
            role="dialog"
            aria-modal="true"
            aria-label="甜意卡核销确认"
          >
            <OverlayScrim state="open" onClick={() => { setSweetCardPreview(null); setSweetCardToken('') }} />
            <div data-state="open" className="budu-motion-modal w-full max-w-md rounded-[28px] bg-white p-6 shadow-2xl" style={{ paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}><p className="text-xs font-black tracking-[0.16em] text-budu-500">A LITTLE SWEETNESS.</p><h3 className="mt-2 text-2xl font-black text-slate-900">确认甜意卡核销</h3><div className="mt-5 space-y-3 rounded-2xl bg-slate-50 p-4 text-sm"><p className="flex justify-between"><span className="text-slate-400">卡号</span><strong>{sweetCardPreview.publicCardNo}</strong></p><p className="flex justify-between"><span className="text-slate-400">当前余额</span><strong>{formatCents(sweetCardPreview.balanceCents)}</strong></p><p className="flex justify-between"><span className="text-slate-400">本单可用商品</span><strong>{formatCents(sweetCardPreview.eligibleSubtotalCents)}</strong></p><p className="flex justify-between"><span className="text-slate-400">不可用商品</span><strong>{formatCents(sweetCardPreview.ineligibleSubtotalCents)}</strong></p><p className="flex justify-between border-t pt-3"><span className="font-bold text-slate-700">本次抵扣</span><strong className="text-lg text-budu-600">{formatCents(sweetCardPreview.maximumRedeemableCents)}</strong></p></div><div className="mt-5 grid grid-cols-2 gap-3"><button onClick={() => { setSweetCardPreview(null); setSweetCardToken('') }} className="rounded-xl border border-slate-200 py-3 font-bold text-slate-500">取消</button><button disabled={paying === 'sweet-card' || sweetCardPreview.usable !== true || BigInt(sweetCardPreview.maximumRedeemableCents) <= 0n} onClick={confirmSweetCard} className="rounded-xl bg-budu-500 py-3 font-bold text-white disabled:opacity-40">确认抵扣</button></div></div>
          </div>
        )}
      </>
    )
  }

  if (stage === 'success' && order) {
    const external = isExternalOrder(order)
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-emerald-50 p-6" style={{ paddingTop: 'max(24px, env(safe-area-inset-top))', paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}>
        <div className="w-full max-w-lg rounded-[32px] bg-white p-6 text-center shadow-2xl sm:p-9"><div className="mx-auto grid h-20 w-20 place-items-center rounded-full bg-emerald-100"><Check className="h-10 w-10 text-emerald-600" strokeWidth={3} /></div><h2 className="mt-5 text-3xl font-black text-slate-900">{external ? '订单已记录' : '支付成功'}</h2><p className="mt-2 text-sm text-slate-400">{external ? `${orderSourceLabel(order.orderSource)}订单已作为销售事实记录到 budu` : order.paymentMethod === 'cash' ? '现金已收款，订单已完成' : (mockMode ? '本次为模拟支付，订单已保存为 completed' : '支付已确认，订单已完成')}</p><p className="mt-6 text-4xl font-black text-emerald-600 sm:text-5xl">{formatCents(order.payableAmount)}</p><div className="mt-7 space-y-2 rounded-2xl bg-slate-50 p-5 text-left text-sm"><p className="flex justify-between gap-4"><span className="text-slate-400">订单号</span><span className="truncate font-semibold text-slate-700">{order.orderNo}</span></p><p className="flex justify-between gap-4"><span className="text-slate-400">门店</span><span className="font-semibold text-slate-700">{order.storeName}</span></p>{external ? <><p className="flex justify-between gap-4"><span className="text-slate-400">订单来源</span><span className="font-semibold text-slate-700">{orderSourceLabel(order.orderSource)}</span></p><p className="flex justify-between gap-4"><span className="text-slate-400">结算</span><span className="font-semibold text-slate-700">平台结算</span></p></> : <p className="flex justify-between gap-4"><span className="text-slate-400">支付方式</span><span className="font-semibold text-slate-700">{paymentLabels[order.paymentMethod] || order.paymentMethod}</span></p>}</div><button onClick={startNext} className="mt-7 w-full rounded-2xl bg-budu-500 py-4 text-base font-bold text-white shadow-lg shadow-budu-200">开始下一笔订单</button><button onClick={startNext} className="mt-3 px-4 py-2 text-sm font-semibold text-slate-400 hover:text-slate-700">返回 POS</button></div>
      </div>
    )
  }

  return (
    <div className="flex h-screen h-[100dvh] flex-col overflow-hidden bg-canvas text-ink" style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)', touchAction: 'manipulation' }}>
      <header className={`glass-surface flex shrink-0 items-center gap-2 border-b border-slate-200/70 px-3 ${isDesktop ? 'h-16' : 'h-[60px]'}`}>
        <button onClick={confirmExit} className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-slate-200/70 bg-surface text-ink-secondary hover:border-slate-300 hover:text-ink" aria-label="退出 POS"><X className="h-5 w-5" /></button>
        <div className="hidden shrink-0 items-baseline gap-1.5 px-1 sm:flex">
          <BuduWordmark height={15} className="text-ink" />
          <span className="text-xs font-semibold tracking-wide text-ink-secondary">POS</span>
          {isDesktop && <span className="rounded-md bg-budusky-50 px-2 py-0.5 text-[11px] font-semibold text-budusky-700">点单</span>}
        </div>
        <label className="relative min-w-0 flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索商品名称 / SKU / 条码" className="h-11 w-full rounded-xl border border-slate-200/80 bg-surface pl-10 pr-4 text-sm text-ink outline-none ring-budu-100 placeholder:text-ink-tertiary focus:border-budu-500 focus:ring-2" />
        </label>
        <label className="relative shrink-0">
          <select value={storeId} onChange={(e) => { offer.resetDraft(); setStoreId(e.target.value) }} className="h-11 max-w-[170px] appearance-none rounded-xl border border-slate-200/80 bg-surface pl-3 pr-8 text-sm font-semibold text-ink outline-none focus:border-budu-500" aria-label="POS 门店" disabled={stores.length === 0 || (stores.length === 1 && storeOperating)}>{!storeOperating && <option value={storeId} disabled>{storeId ? `${allStores().find((row) => row.key === storeId)?.name || storeId}（不可新建业务）` : "暂无可经营门店"}</option>}{stores.map((store) => <option key={store.key} value={store.key}>{store.name}</option>)}</select>
          <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
        </label>
        <button onClick={() => setShowOrders(true)} className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200/80 bg-surface px-3 text-xs font-semibold text-ink hover:border-budu-300 hover:text-budu-600" aria-label="订单记录">
          <ReceiptText className="h-4 w-4 text-budu-600" />
          <span className="hidden sm:inline">订单记录</span>
        </button>
      </header>

      {!storeOperating && <p role="status" className="shrink-0 bg-amber-50 px-4 py-2 text-sm text-amber-800">{closedStoreMessage(storeId)} 当前草稿保留。</p>}
      <div className="flex min-h-0 flex-1">
        {isDesktop && <aside data-testid="pos-cart-panel" className="flex min-h-0 w-[40%] min-w-[390px] max-w-[500px] shrink-0 flex-col border-r border-slate-200 bg-white shadow-[4px_0_18px_rgba(15,23,42,0.04)]">
          <div className="flex h-14 shrink-0 items-center border-b border-slate-100 px-4">
            <ShoppingCart className="h-5 w-5 text-budu-600" />
            <h2 className="ml-2 text-base font-black text-slate-800">当前订单</h2>
            <span className="ml-2 rounded-full bg-budu-50 px-2 py-0.5 text-xs font-bold text-budu-600">{cartCount} 件</span>
            <button onClick={offer.view ? offer.close : offer.open} disabled={!storeOperating || offer.busy || submitting} className="ml-auto min-h-11 rounded-lg px-2.5 text-xs font-bold text-budu-600 disabled:opacity-40">{offer.view ? '当前订单' : '优惠试算'}</button>
            <button onClick={clearCart} disabled={!cartCount} className="min-h-11 rounded-lg px-2.5 text-xs font-semibold text-ink-secondary hover:bg-budu-50 hover:text-budu-600 disabled:opacity-30">清空</button>
          </div>
          {offer.view ? <div className="min-h-0 flex-1 overflow-y-auto"><PosOfferPanel offer={offer} /></div> : <>
          {offer.message && <p role="status" className="shrink-0 bg-amber-50 px-3 py-2 text-xs text-amber-800">{offer.message}</p>}
          <div className="grid h-8 shrink-0 grid-cols-[20px_minmax(0,1fr)_96px_156px] items-center gap-1.5 border-b border-slate-100 bg-slate-50 px-3 text-[11px] font-semibold text-ink-secondary">
            <span className="text-center">#</span><span>商品</span><span className="text-center">数量</span><span className="text-right">金额 / 操作</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {cartLines.length === 0 ? <div className="grid h-full place-items-center text-center"><div><div className="mx-auto grid h-16 w-16 place-items-center rounded-full bg-slate-50"><ShoppingCart className="h-8 w-8 text-slate-300" /></div><p className="mt-4 text-sm font-bold text-ink-secondary">还没有选择商品</p><p className="mt-1 text-xs text-ink-tertiary">点击右侧商品开始点单</p></div></div> : cartLines.map(renderDesktopCartLine)}
          </div>
          <div className="shrink-0 border-t border-slate-200/80 bg-surface p-3.5" style={{ paddingBottom: 'max(14px, env(safe-area-inset-bottom))' }}>
            {renderDiscountControls()}
            <div className="mt-3 border-t border-dashed border-slate-200 pt-3">
              {discountBreakdownText && (
                <p data-testid="pos-discount-breakdown" className="mb-1.5 text-[11px] font-medium tabular-nums text-ink-secondary">{discountBreakdownText}</p>
              )}
              <div className="flex items-end justify-between">
                <div className="text-xs text-ink-secondary"><p className="font-semibold text-ink">合计 · {cartCount} 件</p>{cartDiscountAmount > 0n && <p className="mt-1 font-semibold tabular-nums text-budu-600">优惠 -{formatCents(cartDiscountAmount)}</p>}</div>
                <div className="text-right"><p className="text-[11px] font-semibold text-ink-secondary">应收金额</p><p className="text-2xl font-bold tabular-nums tracking-apple-tight text-budu-600">{formatCents(cartTotal)}</p></div>
              </div>
            </div>
            <div className={`mt-3 grid gap-2 ${canCreateExternalOrder ? 'grid-cols-2' : 'grid-cols-1'}`}>
              <button onClick={checkout} disabled={checkoutBlocked} className="min-h-11 rounded-xl bg-budu-500 py-3 text-sm font-bold text-white shadow-sm hover:bg-budu-600 active:scale-[0.98] disabled:bg-slate-200 disabled:text-slate-500 disabled:shadow-none">{submitting ? '正在创建…' : '结算'}</button>
              {canCreateExternalOrder && <button onClick={openPlatformCheckout} disabled={checkoutBlocked || !canConfirmExternalSettlement} className="min-h-11 rounded-xl border border-budusky-200 bg-budusky-50 py-3 text-sm font-bold text-budusky-700 hover:bg-budusky-100 active:scale-[0.98] disabled:border-slate-200 disabled:bg-slate-100 disabled:text-ink-tertiary" title={canConfirmExternalSettlement ? '记录已在平台付款的订单' : '需要外部结算确认权限'}>平台订单</button>}
            </div>
          </div>
          </>}
        </aside>}

        <main data-testid="pos-catalog-panel" className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
          <div className={`flex shrink-0 border-b border-slate-200/70 bg-surface ${isDesktop ? 'items-center px-3.5 py-2.5' : 'items-center px-2.5 py-2'}`}>
            <div className={`no-scrollbar ${isDesktop ? 'grid grid-cols-5 gap-2' : 'grid grid-flow-col grid-rows-2 auto-cols-max gap-1.5 overflow-x-auto'} min-w-0 flex-1`} aria-label="商品分类" data-swipe-back-ignore="true">
              {categories.map((item) => <button key={item} onClick={() => setCategory(item)} title={item} className={`${isDesktop ? 'min-h-10 min-w-0 overflow-hidden rounded-full px-3 text-[13px]' : `shrink-0 whitespace-nowrap rounded-full ${isIpad ? 'min-h-9 px-3.5 text-[13px]' : 'min-h-8 px-3 py-1 text-[12px] leading-tight'}`} border font-semibold active:scale-[0.98] ${category === item ? 'border-budu-500 bg-budu-500 text-white shadow-sm' : 'border-slate-200/80 bg-canvas text-ink-secondary hover:border-slate-300 hover:text-ink'}`}><span className={isDesktop ? 'block truncate' : undefined}>{item}</span></button>)}
            </div>
            {isDesktop && <span className="ml-3 shrink-0 text-xs font-semibold tabular-nums text-ink-tertiary">{catalogItems.length} 项{catalogItems.length === visibleProducts.length ? '' : ` · ${visibleProducts.length} 个 SKU`}</span>}
          </div>
          {error && <div className={`shrink-0 rounded-xl bg-rose-50 px-4 py-2.5 text-sm text-rose-700 ${isDesktop ? 'mx-4 mt-3' : 'mx-3 mt-2'}`}>{error}</div>}
          <div className="min-h-0 flex-1 overflow-y-auto p-2 sm:p-3.5">
            {loadingProducts ? (
              <div className="grid h-full place-items-center text-sm text-ink-tertiary">正在加载商品…</div>
            ) : catalogItems.length === 0 ? (
              <div className="grid h-full place-items-center text-center text-ink-tertiary">
                <div>
                  <Package className="mx-auto h-8 w-8 text-slate-300" />
                  <p className="mt-2 text-sm">暂无符合条件的上架商品</p>
                </div>
              </div>
            ) : (
              <div
                data-testid="pos-product-grid"
                className={`grid ${isIpad ? 'gap-2.5 grid-cols-3' : (isDesktop ? 'gap-2.5' : 'grid-cols-4 gap-1.5 sm:grid-cols-3 sm:gap-2.5 md:grid-cols-4')}`}
                style={isDesktop && !isIpad ? { gridTemplateColumns: 'repeat(auto-fill, minmax(176px, 1fr))' } : undefined}
              >
                {catalogItems.map((item) => {
                  const isGroup = item.kind === 'group'
                  const product = isGroup ? null : item.product
                  const members = isGroup ? item.members : [product]
                  const quantity = members.reduce((sum, member) => sum + Number(cart[member.productId] || 0), 0)
                  const groupImage = isGroup && item.group.hasCoverImage ? `/api/v2/pos/product-groups/${item.group.id}/thumbnail?v=${encodeURIComponent(item.group.updatedAt || '')}` : ''
                  const fallbackImageProduct = members.find((member) => member.hasImage)
                  const imageSrc = groupImage || (fallbackImageProduct ? `/api/v2/pos/products/${fallbackImageProduct.productId}/thumbnail?v=${encodeURIComponent(fallbackImageProduct.updatedAt || '')}` : '')
                  const prices = [...new Set(members.map((member) => String(member.salePriceCents)))]
                  const minimumPrice = members.reduce((minimum, member) => BigInt(member.salePriceCents) < minimum ? BigInt(member.salePriceCents) : minimum, BigInt(members[0].salePriceCents))
                  const displayName = isGroup ? item.group.name : product.name
                  return (
                    <button
                      key={item.key}
                      data-testid="pos-product-card"
                      data-product-id={product?.productId}
                      data-product-group-id={isGroup ? item.group.id : undefined}
                      onClick={() => isGroup ? setVariantGroup(item) : addProduct(product)}
                      className={`relative select-none overflow-hidden border border-slate-200/70 bg-surface text-left shadow-card hover:border-budu-300 active:scale-[0.98] active:border-budu-500 ${isDesktop || isIpad ? `flex items-center ${isIpad ? 'min-h-24 rounded-2xl p-3' : 'min-h-[84px] rounded-2xl p-2.5'}` : 'flex h-full flex-col rounded-xl sm:rounded-2xl'}`}
                    >
                      <div className={isDesktop || isIpad ? `${isIpad ? 'h-16 w-16 rounded-xl' : 'h-14 w-14 rounded-xl'} shrink-0 overflow-hidden bg-canvas` : 'aspect-square w-full shrink-0 bg-canvas'}>
                        {imageSrc ? (
                          <LazyImage src={imageSrc} alt="" onError={(e) => { e.currentTarget.style.display = 'none' }} className="h-full w-full object-cover" />
                        ) : (
                          <div className="grid h-full place-items-center"><Package className={`${isDesktop || isIpad ? 'h-5 w-5' : 'h-5 w-5 sm:h-6 sm:w-6'} text-slate-300`} /></div>
                        )}
                      </div>
                      {quantity > 0 && (
                        <span className={`absolute grid place-items-center rounded-full bg-budu-500 py-0.5 font-bold leading-none text-white shadow-sm ${isDesktop || isIpad ? 'right-2 top-2 min-w-5 px-1.5 text-[11px]' : 'right-1 top-1 min-w-[18px] px-1 text-[10px] sm:right-2 sm:top-2 sm:min-w-5 sm:px-1.5 sm:text-[11px]'}`}>
                          {quantity}
                        </span>
                      )}
                      <div className={isDesktop || isIpad ? `min-w-0 flex-1 ${isIpad ? 'pl-3' : 'pl-2.5'}` : 'flex flex-1 flex-col justify-between p-1.5 sm:p-2.5'}>
                        <p
                          data-testid="pos-product-name"
                          title={displayName}
                          className={`font-semibold text-ink ${isIpad ? 'line-clamp-2 pr-5 text-[13px] leading-[1.35]' : (isDesktop ? 'line-clamp-2 pr-4 text-[13px] leading-[1.35]' : 'line-clamp-2 text-[11px] leading-tight sm:text-[13px] sm:leading-[1.35]')}`}
                        >
                          {displayName}
                        </p>
                        <div className={`${isDesktop || isIpad ? 'mt-1.5 gap-1' : 'mt-1 gap-0.5 sm:mt-1.5 sm:gap-1'} flex items-baseline justify-between`}>
                          <span data-testid="pos-product-price" className={`${isDesktop || isIpad ? 'text-sm' : 'text-[12px] tracking-tight sm:text-[14px] sm:tracking-normal'} whitespace-nowrap truncate font-bold tabular-nums text-budu-600`}>{formatCents(minimumPrice)}{isGroup && prices.length > 1 ? ' 起' : ''}</span>
                          <span className={`${isDesktop || isIpad ? 'shrink-0' : 'hidden shrink-0 sm:inline'} text-[11px] text-ink-tertiary`}>{isGroup ? `${members.length} 款` : `/${product.unit}`}</span>
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </main>
      </div>

      {!isDesktop && <div className="glass-bar-bottom shrink-0 px-3 py-2.5" style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom))' }} aria-label="结算栏">
        <div className="flex items-center gap-3">
          <button onClick={() => setCartOpen(true)} className="relative grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-slate-200/80 bg-surface text-ink" aria-label="打开购物车">
            <ShoppingCart className="h-5 w-5" />
            {cartCount > 0 && <span className="absolute -right-1 -top-1 grid min-w-5 place-items-center rounded-full bg-budu-500 px-1.5 py-0.5 text-[11px] font-bold leading-none text-white">{cartCount}</span>}
          </button>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-ink-secondary">合计 · {cartCount} 件</p>
            <p className="truncate text-lg font-bold tabular-nums tracking-apple-tight text-ink">{formatCents(cartTotal)}</p>
          </div>
          <div className="flex shrink-0 gap-2">
            {canCreateExternalOrder && <button onClick={openPlatformCheckout} disabled={checkoutBlocked || !canConfirmExternalSettlement} className="min-h-11 rounded-xl border border-budusky-200 bg-budusky-50 px-3.5 text-xs font-bold text-budusky-700 disabled:border-slate-200 disabled:bg-slate-100 disabled:text-ink-tertiary" title={canConfirmExternalSettlement ? '记录已在平台付款的订单' : '需要外部结算确认权限'}>平台订单</button>}
            <button onClick={checkout} disabled={checkoutBlocked} className="min-h-11 rounded-xl bg-budu-500 px-5 text-xs font-bold text-white shadow-sm active:scale-[0.98] disabled:bg-slate-200 disabled:text-slate-500 disabled:shadow-none">{submitting ? '创建中…' : '结算'}</button>
          </div>
        </div>
      </div>}

      {!isDesktop && cartRendered && (
        <div
          data-budu-overlay-root
          data-state={cartState}
          data-testid="pos-cart-sheet"
          className="budu-overlay-viewport budu-motion-backdrop z-[90] flex items-end"
          role="dialog"
          aria-modal="true"
          aria-label="购物车"
        >
          <OverlayScrim state={cartState} onClick={closeCartPanel} />
          <div data-state={cartState} className="budu-motion-sheet relative flex max-h-[85dvh] w-full flex-col rounded-t-3xl bg-white shadow-2xl" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="budu-overlay-header flex shrink-0 items-center border-b border-slate-100 px-5 py-4">
              <ShoppingCart className="h-5 w-5 text-budu-600" />
              <h2 className="ml-2 font-bold">当前订单</h2>
              <span className="ml-2 rounded-full bg-budu-50 px-2 py-0.5 text-xs font-bold text-budu-600">{cartCount}</span>
              <button onClick={offer.view ? offer.close : offer.open} disabled={!storeOperating || offer.busy || submitting} className="ml-auto min-h-11 rounded-lg px-2.5 text-xs font-bold text-budu-600 disabled:opacity-40">{offer.view ? '当前订单' : '优惠试算'}</button>
              <button onClick={closeCartPanel} className="grid h-11 w-11 place-items-center rounded-xl text-ink-secondary hover:bg-slate-100" aria-label={offer.view ? '返回当前订单' : '关闭'}><X className="h-5 w-5" /></button>
            </div>
            {offer.view ? <div className="budu-overlay-scroll"><PosOfferPanel offer={offer} /></div> : <>
            {offer.message && <p role="status" className="shrink-0 bg-amber-50 px-4 py-2 text-xs text-amber-800">{offer.message}</p>}
            <div className="budu-overlay-scroll space-y-3 p-4">
              {cartLines.length === 0 ? <div className="grid h-full place-items-center text-center"><div><ShoppingCart className="mx-auto h-10 w-10 text-slate-200" /><p className="mt-3 text-sm font-semibold text-slate-400">点击商品加入购物车</p></div></div> : cartLines.map(renderCartLine)}
            </div>
            <div className="budu-overlay-footer shrink-0 border-t border-slate-100 p-4">
              {renderDiscountControls()}
              <div className="mb-3 mt-2 border-t border-dashed border-slate-200 pt-2.5">
                {discountBreakdownText && (
                  <p data-testid="pos-discount-breakdown" className="mb-1 text-[11px] font-medium tabular-nums text-slate-500">{discountBreakdownText}</p>
                )}
                <div className="flex items-end justify-between">
                  <div><p className="text-xs text-slate-400">合计 · {cartCount} 件</p><p className="mt-1 text-2xl font-black tabular-nums text-slate-900">{formatCents(cartTotal)}</p></div>
                  <div className="text-right"><button onClick={clearCart} disabled={!cartCount} className="inline-flex min-h-11 select-none items-center rounded-lg px-2.5 text-xs font-semibold text-slate-400 hover:bg-rose-50 hover:text-rose-500 disabled:opacity-30">清空</button>{cartDiscountAmount > 0n && <p className="mt-1 text-xs font-semibold tabular-nums text-rose-500">优惠 -{formatCents(cartDiscountAmount)}</p>}</div>
                </div>
              </div>
              <div className={`grid gap-2 ${canCreateExternalOrder ? 'grid-cols-2' : 'grid-cols-1'}`}>
                <button onClick={() => { setCartOpen(false); checkout() }} disabled={checkoutBlocked} className="rounded-xl bg-budu-500 py-3 text-sm font-bold text-white shadow-lg shadow-budu-100 disabled:bg-slate-200 disabled:shadow-none">{submitting ? '正在创建…' : '结算'}</button>
                {canCreateExternalOrder && <button onClick={openPlatformCheckout} disabled={checkoutBlocked || !canConfirmExternalSettlement} className="rounded-xl border border-violet-200 bg-violet-50 py-3 text-sm font-bold text-violet-700 disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-400">平台订单</button>}
              </div>
            </div>
            </>}
          </div>
        </div>
      )}

      {platformCheckout && (
        <div
          data-budu-overlay-root
          data-state="open"
          className="budu-overlay-viewport budu-motion-backdrop z-[110] flex items-end justify-center p-0 sm:items-center sm:p-5"
          role="dialog"
          aria-modal="true"
          aria-label="平台订单"
        >
          <OverlayScrim state="open" onClick={() => !submitting && setPlatformCheckout(null)} />
          <div data-state="open" className="budu-overlay-panel budu-motion-modal flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:rounded-3xl">
            <div className="budu-overlay-header flex items-center border-b border-slate-100 px-5 py-4">
              <div className="min-w-0">
                <h2 className="font-black text-slate-900">{platformCheckout.source ? `记录${orderSourceLabel(platformCheckout.source)}订单` : '平台订单'}</h2>
                <p className="mt-0.5 text-xs text-slate-400">人工同步已在外部平台完成付款的销售事实</p>
              </div>
              <button onClick={() => !submitting && setPlatformCheckout(null)} disabled={submitting} className="ml-auto grid h-11 w-11 shrink-0 place-items-center rounded-xl text-slate-400 hover:bg-slate-100 disabled:opacity-50" aria-label="关闭平台订单"><X className="h-5 w-5" /></button>
            </div>
            <div className="budu-overlay-scroll p-5">
              {!platformCheckout.source ? (
                <>
                  <p className="text-sm leading-6 text-slate-500">请选择顾客实际下单并付款的平台。budu 不会向平台发起收款。</p>
                  <div className="mt-4 grid grid-cols-2 gap-3">
                    {platformOrderOptions.map((option) => (
                      <button key={option.source} onClick={() => selectPlatformSource(option.source)} className="min-h-16 rounded-2xl border border-violet-200 bg-violet-50 px-3 text-sm font-black text-violet-700 transition hover:bg-violet-100 active:scale-[0.98]" aria-label={`记录${option.label}订单`}>{option.label}</button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <div className="rounded-2xl border border-violet-100 bg-violet-50/70 p-4 text-center">
                    <p className="text-sm font-bold text-violet-800">{orderSourceLabel(platformCheckout.source)}</p>
                    <p className="mt-2 text-4xl font-black tracking-tight text-slate-900">{formatCents(cartTotal)}</p>
                    <p className="mt-2 text-xs text-slate-500">{cartCount} 件商品 · {discountBreakdownText || (cartDiscountAmount > 0n ? `已优惠 ${formatCents(cartDiscountAmount)}` : '无订单优惠')}</p>
                  </div>
                  <div className="mt-4 rounded-2xl border border-amber-100 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-800">
                    确认该订单已在{orderSourceLabel(platformCheckout.source)}完成付款，并记录到 budu？
                    <p className="mt-1 text-xs text-amber-700">此操作只记录销售事实，不调用微信、支付宝或任何平台支付接口。</p>
                  </div>
                  {error && <div className="mt-4 rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-600">{error}</div>}
                </>
              )}
            </div>
            {platformCheckout.source && <div className="budu-overlay-footer grid grid-cols-2 gap-3 border-t border-slate-100 bg-white p-4 pb-[max(16px,env(safe-area-inset-bottom))] sm:px-5">
              <button onClick={() => !submitting && setPlatformCheckout({ source: '', requestKey: '' })} disabled={submitting} className="min-h-11 rounded-xl border border-slate-200 text-sm font-bold text-slate-600 disabled:opacity-50">返回</button>
              <button onClick={checkoutExternalOrder} disabled={!storeOperating || submitting} className="min-h-11 rounded-xl bg-violet-600 text-sm font-bold text-white shadow-lg shadow-violet-100 disabled:opacity-50">{submitting ? '正在记录…' : '确认记录'}</button>
            </div>}
          </div>
        </div>
      )}

      {variantGroup && (
        <div
          data-budu-overlay-root
          data-state="open"
          className={`budu-overlay-viewport budu-motion-backdrop z-[95] flex ${isDesktop ? 'items-center justify-center p-4' : 'items-end'}`}
          role="dialog"
          aria-modal="true"
          aria-label={`选择${variantGroup.group.name}款式`}
        >
          <OverlayScrim state="open" onClick={() => setVariantGroup(null)} />
          <div data-state="open" className={`budu-motion-sheet ${isDesktop ? 'max-h-[80dvh] max-w-lg rounded-3xl' : 'max-h-[82dvh] rounded-t-3xl'} relative flex w-full flex-col overflow-hidden bg-white shadow-2xl`} style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="flex shrink-0 items-center border-b border-slate-100 px-5 py-4"><div className="min-w-0"><h2 className="truncate font-bold text-ink">{variantGroup.group.name}</h2><p className="mt-0.5 text-xs text-ink-secondary">选择款式</p></div><button onClick={() => setVariantGroup(null)} className="ml-auto grid h-11 w-11 shrink-0 place-items-center rounded-xl text-ink-secondary hover:bg-slate-100" aria-label="关闭款式选择"><X className="h-5 w-5" /></button></div>
            <div className="budu-overlay-scroll space-y-2 p-4">
              {variantGroup.members.map((member) => {
                const imageSrc = member.hasImage ? `/api/v2/pos/products/${member.productId}/thumbnail?v=${encodeURIComponent(member.updatedAt || '')}` : ''
                return <button key={member.productId} data-variant-product-id={member.productId} onClick={() => { addProduct(member); setVariantGroup(null) }} className="flex w-full items-center gap-3 rounded-2xl border border-slate-200 p-3 text-left transition hover:border-budu-300 active:scale-[0.99]"><div className="grid h-14 w-14 shrink-0 place-items-center overflow-hidden rounded-xl bg-slate-100">{imageSrc ? <LazyImage src={imageSrc} alt="" className="h-full w-full object-cover" /> : <Package className="h-5 w-5 text-slate-300" />}</div><div className="min-w-0 flex-1"><p className="truncate font-black text-slate-800">{member.variantName || member.name}</p><p className="mt-1 truncate text-xs text-slate-400">{member.name}</p></div><span className="shrink-0 font-black text-budu-600">{formatCents(member.salePriceCents)}</span></button>
              })}
            </div>
          </div>
        </div>
      )}

      {/* Balls 礼盒搭配面板（点单/支付任意阶段可用） */}
      {comboProduct && (
        <div
          data-budu-overlay-root
          data-state="open"
          className="budu-overlay-viewport budu-motion-backdrop z-[105] flex items-end justify-center p-0 sm:items-center sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label="Balls 礼盒搭配"
        >
          <OverlayScrim state="open" onClick={() => setComboProduct(null)} />
          <div data-state="open" className="budu-motion-sheet relative max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-white p-6 shadow-2xl sm:rounded-3xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-black text-slate-900">Balls-礼盒 · 自由搭配</h3>
                <p className="mt-1 text-xs text-slate-400">¥299 / 盒 · 请选满 4 款口味（可重复）</p>
              </div>
              <button onClick={() => setComboProduct(null)} className="grid h-11 w-11 place-items-center rounded-xl bg-slate-50 text-ink-secondary hover:bg-slate-100" aria-label="关闭搭配面板"><X className="h-5 w-5" /></button>
            </div>

            {/* 4 个槽位 */}
            <div className="mt-4 grid grid-cols-4 gap-2">
              {comboSlots.map((slot, idx) => (
                <button
                  key={idx}
                  onClick={() => setComboActiveSlot(idx)}
                  className={`flex min-h-12 flex-col items-center justify-center rounded-xl border-2 transition ${
                    comboActiveSlot === idx ? 'border-budu-500 bg-budu-50' : 'border-slate-100 bg-slate-50'
                  } ${slot ? 'text-slate-800' : 'text-slate-300'}`}
                >
                  <span className="text-[11px] font-bold text-ink-secondary">口味 {idx + 1}</span>
                  <span className="mt-0.5 line-clamp-2 px-1 text-center text-[11px] font-semibold">{slot || '未选'}</span>
                </button>
              ))}
            </div>

            {/* 口味候选 */}
            <p className="mt-4 pb-1 text-xs font-semibold text-slate-400">选择口味（当前第 {comboActiveSlot + 1} 格）</p>
            <div className="grid max-h-[38dvh] grid-cols-2 gap-2 overflow-y-auto">
              {comboFlavors.map((f) => {
                const picked = comboSlots.filter((x) => x === String(f.name).replace(/^巧克力豆\./, '')).length
                const imageSrc = f.hasImage ? `/api/v2/pos/products/${f.productId}/thumbnail?v=${encodeURIComponent(f.updatedAt || '')}` : ''
                return (
                  <button
                    key={f.productId}
                    onClick={() => {
                      const name = String(f.name).replace(/^巧克力豆\./, '')
                      const slots = [...comboSlots]
                      slots[comboActiveSlot] = name
                      setComboSlots(slots)
                      setComboReady(slots.every((x) => !!x))
                      const nextEmpty = slots.findIndex((x, i) => i > comboActiveSlot && !x)
                      if (nextEmpty >= 0) setComboActiveSlot(nextEmpty)
                    }}
                    className={`flex items-center gap-2 rounded-xl border p-2 text-left transition ${
                      picked > 0 ? 'border-budu-300 bg-budu-50/60' : 'border-slate-100 bg-white hover:border-budu-200'
                    }`}
                  >
                    {imageSrc ? (
                      <LazyImage src={imageSrc} alt="" className="h-9 w-9 shrink-0 rounded-lg object-cover" />
                    ) : (
                      <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-slate-100"><Package className="h-4 w-4 text-slate-300" /></div>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-semibold text-slate-700">{String(f.name).replace(/^巧克力豆\./, '')}</span>
                      <span className="block text-[11px] tabular-nums text-ink-secondary">{formatCents(f.salePriceCents)}/{f.unit}</span>
                    </span>
                    {picked > 0 && <span className="shrink-0 rounded bg-budu-500 px-1.5 py-0.5 text-[11px] font-bold leading-none text-white">x{picked}</span>}
                  </button>
                )
              })}
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3">
              <button onClick={() => setComboProduct(null)} className="rounded-xl border border-slate-200 py-3 text-sm font-bold text-slate-500">取消</button>
              <button
                onClick={() => {
                  const ids = comboSlots.map((name) => {
                    const f = comboFlavors.find((x) => String(x.name).replace(/^巧克力豆\./, '') === name)
                    return f ? f.productId : ''
                  })
                  if (ids.some((id) => !id)) return
                  changeQuantity(comboLineKey(comboProduct.productId, ids), 1)
                  setComboProduct(null)
                }}
                disabled={!comboReady}
                className="rounded-xl bg-budu-500 py-3 text-sm font-bold text-white disabled:opacity-40"
              >
                {comboReady ? '加入购物车 · ¥299' : `请选满 4 款口味（${comboSlots.filter(Boolean).length}/4）`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
