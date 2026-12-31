import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatShortOrderId,
  formatBeijingDate,
  getOrderDateInfo,
  sumDecimalStrings,
  summarizeOrderItems,
  summarizeOrderReceipts,
  buildSameFactoryOpenMap,
  buildProcurementOrderView
} from '../src/utils/purchaseReceiptList.js';

const baseOrders = [
  {
    id: 'po-742ec8af-69a4-448b-bc02-40cd29507a1d',
    storeKey: 'guanshe',
    supplierId: 'sup-sd',
    supplierNameSnapshot: '山东工厂（糖果）',
    status: 'RECEIVING',
    createdAt: '2026-12-27T03:13:02.056Z',
    orderedAt: '2026-12-27T03:13:23.072Z',
    lines: [
      { id: 'l1', productNameSnapshot: 'NO.1树莓', orderedQty: '12500', unitSnapshot: 'g' },
      { id: 'l2', productNameSnapshot: 'NO.2柠檬', orderedQty: '5000', unitSnapshot: 'g' }
    ],
    receipts: [{ id: 'r1', status: 'RETURNED' }]
  },
  {
    id: 'po-a9744f30-817a-484b-b53d-f718418fdb45',
    storeKey: 'guanshe',
    supplierId: 'sup-sd',
    supplierNameSnapshot: '山东工厂（糖果）',
    status: 'ORDERED',
    createdAt: '2026-12-19T03:12:59.802Z',
    orderedAt: '2026-12-19T03:13:53.853Z',
    lines: [
      { id: 'l3', productNameSnapshot: 'NO.1树莓', orderedQty: '7500', unitSnapshot: 'g' },
      { id: 'l4', productNameSnapshot: 'NO.2柠檬', orderedQty: '7500', unitSnapshot: 'g' },
      { id: 'l5', productNameSnapshot: 'NO.3百香果', orderedQty: '10000', unitSnapshot: 'g' }
    ],
    receipts: []
  },
  {
    id: 'po-closed-old-0001',
    storeKey: 'guanshe',
    supplierId: 'sup-sd',
    supplierNameSnapshot: '山东工厂（糖果）',
    status: 'CLOSED',
    createdAt: '2026-12-01T02:00:00.000Z',
    orderedAt: '2026-12-01T03:00:00.000Z',
    closedAt: '2026-12-05T08:00:00.000Z',
    lines: [],
    receipts: [{ id: 'r2', status: 'APPROVED' }]
  },
  {
    id: 'po-cancelled-new-0002',
    storeKey: 'guanshe',
    supplierId: 'sup-sd',
    supplierNameSnapshot: '山东工厂（糖果）',
    status: 'CANCELLED',
    createdAt: '2026-12-10T02:00:00.000Z',
    updatedAt: '2026-12-12T08:00:00.000Z',
    lines: [],
    receipts: []
  },
  {
    id: 'po-draft-0003',
    storeKey: 'guanshe',
    supplierId: 'sup-sd',
    supplierNameSnapshot: '山东工厂（糖果）',
    status: 'DRAFT',
    createdAt: '2026-12-30T02:00:00.000Z',
    draftContent: {
      items: [
        { itemId: 'i1', productNameSnapshot: 'NO.1树莓', quantity: '100.25', unit: 'g' },
        { itemId: 'i2', productNameSnapshot: '礼盒', quantity: '20', unit: '盒' }
      ]
    },
    lines: [],
    receipts: []
  },
  {
    id: 'po-other-store-0004',
    storeKey: 'tongying',
    supplierId: 'sup-sd',
    supplierNameSnapshot: '山东工厂（糖果）',
    status: 'ORDERED',
    createdAt: '2026-12-20T02:00:00.000Z',
    orderedAt: '2026-12-20T03:00:00.000Z',
    lines: [],
    receipts: []
  }
];

test('active view includes only ORDERED/RECEIVING and sorts FIFO with earlier order first', () => {
  const view = buildProcurementOrderView(baseOrders, {
    storeFilter: 'guanshe',
    viewFilter: 'active',
    includeDrafts: true
  });
  assert.deepEqual(view.counts, { active: 2, draft: 1, closed: 2, all: 5 });
  assert.equal(view.sections.length, 1);
  assert.equal(view.sections[0].key, 'active');
  assert.deepEqual(
    view.sections[0].orders.map(o => o.id),
    [
      'po-a9744f30-817a-484b-b53d-f718418fdb45',
      'po-742ec8af-69a4-448b-bc02-40cd29507a1d'
    ]
  );
});

