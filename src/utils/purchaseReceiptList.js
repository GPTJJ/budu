export const OPEN_ORDER_STATUSES = ['ORDERED', 'RECEIVING'];
export const FINISHED_ORDER_STATUSES = ['CLOSED', 'CANCELLED'];

export const ORDER_STATUS_META = {
  DRAFT: {
    label: '准备中',
    badgeClass: 'border-violet-200 bg-violet-50 text-violet-700',
    muted: false
  },
  ORDERED: {
    label: '待收货',
    badgeClass: 'border-amber-200 bg-amber-50 text-amber-700',
    muted: false
  },
  RECEIVING: {
    label: '收货处理中',
    badgeClass: 'border-sky-200 bg-sky-50 text-sky-700',
    muted: false
  },
  CLOSED: {
    label: '已结束',
    badgeClass: 'border-slate-200 bg-slate-100 text-slate-600',
    muted: true
  },
  CANCELLED: {
    label: '已取消',
    badgeClass: 'border-rose-200 bg-rose-50 text-rose-600',
    muted: true
  }
};

const beijingDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function toValidTimestamp(value) {
  if (!value) return null;
  const ts = new Date(value).getTime();
  return Number.isFinite(ts) ? ts : null;
}

export function formatShortOrderId(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  return '#' + s.slice(-4);
}

export function formatBeijingDate(iso) {
  const ts = toValidTimestamp(iso);
  if (ts === null) return '';
  return beijingDateFormatter.format(new Date(ts));
}

export function getOrderDateInfo(order) {
  const orderedTs = toValidTimestamp(order?.orderedAt);
  if (orderedTs !== null) {
    return {
      label: '要货',
      dateText: formatBeijingDate(order.orderedAt),
      timestamp: orderedTs
    };
  }
  const createdTs = toValidTimestamp(order?.createdAt);
  if (createdTs !== null) {
    return {
      label: '创建',
      dateText: formatBeijingDate(order.createdAt),
      timestamp: createdTs
    };
  }
  return {
    label: '创建',
    dateText: '日期未知',
    timestamp: Number.MAX_SAFE_INTEGER
  };
}

