import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  Link2,
  Plus,
  Save,
  Search,
  SlidersHorizontal,
  Store,
  Unlink,
  X,
} from 'lucide-react'
import { api } from '../../utils/api'
import { OverlayPanel, OverlayViewport } from '../overlay/OverlayPrimitives'

export default function DailyInventoryConfigTab({ storeKey: controlledStoreKey, onStoreChange } = {}) {
  const [config, setConfig] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [localStore, setLocalStore] = useState('')
  const selectedStore = controlledStoreKey !== undefined && onStoreChange ? controlledStoreKey : localStore
  const setSelectedStore = useCallback(
    (next) => {
      if (onStoreChange) onStoreChange(next)
      else setLocalStore(next)
    },
    [onStoreChange],
  )
  const selectedStoreRef = useRef(selectedStore)
  selectedStoreRef.current = selectedStore
  const [earliestTime, setEarliestTime] = useState('21:45')
  const [storeEnabledMap, setStoreEnabledMap] = useState({})
  const [expandedCats, setExpandedCats] = useState({})
  const [saving, setSaving] = useState(false)
  const [catModal, setCatModal] = useState(null)
  const [itemModal, setItemModal] = useState(null)
  const [skuSearch, setSkuSearch] = useState('')
  const [skuOnlyTransferable, setSkuOnlyTransferable] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await api('/v2/daily-inventory/config')
      setConfig(res)
      const stores = Array.isArray(res.stores) ? res.stores : []
      const current = selectedStoreRef.current
      const valid = Boolean(current && stores.some((s) => s.key === current))
      const nextStore = valid ? current : (stores[0]?.key || '')
      if (nextStore && nextStore !== current) setSelectedStore(nextStore)
    } catch (e) {
      setError(e.message || '加载模板配置失败')
    } finally {
      setLoading(false)
    }
  }, [setSelectedStore])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    setExpandedCats({})
  }, [selectedStore])

  useEffect(() => {
    if (!config || !selectedStore) return
    const cfg = (config.storeConfigs || []).find((c) => c.storeKey === selectedStore)
    setEarliestTime(cfg?.earliestTime || '21:45')
    const map = {}
    for (const si of config.storeItems || []) {
      if (si.storeKey === selectedStore) map[si.itemId] = Boolean(si.enabled)
    }
    setStoreEnabledMap(map)
  }, [config, selectedStore])

  const itemsByCat = useMemo(() => {
    const grouped = new Map()
    for (const c of config?.categories || []) grouped.set(c.id, [])
    for (const it of config?.items || []) {
      if (!grouped.has(it.categoryId)) grouped.set(it.categoryId, [])
      grouped.get(it.categoryId).push(it)
    }
    return grouped
  }, [config])

  const masterItemById = useMemo(
    () => new Map((config?.masterItems || []).map((m) => [m.id, m])),
    [config],
  )

  const filteredMasterItems = useMemo(() => {
    const kw = skuSearch.trim().toLocaleLowerCase('zh-CN')
    return (config?.masterItems || []).filter((m) => {
      if (skuOnlyTransferable && !m.transferEnabled) return false
      if (!kw) return true
      const hay = `${m.name} ${m.sku || ''} ${m.productCategoryName || ''}`.toLocaleLowerCase('zh-CN')
      return hay.includes(kw)
    })
  }, [config, skuSearch, skuOnlyTransferable])

  const openItemModal = (initial) => {
    setSkuSearch('')
    setSkuOnlyTransferable(true)
    setItemModal(initial)
  }

  const saveStoreConfig = async () => {
    if (!selectedStore || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      await api('/v2/daily-inventory/config', {
        method: 'PUT',
        body: JSON.stringify({ action: 'update_store_config', storeKey: selectedStore, earliestTime }),
      })
      const payloadItems = (config?.items || []).map((it) => ({
        itemId: it.id,
        enabled: Boolean(storeEnabledMap[it.id]),
      }))
      await api('/v2/daily-inventory/config', {
        method: 'PUT',
        body: JSON.stringify({ action: 'update_store_items', storeKey: selectedStore, items: payloadItems }),
      })
      setNotice('已保存该门店盘点时间与启用品项配置')
      await load()
    } catch (e) {
      setError(e.message || '保存门店配置失败')
    } finally {
      setSaving(false)
    }
  }

  const toggleCategoryForStore = (catId, nextEnabled) => {
    const items = itemsByCat.get(catId) || []
    setStoreEnabledMap((prev) => {
      const next = { ...prev }
      for (const it of items) next[it.id] = nextEnabled
      return next
    })
  }

  const saveCategoryModal = async () => {
    if (!catModal || saving) return
    setSaving(true)
    setError('')
    try {
      await api('/v2/daily-inventory/config', {
        method: 'PUT',
        body: JSON.stringify({ action: 'upsert_category', ...catModal }),
      })
      setCatModal(null)
      setNotice('分类已保存')
      await load()
    } catch (e) {
      setError(e.message || '保存分类失败')
    } finally {
      setSaving(false)
    }
  }

  const saveItemModal = async () => {
    if (!itemModal || saving) return
    setSaving(true)
    setError('')
    try {
      await api('/v2/daily-inventory/config', {
        method: 'PUT',
        body: JSON.stringify({
          action: 'upsert_item',
          id: itemModal.id || undefined,
          categoryId: itemModal.categoryId,
          name: itemModal.name,
          unit: itemModal.unit,
          inputType: itemModal.inputType,
          lowThreshold: itemModal.lowThreshold,
          targetStock: itemModal.inputType === 'level' ? null : itemModal.targetStock,
          inventoryItemId: itemModal.inventoryItemId || null,
          sortOrder: itemModal.sortOrder,
          isActive: itemModal.isActive,
        }),
      })
      setItemModal(null)
      setNotice('品项已保存')
      await load()
    } catch (e) {
      setError(e.message || '保存品项失败')
    } finally {
      setSaving(false)
    }
  }

  if (loading && !config) {
    return <div className="mx-auto max-w-3xl py-12 text-center text-sm text-slate-400">加载配置中…</div>
  }

  const selectedMasterSku = itemModal?.inventoryItemId
    ? (masterItemById.get(itemModal.inventoryItemId) || itemModal.inventoryItem || null)
    : null

  const categories = config?.categories || []
  const allCatsExpanded = categories.length > 0 && categories.every((c) => Boolean(expandedCats[c.id]))

  const toggleCatExpand = (catId) => {
    setExpandedCats((prev) => ({ ...prev, [catId]: !prev[catId] }))
  }

  const toggleAllCats = () => {
    if (allCatsExpanded) {
      setExpandedCats({})
    } else {
      const next = {}
      for (const c of categories) next[c.id] = true
      setExpandedCats(next)
    }
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl space-y-4 pb-28">
      {error && <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-600">{error}</div>}
      {notice && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-700">{notice}</div>}

      {/* 1. 门店盘点时间与启用品项 */}
      <section className="min-w-0 overflow-hidden rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Store className="h-4 w-4 shrink-0 text-budu-500" />
            <h3 className="truncate text-sm font-bold text-slate-800">门店盘点配置（最早时间 + 启用品项 + SKU 绑定）</h3>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={saveStoreConfig}
            className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl bg-budu-500 px-3.5 text-xs font-semibold text-white active:opacity-85 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? '保存中…' : '保存本店配置'}
          </button>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <label className="block min-w-0 max-w-full">
            <span className="mb-1 block text-[11px] font-semibold text-slate-400">选择门店</span>
            <select
              data-testid="config-store-select"
              value={selectedStore}
              onChange={(e) => setSelectedStore(e.target.value)}
              className="block h-11 w-full min-w-0 max-w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm font-semibold text-slate-800 outline-none"
            >
              {(config?.stores || []).map((s) => (
                <option key={s.key} value={s.key}>{s.name}</option>
              ))}
            </select>
          </label>
          <label className="block min-w-0 max-w-full">
            <span className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-400">
              <Clock className="h-3 w-3 shrink-0" />最早盘点时间（软提醒阈值）
            </span>
            <input
              type="time"
              data-testid="config-earliest-time-input"
              value={earliestTime}
              onChange={(e) => setEarliestTime(e.target.value)}
              className="box-border block h-11 w-full min-w-0 max-w-full rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm font-semibold text-slate-800 outline-none"
            />
          </label>
        </div>

        {/* 分类列表工具条（默认全部折叠 + 批量展开/收起） */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-500">
            分类与品项启停（共 {categories.length} 类 · 点击分类展开编辑）
          </span>
          {categories.length > 0 && (
            <button
              type="button"
              data-testid="config-toggle-all-cats"
              onClick={toggleAllCats}
              className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-600 transition active:bg-slate-50"
            >
              {allCatsExpanded ? (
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
        </div>

        {/* 分类启停明细（默认全部折叠） */}
        <div className="mt-2.5 space-y-2.5">
          {categories.map((cat) => {
            const items = itemsByCat.get(cat.id) || []
            const enabledCount = items.filter((it) => storeEnabledMap[it.id]).length
            const boundCount = items.filter((it) => Boolean(it.inventoryItemId)).length
            const isExpanded = Boolean(expandedCats[cat.id])
            return (
              <div
                key={cat.id}
                data-testid={`config-cat-card-${cat.code}`}
                className="min-w-0 overflow-hidden rounded-xl border border-slate-100"
              >
                <div
                  role="button"
                  tabIndex={0}
                  aria-expanded={isExpanded}
                  data-testid={`config-cat-header-${cat.code}`}
                  onClick={() => toggleCatExpand(cat.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      toggleCatExpand(cat.id)
                    }
                  }}
                  className="flex cursor-pointer flex-col gap-2 bg-slate-50 px-3 py-2.5 transition active:bg-slate-100 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <span data-testid={`config-cat-title-${cat.code}`} className="text-xs font-bold text-slate-700">{cat.name}</span>
                      <span className="text-[11px] tabular-nums text-slate-400">已启 {enabledCount}/{items.length}</span>
                      {boundCount > 0 && (
                        <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                          已绑SKU {boundCount}/{items.length}
                        </span>
                      )}
                      {!cat.isActive && <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] text-rose-600">已停用</span>}
                    </div>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200 sm:hidden ${
                        isExpanded ? 'rotate-180' : ''
                      }`}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid={`config-cat-enable-all-${cat.code}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleCategoryForStore(cat.id, true)
                      }}
                      className="min-h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-600 active:bg-slate-100"
                    >
                      全启
                    </button>
                    <button
                      type="button"
                      data-testid={`config-cat-disable-all-${cat.code}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleCategoryForStore(cat.id, false)
                      }}
                      className="min-h-8 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-500 active:bg-slate-100"
                    >
                      全关
                    </button>
                    <button
                      type="button"
                      data-testid={`config-cat-edit-${cat.code}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        setCatModal({ ...cat })
                      }}
                      className="min-h-8 rounded-lg bg-budu-50 px-2.5 text-[11px] font-semibold text-budu-600 active:bg-budu-100"
                    >
                      编辑分类
                    </button>
                    <ChevronDown
                      className={`ml-0.5 hidden h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200 sm:block ${
                        isExpanded ? 'rotate-180' : ''
                      }`}
                    />
                  </div>
                </div>
                {isExpanded && (
                  <div
                    data-testid={`config-cat-items-${cat.code}`}
                    className="grid grid-cols-1 divide-y divide-slate-50 sm:grid-cols-2 sm:divide-y-0"
                  >
                    {items.map((it) => {
                      const checked = Boolean(storeEnabledMap[it.id])
                      return (
                        <div key={it.id} data-testid={`config-item-row-${it.id}`} className="flex items-center justify-between gap-2 px-3 py-2">
                          <button
                            type="button"
                            onClick={() => setStoreEnabledMap((prev) => ({ ...prev, [it.id]: !prev[it.id] }))}
                            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-md border ${checked ? 'border-budu-500 bg-budu-500 text-white' : 'border-slate-300 bg-white'}`}>
                              {checked && <Check className="h-3.5 w-3.5" />}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className={`truncate text-xs font-medium ${checked ? 'text-slate-800' : 'text-slate-400'}`}>
                                {it.name}
                                {it.inputType === 'level' ? ' [三档]' : it.unit ? ` (${it.unit})` : ''}
                              </p>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px]">
                                {it.inventoryItem ? (
                                  <span className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-medium ${it.transferable ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                                    <Link2 className="h-2.5 w-2.5" />
                                    {it.inventoryItem.name}
                                  </span>
                                ) : (
                                  <span className="text-slate-300">未关联 SKU</span>
                                )}
                                {it.targetStock != null && (
                                  <span className="rounded bg-slate-100 px-1 py-0.5 tabular-nums text-slate-500">
                                    安全库存 {it.targetStock}{it.unit}
                                  </span>
                                )}
                              </div>
                            </div>
                          </button>
                          <button
                            type="button"
                            data-testid={`config-edit-item-${it.id}`}
                            onClick={() =>
                              openItemModal({
                                ...it,
                                lowThreshold: it.lowThreshold ?? '',
                                targetStock: it.targetStock ?? '',
                                inventoryItemId: it.inventoryItemId || '',
                              })
                            }
                            className="min-h-10 shrink-0 rounded-lg px-2.5 text-[11px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-budu-600"
                          >
                            编辑
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>

      {/* 2. 主目录新增操作 */}
      <section className="flex flex-wrap items-center gap-2 rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
        <SlidersHorizontal className="h-4 w-4 text-slate-400" />
        <span className="mr-auto text-xs font-semibold text-slate-600">主目录维护（新增后在上方为对应门店勾选启用）</span>
        <button
          type="button"
          onClick={() => setCatModal({ name: '', sortOrder: 100, showSum: false, hintText: '', isActive: true })}
          className="inline-flex min-h-11 items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700"
        >
          <Plus className="h-3.5 w-3.5" />新增分类
        </button>
        <button
          type="button"
          onClick={() =>
            openItemModal({
              categoryId: config?.categories?.[0]?.id || '',
              name: '',
              unit: '',
              inputType: 'integer',
              lowThreshold: 0,
              targetStock: 1,
              inventoryItemId: '',
              sortOrder: 100,
              isActive: true,
            })
          }
          className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-budu-50 px-3 text-xs font-semibold text-budu-700"
        >
          <Plus className="h-3.5 w-3.5" />新增品项
        </button>
      </section>

      {/* 分类编辑弹窗 */}
      {catModal && (
        <OverlayViewport className="fixed inset-0 z-[120] flex items-end justify-center sm:items-center sm:p-4">
          <div className="budu-overlay-backdrop absolute inset-0 bg-slate-900/45" onClick={() => setCatModal(null)} />
          <OverlayPanel role="dialog" aria-modal="true" className="relative max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-white p-5 sm:rounded-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-800">{catModal.id ? '编辑分类' : '新增分类'}</h3>
              <button type="button" onClick={() => setCatModal(null)} className="grid h-10 w-10 place-items-center rounded-xl bg-slate-50 text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3 text-sm">
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-500">分类名称</span>
                <input
                  value={catModal.name}
                  onChange={(e) => setCatModal((s) => ({ ...s, name: e.target.value }))}
                  className="h-11 w-full rounded-xl border border-slate-200 px-3"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-500">计数口径提示（选填）</span>
                <input
                  value={catModal.hintText || ''}
                  onChange={(e) => setCatModal((s) => ({ ...s, hintText: e.target.value }))}
                  className="h-11 w-full rounded-xl border border-slate-200 px-3"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-slate-500">排序值</span>
                  <input
                    type="number"
                    value={catModal.sortOrder}
                    onChange={(e) => setCatModal((s) => ({ ...s, sortOrder: Number(e.target.value) }))}
                    className="h-11 w-full rounded-xl border border-slate-200 px-3"
                  />
                </label>
                <label className="flex items-center gap-2 pt-5 text-xs font-semibold text-slate-600">
                  <input
                    type="checkbox"
                    checked={Boolean(catModal.showSum)}
                    onChange={(e) => setCatModal((s) => ({ ...s, showSum: e.target.checked }))}
                  />
                  展示自动合计
                </label>
              </div>
              <label className="flex items-center gap-2 text-xs font-semibold text-slate-600">
                <input
                  type="checkbox"
                  checked={catModal.isActive !== false}
                  onChange={(e) => setCatModal((s) => ({ ...s, isActive: e.target.checked }))}
                />
                启用该分类
              </label>
              <button
                type="button"
                disabled={saving}
                onClick={saveCategoryModal}
                className="min-h-11 w-full rounded-xl bg-budu-500 font-semibold text-white"
              >
                保存分类
              </button>
            </div>
          </OverlayPanel>
        </OverlayViewport>
      )}

      {/* 品项编辑弹窗（支持安全库存与商品中心 SKU 搜索绑定） */}
      {itemModal && (
        <OverlayViewport className="fixed inset-0 z-[120] flex items-end justify-center sm:items-center sm:p-4">
          <div className="budu-overlay-backdrop absolute inset-0 bg-slate-900/45" onClick={() => setItemModal(null)} />
          <OverlayPanel role="dialog" aria-modal="true" className="relative max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-white p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:rounded-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-800">{itemModal.id ? '编辑品项' : '新增品项'}</h3>
              <button type="button" onClick={() => setItemModal(null)} className="grid h-10 w-10 place-items-center rounded-xl bg-slate-50 text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3 text-sm">
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-500">所属分类</span>
                <select
                  value={itemModal.categoryId}
                  onChange={(e) => setItemModal((s) => ({ ...s, categoryId: e.target.value }))}
                  className="h-11 w-full rounded-xl border border-slate-200 px-3"
                >
                  {(config?.categories || []).map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-500">品项名称</span>
                <input
                  value={itemModal.name}
                  onChange={(e) => setItemModal((s) => ({ ...s, name: e.target.value }))}
                  className="h-11 w-full rounded-xl border border-slate-200 px-3"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-slate-500">录入控件</span>
                  <select
                    value={itemModal.inputType}
                    onChange={(e) =>
                      setItemModal((s) => ({
                        ...s,
                        inputType: e.target.value,
                        targetStock: e.target.value === 'level' ? '' : (s.targetStock === '' ? 1 : s.targetStock),
                      }))
                    }
                    className="h-11 w-full rounded-xl border border-slate-200 px-3"
                  >
                    <option value="integer">整数数量</option>
                    <option value="level">物料三档（充足/偏低/缺货）</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-slate-500">单位（如 箱/盒/包/盆）</span>
                  <input
                    value={itemModal.unit || ''}
                    onChange={(e) => setItemModal((s) => ({ ...s, unit: e.target.value }))}
                    className="h-11 w-full rounded-xl border border-slate-200 px-3"
                  />
                </label>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-slate-500">低库存阈值（选填）</span>
                  <input
                    type="number"
                    min="0"
                    value={itemModal.lowThreshold ?? ''}
                    onChange={(e) => setItemModal((s) => ({ ...s, lowThreshold: e.target.value }))}
                    className="h-11 w-full rounded-xl border border-slate-200 px-3"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-slate-500">排序值</span>
                  <input
                    type="number"
                    value={itemModal.sortOrder}
                    onChange={(e) => setItemModal((s) => ({ ...s, sortOrder: Number(e.target.value) }))}
                    className="h-11 w-full rounded-xl border border-slate-200 px-3"
                  />
                </label>
              </div>

              {itemModal.inputType === 'integer' && (
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-slate-500">建议安全库存（选填，用于计算建议补货量）</span>
                  <input
                    type="number"
                    min="1"
                    max="999999"
                    placeholder="如 3（留空则仅提示急补/建议补）"
                    value={itemModal.targetStock ?? ''}
                    onChange={(e) => setItemModal((s) => ({ ...s, targetStock: e.target.value }))}
                    className="h-11 w-full rounded-xl border border-slate-200 px-3"
                  />
                </label>
              )}

              {/* 商品中心 SKU 搜索绑定区 */}
              <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1 text-xs font-bold text-slate-700">
                    <Link2 className="h-3.5 w-3.5 text-budu-500" />
                    关联商品中心 SKU
                  </span>
                  {selectedMasterSku && (
                    <button
                      type="button"
                      onClick={() => setItemModal((s) => ({ ...s, inventoryItemId: '', inventoryItem: null }))}
                      className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-white px-2 text-[11px] font-semibold text-rose-500 ring-1 ring-slate-200"
                    >
                      <Unlink className="h-3 w-3" />解除关联
                    </button>
                  )}
                </div>
                {selectedMasterSku ? (
                  <div className="mt-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3 py-2 text-xs">
                    <p className="font-bold text-emerald-800">{selectedMasterSku.name}</p>
                    <p className="mt-0.5 text-[11px] text-emerald-700">
                      {selectedMasterSku.category === 'material' ? '物料' : '产品'}
                      {selectedMasterSku.productCategoryName && selectedMasterSku.productCategoryName !== (selectedMasterSku.category === 'material' ? '物料' : '') ? ` · ${selectedMasterSku.productCategoryName}` : ''}
                      {selectedMasterSku.sku ? ` · ${selectedMasterSku.sku}` : ''}
                      {selectedMasterSku.transferEnabled ? ' · 已开调拨' : ' · 未开调拨'}
                    </p>
                  </div>
                ) : (
                  <p className="mt-1.5 text-[11px] text-slate-400">未关联（合作品或无需走门店调拨可保持留空）</p>
                )}

                <div className="mt-2.5 flex items-center gap-2">
                  <label className="relative block min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-3 h-3.5 w-3.5 text-slate-400" />
                    <input
                      value={skuSearch}
                      onChange={(e) => setSkuSearch(e.target.value)}
                      placeholder="搜索商品名称 / 分类 / SKU"
                      className="h-10 w-full rounded-xl border border-slate-200 bg-white pl-8 pr-3 text-xs outline-none focus:border-budu-400"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => setSkuOnlyTransferable((v) => !v)}
                    className={`min-h-10 shrink-0 rounded-xl px-2.5 text-[11px] font-semibold ${
                      skuOnlyTransferable ? 'bg-budu-500 text-white' : 'border border-slate-200 bg-white text-slate-600'
                    }`}
                  >
                    仅可调拨
                  </button>
                </div>

                <div className="mt-2 max-h-44 divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200 bg-white">
                  {filteredMasterItems.length === 0 ? (
                    <p className="px-3 py-4 text-center text-xs text-slate-400">未找到匹配的商品中心 SKU</p>
                  ) : (
                    filteredMasterItems.slice(0, 80).map((m) => {
                      const active = itemModal.inventoryItemId === m.id
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setItemModal((s) => ({ ...s, inventoryItemId: m.id, inventoryItem: m }))}
                          className={`flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition ${
                            active ? 'bg-budu-50 text-budu-800' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-semibold">{m.name}</p>
                            <p className="truncate text-[10px] text-slate-400">
                              {m.category === 'material' ? '物料' : '产品'}
                              {m.productCategoryName && m.productCategoryName !== (m.category === 'material' ? '物料' : '') ? ` · ${m.productCategoryName}` : ''}
                              {m.transferEnabled ? ' · 可调拨' : ' · 未开调拨'}
                            </p>
                          </div>
                          {active && <Check className="h-4 w-4 shrink-0 text-budu-600" />}
                        </button>
                      )
                    })
                  )}
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs font-semibold text-slate-600">
                <input
                  type="checkbox"
                  checked={itemModal.isActive !== false}
                  onChange={(e) => setItemModal((s) => ({ ...s, isActive: e.target.checked }))}
                />
                启用该品项
              </label>
              <button
                type="button"
                disabled={saving}
                onClick={saveItemModal}
                className="min-h-11 w-full rounded-xl bg-budu-500 font-semibold text-white"
              >
                保存品项
              </button>
            </div>
          </OverlayPanel>
        </OverlayViewport>
      )}
    </div>
  )
}
