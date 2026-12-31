import { useEffect, useRef, useState } from 'react';
import { api } from '../utils/api';
import { getStores, getUserData, onUserDataUpdated } from '../utils/userData';
import { isStoreDirectoryRows } from '../utils/storeDirectory';
import { closedStoreMessage } from '../utils/selectors';
import { canManageProcurement, isProcurementDeveloper } from '../../shared/accountPermissions';
import { exportPurchaseImage } from '../utils/purchaseReceiptExport';
import { takeNotificationRecordFocus } from '../utils/notificationNavigation';
import PurchaseReturnsPanel from './PurchaseReturnsPanel';
import ProcurementHistoryPanel from './ProcurementHistoryPanel';
import {
  ORDER_STATUS_META,
  formatShortOrderId,
  getOrderDateInfo,
  summarizeOrderItems,
  summarizeOrderReceipts,
  buildProcurementOrderView
} from '../utils/purchaseReceiptList';
const labels = {
  DRAFT: '准备中',
  ORDERED: '待收货',
  RECEIVING: '收货处理中',
  CLOSED: '已结束',
  CANCELLED: '已取消',
  PENDING: '待核准',
  APPROVED: '已核准',
  RETURNED: '已退回'
};
const statusBadge = status => {
  const meta = ORDER_STATUS_META[status] || {
    label: labels[status] || status,
    badgeClass: 'border-slate-200 bg-slate-100 text-slate-600'
  };
  return meta;
};
const receiptBadgeClass = status => ({
  PENDING: 'border-sky-200 bg-sky-50 text-sky-700',
  APPROVED: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  RETURNED: 'border-rose-200 bg-rose-50 text-rose-700'
}[status] || 'border-slate-200 bg-slate-100 text-slate-600');
const requestKey = () => crypto.randomUUID();
const btn = 'min-h-11 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 disabled:opacity-50';
const primary = btn + ' !bg-budu-500 !text-white !border-budu-500';
const input = 'w-full min-h-11 min-w-0 rounded-xl border border-slate-200 bg-white p-3 text-sm';
function Sheet({
  title,
  onClose,
  children,
  error
}) {
  // OverlayStackManager owns the lock and restores the unlocked page state.
  return <div data-budu-overlay-root className="fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 sm:items-center" role="dialog" aria-modal="true" aria-label={title}><div className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-t-3xl bg-white p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:rounded-3xl"><div className="mb-4 flex justify-between gap-4"><h3 className="text-lg font-bold">{title}</h3><button className={btn} onClick={onClose}>关闭</button></div>{error && <p role="alert" className="mb-3 rounded-xl bg-rose-50 p-3 text-rose-700">{error}</p>}{children}</div></div>;
}
export default function PurchaseReceiptPage({
  currentUser,
  onBack = () => {}
}) {
  const manage = canManageProcurement(currentUser),
    dev = isProcurementDeveloper(currentUser);
  const [orders, setOrders] = useState([]),
    [stores, setStores] = useState([]),
    [suppliers, setSuppliers] = useState([]),
    [products, setProducts] = useState([]),
    [tab, setTab] = useState('orders'),
    [storeFilter, setStoreFilter] = useState(''),
    [viewFilter, setViewFilter] = useState('active');
  const [detail, setDetail] = useState(null),
    [returnOrigin, setReturnOrigin] = useState(''),
    [history, setHistory] = useState([]),
    [draft, setDraft] = useState(null),
    [supplier, setSupplier] = useState(null),
    [supplierProductSearch, setSupplierProductSearch] = useState(''),
    [receipt, setReceipt] = useState(null),
    [receiptConfirm, setReceiptConfirm] = useState(null),
    [action, setAction] = useState(null),
    [reason, setReason] = useState(''),
    [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [preview, setPreview] = useState('');
  const saveKey = useRef(''),
    receiptKey = useRef(''),
    supplierKey = useRef('');
  const storeReadSequence = useRef(0);
  const newStores = stores.filter(store => store.active === true);
  const storeOperating = key => newStores.some(store => store.key === key);
  const readStores = async () => {
    const sequence = ++storeReadSequence.current;
    try {
      const result = await api('/v2/procurement/stores');
      if (sequence !== storeReadSequence.current) return;
      if (!isStoreDirectoryRows(result?.rows)) throw new Error('门店状态读取失败，请刷新后重试');
      setStores(result.rows);
    } catch (nextError) {
      if (sequence === storeReadSequence.current) setStores(current => current.map(store => ({ ...store, active: undefined })));
      throw nextError;
    }
  };
  const load = async () => {
    const [o] = await Promise.all([api('/v2/procurement/orders'), readStores()]);
    setOrders(o.rows);
    if (manage) {
      const [sp, p] = await Promise.all([api('/v2/procurement/suppliers'), api('/v2/procurement/items')]);
      setSuppliers(sp.rows);
      setProducts(p.rows);
    }
  };
  useEffect(() => {
    let snapshot = JSON.stringify([getStores(), getUserData().storesAuthority]);
    const unsubscribe = onUserDataUpdated(() => {
      const next = JSON.stringify([getStores(), getUserData().storesAuthority]);
      if (next === snapshot) return;
      snapshot = next;
      readStores().catch(nextError => setError(nextError.message));
    });
    return () => { unsubscribe(); storeReadSequence.current += 1; };
  }, [currentUser.id]);
  const openDetail = async id => {
    setReceiptConfirm(null);
    const d = await api('/v2/procurement/orders/' + id);
    setDetail(d.order);
    setHistory(d.history);
  };
  const run = async fn => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const focus = async id => {
    const d = await api('/v2/procurement/receipts/' + id);
    await openDetail(d.order.id);
  };
  useEffect(() => {
    run(async () => {
      await load();
      const id = takeNotificationRecordFocus('inventory-purchase');
      if (id) await focus(id);
    });
    const handler = e => {
      if (e.detail?.target === 'inventory-purchase') run(() => focus(e.detail.refId));
    };
    window.addEventListener('budu:notification-record-focus', handler);
    return () => window.removeEventListener('budu:notification-record-focus', handler);
  }, [currentUser.id]);
  const editDraft = o => {
    saveKey.current = requestKey();
    setDraft({
      ...o,
      content: structuredClone(o?.draftContent || {
        supplierId: '',
        storeKey: '',
        items: []
      })
    });
    setError('');
  };
  const refresh = async id => {
    await load();
    if (id) await openDetail(id);
  };
  const saveDraft = () => run(async () => {
    if (!storeOperating(draft.content.storeKey)) throw new Error(closedStoreMessage(draft.content.storeKey));
    if (staleDraftItems.some(x => String(x.quantity ?? '').trim() !== '')) throw new Error('请先移除已不再可采购的商品');
    const content = {
      ...draft.content,
      items: draft.content.items.filter(x => String(x.quantity ?? '').trim() !== '')
    };
    if (!content.items.length) throw new Error('请至少填写一个采购商品数量');
    const path = '/v2/procurement/orders' + (draft.id ? '/' + draft.id : '');
    const d = await api(path, {
      method: draft.id ? 'PUT' : 'POST',
      body: JSON.stringify({
        requestKey: saveKey.current,
        version: draft.version,
        content
      })
    });
    setDraft(null);
    await refresh(d.order.id);
    setNotice('采购清单已保存；实际微信下单后再标记');
  });
  const productById = new Map(products.map(p => [p.id, p]));
  const activeSupplierProducts = draft ? products.filter(p => p.purchaseEnabled && p.procurementSupplierId === draft.content.supplierId) : [];
  const activeSupplierProductIds = new Set(activeSupplierProducts.map(p => p.id));
  const staleDraftItems = draft ? draft.content.items.filter(x => !activeSupplierProductIds.has(x.itemId)) : [];
  const staleDraftItemIds = new Set(staleDraftItems.map(x => x.itemId));
  const disabledSupplierProducts = draft && draft.content.supplierId ? products.filter(p => !p.purchaseEnabled && p.procurementSupplierId === draft.content.supplierId && !staleDraftItemIds.has(p.id)) : [];
  const draftProducts = [...new Map([...activeSupplierProducts, ...staleDraftItems.map(x => {
    const current = productById.get(x.itemId);
    return {
      id: x.itemId,
      name: current?.name || x.productNameSnapshot || '历史商品',
      sku: current?.sku || '',
      stale: true
    };
  })].map(p => [p.id, p])).values()];
  const changeDraftProduct = (itemId, field, value) => setDraft(d => {
    const existing = d.content.items.find(x => x.itemId === itemId);
    return {
      ...d,
      content: {
        ...d.content,
        items: existing ? d.content.items.map(x => x.itemId === itemId ? {
          ...x,
          [field]: value
        } : x) : [...d.content.items, {
          itemId,
          quantity: '',
          unit: '',
          [field]: value
        }]
      }
    };
  });
  const orderAction = (name, why = '') => run(async () => {
    const d = await api('/v2/procurement/orders/' + detail.id + '/' + name, {
      method: 'POST',
      body: JSON.stringify({
        requestKey: requestKey(),
        version: detail.version,
        ...(why ? {
          reason: why
        } : {})
      })
    });
    setAction(null);
    setReason('');
    await refresh(d.order.id);
  });
  const receiptAction = (r, name, why = '') => run(async () => {
    await api('/v2/procurement/receipts/' + r.id + '/' + name, {
      method: 'POST',
      body: JSON.stringify({
        requestKey: requestKey(),
        version: r.version,
        ...(why ? {
          reason: why
        } : {})
      })
    });
    setAction(null);
    setReason('');
    await refresh(detail.id);
  });
  const startReceipt = r => {
    if (!storeOperating(detail.storeKey)) return setError(closedStoreMessage(detail.storeKey));
    receiptKey.current = requestKey();
    setReceipt(r ? {
      ...r,
      receivedDate: r.receivedDate.slice(0, 10),
      items: r.lines.map(x => ({
        orderLineId: x.orderLineId,
        quantity: x.receivedQty
      }))
    } : {
      receivedDate: new Date().toLocaleDateString('en-CA'),
      items: []
    });
  };
  const requestStartReceipt = (r = null) => {
    if (!storeOperating(detail.storeKey)) return setError(closedStoreMessage(detail.storeKey));
    const peerInfo = sameFactoryOpenMap.get(detail.id);
    if (peerInfo && peerInfo.otherCount >= 1) {
      setReceiptConfirm({ receiptToEdit: r });
      return;
    }
    startReceipt(r);
  };
  const received = (lineId, value) => setReceipt(r => ({
    ...r,
    items: value ? r.items.some(x => x.orderLineId === lineId) ? r.items.map(x => x.orderLineId === lineId ? {
      ...x,
      quantity: value
    } : x) : [...r.items, {
      orderLineId: lineId,
      quantity: value
    }] : r.items.filter(x => x.orderLineId !== lineId)
  }));
  const submitReceipt = () => run(async () => {
    if (!storeOperating(detail.storeKey)) throw new Error(closedStoreMessage(detail.storeKey));
    const d = await api(receipt.id ? '/v2/procurement/receipts/' + receipt.id + '/resubmit' : '/v2/procurement/orders/' + detail.id + '/receipts', {
      method: 'POST',
      body: JSON.stringify({
        requestKey: receiptKey.current,
        version: receipt.version,
        receivedDate: receipt.receivedDate,
        items: receipt.items
      })
    });
    setReceipt(null);
    await refresh(detail.id);
    const failed = d.notificationStatus?.some(x => x.status !== 'SENT');
    setNotice(failed ? '收货已提交，站内记录已保留；外部通知状态请查看本次记录' : '收货已提交，等待开发者核准');
  });
  const editSupplier = s => {
    supplierKey.current = requestKey();
    setSupplierProductSearch('');
    setError('');
    setSupplier(s ? {
      ...s,
      productIds: [...new Set((s.products || []).map(x => x.id))]
    } : {
      name: '',
      productIds: []
    });
  };
  const saveSupplier = () => run(async () => {
    const uniqueProductIds = [...new Set(supplier.productIds || [])];
    const disabledSelected = uniqueProductIds
      .map(pid => productById.get(pid) || (supplier.products || []).find(x => x.id === pid))
      .filter(item => item && !item.purchaseEnabled);
    if (disabledSelected.length) {
      throw new Error('存在未开启“可用于采购”的已勾选商品，请先取消勾选或在商品中心开启后再保存');
    }
    await api('/v2/procurement/suppliers' + (supplier.id ? '/' + supplier.id : ''), {
      method: supplier.id ? 'PUT' : 'POST',
      body: JSON.stringify({
        name: supplier.name,
        version: supplier.version,
        productIds: uniqueProductIds,
        requestKey: supplierKey.current
      })
    });
    setSupplier(null);
    await load();
    setNotice('采购供应商与商品绑定已保存');
  });
  const exportImage = () => run(async () => {
    const data = await api('/v2/procurement/orders/' + detail.id + '/export-data');
    const image = await exportPurchaseImage(data, 'budu采购清单_' + detail.id + '_v' + data.revision + '.png');
    setPreview(image.dataUrl);
    setNotice('图片仍是本版本原要货清单；请自行微信分享');
  });
  const orderView = buildProcurementOrderView(orders, {
    storeFilter,
    viewFilter,
    includeDrafts: manage
  });
  const { sections: orderSections, counts: orderCounts, sameFactoryOpenMap } = orderView;
  const viewTabs = [
    { key: 'active', label: '进行中', count: orderCounts.active, muted: false },
    ...(manage ? [{ key: 'draft', label: '准备中', count: orderCounts.draft, muted: false }] : []),
    { key: 'closed', label: '已结束', count: orderCounts.closed, muted: false },
    { key: 'all', label: '全部', count: orderCounts.all, muted: true }
  ];
  const renderOrderCard = (o, sectionKey) => {
    const meta = statusBadge(o.status);
    const dateInfo = getOrderDateInfo(o);
    const shortId = formatShortOrderId(o.id);
    const itemSummary = summarizeOrderItems(o);
    const receiptSummary = summarizeOrderReceipts(o);
    const peerInfo = sameFactoryOpenMap.get(o.id);
    const isMutedCard = sectionKey === 'closed' || meta.muted;
    const receiptTone = receiptSummary.returned > 0
      ? 'text-rose-600'
      : receiptSummary.pending > 0
        ? 'text-sky-700'
        : 'text-slate-600';
    return (
      <button
        key={o.id}
        type="button"
        data-order-id={o.id}
        data-testid="procurement-order-card"
        onClick={() => run(() => openDetail(o.id))}
        className={'block w-full min-w-0 rounded-2xl border p-4 text-left transition-colors ' + (isMutedCard ? 'border-slate-200/80 bg-slate-50/80 text-slate-600 hover:border-slate-300' : 'border-slate-200 bg-white text-slate-800 shadow-sm hover:border-budu-300')}
      >
        <div className="flex items-start justify-between gap-2">
          <p className={'min-w-0 break-words font-bold ' + (isMutedCard ? 'text-slate-700' : 'text-slate-900')}>{o.supplierNameSnapshot || '未选供应商'}</p>
          <span className={'shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ' + meta.badgeClass}>{meta.label}</span>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
          <span className="font-medium text-slate-700">{o.storeNameSnapshot || '未选门店'}</span>
          <span aria-hidden="true">·</span>
          <span>{dateInfo.label} {dateInfo.dateText}</span>
          {shortId && <><span aria-hidden="true">·</span><span className="font-mono text-slate-600">单号 {shortId}</span></>}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
          <span>共 {itemSummary.skuCount} 项</span>
          {itemSummary.quantitySummary && <><span aria-hidden="true">·</span><span>{itemSummary.quantitySummary}</span></>}
          {receiptSummary.summary && <><span aria-hidden="true">·</span><span className={'font-medium ' + receiptTone}>{receiptSummary.summary}</span></>}
        </div>
        {itemSummary.itemPreview && <p className="mt-1 break-words text-xs text-slate-400">{itemSummary.itemPreview}</p>}
        {peerInfo && peerInfo.otherCount >= 1 && (
          <p className="mt-2.5 break-words rounded-xl border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-800">
            同工厂另有 {peerInfo.otherCount} 张未结束单，请核对日期/单号
          </p>
        )}
      </button>
    );
  };
  const detailMeta = detail ? statusBadge(detail.status) : null;
  const detailDateInfo = detail ? getOrderDateInfo(detail) : null;
  const detailShortId = detail ? formatShortOrderId(detail.id) : '';
  const detailItemSummary = detail ? summarizeOrderItems(detail) : null;
  const detailPeerInfo = detail ? sameFactoryOpenMap.get(detail.id) : null;
  const lineName = id => detail?.lines.find(x => x.id === id)?.productNameSnapshot || '商品';
  const supplierProductMap = new Map();
  if (supplier) {
    for (const p of products) {
      if (p.purchaseEnabled || supplier.productIds.includes(p.id) || (supplier.id && p.procurementSupplierId === supplier.id)) {
        supplierProductMap.set(p.id, p);
      }
    }
    for (const p of supplier.products || []) {
      if (!supplierProductMap.has(p.id)) {
        supplierProductMap.set(p.id, {
          ...p,
          procurementSupplierId: supplier.id || null
        });
      }
    }
  }
  const supplierSearchQuery = supplierProductSearch.trim().toLowerCase();
  const supplierAllEditableProducts = [...supplierProductMap.values()].sort((a, b) => {
    const aDisabledChecked = !a.purchaseEnabled && supplier?.productIds.includes(a.id) ? 0 : 1;
    const bDisabledChecked = !b.purchaseEnabled && supplier?.productIds.includes(b.id) ? 0 : 1;
    if (aDisabledChecked !== bDisabledChecked) return aDisabledChecked - bDisabledChecked;
    return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
  });
  const supplierDisabledChecked = supplier ? supplierAllEditableProducts.filter(p => !p.purchaseEnabled && supplier.productIds.includes(p.id)) : [];
  const supplierVisibleProducts = supplierSearchQuery
    ? supplierAllEditableProducts.filter(p => [p.name, p.sku].some(v => String(v || '').toLowerCase().includes(supplierSearchQuery)))
    : supplierAllEditableProducts;
  return <main className="mx-auto max-w-5xl space-y-4 p-3 text-slate-800 sm:p-5">
 <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-xl font-black">采购入库</h2><button className={btn} onClick={onBack}>返回</button></div>
 {error && <p role="alert" className="break-words rounded-xl bg-rose-50 p-3 text-rose-700">{error}</p>}{notice && <p role="status" className="rounded-xl bg-budu-50 p-3 text-sm">{notice}</p>}
 <div className="flex flex-wrap gap-2"><button className={btn} onClick={() => {
        setTab('orders');
        setDetail(null);
      }}>采购单</button>{manage && <button className={btn} onClick={() => {
        setTab('suppliers');
        setDetail(null);
      }}>采购供应商</button>}<button className={btn} onClick={() => { setReturnOrigin(''); setTab('returns'); setDetail(null); }}>退货记录</button><button className={btn} onClick={() => { setTab('history'); setDetail(null); }}>历史查询／Excel</button></div>
 {tab === 'returns' && <PurchaseReturnsPanel key={currentUser.id + ':' + returnOrigin} currentUser={currentUser} stores={stores} originalOrderId={returnOrigin} />}
 {tab === 'history' && <ProcurementHistoryPanel currentUser={currentUser} stores={stores} />}
 {tab === 'suppliers' && <section className="space-y-3"><button className={primary} onClick={() => editSupplier()}>新建采购供应商</button>{suppliers.map(s => {
        const boundProducts = (s.products || []).map(x => productById.get(x.id) || x);
        const enabledProducts = boundProducts.filter(x => x.purchaseEnabled);
        const disabledProducts = boundProducts.filter(x => !x.purchaseEnabled);
        return <article key={s.id} className="rounded-2xl border bg-white p-4"><p className="break-words font-bold">{s.name}</p><p className="mt-2 text-sm">{enabledProducts.map(x => x.name).join('、') || (disabledProducts.length ? '暂无已开启“可用于采购”的商品' : '尚未绑定商品')}</p>{disabledProducts.length > 0 && <p className="mt-2 break-words rounded-xl bg-amber-50 p-2.5 text-xs text-amber-800">另有 {disabledProducts.length} 项已绑定商品未开启“可用于采购”（采购备单中不会显示）：{disabledProducts.map(x => x.sku ? `${x.name}（${x.sku}）` : x.name).join('、')}</p>}<button className={btn + ' mt-3'} onClick={() => editSupplier(s)}>维护供应商</button></article>;
      })}</section>}
 {tab === 'orders' && !detail && <div className="space-y-4">
   <div className="flex flex-wrap items-center gap-2">
     {manage && <button className={primary} onClick={() => editDraft()}>新建备单</button>}
     <select aria-label="筛选门店" className={input + ' !w-auto min-w-[7.5rem]'} value={storeFilter} onChange={e => setStoreFilter(e.target.value)}><option value="">授权门店</option>{stores.map(s => <option key={s.key} value={s.key}>{s.name}</option>)}</select>
   </div>
   <div role="tablist" aria-label="货单状态分组" className="flex flex-wrap items-center gap-2">
     {viewTabs.map(t => {
       const selected = viewFilter === t.key;
       const cls = selected
         ? (t.muted
           ? 'min-h-10 rounded-xl border border-slate-400 bg-slate-700 px-3 py-1.5 text-sm font-semibold text-white'
           : 'min-h-10 rounded-xl border border-budu-500 bg-budu-500 px-3 py-1.5 text-sm font-semibold text-white')
         : (t.muted
           ? 'min-h-10 rounded-xl border border-slate-200/80 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-100'
           : 'min-h-10 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-sm font-semibold text-slate-700 hover:border-budu-300');
       return (
         <button
           key={t.key}
           type="button"
           role="tab"
           aria-selected={selected}
           className={cls}
           onClick={() => setViewFilter(t.key)}
         >
           {t.label}
           <span className={'ml-1.5 rounded-full px-1.5 py-0.5 text-xs ' + (selected ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500')}>{t.count}</span>
         </button>
       );
     })}
   </div>
   {orderSections.every(section => !section.orders.length) ? (
     <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-6 text-center text-sm text-slate-500">
       <p>{viewFilter === 'active' ? '当前没有进行中的货单' : viewFilter === 'draft' ? '当前没有准备中的备单' : viewFilter === 'closed' ? '当前没有已结束的货单' : '暂无符合条件的货单'}</p>
       {viewFilter !== 'all' && (orderCounts.closed > 0 || orderCounts.all > 0) && (
         <div className="mt-3 flex flex-wrap justify-center gap-2">
           {viewFilter === 'active' && orderCounts.closed > 0 && <button type="button" className={btn + ' !min-h-9 !px-3 !py-1.5 !text-xs'} onClick={() => setViewFilter('closed')}>查看已结束（{orderCounts.closed}）</button>}
           <button type="button" className={btn + ' !min-h-9 !px-3 !py-1.5 !text-xs'} onClick={() => setViewFilter('all')}>查看全部（{orderCounts.all}）</button>
         </div>
       )}
     </div>
   ) : (
     <div className="space-y-5">
       {orderSections.map((section, idx) => {
         if (!section.orders.length) return null;
         const isAllFinished = viewFilter === 'all' && section.key === 'closed' && idx > 0;
         return (
           <section key={section.key} className={isAllFinished ? 'space-y-3 border-t border-dashed border-slate-200 pt-4' : 'space-y-3'}>
             {(viewFilter === 'all' || section.key === 'active') && (
               <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
                 <h3 className={'text-xs font-bold tracking-wide ' + (section.key === 'closed' ? 'text-slate-400' : 'text-slate-600')}>{section.title}（{section.orders.length}）</h3>
                 <span className="text-xs text-slate-400">{section.subtitle}</span>
               </div>
             )}
             <div className="space-y-2.5">{section.orders.map(o => renderOrderCard(o, section.key))}</div>
           </section>
         );
       })}
     </div>
   )}
 </div>}
 {detail && tab === 'orders' && <section className="space-y-4">
 <button className={btn} onClick={() => setDetail(null)}>返回采购单列表</button><article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"><div className="flex items-start justify-between gap-2"><p className="min-w-0 break-words text-lg font-bold text-slate-900">{detail.supplierNameSnapshot || '未选供应商'}</p><span data-testid="order-state" className={'shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ' + detailMeta.badgeClass}>{labels[detail.status]}</span></div><div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500"><span className="font-medium text-slate-700">{detail.storeNameSnapshot || '未选门店'}</span><span aria-hidden="true">·</span><span>{detailDateInfo.label} {detailDateInfo.dateText}</span>{detailShortId && <><span aria-hidden="true">·</span><span className="font-mono text-slate-600">单号 {detailShortId}</span></>}<span aria-hidden="true">·</span><span>共 {detailItemSummary.skuCount} 项{detailItemSummary.quantitySummary ? ` · ${detailItemSummary.quantitySummary}` : ''}</span></div>{detailPeerInfo && detailPeerInfo.otherCount >= 1 && <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"><p className="font-semibold">同工厂另有 {detailPeerInfo.otherCount} 张未结束单，登记前请核对日期/单号：</p><p className="mt-1 break-words text-amber-800">{detailPeerInfo.siblings.map(s => {
   const info = getOrderDateInfo(s);
   return `${info.dateText} ${formatShortOrderId(s.id)}（${labels[s.status]}）`;
 }).join('、')}</p></div>}<h3 className="mt-4 font-bold">原要货清单</h3>{(detail.status === 'DRAFT' ? detail.draftContent.items || [] : detail.lines).map((l, i) => <div key={l.id || l.itemId || i} className="mt-3 rounded-xl bg-slate-50 p-3"><p className="break-words font-semibold">{detail.status === 'DRAFT' ? productById.get(l.itemId)?.name || l.productNameSnapshot : l.productNameSnapshot}</p><p className="mt-1">要货 {l.orderedQty || l.quantity || '未填'} {l.unitSnapshot || l.unit}</p>{l.id && <p className="mt-1 text-sm" data-testid="approved-total">累计已核准 {detail.approved.find(x => x.orderLineId === l.id)?.quantity || '0'} {l.unitSnapshot} · 待核准 {detail.pending.find(x => x.orderLineId === l.id)?.quantity || '0'} {l.unitSnapshot}</p>}</div>)}<div className="mt-4 flex flex-wrap gap-2">{['ORDERED', 'RECEIVING', 'CLOSED'].includes(detail.status) && <button className={btn} disabled={busy} onClick={() => { setReturnOrigin(detail.id); setDetail(null); setTab('returns'); }}>登记退货</button>}{manage && <button className={btn} disabled={busy} onClick={exportImage}>导出采购图片</button>}{manage && !detail.receipts.length && ['DRAFT', 'ORDERED'].includes(detail.status) && <><button className={btn} onClick={() => editDraft(detail)}>修改要货清单</button><button className={btn} disabled={busy} onClick={() => orderAction('cancel')}>取消采购单</button></>}{manage && detail.status === 'DRAFT' && <button className={primary} disabled={busy} onClick={() => orderAction('mark-ordered')}>标记已下单</button>}{['ORDERED', 'RECEIVING'].includes(detail.status) && <button className={primary} disabled={busy || !storeOperating(detail.storeKey)} onClick={() => requestStartReceipt()}>登记收货</button>}{dev && ['ORDERED', 'RECEIVING'].includes(detail.status) && <button className={btn} disabled={busy} onClick={() => orderAction('close')}>手动结束收货</button>}{dev && detail.status === 'CLOSED' && <button className={primary} onClick={() => {
            setReason('');
            setAction({
              name: 'reopen',
              title: '说明原因重开收货'
            });
          }}>重开收货</button>}</div></article>
 {detail.receipts.map(r => <article key={r.id} data-testid="receipt-card" className="rounded-2xl border border-slate-200 bg-white p-4"><div className="flex items-start justify-between gap-2"><h3 className="font-bold">第{r.sequence}次收货</h3><span className={'shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ' + receiptBadgeClass(r.status)}>{labels[r.status]}</span></div><p className="mt-2 text-sm text-slate-600">实际收货 {r.receivedDate.slice(0, 10)} · 提交人 {r.submittedByName}</p>{r.lines.map(l => <p key={l.id} className="mt-2 break-words">{lineName(l.orderLineId)}　本次 {l.receivedQty} {detail.lines.find(x => x.id === l.orderLineId)?.unitSnapshot}</p>)}{r.events.map(e => <p key={e.id} className="mt-2 text-xs text-slate-500">通知：{{
            SENT: '已投递',
            FAILED: '投递失败，收货已提交',
            UNKNOWN: '投递结果不确定，收货已提交',
            PENDING: '等待投递',
            SENDING: '投递处理中'
          }[e.status] || e.status}{dev && e.status === 'FAILED' && <button className={btn + ' ml-2'} disabled={busy} onClick={() => run(async () => {
            await api('/v2/procurement/receipts/' + r.id + '/notification-retry', {
              method: 'POST',
              body: JSON.stringify({
                eventId: e.id
              })
            });
            await refresh(detail.id);
          })}>重试通知</button>}</p>)}<div className="mt-3 flex flex-wrap gap-2">{['ORDERED', 'RECEIVING'].includes(detail.status) && <>{r.status === 'RETURNED' && <button className={primary} onClick={() => requestStartReceipt(r)}>修改本次并重新提交</button>}{dev && r.status === 'PENDING' && <><button className={primary} disabled={busy} onClick={() => receiptAction(r, 'approve')}>核准本次</button><button className={btn} onClick={() => {
                setReason('');
                setAction({
                  r,
                  name: 'return',
                  title: '填写原因退回本次'
                });
              }}>退回本次</button></>}{dev && r.status === 'APPROVED' && <button className={btn} onClick={() => {
              setReason('');
              setAction({
                r,
                name: 'withdraw',
                title: '填写原因撤回核准'
              });
            }}>撤回本次核准</button>}</>}</div></article>)}
 <details className="rounded-2xl border bg-white p-4"><summary className="cursor-pointer font-bold">操作与修改历史</summary>{history.map(a => <article key={a.id} className="mt-3 border-t pt-3 text-sm"><p>{{
              CREATE: '建立备单',
              EDIT: '修改要货清单',
              MARK_ORDERED: '标记已下单',
              SUBMIT: '提交收货',
              RESUBMIT: '修改后重新提交',
              APPROVE: '核准本次',
              RETURN: '退回本次',
              WITHDRAW: '撤回核准',
              CLOSE: '手动结束',
              REOPEN: '重开收货',
              CANCEL: '取消采购单'
            }[a.action] || '资料维护'} · {a.actorName} · {new Date(a.createdAt).toLocaleString()}</p>{a.reason && <p className="mt-1 break-words">原因：{a.reason}</p>}{a.before?.lines && <p className="mt-1 break-words">修改前：{a.before.lines.map(l => l.receivedQty || l.orderedQty).join('、')}</p>}{a.after?.lines && <p className="mt-1 break-words">修改后：{a.after.lines.map(l => l.receivedQty || l.orderedQty).join('、')}</p>}</article>)}</details>
 </section>}
 {draft && <Sheet error={error} title="采购备单" onClose={() => setDraft(null)}><div className="space-y-4"><label className="block">采购供应商<select className={input} aria-label="采购供应商" value={draft.content.supplierId || ''} onChange={e => setDraft(d => ({
            ...d,
            content: {
              ...d.content,
              supplierId: e.target.value,
              items: []
            }
          }))}><option value="">请选择</option>{suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label><label className="block">收货门店<select className={input} aria-label="收货门店" value={draft.content.storeKey || ''} onChange={e => setDraft(d => ({
            ...d,
            content: {
              ...d.content,
              storeKey: e.target.value
            }
          }))}><option value="">请选择</option>{draft.content.storeKey && !storeOperating(draft.content.storeKey) && <option value={draft.content.storeKey} disabled>{stores.find(s => s.key === draft.content.storeKey)?.name || draft.content.storeKey}（不可新建业务）</option>}{newStores.map(s => <option key={s.key} value={s.key}>{s.name}</option>)}</select></label>{!draft.content.supplierId && <p className="text-sm text-slate-500">请选择采购供应商</p>}{draft.content.supplierId && !draftProducts.length && <p className="text-sm text-slate-500">该供应商暂无可采购商品</p>}{draftProducts.map((p, i) => {
          const l = draft.content.items.find(x => x.itemId === p.id);
          return <div key={p.id} className={'min-w-0 rounded-xl p-3 ' + (p.stale ? 'border border-rose-200 bg-rose-50' : 'bg-slate-50')}><p className="break-words font-semibold">{p.name}</p>{p.sku && <p className="mt-0.5 break-all text-xs text-slate-400">SKU {p.sku}</p>}{p.stale && <p className="mt-1 text-sm font-semibold text-rose-700">已不再可采购</p>}<div className="mt-2 grid grid-cols-2 gap-2"><input aria-label={'要货数量' + (i + 1)} className={input} inputMode="decimal" value={l?.quantity ?? ''} onChange={e => changeDraftProduct(p.id, 'quantity', e.target.value)} placeholder="数量" /><input aria-label={'要货单位' + (i + 1)} className={input} value={l?.unit ?? ''} onChange={e => changeDraftProduct(p.id, 'unit', e.target.value)} placeholder="单位" /></div>{p.stale && <button className={btn + ' mt-2 !text-rose-700'} onClick={() => setDraft(d => ({
            ...d,
            content: {
              ...d.content,
              items: d.content.items.filter(x => x.itemId !== p.id)
            }
          }))}>从本次采购移除</button>}</div>;
        })}{disabledSupplierProducts.length > 0 && <p className="break-words rounded-xl bg-amber-50 p-3 text-xs leading-5 text-amber-800">提示：该供应商另有 {disabledSupplierProducts.length} 项已绑定商品未开启“可用于采购”，暂不显示在备单中：{disabledSupplierProducts.map(p => p.sku ? `${p.name}（${p.sku}）` : p.name).join('、')}。</p>}<button className={primary + ' w-full'} disabled={busy || !storeOperating(draft.content.storeKey)} onClick={saveDraft}>保存备单</button></div></Sheet>}
 {supplier && <Sheet error={error} title="采购供应商维护" onClose={() => setSupplier(null)}><input aria-label="供应商名称" className={input} value={supplier.name} onChange={e => setSupplier(s => ({
        ...s,
        name: e.target.value
      }))} /><div className="mt-4 flex flex-wrap items-center justify-between gap-2"><h4 className="font-bold">绑定采购商品</h4><span className="text-xs text-slate-500">已选 {supplier.productIds.length} 项（按商品唯一标识绑定）</span></div><input aria-label="搜索商品名称或SKU" className={input + ' mt-2'} value={supplierProductSearch} onChange={e => setSupplierProductSearch(e.target.value)} placeholder="搜索商品名称或 SKU" />{supplierDisabledChecked.length > 0 && <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"><p className="break-words">当前有 {supplierDisabledChecked.length} 项已绑定商品在商品中心未开启“可用于采购”，无法直接保存。请取消勾选或在商品中心重新开启“可用于采购”。</p><button type="button" className={btn + ' mt-2 !min-h-9 !px-3 !py-1.5 !text-xs'} onClick={() => setSupplier(s => ({
        ...s,
        productIds: s.productIds.filter(pid => !supplierDisabledChecked.some(item => item.id === pid))
      }))}>取消勾选全部未启用项</button></div>}<div className="mt-3 space-y-2">{supplierVisibleProducts.map(p => {
        const checked = supplier.productIds.includes(p.id);
        const ownedByOther = !!p.procurementSupplierId && p.procurementSupplierId !== supplier.id;
        const disabledForPurchase = !p.purchaseEnabled;
        return <label key={p.id} className={'flex items-start gap-3 rounded-xl border p-3 text-sm ' + (disabledForPurchase && checked ? 'border-amber-300 bg-amber-50/70' : '')}><input className="mt-1" type="checkbox" aria-label={'绑定' + p.name} disabled={ownedByOther || (disabledForPurchase && !checked)} checked={checked} onChange={e => setSupplier(s => ({
            ...s,
            productIds: e.target.checked ? [...new Set([...s.productIds, p.id])] : s.productIds.filter(id => id !== p.id)
          }))} /><span className="min-w-0 flex-1"><span className="block break-words font-medium">{p.name}{ownedByOther ? '（已有其他供应商）' : ''}{disabledForPurchase ? '（未开启“可用于采购”）' : ''}</span>{p.sku && <span className="mt-0.5 block break-all text-xs text-slate-400">SKU {p.sku}</span>}</span></label>;
      })}{!supplierVisibleProducts.length && <p className="text-sm text-slate-500">没有匹配的商品</p>}</div><button className={primary + ' mt-4 w-full'} disabled={busy} onClick={saveSupplier}>保存采购供应商</button></Sheet>}
 {receiptConfirm && detail && <Sheet error={error} title="核对货单后登记收货" onClose={() => setReceiptConfirm(null)}>
   <div className="space-y-4">
     <div className="rounded-2xl border border-budu-200 bg-budu-50/70 p-4">
       <p className="text-xs font-semibold text-budu-700">当前即将登记的货单</p>
       <p className="mt-1 break-words text-base font-bold text-slate-900">{detail.supplierNameSnapshot || '未选供应商'} · {detail.storeNameSnapshot || '未选门店'}</p>
       <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-700">
         <span className="font-semibold">{detailDateInfo.label} {detailDateInfo.dateText}</span>
         {detailShortId && <span className="font-mono font-semibold text-slate-900">单号 {detailShortId}</span>}
         <span>共 {detailItemSummary.skuCount} 项{detailItemSummary.quantitySummary ? ` · ${detailItemSummary.quantitySummary}` : ''}</span>
       </div>
     </div>
     {detailPeerInfo && detailPeerInfo.siblings.length > 0 && (
       <div className="space-y-2">
         <p className="text-xs font-semibold text-amber-800">同工厂另有 {detailPeerInfo.siblings.length} 张未结束单，请确认不是以下货单：</p>
         {detailPeerInfo.siblings.map(sibling => {
           const sInfo = getOrderDateInfo(sibling);
           const sMeta = statusBadge(sibling.status);
           const sShortId = formatShortOrderId(sibling.id);
           return (
             <div key={sibling.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs">
               <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                 <span className="font-semibold text-slate-700">{sInfo.label} {sInfo.dateText}</span>
                 {sShortId && <span className="font-mono text-slate-600">{sShortId}</span>}
                 <span className={'rounded-full border px-2 py-0.5 text-[11px] font-semibold ' + sMeta.badgeClass}>{sMeta.label}</span>
               </div>
               <button type="button" className={btn + ' !min-h-8 !px-2.5 !py-1 !text-xs'} onClick={() => run(() => openDetail(sibling.id))}>切换查看该单</button>
             </div>
           );
         })}
       </div>
     )}
     <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
       <button type="button" className={btn + ' w-full'} onClick={() => setReceiptConfirm(null)}>返回重选</button>
       <button type="button" className={primary + ' w-full'} onClick={() => {
         const target = receiptConfirm.receiptToEdit;
         setReceiptConfirm(null);
         startReceipt(target);
       }}>确认是此单，进入登记</button>
     </div>
   </div>
 </Sheet>}
 {receipt && <Sheet error={error} title="登记收货" onClose={() => {
      if (window.confirm('关闭后未提交的输入将丢失，是否关闭？')) setReceipt(null);
    }}>{detail && <p className="mb-3 break-words rounded-xl bg-slate-50 px-3 py-2 text-xs font-medium text-slate-600">{detail.supplierNameSnapshot || '未选供应商'} · {detail.storeNameSnapshot || '未选门店'} · {detailDateInfo.label} {detailDateInfo.dateText}{detailShortId ? ` · 单号 ${detailShortId}` : ''}</p>}<label className="block">实际收货日期<input type="date" aria-label="实际收货日期" className={input} value={receipt.receivedDate} onChange={e => setReceipt(r => ({
          ...r,
          receivedDate: e.target.value
        }))} /></label><p className="my-3 text-sm text-slate-500">只填写本次实际到货；未到商品留空。单位沿用原清单。</p>{detail.lines.map((l, i) => <label key={l.id} className="mb-3 block rounded-xl bg-slate-50 p-3"><span className="block break-words">{l.productNameSnapshot} · {l.unitSnapshot}</span><input aria-label={'本次实收' + (i + 1)} className={input + ' mt-2'} inputMode="decimal" value={receipt.items.find(x => x.orderLineId === l.id)?.quantity || ''} onChange={e => received(l.id, e.target.value)} /></label>)}<button className={primary + ' w-full'} disabled={busy || !storeOperating(detail.storeKey)} onClick={submitReceipt}>提交本次收货</button></Sheet>}
 {action && <Sheet error={error} title={action.title} onClose={() => setAction(null)}><textarea aria-label="操作原因" className={input} value={reason} onChange={e => setReason(e.target.value)} placeholder="填写原因" /><button className={primary + ' mt-3 w-full'} disabled={busy || !reason.trim()} onClick={() => action.r ? receiptAction(action.r, action.name, reason) : orderAction(action.name, reason)}>确认操作</button></Sheet>}
 {preview && <Sheet error={error} title="采购图片预览" onClose={() => setPreview('')}><p className="mb-3 text-sm">可长按保存图片，再自行微信分享。</p><img data-testid="purchase-image-preview" alt="采购清单图片" src={preview} className="h-auto w-full" /></Sheet>}
 </main>;
}
