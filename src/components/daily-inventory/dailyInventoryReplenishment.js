// 每日盘点前端补货建议计算与门店调拨预填载荷构造（与后端 server/daily-inventory.js 口径完全一致）

export function normalizeDailyItemUnit(item) {
  const raw = String(item?.unit || '').trim()
  const catCode = item?.categoryCode || item?.category?.code || ''
  if (catCode === 'candy_box' && (!raw || raw === '盒')) return '箱'
  return raw
}

export function computeLiveReplenishment(item, entry) {
  if (!item || !entry) return null
  let urgency = null
  let actualValue = null

  if (item.inputType === 'level') {
    if (entry.levelValue === 0) {
      urgency = 'out'
      actualValue = 0
    } else if (entry.levelValue === 1) {
      urgency = 'low'
      actualValue = 1
    } else {
      return null
    }
  } else {
    if (entry.intValue === null || entry.intValue === undefined || entry.intValue === '') return null
    const n = Number(entry.intValue)
    if (!Number.isFinite(n)) return null
    actualValue = n
    const thr = item.lowThreshold ?? 0
    if (n === 0) urgency = 'out'
    else if (n <= thr) urgency = 'low'
    else return null
  }

  let suggestedQty = null
  if (
    item.inputType === 'integer'
    && Number.isInteger(item.targetStock)
    && item.targetStock > 0
    && actualValue !== null
  ) {
    suggestedQty = Math.max(1, item.targetStock - actualValue)
  }

  const effectiveUnit = normalizeDailyItemUnit(item)
  const prefix = urgency === 'out' ? '缺货' : '偏低'
  const unitSuffix = effectiveUnit ? ` ${effectiveUnit}` : ''
  const suggestionLabel = suggestedQty !== null
    ? `${prefix} · 建议补 ${suggestedQty}${unitSuffix}`
    : (urgency === 'out' ? '缺货 · 急补' : '偏低 · 建议补')

  return {
    urgency,
    suggestedQty,
    suggestionLabel,
    transferable: Boolean(item.transferable && item.inventoryItem),
    nonTransferReason: item.nonTransferReason || (item.inventoryItem ? '' : '未关联商品中心 SKU'),
    actualValue,
  }
}

export function formatCountHintForTransfer({ inputType, value, unit, categoryCode, replenishment }) {
  if (!replenishment) return ''
  const effectiveUnit = normalizeDailyItemUnit({ unit, categoryCode })
  const unitSuffix = effectiveUnit ? ` ${effectiveUnit}` : ''
  if (inputType === 'level') {
    const stateText = value === 0 ? '缺货' : '偏低'
    const actionText = replenishment.urgency === 'out' ? '急补' : '建议补'
    return `盘点 ${stateText} · ${actionText}`
  }
  const actualText = `盘点 ${value}${unitSuffix}`
  if (replenishment.suggestedQty !== null && replenishment.suggestedQty !== undefined) {
    return `${actualText} · 建议补 ${replenishment.suggestedQty}${unitSuffix}`
  }
  return `${actualText} · ${replenishment.urgency === 'out' ? '急补' : '建议补'}`
}

/**
 * 将某门店的一组预警项转换为「门店调拨新建页」预填载荷。
 * 严格约束：不携带任何预填数量，所有数量在调拨页保持空值由店员手填。
 */
export function buildTransferPrefillPayload({ storeKey, storeName, date, alertEntries }) {
  const byInventoryItemId = new Map()
  let skippedCount = 0

  for (const row of alertEntries || []) {
    const rep = row.replenishment
    const inv = row.inventoryItem
    if (!rep || !rep.transferable || !inv?.id) {
      skippedCount += 1
      continue
    }
    const hint = formatCountHintForTransfer({
      inputType: row.inputType,
      value: row.value,
      unit: row.unit,
      replenishment: rep,
    })
    const existing = byInventoryItemId.get(inv.id)
    if (existing) {
      // 同 SKU 若重复触发，保留更高紧急度（out > low）
      if (existing.urgency !== 'out' && rep.urgency === 'out') {
        existing.urgency = 'out'
        existing.countHint = hint
      }
      continue
    }
    byInventoryItemId.set(inv.id, {
      itemId: inv.id,
      category: inv.category === 'material' ? 'material' : 'product',
      productName: inv.name,
      transferBoxEnabled: Boolean(inv.transferBoxEnabled),
      transferPieceEnabled: Boolean(inv.transferPieceEnabled),
      boxWeightGrams: inv.transferBoxWeightGrams ?? null,
      pieceWeightGrams: inv.transferPieceWeightGrams ?? null,
      countHint: hint,
      urgency: rep.urgency,
    })
  }

  return {
    source: 'daily-inventory',
    toStoreKey: storeKey,
    storeName: storeName || storeKey,
    date: date || '',
    note: `每日盘点补货（${date || ''}）`,
    skippedCount,
    items: [...byInventoryItemId.values()],
  }
}