export function sumDecimalStrings(values) {
  let total = 0n;
  for (const raw of values || []) {
    const s = String(raw ?? '').trim();
    if (!/^\d+(\.\d{1,3})?$/.test(s)) continue;
    const [whole, fraction = ''] = s.split('.');
    total += BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'));
  }
  const wholePart = total / 1000n;
  const fracPart = (total % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return fracPart ? `${wholePart}.${fracPart}` : wholePart.toString();
}

export function summarizeOrderItems(order) {
  const useDraft = order?.status === 'DRAFT' || !(Array.isArray(order?.lines) && order.lines.length > 0);
  const rows = useDraft
    ? Array.isArray(order?.draftContent?.items) ? order.draftContent.items : []
    : order.lines;
  const unitBuckets = new Map();
  const names = [];
  for (const row of rows) {
    const unit = String((useDraft ? row?.unit : row?.unitSnapshot) || row?.unit || row?.unitSnapshot || '').trim();
    const qty = useDraft ? row?.quantity : row?.orderedQty;
    const name = String(row?.productNameSnapshot || '').trim();
    if (name) names.push(name);
    const qtyStr = String(qty ?? '').trim();
    if (/^\d+(\.\d{1,3})?$/.test(qtyStr)) {
      if (!unitBuckets.has(unit)) unitBuckets.set(unit, []);
      unitBuckets.get(unit).push(qtyStr);
    }
  }
  const unitTotals = [...unitBuckets.entries()].map(([unit, qtyList]) => ({
    unit,
    quantity: sumDecimalStrings(qtyList)
  }));
  const quantitySummary = unitTotals
    .map(({ quantity, unit }) => unit ? `${quantity} ${unit}` : quantity)
    .join(' + ');
  const itemPreview = names.length > 2
    ? `${names.slice(0, 2).join('、')} 等 ${names.length} 项`
    : names.join('、');
  return {
    skuCount: rows.length,
    unitTotals,
    quantitySummary,
    itemPreview
  };
}

export function summarizeOrderReceipts(order) {
  const receipts = Array.isArray(order?.receipts) ? order.receipts : [];
  let approved = 0;
  let pending = 0;
  let returned = 0;
  for (const r of receipts) {
    if (r?.status === 'APPROVED') approved += 1;
    else if (r?.status === 'PENDING') pending += 1;
    else if (r?.status === 'RETURNED') returned += 1;
  }
  const total = receipts.length;
  if (!total) {
    return { total: 0, approved: 0, pending: 0, returned: 0, summary: '' };
  }
  const details = [];
  if (pending) details.push(`待核准 ${pending}`);
  if (returned) details.push(`已退回 ${returned}`);
  if (approved) details.push(`已核准 ${approved}`);
  const summary = details.length ? `已登 ${total} 次（${details.join('，')}）` : `已登 ${total} 次`;
  return { total, approved, pending, returned, summary };
}

export function getOpenFactoryGroupKey(order) {
  if (!OPEN_ORDER_STATUSES.includes(order?.status)) return '';
  const storeKey = String(order?.storeKey || '').trim();
  const factoryKey = String(order?.supplierId || order?.supplierNameSnapshot || '').trim();
  if (!storeKey || !factoryKey) return '';
  return `${storeKey}::${factoryKey}`;
}

export function compareOpenOrdersFifo(a, b) {
  const da = getOrderDateInfo(a).timestamp;
  const db = getOrderDateInfo(b).timestamp;
  if (da !== db) return da - db;
  const ca = toValidTimestamp(a?.createdAt) ?? Number.MAX_SAFE_INTEGER;
  const cb = toValidTimestamp(b?.createdAt) ?? Number.MAX_SAFE_INTEGER;
  if (ca !== cb) return ca - cb;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function compareFinishedOrdersDesc(a, b) {
  const fa = toValidTimestamp(a?.closedAt) ?? toValidTimestamp(a?.updatedAt) ?? toValidTimestamp(a?.createdAt) ?? 0;
  const fb = toValidTimestamp(b?.closedAt) ?? toValidTimestamp(b?.updatedAt) ?? toValidTimestamp(b?.createdAt) ?? 0;
  if (fa !== fb) return fb - fa;
  const ca = toValidTimestamp(a?.createdAt) ?? 0;
  const cb = toValidTimestamp(b?.createdAt) ?? 0;
  if (ca !== cb) return cb - ca;
  return String(b?.id || '').localeCompare(String(a?.id || ''));
}

function compareDraftOrdersDesc(a, b) {
  const ca = toValidTimestamp(a?.createdAt) ?? 0;
  const cb = toValidTimestamp(b?.createdAt) ?? 0;
  if (ca !== cb) return cb - ca;
  return String(b?.id || '').localeCompare(String(a?.id || ''));
}

export function buildSameFactoryOpenMap(orders) {
  const groups = new Map();
  for (const order of orders || []) {
    const groupKey = getOpenFactoryGroupKey(order);
    if (!groupKey) continue;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(order);
  }
  const result = new Map();
  for (const group of groups.values()) {
    const sorted = [...group].sort(compareOpenOrdersFifo);
    for (const order of sorted) {
      const siblings = sorted.filter(item => item.id !== order.id);
      result.set(order.id, {
        otherCount: siblings.length,
        siblings
      });
    }
  }
  return result;
}

export function buildProcurementOrderView(
  orders,
  { storeFilter = '', viewFilter = 'active', includeDrafts = false } = {}
) {
  const allOrders = Array.isArray(orders) ? orders : [];
  const sameFactoryOpenMap = buildSameFactoryOpenMap(allOrders);
  const storeOrders = storeFilter
    ? allOrders.filter(order => order?.storeKey === storeFilter)
    : allOrders;

  const activeOrders = storeOrders
    .filter(order => OPEN_ORDER_STATUSES.includes(order?.status))
    .sort(compareOpenOrdersFifo);
  const draftOrders = includeDrafts
    ? storeOrders.filter(order => order?.status === 'DRAFT').sort(compareDraftOrdersDesc)
    : [];
  const finishedOrders = storeOrders
    .filter(order => FINISHED_ORDER_STATUSES.includes(order?.status))
    .sort(compareFinishedOrdersDesc);

  const counts = {
    active: activeOrders.length,
    draft: draftOrders.length,
    closed: finishedOrders.length,
    all: activeOrders.length + draftOrders.length + finishedOrders.length
  };

  let sections = [];
  if (viewFilter === 'active') {
    sections = [{
      key: 'active',
      title: '进行中',
      subtitle: '按较早要货优先（FIFO）',
      orders: activeOrders
    }];
  } else if (viewFilter === 'draft') {
    sections = [{
      key: 'draft',
      title: '准备中',
      subtitle: '待确认后标记已下单',
      orders: draftOrders
    }];
  } else if (viewFilter === 'closed') {
    sections = [{
      key: 'closed',
      title: '已结束',
      subtitle: '含已结束与已取消货单',
      orders: finishedOrders
    }];
  } else {
    if (activeOrders.length) {
      sections.push({
        key: 'active',
        title: '进行中',
        subtitle: '按较早要货优先（FIFO）',
        orders: activeOrders
      });
    }
    if (draftOrders.length) {
      sections.push({
        key: 'draft',
        title: '准备中',
        subtitle: '待确认后标记已下单',
        orders: draftOrders
      });
    }
    if (finishedOrders.length) {
      sections.push({
        key: 'closed',
        title: '已结束 / 已取消',
        subtitle: '按最近结束优先',
        orders: finishedOrders
      });
    }
  }

  return {
    sections,
    counts,
    sameFactoryOpenMap
  };
}
