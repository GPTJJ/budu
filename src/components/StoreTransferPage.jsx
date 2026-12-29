import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowRight, Check, ChevronRight, Download, FileSpreadsheet, Filter,
  Minus, PackageCheck, Plus, RefreshCcw, Search, Trash2, Truck, X,
} from 'lucide-react'
import { allStores, closedStoreMessage } from '../utils/selectors'
import useOperatingStores from '../hooks/useOperatingStores'
import { getInventoryRequests, loadUserData } from '../utils/userData'
import { api } from '../utils/api'
import { canManageTransferStore, hasInventoryTransferAll } from '../../shared/accountPermissions'
import { takeNotificationRecordFocus } from '../utils/notificationNavigation'
import {
  buildTransferShipmentDraft, initialTransferDraft, itemCountLabel, materialDraftItems, mergeTransferItems,
  isPackagedTransferItem, productDraftRows, setDraftMaterialQuantity, setDraftProductQuantity,
  setDraftProductUnitQuantity, toggleDraftProduct, transferEstimatedWeightLabel,
  transferQuantityLabel, transferShipmentDiffers, transferShipmentRecorded,
  transferShippedQuantityLabel, transferStatusLabel, transferViewStatus,
  transferDeliveryCardSummary, transferDeliveryReasonLabel,
  validateTransferShipmentDraft, validTransferItemQuantity,
} from '../utils/storeTransfer'
import { exportTransferExcel, exportTransferImage } from '../utils/storeTransferExport'
import { DeveloperSafeDeleteButton } from './DeveloperSafeDelete'
import { OverlayHeader, OverlayPanel, OverlayScrollRegion, OverlayViewport } from './overlay/OverlayPrimitives'

const statusStyle = {
  draft: 'bg-sky-50 text-sky-700',
  pending: 'bg-amber-50 text-amber-700',
  shipped: 'bg-emerald-50 text-emerald-700',
  canceled: 'bg-slate-100 text-slate-500',
  unknown: 'bg-slate-100 text-slate-500',
}

const formatTime = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'

function Sheet({ title, children, onClose, labelledBy = 'transfer-sheet-title' }) {
  return (
    <OverlayViewport data-state="open" className="budu-motion-backdrop z-[100] flex items-end justify-center sm:items-center sm:p-4">
      <button type="button" data-state="open" className="budu-overlay-backdrop budu-motion-scrim" onClick={onClose} aria-label="关闭" />
      <OverlayPanel data-state="open" role="dialog" aria-modal="true" aria-labelledby={labelledBy} className="budu-motion-sheet relative flex max-h-[calc(100dvh-env(safe-area-inset-top))] w-full flex-col overflow-hidden rounded-t-[28px] bg-white shadow-2xl sm:max-h-[92dvh] sm:max-w-xl sm:rounded-[28px]">
        <OverlayHeader data-testid="transfer-sheet-header" className="flex items-center justify-between border-b border-slate-100 bg-white px-5 py-4">
          <h3 id={labelledBy} className="text-base font-bold text-slate-900">{title}</h3>
          <button onClick={onClose} className="grid h-9 w-9 place-items-center rounded-full bg-slate-100 text-slate-500" aria-label="关闭"><X className="h-4 w-4" /></button>
        </OverlayHeader>
        <OverlayScrollRegion data-testid="transfer-sheet-scroll">{children}</OverlayScrollRegion>
      </OverlayPanel>
    </OverlayViewport>
  )
}

function QuantityControl({ value, onChange, ariaLabel, max = 999999, placeholder = '0' }) {
  const number = Number(value) || 0
  return (
    <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
      <button type="button" onClick={() => onChange(number > 1 ? String(number - 1) : '')} className="grid h-10 w-10 place-items-center rounded-lg bg-white text-slate-500" aria-label={`${ariaLabel}减一`}><Minus className="h-4 w-4" /></button>
      <input aria-label={ariaLabel} inputMode="numeric" pattern="[0-9]*" value={value} onChange={(event) => onChange(event.target.value.replace(/\D/g, '').slice(0, 6))} className="h-10 w-16 bg-transparent text-center text-sm font-bold tabular-nums text-slate-800 outline-none" placeholder={placeholder} />
      <button type="button" onClick={() => onChange(String(Math.min(max, number + 1)))} className="grid h-10 w-10 place-items-center rounded-lg bg-white text-budu-600" aria-label={`${ariaLabel}加一`}><Plus className="h-4 w-4" /></button>
    </div>
  )
}

function TransferQuantityFacts({ item, shipped }) {
  const requestedLabel = transferQuantityLabel(item)
  if (!shipped) return <span className="font-black tabular-nums text-slate-800">{requestedLabel}</span>
  if (!transferShipmentRecorded(item)) {
    return <div className="text-right"><p className="font-black tabular-nums text-slate-800">{requestedLabel}</p><p className="mt-1 text-[10px] font-semibold text-slate-400">历史发货记录</p></div>
  }
  const actualLabel = transferShippedQuantityLabel(item)
  if (!transferShipmentDiffers(item)) {
    return <div className="text-right"><p className="font-black tabular-nums text-slate-800">{actualLabel}</p><p className="mt-1 text-[10px] font-bold text-emerald-600">按申请发货</p></div>
  }
  return <div className="space-y-1 text-right text-xs"><p className="text-slate-400">申请：<span className="font-bold tabular-nums text-slate-600">{requestedLabel}</span></p><p className="text-budu-500">实发：<span className="font-black tabular-nums text-budu-700">{actualLabel}</span></p></div>
}

function TransferDeliveryCard({ value }) {
  const summary = transferDeliveryCardSummary(value)
  if (summary.empty) return <p data-testid="transfer-delivery-summary" className="mt-1 text-[11px] text-slate-400">推送记录：暂无</p>
  return (
    <p data-testid="transfer-delivery-summary" className="mt-1 min-w-0 text-[11px] text-slate-400">
      <span>推送对象：</span>
      <span className="font-semibold text-slate-500">{summary.recipientText || '暂无成功投递'}</span>
      {summary.undeliveredText && <span className="ml-1.5 text-amber-600">{summary.undeliveredText}</span>}
    </p>
  )
}

function TransferDeliveryDetail({ value }) {
  const successful = Array.isArray(value?.successful) ? value.successful : []
  const undelivered = Array.isArray(value?.undelivered) ? value.undelivered : []
  return (
    <section data-testid="transfer-delivery-detail" className="rounded-2xl border border-slate-100 p-4">
      <h4 className="text-xs font-bold text-slate-500">通知投递</h4>
      {successful.length === 0 && undelivered.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">推送记录：暂无</p>
      ) : (
        <div className="mt-2 divide-y divide-slate-100">
          {successful.map((row) => <div key={`sent-${row.key}`} className="flex items-center justify-between gap-3 py-2 text-sm"><span className="min-w-0 truncate font-semibold text-slate-700">{row.label}</span><span className="shrink-0 text-xs font-bold text-emerald-600">已推送</span></div>)}
          {undelivered.map((row) => <div key={`missed-${row.key}`} className="py-2 text-sm"><p className="font-semibold text-slate-700">{row.label}</p><p className="mt-0.5 text-xs text-amber-600">未投递 · {transferDeliveryReasonLabel(row.reason)}</p></div>)}
        </div>
      )}
    </section>
  )
}

