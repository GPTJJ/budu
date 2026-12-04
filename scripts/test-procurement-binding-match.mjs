import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeProcurementMatchName,
  planSupplierBindingReconciliation,
} from '../shared/procurementBindingMatch.js';

test('normalizeProcurementMatchName 忽略空格、连字符、全半角括号和大小写差异', () => {
  assert.equal(
    normalizeProcurementMatchName('balls 礼盒手提袋'),
    normalizeProcurementMatchName('balls -礼盒手提袋')
  );
  assert.equal(
    normalizeProcurementMatchName('balls 礼盒-物料'),
    normalizeProcurementMatchName('balls 礼盒（物料）')
  );
  assert.equal(
    normalizeProcurementMatchName('BALLS 礼盒(物料)'),
    normalizeProcurementMatchName('balls 礼盒（物料）')
  );
  assert.equal(
    normalizeProcurementMatchName('  纸杯 — 500ml （大） '),
    normalizeProcurementMatchName('纸杯-500ML(大)')
  );
});

test('planSupplierBindingReconciliation 准确匹配天津工厂（物料）缺失的两项 SKU', () => {
  const suppliers = [
    { id: 'ps-tj', name: '天津工厂（物料）' },
    { id: 'ps-other', name: '其他供应商' },
  ];
  const items = [
    // 6 项正常启用且已绑定的物料
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `it-ok-${i + 1}`,
      name: `常规物料${i + 1}`,
      sku: `BUDU-MAT-OK000${i + 1}`,
      category: 'material',
      purchaseEnabled: true,
      procurementSupplierId: 'ps-tj',
      version: 1,
    })),
    // 2 项旧名称记录：已绑定到天津工厂（物料），但 purchaseEnabled = false
    {
      id: 'it-old-bag',
      name: 'balls 礼盒手提袋',
      sku: 'BUDU-BALLSWL-001',
      category: 'product',
      purchaseEnabled: false,
      procurementSupplierId: 'ps-tj',
      version: 2,
    },
    {
      id: 'it-old-box',
      name: 'balls 礼盒-物料',
      sku: 'BUDU-BALLSWL-002',
      category: 'product',
      purchaseEnabled: false,
      procurementSupplierId: 'ps-tj',
      version: 2,
    },
    // 商品中心启用采购的 2 项目标物料 SKU（名称微调，尚未绑定供应商）
    {
      id: 'it-new-bag',
      name: 'balls -礼盒手提袋',
      sku: 'BUDU-MAT-39ED4A87692802839A125BF1',
      category: 'material',
      purchaseEnabled: true,
      procurementSupplierId: null,
      version: 1,
    },
    {
      id: 'it-new-box',
      name: 'balls 礼盒（物料）',
      sku: 'BUDU-MAT-31810E7BD9CFE9EABFE133A5',
      category: 'material',
      purchaseEnabled: true,
      procurementSupplierId: null,
      version: 1,
    },
  ];

  const plan = planSupplierBindingReconciliation(suppliers, items, {
    supplierName: '天津工厂(物料)',
  });

  assert.equal(plan.summary.totalSuppliersScanned, 1);
  assert.equal(plan.summary.matchedCount, 2);
  assert.equal(plan.summary.ambiguousCount, 0);
  assert.equal(plan.summary.unmatchedCount, 0);

  const byLegacyId = new Map(plan.matched.map(m => [m.legacy.id, m]));
  assert.equal(byLegacyId.get('it-old-bag').target.id, 'it-new-bag');
  assert.equal(byLegacyId.get('it-old-bag').target.sku, 'BUDU-MAT-39ED4A87692802839A125BF1');
  assert.equal(byLegacyId.get('it-old-box').target.id, 'it-new-box');
  assert.equal(byLegacyId.get('it-old-box').target.sku, 'BUDU-MAT-31810E7BD9CFE9EABFE133A5');
});

test('planSupplierBindingReconciliation 对多义候选、已绑定其他供应商和白名单过滤保持 fail-closed', () => {
  const suppliers = [{ id: 'ps-1', name: '测试厂' }];
  const items = [
    { id: 'old-amb', name: '糖袋-大', sku: 'OLD-1', purchaseEnabled: false, procurementSupplierId: 'ps-1', version: 1 },
    { id: 'cand-1', name: '糖袋 大', sku: 'NEW-1', purchaseEnabled: true, procurementSupplierId: null, version: 1 },
    { id: 'cand-2', name: '糖袋（大）', sku: 'NEW-2', purchaseEnabled: true, procurementSupplierId: null, version: 1 },
    { id: 'old-busy', name: '冰袋-小', sku: 'OLD-2', purchaseEnabled: false, procurementSupplierId: 'ps-1', version: 1 },
    { id: 'busy-target', name: '冰袋（小）', sku: 'NEW-3', purchaseEnabled: true, procurementSupplierId: 'ps-other', version: 1 },
    { id: 'old-skip', name: '丝带-红', sku: 'OLD-3', purchaseEnabled: false, procurementSupplierId: 'ps-1', version: 1 },
    { id: 'skip-target', name: '丝带（红）', sku: 'NEW-4', purchaseEnabled: true, procurementSupplierId: null, version: 1 },
  ];

  const plan = planSupplierBindingReconciliation(suppliers, items, {
    allowSkus: ['ONLY-ALLOWED'],
  });

  assert.equal(plan.summary.matchedCount, 0);
  assert.equal(plan.summary.ambiguousCount, 1);
  assert.equal(plan.ambiguous[0].reason, 'MULTIPLE_CANDIDATES');
  assert.equal(plan.summary.unmatchedCount, 1);
  assert.equal(plan.unmatched[0].legacy.id, 'old-busy');
  assert.equal(plan.unmatched[0].relatedItems[0].id, 'busy-target');
  assert.equal(plan.summary.skippedByAllowListCount, 1);
  assert.equal(plan.skippedByAllowList[0].target.sku, 'NEW-4');
});
