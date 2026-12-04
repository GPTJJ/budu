// 采购供应商历史绑定商品标准化名称匹配与回填规划（纯函数，无副作用）。
// 仅用于一次性历史数据诊断/迁移脚本，运行时业务逻辑始终严格按 InventoryItem.id（唯一标识）绑定。

/**
 * 归一化商品名称用于历史配置模糊回填：
 * - NFKC 全半角统一（含全角字母/数字/括号/连字符）
 * - 去除所有空白字符
 * - 忽略连字符 / 下划线（- － — – _）与括号（( ) （ ））
 * - 统一小写
 */
export function normalizeProcurementMatchName(name) {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(/[\s\-－—–_()（）[\]【】]+/g, '')
    .toLocaleLowerCase('zh-CN');
}

/**
 * 为供应商已绑定但 purchaseEnabled === false 的历史商品规划回填映射到当前启用采购的商品（按唯一 ID / SKU）。
 *
 * 规则（严格防误绑）：
 * 1. 只处理当前已绑定某供应商（procurementSupplierId === supplier.id）但 purchaseEnabled === false 的记录。
 * 2. 候选目标必须是 purchaseEnabled === true 且当前未绑定其他供应商（procurementSupplierId == null）的独立记录（id !== legacy.id）。
 * 3. 若显式提供 skuOverrides（Map/Object: legacyItemId 或 legacyName -> targetSku），优先按 SKU 精确解析。
 * 4. 否则按 normalizeProcurementMatchName(name) 查找候选：仅当候选恰好唯一（1 对 1）且未被其他记录占用时才归类为 matched；
 *    存在多个候选归为 ambiguous，找不到候选归为 unmatched。
 */
export function planSupplierBindingReconciliation(suppliers = [], items = [], options = {}) {
  const {
    supplierName = '',
    allowSkus = null,
    skuOverrides = null,
  } = options || {};

  const targetSupplierNameNorm = supplierName ? normalizeProcurementMatchName(supplierName) : '';
  const allowSkuSet = Array.isArray(allowSkus) && allowSkus.length
    ? new Set(allowSkus.map(s => String(s || '').trim()).filter(Boolean))
    : null;
  const overrideMap = skuOverrides instanceof Map
    ? skuOverrides
    : new Map(Object.entries(skuOverrides || {}));

  const itemsById = new Map(items.map(item => [item.id, item]));
  const itemsBySku = new Map(items.filter(item => item.sku).map(item => [item.sku, item]));

  // 仅从「已开启可用于采购 且 尚未绑定任何供应商」的商品中寻找回填目标
  const freeEnabledItems = items.filter(item => item.purchaseEnabled === true && !item.procurementSupplierId);
  const freeByNormName = new Map();
  for (const item of freeEnabledItems) {
    const norm = normalizeProcurementMatchName(item.name);
    if (!norm) continue;
    if (!freeByNormName.has(norm)) freeByNormName.set(norm, []);
    freeByNormName.get(norm).push(item);
  }

  const matched = [];
  const ambiguous = [];
  const unmatched = [];
  const skippedByAllowList = [];
  const claimedTargetIds = new Set();

  for (const supplier of suppliers) {
    if (targetSupplierNameNorm && normalizeProcurementMatchName(supplier.name) !== targetSupplierNameNorm) {
      continue;
    }

    const boundItems = items.filter(item => item.procurementSupplierId === supplier.id);
    const disabledBoundItems = boundItems.filter(item => item.purchaseEnabled !== true);

    for (const legacy of disabledBoundItems) {
      const overrideSku = overrideMap.get(legacy.id) || overrideMap.get(legacy.name) || '';
      let candidates = [];
      let matchMode = 'normalized_name';

      if (overrideSku) {
        matchMode = 'sku_override';
        const exact = itemsBySku.get(overrideSku);
        if (exact && exact.id !== legacy.id && exact.purchaseEnabled === true && !exact.procurementSupplierId) {
          candidates = [exact];
        }
      } else {
        const norm = normalizeProcurementMatchName(legacy.name);
        candidates = (freeByNormName.get(norm) || []).filter(c => c.id !== legacy.id);
      }

      if (candidates.length === 1) {
        const target = candidates[0];
        if (claimedTargetIds.has(target.id)) {
          ambiguous.push({
            supplierId: supplier.id,
            supplierName: supplier.name,
            legacy: briefItem(legacy),
            reason: 'TARGET_ALREADY_CLAIMED',
            candidates: [briefItem(target)],
          });
          continue;
        }
        if (allowSkuSet && (!target.sku || !allowSkuSet.has(target.sku))) {
          skippedByAllowList.push({
            supplierId: supplier.id,
            supplierName: supplier.name,
            legacy: briefItem(legacy),
            target: briefItem(target),
            matchMode,
          });
          continue;
        }
        claimedTargetIds.add(target.id);
        matched.push({
          supplierId: supplier.id,
          supplierName: supplier.name,
          matchMode,
          normalizedName: normalizeProcurementMatchName(legacy.name),
          legacy: briefItem(legacy),
          target: briefItem(target),
        });
      } else if (candidates.length > 1) {
        ambiguous.push({
          supplierId: supplier.id,
          supplierName: supplier.name,
          legacy: briefItem(legacy),
          reason: 'MULTIPLE_CANDIDATES',
          candidates: candidates.map(briefItem),
        });
      } else {
        // 也检查是否存在同名/规范名一致但已绑定其他供应商或仍未开启采购的项，方便人工诊断
        const norm = normalizeProcurementMatchName(legacy.name);
        const related = items
          .filter(x => x.id !== legacy.id && normalizeProcurementMatchName(x.name) === norm)
          .map(briefItem);
        unmatched.push({
          supplierId: supplier.id,
          supplierName: supplier.name,
          legacy: briefItem(legacy),
          normalizedName: norm,
          relatedItems: related,
        });
      }
    }
  }

  return {
    summary: {
      matchedCount: matched.length,
      ambiguousCount: ambiguous.length,
      unmatchedCount: unmatched.length,
      skippedByAllowListCount: skippedByAllowList.length,
      totalSuppliersScanned: suppliers.filter(s => !targetSupplierNameNorm || normalizeProcurementMatchName(s.name) === targetSupplierNameNorm).length,
      totalItemsScanned: itemsById.size,
    },
    matched,
    ambiguous,
    unmatched,
    skippedByAllowList,
  };
}

function briefItem(item) {
  return {
    id: item.id,
    name: item.name,
    sku: item.sku || '',
    category: item.category || '',
    purchaseEnabled: Boolean(item.purchaseEnabled),
    procurementSupplierId: item.procurementSupplierId || null,
    version: item.version,
  };
}