test('closed view includes CLOSED and CANCELLED ordered by most recently finished first', () => {
  const view = buildProcurementOrderView(baseOrders, {
    storeFilter: 'guanshe',
    viewFilter: 'closed',
    includeDrafts: false
  });
  assert.equal(view.sections.length, 1);
  assert.deepEqual(
    view.sections[0].orders.map(o => o.id),
    ['po-cancelled-new-0002', 'po-closed-old-0001']
  );
});

test('all view separates active (top, FIFO), draft, and finished (bottom, desc)', () => {
  const viewWithDraft = buildProcurementOrderView(baseOrders, {
    storeFilter: 'guanshe',
    viewFilter: 'all',
    includeDrafts: true
  });
  assert.deepEqual(viewWithDraft.sections.map(s => s.key), ['active', 'draft', 'closed']);
  assert.equal(formatShortOrderId(viewWithDraft.sections[0].orders[0].id), '#db45');
  assert.equal(formatShortOrderId(viewWithDraft.sections[0].orders[1].id), '#7a1d');

  const viewNoDraft = buildProcurementOrderView(baseOrders, {
    storeFilter: 'guanshe',
    viewFilter: 'all',
    includeDrafts: false
  });
  assert.deepEqual(viewNoDraft.sections.map(s => s.key), ['active', 'closed']);
  assert.equal(viewNoDraft.counts.all, 4);
});

test('same-factory open map counts only open orders in same store and factory regardless of filter', () => {
  const map = buildSameFactoryOpenMap(baseOrders);
  const older = map.get('po-a9744f30-817a-484b-b53d-f718418fdb45');
  assert.equal(older.otherCount, 1);
  assert.deepEqual(older.siblings.map(o => o.id), ['po-742ec8af-69a4-448b-bc02-40cd29507a1d']);

  const otherStore = map.get('po-other-store-0004');
  assert.equal(otherStore.otherCount, 0);
  assert.equal(otherStore.siblings.length, 0);

  assert.equal(map.has('po-closed-old-0001'), false);
  assert.equal(map.has('po-cancelled-new-0002'), false);
  assert.equal(map.has('po-draft-0003'), false);

  const closedView = buildProcurementOrderView(baseOrders, {
    storeFilter: 'guanshe',
    viewFilter: 'closed',
    includeDrafts: false
  });
  assert.equal(closedView.sameFactoryOpenMap.get('po-742ec8af-69a4-448b-bc02-40cd29507a1d').otherCount, 1);
});

test('date formatting uses Asia/Shanghai timezone across UTC midnight', () => {
  assert.equal(formatBeijingDate('2026-12-30T16:30:00.000Z'), '2026-12-31');
  assert.equal(formatBeijingDate('invalid'), '');
  const infoOrdered = getOrderDateInfo({ orderedAt: '2026-12-19T03:13:53Z', createdAt: '2026-12-18T15:00:00Z' });
  assert.equal(infoOrdered.label, '要货');
  assert.equal(infoOrdered.dateText, '2026-12-19');
  const infoCreated = getOrderDateInfo({ orderedAt: null, createdAt: '2026-12-18T16:05:00Z' });
  assert.equal(infoCreated.label, '创建');
  assert.equal(infoCreated.dateText, '2026-12-19');
  assert.equal(getOrderDateInfo({}).dateText, '日期未知');
});

test('decimal sum, item summary, and receipt summary handle mixed units and statuses', () => {
  assert.equal(sumDecimalStrings(['0.001', '1.005', '', 'bad']), '1.006');
  assert.equal(sumDecimalStrings(['7500', '7500', '10000']), '25000');

  const orderedSummary = summarizeOrderItems(baseOrders[1]);
  assert.equal(orderedSummary.skuCount, 3);
  assert.equal(orderedSummary.quantitySummary, '25000 g');
  assert.equal(orderedSummary.itemPreview, 'NO.1树莓、NO.2柠檬 等 3 项');

  const draftSummary = summarizeOrderItems(baseOrders[4]);
  assert.equal(draftSummary.skuCount, 2);
  assert.equal(draftSummary.quantitySummary, '100.25 g + 20 盒');
  assert.equal(draftSummary.itemPreview, 'NO.1树莓、礼盒');

  assert.equal(summarizeOrderReceipts(baseOrders[1]).summary, '');
  assert.equal(summarizeOrderReceipts(baseOrders[0]).summary, '已登 1 次（已退回 1）');
  assert.equal(
    summarizeOrderReceipts({
      receipts: [{ status: 'APPROVED' }, { status: 'PENDING' }, { status: 'APPROVED' }]
    }).summary,
    '已登 3 次（待核准 1，已核准 2）'
  );
});