export default function StoreTransferPage({ currentUser, onBack, initialPrefill = null, onConsumePrefill }) {
  const stores = allStores()
  const newStores = useOperatingStores()
  const transferAll = hasInventoryTransferAll(currentUser)
  const ownStoreKeys = (currentUser?.storeKeys || []).filter((key) => newStores.some((store) => store.key === key))
  const defaultTo = ownStoreKeys[0] || (transferAll ? newStores[0]?.key : '') || ''
  const defaultFrom = newStores.find((store) => store.key !== defaultTo)?.key || ''
  const [screen, setScreen] = useState('records')
  const [listTab, setListTab] = useState('pending')
  const [historyScope, setHistoryScope] = useState('normal')
  const [fromStoreKey, setFromStoreKey] = useState(defaultFrom)
  const [toStoreKey, setToStoreKey] = useState(defaultTo)
  const [pickerTab, setPickerTab] = useState('product')
  const [draft, setDraft] = useState(initialTransferDraft)
  const [picked, setPicked] = useState([])
  const [note, setNote] = useState('')
  const [reviewOpen, setReviewOpen] = useState(false)
  const [detail, setDetail] = useState(null)
  const [shipConfirm, setShipConfirm] = useState(null)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [filters, setFilters] = useState({ dateFrom: '', dateTo: '', fromStoreKey: '', toStoreKey: '' })
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFilters, setExportFilters] = useState(() => ({ dateFrom: '', dateTo: '', storeKeys: stores.map((store) => store.key), itemType: 'all' }))
  const [exportError, setExportError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const shipmentBusy = useRef(false)
  const shipmentSession = useRef(0)
  const [masterItems, setMasterItems] = useState([])
  const [productCategories, setProductCategories] = useState([])
  const [productSearch, setProductSearch] = useState('')
  const [productCategoryFilter, setProductCategoryFilter] = useState('all')
  const [masterLoading, setMasterLoading] = useState(true)
  const [version, setVersion] = useState(0)
  const [notificationFocusId, setNotificationFocusId] = useState(() => takeNotificationRecordFocus('inventory-transfer'))
  const [prefillBanner, setPrefillBanner] = useState(null)
  const [pickerExpanded, setPickerExpanded] = useState(true)
  const consumedPrefillTokenRef = useRef(null)

  const storeLabel = (key, legacyName = '') => legacyName || stores.find((store) => store.key === key)?.name || key || '—'
  const allRequests = useMemo(() => getInventoryRequests().filter((request) => request.type === 'transfer').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))), [version])
  const filtered = allRequests.filter((request) => {
    const date = String(request.createdAt || '').slice(0, 10)
    if (filters.dateFrom && date < filters.dateFrom) return false
    if (filters.dateTo && date > filters.dateTo) return false
    if (filters.fromStoreKey && request.fromStoreKey !== filters.fromStoreKey) return false
    if (filters.toStoreKey && request.storeKey !== filters.toStoreKey) return false
    const view = transferViewStatus(request.status)
    if (historyScope === 'canceled') return view === 'canceled'
    return view === listTab
  })
  const counts = allRequests.reduce((result, request) => {
    const key = transferViewStatus(request.status)
    result[key] = (result[key] || 0) + 1
    return result
  }, {})
  const products = picked.filter((item) => item.category === 'product')
  const materials = picked.filter((item) => item.category === 'material')
  const allActiveProducts = masterItems.filter((item) => item.category === 'product' && item.enabled)
  const activeProducts = allActiveProducts.filter((item) => {
    const keyword = productSearch.trim().toLocaleLowerCase('zh-CN')
    if (keyword && !`${item.name} ${item.code || ''} ${item.sku || ''}`.toLocaleLowerCase('zh-CN').includes(keyword)) return false
    if (productCategoryFilter === 'uncategorized') return !item.productCategoryId
    if (productCategoryFilter !== 'all') return item.productCategoryId === productCategoryFilter
    return true
  })
  const activeMaterials = masterItems.filter((item) => item.category === 'material' && item.enabled)
  const selectedProductMasters = allActiveProducts.filter((item) => draft.product.selectedIds.includes(item.id))
  const ordinarySelectedProducts = selectedProductMasters.filter((item) => !isPackagedTransferItem(item))
  const storesOperating = newStores.some((store) => store.key === fromStoreKey) && newStores.some((store) => store.key === toStoreKey)
  const canReview = storesOperating && picked.length > 0 && picked.every(validTransferItemQuantity)

  useEffect(() => {
    let active = true
    Promise.all([api('/v2/transfer-master-items?active=true'), api('/v2/product-categories?active=true')])
      .then(([itemData, categoryData]) => { if (active) { setMasterItems(itemData.rows || []); setProductCategories(categoryData.rows || []); setError('') } })
      .catch((err) => { if (active) setError(err.message) })
      .finally(() => { if (active) setMasterLoading(false) })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!notificationFocusId) return
    const request = allRequests.find((row) => row.id === notificationFocusId)
    if (request) {
      setHistoryScope(transferViewStatus(request.status) === 'canceled' ? 'canceled' : 'normal')
      if (transferViewStatus(request.status) !== 'canceled') setListTab(transferViewStatus(request.status))
      setDetail(request)
      setNotificationFocusId('')
    }
  }, [allRequests, notificationFocusId])

  useEffect(() => {
    const receiveFocus = (event) => {
      const refId = takeNotificationRecordFocus('inventory-transfer') || String(event.detail?.refId || '')
      if (refId) setNotificationFocusId(refId)
    }
    window.addEventListener('budu:notification-record-focus', receiveFocus)
    return () => window.removeEventListener('budu:notification-record-focus', receiveFocus)
  }, [])

  useEffect(() => {
    if (!initialPrefill || initialPrefill.source !== 'daily-inventory') return
    const token = initialPrefill.token || `${initialPrefill.toStoreKey}-${initialPrefill.date}`
    if (consumedPrefillTokenRef.current === token) return
    consumedPrefillTokenRef.current = token

    const targetTo = initialPrefill.toStoreKey || defaultTo
    const otherStore = newStores.find((store) => store.key !== targetTo)?.key
      || stores.find((store) => store.key !== targetTo)?.key
      || ''
    const nextPicked = (initialPrefill.items || []).map((item) => {
      const packaged = Boolean(item.transferBoxEnabled || item.transferPieceEnabled)
      if (packaged) {
        return {
          itemId: item.itemId,
          category: item.category === 'material' ? 'material' : 'product',
          productName: item.productName,
          quantity: null,
          boxQuantity: '',
          pieceQuantity: '',
          transferBoxEnabled: Boolean(item.transferBoxEnabled),
          transferPieceEnabled: Boolean(item.transferPieceEnabled),
          boxWeightGrams: item.boxWeightGrams || null,
          pieceWeightGrams: item.pieceWeightGrams || null,
          note: '',
          dailyCountHint: item.countHint || '',
          dailyCountUrgency: item.urgency || 'low',
        }
      }
      return {
        itemId: item.itemId,
        category: item.category === 'material' ? 'material' : 'product',
        productName: item.productName,
        quantity: '',
        note: '',
        dailyCountHint: item.countHint || '',
        dailyCountUrgency: item.urgency || 'low',
      }
    })

    setScreen('create')
    setToStoreKey(targetTo)
    setFromStoreKey(otherStore)
    setPickerTab('product')
    setProductSearch('')
    setProductCategoryFilter('all')
    setDraft(initialTransferDraft())
    setPicked(nextPicked)
    setNote(String(initialPrefill.note || `每日盘点补货（${initialPrefill.date || ''}）`).slice(0, 200))
    setError('')
    setReviewOpen(false)
    setPickerExpanded(false)
    setPrefillBanner({
      count: nextPicked.length,
      skippedCount: Number(initialPrefill.skippedCount || 0),
      storeName: initialPrefill.storeName || storeLabel(targetTo),
      date: initialPrefill.date || '',
    })
    onConsumePrefill?.()
  }, [initialPrefill, newStores, stores, defaultTo, onConsumePrefill])

  const resetCreate = () => {
    setFromStoreKey(defaultFrom)
    setToStoreKey(defaultTo)
    setPickerTab('product')
    setProductSearch('')
    setProductCategoryFilter('all')
    setDraft(initialTransferDraft())
    setPicked([])
    setNote('')
    setError('')
    setPrefillBanner(null)
    setPickerExpanded(true)
  }

  const addSelectedProducts = () => {
    const rows = productDraftRows(draft, masterItems)
    if (!draft.product.selectedIds.length) return setError('请先选择产品')
    if (rows.length !== draft.product.selectedIds.length) return setError('请为所有已选产品填写有效数量')
    setPicked((current) => mergeTransferItems(current, rows))
    setDraft((current) => ({ ...current, product: { selectedIds: [], batchQuantity: '', unitQuantities: {} } }))
    setError('')
  }

  const changeMaterial = (item, value) => {
    const next = setDraftMaterialQuantity(draft, item.id, value)
    setDraft(next)
    setPicked((current) => mergeTransferItems(current.filter((row) => !(row.category === 'material' && row.itemId === item.id)), materialDraftItems(next, masterItems).filter((row) => row.itemId === item.id)))
    setError('')
  }

  const updatePickedQuantity = (target, value) => {
    setPicked((current) => current.map((item) => (
      item.category === target.category && (target.itemId ? item.itemId === target.itemId : item.productName === target.productName)
        ? { ...item, quantity: value }
        : item
    )))
    if (target.category === 'material') setDraft((current) => setDraftMaterialQuantity(current, target.itemId, value))
  }

  const updatePickedUnitQuantity = (target, unit, value) => {
    setPicked((current) => current.map((item) => (
      item.category === target.category && item.itemId === target.itemId
        ? { ...item, [unit === 'box' ? 'boxQuantity' : 'pieceQuantity']: value === '' ? '' : Number(value) }
        : item
    )))
  }

  const removePicked = (target) => {
    setPicked((current) => current.filter((item) => !(
      item.category === target.category && (target.itemId ? item.itemId === target.itemId : item.productName === target.productName)
    )))
    if (target.category === 'material') setDraft((current) => setDraftMaterialQuantity(current, target.itemId, ''))
  }

  const openReview = () => {
    if (!storesOperating) return setError(closedStoreMessage(newStores.some((store) => store.key === fromStoreKey) ? toStoreKey : fromStoreKey))
    if (!fromStoreKey) return setError('请选择调出门店')
    if (!toStoreKey) return setError('请选择调入门店')
    if (fromStoreKey === toStoreKey) return setError('调出门店不能与调入门店相同')
    if (!picked.length) return setError('请至少选择一种产品或物料')
    if (picked.some((item) => !validTransferItemQuantity(item))) return setError('所有货品都必须填写有效数量')
    setError('')
    setReviewOpen(true)
  }

  const submit = async () => {
    if (!storesOperating) return setError(closedStoreMessage(newStores.some((store) => store.key === fromStoreKey) ? toStoreKey : fromStoreKey))
    if (busy) return
    setBusy(true)
    try {
      await api('/v2/transfer-requests', {
        method: 'POST',
        body: JSON.stringify({
          fromStoreKey,
          toStoreKey,
          items: picked.map((item) => ({
            itemId: item.itemId,
            name: item.productName,
            category: item.category,
            note: item.note || '',
            ...(isPackagedTransferItem(item) || item.quantity === null
              ? { boxQuantity: Number(item.boxQuantity || 0), pieceQuantity: Number(item.pieceQuantity || 0) }
              : { quantity: Number(item.quantity) }),
          })),
          note: note.trim(),
        }),
      })
      await loadUserData()
      setVersion((value) => value + 1)
      setReviewOpen(false)
      resetCreate()
      setScreen('records')
      setHistoryScope('normal')
      setListTab('pending')
      setNotice('调拨已提交，等待调出门店备货')
      window.setTimeout(() => setNotice(''), 2600)
    } catch (err) {
      setError(err.message)
      setReviewOpen(false)
    } finally {
      setBusy(false)
    }
  }

  const withdraw = async (request) => {
    if (!window.confirm('确认撤回这笔待备货调拨吗？记录会保留在历史中。')) return
    setBusy(true)
    try {
      await api(`/v2/transfer-requests/${request.id}`, { method: 'DELETE' })
      await loadUserData()
      setVersion((value) => value + 1)
      setDetail(null)
      setNotice('调拨已撤回，历史记录已保留')
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  const submitDraft = async (request) => {
    if (!window.confirm('确认正式提交这笔调拨草稿吗？提交后将进入待备货并推送企业微信备货群提醒。')) return
    setBusy(true)
    setError('')
    try {
      await api(`/v2/transfer-requests/${request.id}/submit`, { method: 'POST' })
      await loadUserData()
      setVersion((value) => value + 1)
      setDetail(null)
      setHistoryScope('normal')
      setListTab('pending')
      setNotice('调拨草稿已正式提交，等待调出门店备货')
      window.setTimeout(() => setNotice(''), 2600)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  const deleteDraft = async (request) => {
    if (!window.confirm('确认删除这笔调拨草稿吗？删除后不会发送任何提醒。')) return
    setBusy(true)
    setError('')
    try {
      await api(`/v2/transfer-requests/${request.id}`, { method: 'DELETE' })
      await loadUserData()
      setVersion((value) => value + 1)
      setDetail(null)
      setNotice('调拨草稿已删除')
      window.setTimeout(() => setNotice(''), 2600)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  const openShipmentReview = (request) => {
    setError('')
    setShipConfirm({ session: ++shipmentSession.current, request, items: buildTransferShipmentDraft(request) })
  }
  const closeShipmentReview = () => { shipmentSession.current += 1; setShipConfirm(null); setError('') }

  const updateShipmentQuantity = (itemId, field, value) => {
    setShipConfirm((current) => current ? {
      ...current,
      items: current.items.map((item) => item.itemId === itemId ? { ...item, [field]: Number(value || 0) } : item),
    } : current)
    setError('')
  }

  const ship = async () => {
    if (shipmentBusy.current) return
    const request = shipConfirm?.request
    if (!request) return
    const session = shipConfirm.session
    const validationError = validateTransferShipmentDraft(request, shipConfirm.items)
    if (validationError) return setError(validationError)
    shipmentBusy.current = true
    setBusy(true)
    try {
      await api(`/v2/transfer-requests/${request.id}/ship`, {
        method: 'POST',
        body: JSON.stringify({ items: shipConfirm.items }),
      })
      await loadUserData()
      setVersion((value) => value + 1)
      if (session === shipmentSession.current) {
        setShipConfirm(null)
        setDetail(null)
        setListTab('shipped')
        setHistoryScope('normal')
      }
      setNotice('实际发货数量已确认')
    } catch (err) { if (session === shipmentSession.current) setError(err.message) } finally { shipmentBusy.current = false; setBusy(false) }
  }

  const toggleExportStore = (storeKey) => setExportFilters((current) => ({
    ...current,
    storeKeys: current.storeKeys.includes(storeKey) ? current.storeKeys.filter((key) => key !== storeKey) : [...current.storeKeys, storeKey],
  }))

  const runExport = () => {
    if (exportFilters.dateFrom && exportFilters.dateTo && exportFilters.dateFrom > exportFilters.dateTo) return setExportError('开始日期不能晚于结束日期')
    if (!exportFilters.storeKeys.length) return setExportError('请至少选择一个门店')
    exportTransferExcel(allRequests, { ...exportFilters, storeLabel })
    setExportError('')
    setExportOpen(false)
  }

  if (screen === 'create') return (
    <div className="mx-auto max-w-3xl space-y-4 pb-[calc(10rem+env(safe-area-inset-bottom))] sm:pb-28" data-testid="transfer-create-page">
      <header className="flex items-center gap-3">
        <button onClick={() => { resetCreate(); setScreen('records') }} className="grid h-11 w-11 place-items-center rounded-2xl bg-white text-slate-500 shadow-card" aria-label="返回调拨记录"><ArrowLeft className="h-5 w-5" /></button>
        <div><h2 className="text-xl font-bold text-slate-900">创建调拨</h2><p className="text-xs text-slate-400">填写后先核对，再正式提交</p></div>
      </header>

      {prefillBanner && (
        <div
          data-testid="transfer-daily-prefill-banner"
          className="rounded-2xl border border-budu-200 bg-budu-50/90 px-4 py-3 text-xs font-semibold leading-5 text-budu-800 shadow-sm"
        >
          已从每日盘点带入 {prefillBanner.count} 项预警货品
          {prefillBanner.skippedCount > 0 ? `（另有 ${prefillBanner.skippedCount} 项非调拨/未关联品已跳过）` : ''}
          ，请逐项填写补货数量后提交
        </div>
      )}

      <section className="rounded-[24px] bg-white p-4 shadow-card">
        <p className="mb-3 text-xs font-bold uppercase tracking-[.18em] text-budu-500">1 · 门店</p>
        <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
          <label className="min-w-0 text-xs font-semibold text-slate-500">调出门店
            <select aria-label="调出门店" value={fromStoreKey} onChange={(event) => setFromStoreKey(event.target.value)} className="input mt-1.5 w-full"><option value="">请选择</option>{fromStoreKey && !newStores.some((store) => store.key === fromStoreKey) && <option value={fromStoreKey} disabled>{storeLabel(fromStoreKey)}（不可新建业务）</option>}{newStores.map((store) => <option key={store.key} value={store.key}>{store.name}</option>)}</select>
          </label>
          <ArrowRight className="mb-3 h-5 w-5 text-budu-400" />
          <label className="min-w-0 text-xs font-semibold text-slate-500">调入门店
            <select aria-label="调入门店" value={toStoreKey} onChange={(event) => setToStoreKey(event.target.value)} disabled={!transferAll && (ownStoreKeys.length === 0 || (ownStoreKeys.length === 1 && ownStoreKeys[0] === toStoreKey))} className="input mt-1.5 w-full disabled:bg-slate-50 disabled:text-slate-500"><option value="">请选择</option>{toStoreKey && !newStores.some((store) => store.key === toStoreKey) && <option value={toStoreKey} disabled>{storeLabel(toStoreKey)}（不可新建业务）</option>}{(transferAll ? newStores : newStores.filter((store) => ownStoreKeys.includes(store.key))).map((store) => <option key={store.key} value={store.key}>{store.name}</option>)}</select>
          </label>
        </div>
        {!storesOperating && <p role="status" className="mt-2 text-xs font-semibold text-amber-700">请选择仍营业的门店；已填写货品和备注保留。</p>}{fromStoreKey && toStoreKey && fromStoreKey === toStoreKey && <p role="alert" className="mt-2 text-xs font-semibold text-rose-500">调出门店不能与调入门店相同</p>}
      </section>

      <section className="rounded-[24px] bg-white p-4 shadow-card">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-bold uppercase tracking-[.18em] text-budu-500">2 · 选择货品</p>
          {prefillBanner && (
            <button
              type="button"
              onClick={() => setPickerExpanded((v) => !v)}
              className="min-h-9 rounded-xl bg-slate-100 px-3 text-xs font-bold text-slate-600 active:bg-slate-200"
            >
              {pickerExpanded ? '收起选品区' : '+ 增补其他货品'}
            </button>
          )}
        </div>
        {pickerExpanded && <>
        <div className="mt-3 grid grid-cols-2 rounded-2xl bg-slate-100 p-1" role="tablist" aria-label="货品类型">
          {['product', 'material'].map((key) => <button key={key} role="tab" aria-selected={pickerTab === key} onClick={() => setPickerTab(key)} className={`rounded-xl py-2.5 text-sm font-bold ${pickerTab === key ? 'bg-white text-budu-600 shadow-sm' : 'text-slate-400'}`}>{key === 'product' ? '产品' : '物料'}</button>)}
        </div>
        {pickerTab === 'product' ? (
          <div className="mt-4" data-testid="transfer-product-draft">
            <label className="relative block"><Search className="absolute left-3 top-3.5 h-4 w-4 text-slate-300" /><input aria-label="搜索调拨产品" value={productSearch} onChange={(event) => setProductSearch(event.target.value)} placeholder="搜索产品名称 / 编号 / SKU" className="input pl-9" /></label>
            <div className="mt-3 flex gap-2 overflow-x-auto pb-1" aria-label="调拨产品分类筛选"><button onClick={() => setProductCategoryFilter('all')} className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold ${productCategoryFilter === 'all' ? 'bg-budu-600 text-white' : 'bg-slate-100 text-slate-500'}`}>全部</button><button onClick={() => setProductCategoryFilter('uncategorized')} className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold ${productCategoryFilter === 'uncategorized' ? 'bg-budu-600 text-white' : 'bg-slate-100 text-slate-500'}`}>未分类</button>{productCategories.map((category) => <button key={category.id} onClick={() => setProductCategoryFilter(category.id)} className={`shrink-0 rounded-full px-3 py-2 text-xs font-bold ${productCategoryFilter === category.id ? 'bg-budu-600 text-white' : 'bg-slate-100 text-slate-500'}`}>{category.name}</button>)}</div>
            <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-4">
              {activeProducts.map((item) => {
                const selected = draft.product.selectedIds.includes(item.id)
                const displayName = item.code && item.name.startsWith(item.code) ? item.name.slice(item.code.length).trim() || item.name : item.name
                return <button key={item.id} type="button" aria-pressed={selected} aria-label={`${item.code ? `${item.code} ` : ''}${displayName}`} onClick={() => setDraft((current) => toggleDraftProduct(current, item.id))} className={`min-h-20 min-w-0 overflow-hidden rounded-2xl border p-2 text-left transition ${selected ? 'border-budu-400 bg-budu-50 text-budu-700 ring-1 ring-budu-200' : 'border-slate-100 bg-white text-slate-600'}`}><span data-testid="transfer-product-name" className="line-clamp-2 break-words text-sm font-black leading-5">{displayName}</span>{isPackagedTransferItem(item) && <span className="mt-2 block truncate text-[10px] font-semibold text-budu-500">{item.transferBoxEnabled ? '整箱' : ''}{item.transferBoxEnabled && item.transferPieceEnabled ? ' + ' : ''}{item.transferPieceEnabled ? '散颗' : ''}</span>}</button>
              })}
            </div>
            {!masterLoading && !activeProducts.length && <p className="rounded-2xl border border-dashed border-slate-200 py-8 text-center text-sm text-slate-300">当前搜索或分类下暂无已启用产品</p>}
            {selectedProductMasters.filter(isPackagedTransferItem).length > 0 && <div className="mt-4 space-y-2">{selectedProductMasters.filter(isPackagedTransferItem).map((item) => { const values = draft.product.unitQuantities[item.id] || {}; const estimate = transferEstimatedWeightLabel({ boxQuantity: values.boxQuantity, pieceQuantity: values.pieceQuantity, boxWeightGrams: item.transferBoxWeightGrams, pieceWeightGrams: item.transferPieceWeightGrams }); return <div key={item.id} className="rounded-2xl border border-budu-100 bg-budu-50/40 p-3"><p className="mb-2 text-sm font-black text-slate-700">{item.name}</p><div className="flex flex-wrap gap-2">{item.transferBoxEnabled && <div><p className="mb-1 text-[11px] font-bold text-slate-400">整箱</p><QuantityControl value={values.boxQuantity || ''} onChange={(value) => setDraft((current) => setDraftProductUnitQuantity(current, item.id, 'box', value))} ariaLabel={`${item.name}整箱数量`} /></div>}{item.transferPieceEnabled && <div><p className="mb-1 text-[11px] font-bold text-slate-400">散颗</p><QuantityControl value={values.pieceQuantity || ''} onChange={(value) => setDraft((current) => setDraftProductUnitQuantity(current, item.id, 'piece', value))} ariaLabel={`${item.name}散颗数量`} /></div>}</div>{estimate && <p className="mt-2 text-xs font-bold text-budu-600">{transferQuantityLabel({ quantity: null, boxQuantity: values.boxQuantity, pieceQuantity: values.pieceQuantity })} · {estimate}</p>}</div> })}</div>}
            <div className="mt-4 flex flex-wrap items-end gap-3 rounded-2xl bg-slate-50 p-3">
              {ordinarySelectedProducts.length > 0 && <label className="min-w-[140px] flex-1 text-xs font-semibold text-slate-500">普通产品统一数量<input aria-label="产品批量数量" inputMode="numeric" value={draft.product.batchQuantity} onChange={(event) => setDraft((current) => setDraftProductQuantity(current, event.target.value.replace(/\D/g, '').slice(0, 6)))} placeholder="输入整数" className="input mt-1.5" /></label>}
              <button type="button" onClick={addSelectedProducts} className="btn-primary min-h-11 flex-1 px-5">加入清单 · {draft.product.selectedIds.length} 种</button>
            </div>
          </div>
        ) : (
          <div className="mt-4 space-y-2" data-testid="transfer-material-draft">
            {activeMaterials.map((item) => {
              const value = draft.material.quantities[item.id] || ''
              return <div key={item.id} className={`flex items-center justify-between gap-3 rounded-2xl border px-3 py-2.5 ${Number(value) > 0 ? 'border-budu-200 bg-budu-50/60' : 'border-slate-100 bg-white'}`}><span className="min-w-0 flex-1 text-sm font-semibold text-slate-700">{item.name}</span><QuantityControl value={value} onChange={(next) => changeMaterial(item, next)} ariaLabel={`${item.name}数量`} /></div>
            })}
            {!masterLoading && !activeMaterials.length && <p className="rounded-2xl border border-dashed border-slate-200 py-8 text-center text-sm text-slate-300">暂无已启用物料，请联系管理员在商品中心的物料分类中启用</p>}
          </div>
        )}
        </>}
      </section>

      <section className="rounded-[24px] bg-white p-4 shadow-card" data-testid="transfer-picked-section">
        <div className="flex items-center justify-between"><p className="text-xs font-bold uppercase tracking-[.18em] text-budu-500">3 · 已选清单</p><span className="text-xs font-bold text-slate-400">{itemCountLabel(picked)}</span></div>
        {!picked.length ? <p className="py-8 text-center text-sm text-slate-300">尚未选择产品或物料</p> : ['product', 'material'].map((category) => {
          const rows = picked.filter((item) => item.category === category)
          if (!rows.length) return null
          return (
            <div key={category} className="mt-4">
              <h4 className="mb-2 text-xs font-bold text-slate-500">{category === 'product' ? '产品' : '物料'} · {rows.length} 种</h4>
              <div className="space-y-2">
                {rows.map((item) => {
                  const packaged = isPackagedTransferItem(item) || item.quantity === null
                  const hasPackagedQty = Number(item.boxQuantity || 0) > 0 || Number(item.pieceQuantity || 0) > 0
                  const showBoxInput = Boolean(item.transferBoxEnabled || item.boxWeightGrams)
                  const showPieceInput = Boolean(item.transferPieceEnabled || item.pieceWeightGrams)
                  const unfilled = !validTransferItemQuantity(item)
                  return (
                    <div
                      key={item.itemId || `${item.category}-${item.productName}`}
                      data-testid={`transfer-picked-row-${item.itemId || item.productName}`}
                      className={`rounded-2xl border p-3 ${unfilled && item.dailyCountHint ? 'border-amber-200 bg-amber-50/25' : 'border-slate-100'}`}
                    >
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-sm font-semibold text-slate-700">{item.productName}</p>
                          {item.dailyCountHint && (
                            <p
                              data-testid={`transfer-daily-hint-${item.itemId}`}
                              className={`mt-1 inline-flex items-center rounded-lg px-2 py-0.5 text-[11px] font-bold ${
                                item.dailyCountUrgency === 'out'
                                  ? 'bg-rose-50 text-rose-600'
                                  : 'bg-sky-50 text-sky-700'
                              }`}
                            >
                              {item.dailyCountHint}
                            </p>
                          )}
                          {packaged && (
                            hasPackagedQty ? (
                              <p className="mt-1 text-xs font-bold text-budu-600">
                                {transferQuantityLabel(item)}{transferEstimatedWeightLabel(item) ? ` · ${transferEstimatedWeightLabel(item)}` : ''}
                              </p>
                            ) : (
                              <p className="mt-1 text-[11px] font-semibold text-amber-600">请填写调拨数量</p>
                            )
                          )}
                        </div>
                        <button type="button" onClick={() => removePicked(item)} className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-rose-400 active:bg-rose-50" aria-label={`删除${item.productName}`}><Trash2 className="h-4 w-4" /></button>
                      </div>
                      {packaged ? (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {showBoxInput && (
                            <div>
                              <p className="mb-1 text-[11px] font-bold text-slate-400">整箱</p>
                              <QuantityControl
                                value={item.boxQuantity ? String(item.boxQuantity) : ''}
                                onChange={(value) => updatePickedUnitQuantity(item, 'box', value)}
                                ariaLabel={`${item.productName}清单整箱数量`}
                                placeholder={item.dailyCountHint ? '填写' : '0'}
                              />
                            </div>
                          )}
                          {showPieceInput && (
                            <div>
                              <p className="mb-1 text-[11px] font-bold text-slate-400">散颗</p>
                              <QuantityControl
                                value={item.pieceQuantity ? String(item.pieceQuantity) : ''}
                                onChange={(value) => updatePickedUnitQuantity(item, 'piece', value)}
                                ariaLabel={`${item.productName}清单散颗数量`}
                                placeholder={item.dailyCountHint ? '填写' : '0'}
                              />
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="mt-2 flex items-center justify-between gap-2">
                          {unfilled && <span className="text-[11px] font-semibold text-amber-600">请填写补货数量</span>}
                          <div className="ml-auto">
                            <QuantityControl
                              value={item.quantity === null || item.quantity === undefined ? '' : String(item.quantity)}
                              onChange={(value) => updatePickedQuantity(item, value)}
                              ariaLabel={`${item.productName}清单数量`}
                              placeholder={item.dailyCountHint ? '填写' : '0'}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
      </section>

      <section className="rounded-[24px] bg-white p-4 shadow-card"><label className="text-xs font-bold uppercase tracking-[.18em] text-budu-500">4 · 备注<textarea aria-label="调拨备注" value={note} onChange={(event) => setNote(event.target.value.slice(0, 200))} rows="3" placeholder="整笔调拨共用备注（选填）" className="input mt-3 resize-none normal-case tracking-normal" /></label><p className="mt-1 text-right text-[11px] text-slate-300">{note.length}/200</p></section>
      {error && <p role="alert" className="rounded-2xl bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-600">{error}</p>}
      <div data-testid="transfer-submit-bar" className="fixed inset-x-0 z-40 border-t border-slate-100 bg-white/95 p-3 backdrop-blur sm:static sm:rounded-[24px] sm:border-0 sm:shadow-card" style={{ bottom: 'calc(5.15rem + env(safe-area-inset-bottom))' }}><div className="mx-auto max-w-3xl"><button onClick={openReview} disabled={!canReview || busy} className="btn-primary min-h-12 w-full disabled:cursor-not-allowed disabled:opacity-40">核对并提交 <ChevronRight className="h-4 w-4" /></button></div></div>
      {reviewOpen && <Sheet title="确认调拨信息" onClose={() => setReviewOpen(false)}><div className="space-y-4 p-5"><div className="rounded-2xl bg-budu-50 p-4"><p className="text-xs text-budu-500">调拨方向</p><p className="mt-1 text-lg font-black text-budu-800">{storeLabel(fromStoreKey)} → {storeLabel(toStoreKey)}</p></div>{[['产品', products], ['物料', materials]].map(([label, rows]) => rows.length ? <div key={label}><h4 className="mb-2 text-xs font-bold text-slate-500">{label} · {rows.length} 种</h4><div className="divide-y divide-slate-100 rounded-2xl border border-slate-100">{rows.map((item) => <div key={item.itemId || item.productName} className="flex justify-between gap-3 px-4 py-3 text-sm"><span className="font-semibold text-slate-700">{item.productName}</span><span className="text-right font-black tabular-nums text-slate-800">{transferQuantityLabel(item)}{transferEstimatedWeightLabel(item) && <small className="block text-[10px] font-bold text-budu-500">{transferEstimatedWeightLabel(item)}</small>}</span></div>)}</div></div> : null)}<div className="rounded-2xl bg-slate-50 p-4 text-sm text-slate-600"><span className="font-bold">备注：</span>{note.trim() || '—'}</div>{error && <p role="alert" className="text-sm font-semibold text-rose-500">{error}</p>}<div className="grid grid-cols-2 gap-3"><button onClick={() => setReviewOpen(false)} className="btn-secondary min-h-12">返回修改</button><button onClick={submit} disabled={busy} className="btn-primary min-h-12"><Check className="h-4 w-4" />{busy ? '提交中…' : '确认提交'}</button></div></div></Sheet>}
    </div>
  )

  return (
    <div className="mx-auto max-w-5xl space-y-5" data-testid="transfer-records-page">
      <header className="flex flex-wrap items-center gap-3">
        <button onClick={onBack} className="grid h-10 w-10 place-items-center rounded-2xl bg-white text-slate-500 shadow-card" aria-label="返回首页"><ArrowLeft className="h-5 w-5" /></button>
        <div className="min-w-0 flex-1"><h2 className="flex items-center gap-2 text-xl font-bold text-slate-900"><RefreshCcw className="h-5 w-5 text-budu-500" />门店调拨 2.0</h2><p className="text-xs text-slate-400">调入门店发起，调出门店确认发货</p></div>
        <button onClick={() => { resetCreate(); setScreen('create') }} className="btn-primary min-h-11 px-4"><Plus className="h-4 w-4" />创建调拨</button>
      </header>
      {notice && <p role="status" className="rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-700">{notice}</p>}
      {error && <p role="alert" className="rounded-2xl bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-600">{error}</p>}

      <section className="rounded-[24px] bg-white p-3 shadow-card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="grid min-w-[240px] flex-1 grid-cols-3 rounded-2xl bg-slate-100 p-1" role="tablist" aria-label="调拨状态">
            {[['draft', '草稿'], ['pending', '待备货'], ['shipped', '已发货']].map(([key, label]) => <button key={key} role="tab" aria-selected={historyScope === 'normal' && listTab === key} onClick={() => { setHistoryScope('normal'); setListTab(key) }} className={`rounded-xl py-2.5 text-sm font-bold ${historyScope === 'normal' && listTab === key ? 'bg-white text-budu-600 shadow-sm' : 'text-slate-400'}`}>{label} <span className="ml-1 tabular-nums">{counts[key] || 0}</span></button>)}
          </div>
          <button onClick={() => { setHistoryScope(historyScope === 'canceled' ? 'normal' : 'canceled') }} className={`rounded-xl px-3 py-2.5 text-xs font-bold ${historyScope === 'canceled' ? 'bg-slate-700 text-white' : 'bg-slate-100 text-slate-500'}`}>已取消/驳回 {counts.canceled || 0}</button>
          <button onClick={() => setFiltersOpen((value) => !value)} className="rounded-xl bg-slate-100 p-2.5 text-slate-500" aria-label="筛选"><Filter className="h-4 w-4" /></button>
          <button onClick={() => { setExportError(''); setExportOpen(true) }} className="rounded-xl bg-emerald-50 p-2.5 text-emerald-600" aria-label="导出 Excel"><FileSpreadsheet className="h-4 w-4" /></button>
        </div>
        {filtersOpen && <div className="mt-3 grid gap-2 border-t border-slate-100 pt-3 sm:grid-cols-4"><input aria-label="开始日期" type="date" value={filters.dateFrom} onChange={(event) => setFilters((current) => ({ ...current, dateFrom: event.target.value }))} className="input" /><input aria-label="结束日期" type="date" value={filters.dateTo} onChange={(event) => setFilters((current) => ({ ...current, dateTo: event.target.value }))} className="input" /><select aria-label="筛选调出门店" value={filters.fromStoreKey} onChange={(event) => setFilters((current) => ({ ...current, fromStoreKey: event.target.value }))} className="input"><option value="">全部调出门店</option>{stores.map((store) => <option key={store.key} value={store.key}>{store.name}</option>)}</select><select aria-label="筛选调入门店" value={filters.toStoreKey} onChange={(event) => setFilters((current) => ({ ...current, toStoreKey: event.target.value }))} className="input"><option value="">全部调入门店</option>{stores.map((store) => <option key={store.key} value={store.key}>{store.name}</option>)}</select></div>}
      </section>

      <div className="space-y-3">
        {filtered.map((request) => {
          const view = transferViewStatus(request.status)
          const preview = (request.items || []).slice(0, 3)
          return <button key={request.id} data-transfer-record-id={request.id} onClick={() => setDetail(request)} className="w-full rounded-[24px] border border-slate-100 bg-white p-4 text-left shadow-card transition hover:border-budu-200">
            <div className="flex items-start gap-3"><div className={`grid h-11 w-11 shrink-0 place-items-center rounded-2xl ${view === 'shipped' ? 'bg-emerald-50 text-emerald-600' : view === 'draft' ? 'bg-sky-50 text-sky-600' : view === 'pending' ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-500'}`}>{view === 'shipped' ? <PackageCheck className="h-5 w-5" /> : <Truck className="h-5 w-5" />}</div><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><h3 className="font-black text-slate-800">{storeLabel(request.fromStoreKey, request.fromStoreName)} <ArrowRight className="inline h-4 w-4 text-budu-400" /> {storeLabel(request.storeKey, request.storeName)}</h3><span className={`rounded-full px-2 py-1 text-[11px] font-bold ${statusStyle[view]}`}>{transferStatusLabel(request.status)}</span></div><p className="mt-1 text-xs text-slate-400">{formatTime(request.createdAt)} · {itemCountLabel(request.items)} · 申请人 {request.createdBy || '—'}</p><p className="mt-2 truncate text-xs text-slate-500">{preview.map((item) => `${item.productName} ${transferQuantityLabel(item)}`).join(' · ')}{(request.items || []).length > 3 ? ' …' : ''}</p>{view === 'draft' ? <p className="mt-1 text-[11px] font-semibold text-sky-600">草稿未提交，尚未推送企微备货群</p> : <TransferDeliveryCard value={request.deliveryRecipients} />}{view === 'shipped' && <p className="mt-1 text-[11px] text-emerald-600">发货人 {request.shippedBy || '—'} · {formatTime(request.shippedAt)}</p>}</div><ChevronRight className="mt-3 h-4 w-4 shrink-0 text-slate-300" /></div>
          </button>
        })}
        {!filtered.length && <div className="rounded-[24px] border border-dashed border-slate-200 py-16 text-center"><Truck className="mx-auto h-8 w-8 text-slate-200" /><p className="mt-3 text-sm text-slate-300">当前条件下暂无调拨记录</p></div>}
      </div>

      {detail && <Sheet title="调拨详情" onClose={() => setDetail(null)}><div className="space-y-4 p-5"><div className="rounded-2xl bg-budu-50 p-4"><div className="flex items-center justify-between gap-2"><p className="text-[11px] font-bold text-budu-500">{detail.id}</p><span className={`rounded-full px-2 py-1 text-[11px] font-bold ${statusStyle[transferViewStatus(detail.status)]}`}>{transferStatusLabel(detail.status)}</span></div><p className="mt-2 text-xl font-black text-budu-800">{storeLabel(detail.fromStoreKey, detail.fromStoreName)} → {storeLabel(detail.storeKey, detail.storeName)}</p></div><div className="grid grid-cols-2 gap-2 text-xs"><div className="rounded-2xl bg-slate-50 p-3"><p className="text-slate-400">申请人 / 时间</p><p className="mt-1 font-bold text-slate-700">{detail.createdBy || '—'}</p><p className="mt-1 text-slate-500">{formatTime(detail.createdAt)}</p></div><div className="rounded-2xl bg-slate-50 p-3"><p className="text-slate-400">发货人 / 时间</p><p className="mt-1 font-bold text-slate-700">{detail.shippedBy || '—'}</p><p className="mt-1 text-slate-500">{formatTime(detail.shippedAt)}</p></div></div><TransferDeliveryDetail value={detail.deliveryRecipients} />{['product', 'material'].map((category) => { const rows = (detail.items || []).filter((item) => item.category === category); return rows.length ? <div key={category}><h4 className="mb-2 text-xs font-bold text-slate-500">{category === 'product' ? '产品' : '物料'} · {rows.length} 种</h4><div className="divide-y divide-slate-100 rounded-2xl border border-slate-100">{rows.map((item) => <div key={item.id || item.itemId || item.productName} className="flex items-start justify-between gap-3 px-4 py-3"><div><p className="text-sm font-semibold text-slate-700">{item.productName || '—'}</p><p className="mt-1 text-[11px] text-slate-400">编码 {item.itemCode || '—'}{item.productCategory ? ` · ${item.productCategory}` : ''}{item.note ? ` · ${item.note}` : ''}</p>{transferEstimatedWeightLabel(item) && <p className="mt-1 text-[11px] font-bold text-budu-500">{transferEstimatedWeightLabel(item)}</p>}</div><TransferQuantityFacts item={item} shipped={transferViewStatus(detail.status) === 'shipped'} /></div>)}</div></div> : null })}<div className="rounded-2xl bg-slate-50 p-4 text-sm text-slate-600"><span className="font-bold">备注：</span>{detail.note || '—'}</div>{transferViewStatus(detail.status) === 'canceled' && <div className="rounded-2xl bg-slate-100 p-3 text-xs text-slate-500">撤回人 {detail.withdrawnBy || '—'} · {formatTime(detail.withdrawnAt)}</div>}<button onClick={() => exportTransferImage(detail, storeLabel)} className="btn-secondary min-h-11 w-full"><Download className="h-4 w-4" />调拨单图片</button><DeveloperSafeDeleteButton user={currentUser} type="transfer" record={{ ...detail, title: `${storeLabel(detail.fromStoreKey, detail.fromStoreName)} → ${storeLabel(detail.storeKey, detail.storeName)}`, subtitle: `${detail.items?.length || 0} 项 · ${detail.createdBy}` }} onDeleted={async () => { await loadUserData(); setVersion((value) => value + 1); setDetail(null) }} className="w-full" />{transferViewStatus(detail.status) === 'draft' && <div className="space-y-2 border-t border-slate-100 pt-4"><p className="rounded-2xl bg-sky-50 px-3.5 py-2.5 text-xs font-semibold text-sky-800">当前为草稿状态，尚未推送企业微信备货群。确认无误点击「正式提交」后才会进入待备货并通知备货群。</p>{(detail.createdBy === currentUser?.username || transferAll || canManageTransferStore(currentUser, detail.storeKey)) && <><button onClick={() => submitDraft(detail)} disabled={busy} data-testid="transfer-draft-submit-btn" className="btn-primary min-h-12 w-full"><Check className="h-4 w-4" />{busy ? '提交中…' : '正式提交'}</button><button onClick={() => deleteDraft(detail)} disabled={busy} data-testid="transfer-draft-delete-btn" className="min-h-11 w-full rounded-xl bg-rose-50 text-sm font-bold text-rose-600">删除草稿</button></>}</div>}{transferViewStatus(detail.status) === 'pending' && <div className="space-y-2 border-t border-slate-100 pt-4">{canManageTransferStore(currentUser, detail.fromStoreKey) && <button onClick={() => openShipmentReview(detail)} className="btn-primary min-h-12 w-full"><Truck className="h-4 w-4" />核对并发货</button>}{(detail.createdBy === currentUser?.username || transferAll) && <button onClick={() => withdraw(detail)} disabled={busy} className="min-h-11 w-full rounded-xl bg-slate-100 text-sm font-bold text-slate-500">撤回调拨</button>}</div>}</div></Sheet>}
      {exportOpen && <Sheet title="导出门店物资调拨" onClose={() => setExportOpen(false)} labelledBy="transfer-export-title"><div className="space-y-4 p-5"><p className="rounded-2xl bg-emerald-50 p-3 text-xs text-emerald-700">只统计已发货，以发货确认时间为准；不代表当前库存。</p><div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_auto_1fr]"><label className="block min-w-0 text-xs font-bold text-slate-500">开始日期<input aria-label="导出开始日期" type="date" value={exportFilters.dateFrom} onChange={(event) => setExportFilters((current) => ({ ...current, dateFrom: event.target.value }))} className="input mt-1.5 min-w-0" /></label><span className="mb-3 hidden text-slate-300 sm:block">—</span><label className="block min-w-0 text-xs font-bold text-slate-500">结束日期<input aria-label="导出结束日期" type="date" value={exportFilters.dateTo} onChange={(event) => setExportFilters((current) => ({ ...current, dateTo: event.target.value }))} className="input mt-1.5 min-w-0" /></label></div><fieldset><legend className="mb-2 text-xs font-bold text-slate-500">门店（可多选）</legend><div className="grid grid-cols-2 gap-2">{stores.map((store) => <label key={store.key} className="flex min-h-11 items-center gap-2 rounded-xl bg-slate-50 px-3 text-sm font-semibold text-slate-600"><input aria-label={`导出门店${store.name}`} type="checkbox" checked={exportFilters.storeKeys.includes(store.key)} onChange={() => toggleExportStore(store.key)} className="h-4 w-4 accent-budu-500" />{store.name}</label>)}</div></fieldset><fieldset><legend className="mb-2 text-xs font-bold text-slate-500">货品类型</legend><div className="grid grid-cols-3 rounded-2xl bg-slate-100 p-1">{[['all', '全部'], ['product', '产品'], ['material', '物料']].map(([key, label]) => <button key={key} type="button" onClick={() => setExportFilters((current) => ({ ...current, itemType: key }))} className={`min-h-10 rounded-xl text-sm font-bold ${exportFilters.itemType === key ? 'bg-white text-budu-600 shadow-sm' : 'text-slate-400'}`}>{label}</button>)}</div></fieldset>{exportError && <p role="alert" className="text-sm font-semibold text-rose-500">{exportError}</p>}<button onClick={runExport} className="btn-primary min-h-12 w-full"><FileSpreadsheet className="h-4 w-4" />导出汇总 Excel</button></div></Sheet>}
      {shipConfirm && <Sheet title="核对并发货" onClose={closeShipmentReview} labelledBy="ship-confirm-title"><div className="space-y-4 p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))]"><div className="rounded-2xl bg-amber-50 p-4 text-sm text-amber-800"><p className="font-bold">请按实际备货数量逐项核对。</p><p className="mt-1 text-xs">申请数量仅供参考，实发可少于、等于或多于申请；填 0 表示该项不发，至少一项需实际发货。</p></div><p className="text-center text-base font-black text-slate-800">{storeLabel(shipConfirm.request.fromStoreKey, shipConfirm.request.fromStoreName)} → {storeLabel(shipConfirm.request.storeKey, shipConfirm.request.storeName)}</p><div className="space-y-3">{(shipConfirm.request.items || []).map((item) => { const actual = shipConfirm.items.find((row) => row.itemId === item.itemId) || {}; const packaged = isPackagedTransferItem(item) || item.quantity === null; return <div key={item.itemId} className="rounded-2xl border border-slate-100 p-4"><div className="flex items-start justify-between gap-3"><div className="min-w-0"><p className="text-sm font-bold text-slate-800">{item.productName}</p><p className="mt-1 text-xs text-slate-400">申请：<span className="font-bold text-slate-600">{transferQuantityLabel(item)}</span></p></div><span className="rounded-full bg-budu-50 px-2 py-1 text-[10px] font-bold text-budu-600">实发</span></div>{packaged ? <div className="mt-3 flex flex-wrap gap-3">{Number(item.boxQuantity || 0) > 0 && <div><p className="mb-1 text-[11px] font-bold text-slate-400">箱</p><QuantityControl value={String(actual.shippedBoxQuantity ?? 0)} onChange={(value) => updateShipmentQuantity(item.itemId, 'shippedBoxQuantity', value)} ariaLabel={`${item.productName}实发箱数`} /></div>}{Number(item.pieceQuantity || 0) > 0 && <div><p className="mb-1 text-[11px] font-bold text-slate-400">颗</p><QuantityControl value={String(actual.shippedPieceQuantity ?? 0)} onChange={(value) => updateShipmentQuantity(item.itemId, 'shippedPieceQuantity', value)} ariaLabel={`${item.productName}实发颗数`} /></div>}</div> : <div className="mt-3"><p className="mb-1 text-[11px] font-bold text-slate-400">件</p><QuantityControl value={String(actual.shippedQuantity ?? 0)} onChange={(value) => updateShipmentQuantity(item.itemId, 'shippedQuantity', value)} ariaLabel={`${item.productName}实发数量`} /></div>}</div> })}</div>{error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm font-semibold text-rose-600">{error}</p>}<div className="grid grid-cols-2 gap-3"><button onClick={closeShipmentReview} className="btn-secondary min-h-12">取消</button><button onClick={ship} disabled={busy} className="btn-primary min-h-12"><Check className="h-4 w-4" />{busy ? '处理中…' : '确认实发'}</button></div></div></Sheet>}
    </div>
  )
}
