// 每日库存盘点 · 幂等初始化种子（仅在缺失时补建，绝不覆盖管理员后台已修改的配置）
import { prisma, dbReady } from './pg.js'

export const STORE_EARLIEST_TIMES = Object.freeze({
  guanshe: '20:45',
  tongying: '21:45',
  xidan: '21:45',
  chaowai: '21:45',
})

// 56 项核心盘点品项 -> 商品中心权威 SKU 显式映射表（严禁简称模糊匹配，彻底避开未分类停用僵尸 SKU）
// key = `${categoryCode}::${dailyItemName}`
// value = { productCategoryName: string | null, itemName: string, category: 'product' | 'material', allowFallbackCategories?: string[] }
export const AUTHORITATIVE_SKU_MAP = Object.freeze({
  // 1. 糖果-整盒（12 项 -> ProductCategory = 太妃糖12口味）
  'candy_box::No.1树莓': { productCategoryName: '太妃糖12口味', itemName: 'NO.1树莓', category: 'product' },
  'candy_box::No.2柠檬': { productCategoryName: '太妃糖12口味', itemName: 'NO.2柠檬', category: 'product' },
  'candy_box::No.3百香果': { productCategoryName: '太妃糖12口味', itemName: 'NO.3百香果', category: 'product' },
  'candy_box::No.4橙子': { productCategoryName: '太妃糖12口味', itemName: 'NO.4橙子', category: 'product' },
  'candy_box::No.5英式伯爵': { productCategoryName: '太妃糖12口味', itemName: 'NO.5英式伯爵茶', category: 'product' },
  'candy_box::No.6泰式奶茶': { productCategoryName: '太妃糖12口味', itemName: 'NO.6泰式奶茶', category: 'product' },
  'candy_box::No.7抹茶': { productCategoryName: '太妃糖12口味', itemName: 'NO.7抹茶', category: 'product' },
  'candy_box::No.8榛子': { productCategoryName: '太妃糖12口味', itemName: 'NO.8榛子', category: 'product' },
  'candy_box::No.9海盐焦糖': { productCategoryName: '太妃糖12口味', itemName: 'NO.9海盐焦糖', category: 'product' },
  'candy_box::No.10香草': { productCategoryName: '太妃糖12口味', itemName: 'NO.10香草', category: 'product' },
  'candy_box::No.11生椰拿铁': { productCategoryName: '太妃糖12口味', itemName: 'NO.11生椰拿铁', category: 'product' },
  'candy_box::No.12巧克力': { productCategoryName: '太妃糖12口味', itemName: 'NO.0 巧克力', category: 'product' },

  // 2. 礼盒-成品（4 项 -> ProductCategory = pos-糖礼盒）
  'gift_box::8颗装-方盒': { productCategoryName: 'pos-糖礼盒', itemName: '8颗礼盒-方', category: 'product' },
  'gift_box::24颗装': { productCategoryName: 'pos-糖礼盒', itemName: '24颗礼盒', category: 'product' },
  'gift_box::8颗装-长盒': { productCategoryName: 'pos-糖礼盒', itemName: '8颗礼盒-长', category: 'product' },
  'gift_box::12颗装': { productCategoryName: 'pos-糖礼盒', itemName: '12颗礼盒', category: 'product' },

  // 3. 物料（15 项；口罩显式不绑定，保留 inventoryItemId = null）
  'material::8颗装-方盒': { productCategoryName: '物料', itemName: '8颗礼盒（方）-物料', category: 'material' },
  'material::24颗装': { productCategoryName: '物料', itemName: '24颗礼盒-物料（55 个/箱）', category: 'material' },
  'material::8颗装-长盒': { productCategoryName: '物料', itemName: '8颗礼盒（长）-物料', category: 'material' },
  'material::12颗装': { productCategoryName: '物料', itemName: '12颗礼盒-物料（120 个/箱）', category: 'material' },
  'material::日期贴-背贴': { productCategoryName: '物料', itemName: '太妃糖背贴', category: 'material' },
  'material::手提袋': { productCategoryName: '物料', itemName: '手提袋（250 个/箱）', category: 'material' },
  'material::红丝带': { productCategoryName: '物料', itemName: '丝带-红', category: 'material' },
  'material::冰袋': { productCategoryName: '物料', itemName: '生物冰袋（150 个/箱）', category: 'material' },
  'material::蓝丝带': { productCategoryName: '物料', itemName: '丝带-蓝', category: 'material' },
  'material::保温袋': { productCategoryName: '物料', itemName: '生巧保温袋（100/包）', category: 'material' },
  'material::封口贴': { productCategoryName: '物料', itemName: '封口贴-圆贴', category: 'material' },
  'material::散糖袋': { productCategoryName: '物料', itemName: '散糖袋（750 个/包）', category: 'material' },
  'material::口味卡': { productCategoryName: '物料', itemName: '糖果口味卡（500 张/盒）', category: 'material' },
  // 湿巾、纸巾在线上主档为 category='material' 且当前未归入物料分类（productCategoryId=null），同时兼容后续归入「物料」分类
  'material::湿巾': { productCategoryName: null, allowFallbackCategories: ['物料'], itemName: '湿巾', category: 'material' },
  'material::纸巾': { productCategoryName: null, allowFallbackCategories: ['物料'], itemName: '纸巾', category: 'material' },

  // 4. 冰淇淋-整盆（9 项 -> ProductCategory = 冰淇淋）
  'ice_cream::黑巧冰淇淋': { productCategoryName: '冰淇淋', itemName: '冰淇淋-黑巧克力', category: 'product' },
  'ice_cream::草莓冰淇淋': { productCategoryName: '冰淇淋', itemName: '冰淇淋-草莓', category: 'product' },
  'ice_cream::香草冰淇淋': { productCategoryName: '冰淇淋', itemName: '冰淇淋-香草', category: 'product' },
  'ice_cream::柚子冰淇淋': { productCategoryName: '冰淇淋', itemName: '冰淇淋-柚子', category: 'product' },
  'ice_cream::茉莉花茶（北京）': { productCategoryName: '冰淇淋', itemName: '冰淇淋-茉莉花茶', category: 'product' },
  'ice_cream::泰奶': { productCategoryName: '冰淇淋', itemName: '冰淇淋-泰式奶茶', category: 'product' },
  'ice_cream::芒果百香果': { productCategoryName: '冰淇淋', itemName: '冰淇淋-芒果百香果', category: 'product' },
  'ice_cream::海盐焦糖': { productCategoryName: '冰淇淋', itemName: '冰淇淋-海盐焦糖', category: 'product' },
  'ice_cream::朗姆葡萄': { productCategoryName: '冰淇淋', itemName: '冰淇淋-朗姆葡萄', category: 'product' },

  // 5. 生巧（5 项 -> ProductCategory = 生巧克力）
  'nama::92%生巧': { productCategoryName: '生巧克力', itemName: '92%生巧克力', category: 'product' },
  'nama::柚子生巧': { productCategoryName: '生巧克力', itemName: '柚子生巧克力', category: 'product' },
  'nama::抹茶生巧': { productCategoryName: '生巧克力', itemName: '抹茶生巧克力', category: 'product' },
  'nama::茉莉花茶生巧': { productCategoryName: '生巧克力', itemName: '茉莉花茶生巧克力', category: 'product' },
  'nama::榛子生巧': { productCategoryName: '生巧克力', itemName: '榛子生巧克力', category: 'product' },

  // 6. 生巧试吃（5 项 -> ProductCategory = 生巧克力，线上专用试吃 SKU）
  'nama_sample::92%生巧': { productCategoryName: '生巧克力', itemName: '92% 生巧-试吃', category: 'product' },
  'nama_sample::柚子生巧': { productCategoryName: '生巧克力', itemName: '柚子生巧-试吃', category: 'product' },
  'nama_sample::抹茶生巧': { productCategoryName: '生巧克力', itemName: '抹茶生巧-试吃', category: 'product' },
  'nama_sample::茉莉花茶生巧': { productCategoryName: '生巧克力', itemName: '茉莉生巧-试吃', category: 'product' },
  'nama_sample::榛子生巧': { productCategoryName: '生巧克力', itemName: '榛子生巧-试吃', category: 'product' },

  // 7. 巧克力豆（6 项 -> ProductCategory = 巧克力豆）
  'choco_bean::爆酸豆': { productCategoryName: '巧克力豆', itemName: '巧克力豆.爆酸豆', category: 'product' },
  'choco_bean::泰奶麻薯': { productCategoryName: '巧克力豆', itemName: '巧克力豆.泰奶麻薯', category: 'product' },
  'choco_bean::青苹果益生菌': { productCategoryName: '巧克力豆', itemName: '巧克力豆.青苹果益生菌', category: 'product' },
  'choco_bean::山核桃': { productCategoryName: '巧克力豆', itemName: '巧克力豆.山核桃', category: 'product' },
  'choco_bean::原粒杏仁': { productCategoryName: '巧克力豆', itemName: '巧克力豆.原粒杏仁', category: 'product' },
  'choco_bean::百香果凤梨': { productCategoryName: '巧克力豆', itemName: '巧克力豆.百香果凤梨', category: 'product' },
})

export const DEFAULT_TARGET_STOCK_BY_CATEGORY = Object.freeze({
  candy_box: 1,
  gift_box: 1,
  ice_cream: 1,
  nama: 1,
  nama_sample: 1,
  choco_bean: 1,
  senxing: 1,
  shop_12: 1,
})

export function defaultTargetStockForItem(categoryCode, itemName, inputType = 'integer') {
  if (inputType === 'level') return null
  if (Object.prototype.hasOwnProperty.call(DEFAULT_TARGET_STOCK_BY_CATEGORY, categoryCode)) {
    return DEFAULT_TARGET_STOCK_BY_CATEGORY[categoryCode]
  }
  return 1
}

/** 严格按「规范 ProductCategory 名称 + 精确 InventoryItem.name + transferEnabled=true + category」解析权威 SKU */
function resolveAuthoritativeInventoryItemId(categoryCode, dailyItemName, transferableItems) {
  const spec = AUTHORITATIVE_SKU_MAP[`${categoryCode}::${dailyItemName}`]
  if (!spec || !Array.isArray(transferableItems) || transferableItems.length === 0) return null

  const exactCandidates = transferableItems.filter((row) => (
    row.transferEnabled === true
    && row.name === spec.itemName
    && row.category === spec.category
  ))
  if (exactCandidates.length === 0) return null

  if (spec.productCategoryName !== null) {
    const matched = exactCandidates.find((row) => (row.productCategory?.name || null) === spec.productCategoryName)
    return matched ? matched.id : null
  }

  // spec.productCategoryName === null（仅用于湿巾/纸巾这类未挂 ProductCategory 的活跃调拨物料）
  const fallbackNames = new Set(spec.allowFallbackCategories || [])
  const uncategorized = exactCandidates.find((row) => !row.productCategoryId)
  if (uncategorized) return uncategorized.id
  const fallback = exactCandidates.find((row) => fallbackNames.has(row.productCategory?.name || ''))
  return fallback ? fallback.id : null
}

export const DEFAULT_DAILY_INVENTORY_CATEGORIES = Object.freeze([
  {
    code: 'candy_box',
    name: '糖果-整盒',
    sortOrder: 10,
    showSum: true,
    hintText: '整箱重量在2500g以上都视作1盒，盒子上会以✅标记',
    items: [
      'No.1树莓', 'No.2柠檬', 'No.3百香果', 'No.4橙子',
      'No.5英式伯爵', 'No.6泰式奶茶', 'No.7抹茶', 'No.8榛子',
      'No.9海盐焦糖', 'No.10香草', 'No.11生椰拿铁', 'No.12巧克力',
    ].map((name, i) => ({ name, unit: '盒', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'gift_box',
    name: '礼盒-成品',
    sortOrder: 20,
    showSum: false,
    hintText: '',
    items: [
      '8颗装-方盒', '24颗装', '8颗装-长盒', '12颗装',
    ].map((name, i) => ({ name, unit: '个', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'material',
    name: '物料',
    sortOrder: 30,
    showSum: false,
    hintText: '三档说明：充足(2) / 偏低需补(1) / 缺货(0)；湿巾、口罩、纸巾按包填整数',
    items: [
      ...[
        '8颗装-方盒', '24颗装', '8颗装-长盒', '12颗装',
        '日期贴-背贴', '手提袋', '红丝带', '冰袋',
        '蓝丝带', '保温袋', '封口贴', '散糖袋', '口味卡',
      ].map((name, i) => ({ name, unit: '', inputType: 'level', lowThreshold: 1, sortOrder: (i + 1) * 10 })),
      ...[
        '湿巾', '口罩', '纸巾',
      ].map((name, i) => ({ name, unit: '包', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 14) * 10 })),
    ],
  },
  {
    code: 'ice_cream',
    name: '冰淇淋-整盆',
    sortOrder: 40,
    showSum: true,
    hintText: '',
    items: [
      '黑巧冰淇淋', '草莓冰淇淋', '香草冰淇淋', '柚子冰淇淋',
      '茉莉花茶（北京）', '泰奶', '芒果百香果', '海盐焦糖', '朗姆葡萄',
    ].map((name, i) => ({ name, unit: '盆', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'shop_12',
    name: '12样商店',
    sortOrder: 50,
    showSum: false,
    hintText: '',
    items: [
      // 官舍实测 21 项（隐藏的 67-69 行废弃不迁）
      '白色-香草发圈', '蓝色-海盐发圈',
      '椰椰包-奶油黄', '椰椰包-薄荷绿', '椰椰包-绝绝紫', '椰椰包-派对红',
      '牛仔帽包', '甜筒小挂包', '原创手链', '小丑陶瓷杯',
      '硅胶收纳包', '竹纤维盘', '逐梦烛台', '小草耳机包',
      '小丑玻璃杯', '糖葫芦万年历', '三角巾',
      '毛绒包-白', '毛绒包-黑', '猫猫围脖', '抽绳包',
      // 通盈实测额外专有 8 项（通盈该大类默认关闭，管理员可随时开启）
      '汉堡眼罩', '艺术家手链', '小丑鞋包挂件',
      '小山挂件-棕', '小山挂件-灰', '墨镜夹', '手机壳', '手机支架',
    ].map((name, i) => ({ name, unit: '个', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'senxing',
    name: '森醒',
    sortOrder: 60,
    showSum: false,
    hintText: '',
    items: [
      { name: '青梅威士忌', unit: '瓶' },
      { name: '乌梅威士忌', unit: '瓶' },
      { name: '青梅金酒', unit: '瓶' },
      { name: 'Mini Pocket Set', unit: '套' },
      { name: '樱花威士忌', unit: '瓶' },
      { name: '紫苏威士忌', unit: '瓶' },
      { name: '佛手柑威士忌', unit: '瓶' },
    ].map((it, i) => ({ ...it, inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'nama',
    name: '生巧',
    sortOrder: 70,
    showSum: true,
    hintText: '',
    items: [
      '92%生巧', '柚子生巧', '抹茶生巧', '茉莉花茶生巧', '榛子生巧',
    ].map((name, i) => ({ name, unit: '盒', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'nama_sample',
    name: '生巧试吃',
    sortOrder: 80,
    showSum: true,
    hintText: '',
    items: [
      '92%生巧', '柚子生巧', '抹茶生巧', '茉莉花茶生巧', '榛子生巧',
    ].map((name, i) => ({ name, unit: '盒', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
  {
    code: 'choco_bean',
    name: '巧克力豆',
    sortOrder: 90,
    showSum: true,
    hintText: '',
    items: [
      '爆酸豆', '泰奶麻薯', '青苹果益生菌', '山核桃', '原粒杏仁', '百香果凤梨',
    ].map((name, i) => ({ name, unit: '罐', inputType: 'integer', lowThreshold: 0, sortOrder: (i + 1) * 10 })),
  },
])

const GUANSHE_SHOP12_SET = new Set([
  '白色-香草发圈', '蓝色-海盐发圈',
  '椰椰包-奶油黄', '椰椰包-薄荷绿', '椰椰包-绝绝紫', '椰椰包-派对红',
  '牛仔帽包', '甜筒小挂包', '原创手链', '小丑陶瓷杯',
  '硅胶收纳包', '竹纤维盘', '逐梦烛台', '小草耳机包',
  '小丑玻璃杯', '糖葫芦万年历', '三角巾',
  '毛绒包-白', '毛绒包-黑', '猫猫围脖', '抽绳包',
])

const TONGYING_SHOP12_SET = new Set([
  '白色-香草发圈', '蓝色-海盐发圈', '椰椰包-奶油黄', '汉堡眼罩',
  '椰椰包-绝绝紫', '艺术家手链', '小丑鞋包挂件',
  '小山挂件-棕', '小山挂件-灰', '墨镜夹', '三角巾',
  '抽绳包', '猫猫围脖', '手机壳', '手机支架', '甜筒小挂包',
])

const CORE_SIX_CATEGORIES = new Set(['candy_box', 'gift_box', 'material', 'nama', 'nama_sample', 'choco_bean'])

/** 判定某门店对指定(categoryCode, itemName)的默认初始化状态：null 表示不建关联，true/false 表示 enabled */
function defaultStoreItemState(storeKey, categoryCode, itemName) {
  if (storeKey === 'guanshe') {
    if (categoryCode === 'material' && itemName === '保温袋') return null
    if (categoryCode === 'shop_12') return GUANSHE_SHOP12_SET.has(itemName) ? true : null
    return true
  }
  if (storeKey === 'tongying') {
    if (CORE_SIX_CATEGORIES.has(categoryCode)) return true
    // 通盈实测 7 大类中的 12样商店几乎全空，按拍板口径默认关闭（后台可随时开启）
    if (categoryCode === 'shop_12' && TONGYING_SHOP12_SET.has(itemName)) return false
    return null
  }
  // 西单、朝外及其他未来新门店：默认按精简 6 大类初始化（48 项）
  if (CORE_SIX_CATEGORIES.has(categoryCode)) return true
  return null
}

/** 幂等初始化每日盘点分类、品项主库与门店配置（优先按固定主键查找；已存在绝不覆盖管理员改名/解绑等配置） */
export async function ensureDailyInventoryTemplates(db = prisma) {
  if (db === prisma && !dbReady()) return

  // 一次性查询所有已开启调拨的商品中心 SKU（空库环境下安全降级为空数组）
  const [transferableItems, existingBoundCount, existingTargetCount] = await Promise.all([
    db.inventoryItem.findMany({
      where: {
        transferEnabled: true,
        category: { in: ['product', 'material'] },
      },
      select: {
        id: true,
        name: true,
        category: true,
        transferEnabled: true,
        productCategoryId: true,
        productCategory: { select: { name: true } },
      },
    }),
    db.dailyInventoryItem.count({ where: { inventoryItemId: { not: null } } }),
    db.dailyInventoryItem.count({ where: { targetStock: { not: null } } }),
  ])
  // 仅在全库尚未完成首次 SKU/安全库存回填时允许对旧项补齐默认值，避免覆盖管理员在后台的主动解绑或清空
  const shouldBackfillSku = existingBoundCount === 0
  const shouldBackfillTarget = existingTargetCount === 0

  const catIdByCode = new Map()
  for (const cat of DEFAULT_DAILY_INVENTORY_CATEGORIES) {
    const catSeedId = `dic-${cat.code}`
    const existing =
      (await db.dailyInventoryCategory.findUnique({ where: { id: catSeedId } }))
      || (await db.dailyInventoryCategory.findUnique({ where: { code: cat.code } }))
    if (existing) {
      catIdByCode.set(cat.code, existing.id)
    } else {
      await db.dailyInventoryCategory.create({
        data: {
          id: catSeedId,
          code: cat.code,
          name: cat.name,
          sortOrder: cat.sortOrder,
          showSum: cat.showSum,
          hintText: cat.hintText,
          isActive: true,
        },
      })
      catIdByCode.set(cat.code, catSeedId)
    }
  }

  const itemList = []
  for (const cat of DEFAULT_DAILY_INVENTORY_CATEGORIES) {
    const categoryId = catIdByCode.get(cat.code)
    for (let idx = 0; idx < cat.items.length; idx += 1) {
      const it = cat.items[idx]
      const seedId = `dii-${cat.code}-${String(idx + 1).padStart(2, '0')}`
      const authoritativeInventoryItemId = resolveAuthoritativeInventoryItemId(cat.code, it.name, transferableItems)
      const defaultTargetStock = defaultTargetStockForItem(cat.code, it.name, it.inputType)
      const existing =
        (await db.dailyInventoryItem.findUnique({ where: { id: seedId } }))
        || (await db.dailyInventoryItem.findUnique({
          where: { categoryId_name: { categoryId, name: it.name } },
        }))
      let itemId
      if (existing) {
        itemId = existing.id
        // 已被管理员改名或全库已完成首次绑定回填时，严格保留管理员现有配置
        if (existing.name === it.name && (shouldBackfillSku || shouldBackfillTarget)) {
          const patch = {}
          if (shouldBackfillSku && existing.inventoryItemId == null && authoritativeInventoryItemId) {
            patch.inventoryItemId = authoritativeInventoryItemId
          }
          if (shouldBackfillTarget && existing.targetStock == null && defaultTargetStock != null) {
            patch.targetStock = defaultTargetStock
          }
          if (Object.keys(patch).length > 0) {
            await db.dailyInventoryItem.update({
              where: { id: existing.id },
              data: patch,
            })
          }
        }
      } else {
        itemId = seedId
        await db.dailyInventoryItem.create({
          data: {
            id: itemId,
            categoryId,
            name: it.name,
            unit: it.unit,
            inputType: it.inputType,
            lowThreshold: it.lowThreshold,
            targetStock: defaultTargetStock,
            inventoryItemId: authoritativeInventoryItemId,
            sortOrder: it.sortOrder,
            isActive: true,
          },
        })
      }
      itemList.push({ id: itemId, categoryCode: cat.code, name: it.name })
    }
  }

  const storeKeys = Object.keys(STORE_EARLIEST_TIMES)
  for (const storeKey of storeKeys) {
    const cfgSeedId = `disc-${storeKey}`
    const existingCfg =
      (await db.dailyInventoryStoreConfig.findUnique({ where: { id: cfgSeedId } }))
      || (await db.dailyInventoryStoreConfig.findUnique({ where: { storeKey } }))
    if (!existingCfg) {
      await db.dailyInventoryStoreConfig.create({
        data: {
          id: cfgSeedId,
          storeKey,
          earliestTime: STORE_EARLIEST_TIMES[storeKey],
        },
      })
    }
    const existingLinks = await db.dailyInventoryStoreItem.findMany({
      where: { storeKey },
      select: { itemId: true },
    })
    const linkedSet = new Set(existingLinks.map((row) => row.itemId))
    const toCreate = []
    for (const item of itemList) {
      if (linkedSet.has(item.id)) continue
      const enabled = defaultStoreItemState(storeKey, item.categoryCode, item.name)
      if (enabled === null) continue
      toCreate.push({
        id: `disi-${storeKey}-${item.id}`,
        storeKey,
        itemId: item.id,
        enabled,
      })
    }
    if (toCreate.length > 0) {
      await db.dailyInventoryStoreItem.createMany({ data: toCreate, skipDuplicates: true })
    }
  }
}

/** 为未来动态新增门店按默认精简 6 大类补齐配置（仅首次访问且该店尚无配置时调用） */
export async function ensureStoreDailyInventoryInitialized(storeKey, db = prisma) {
  if (!storeKey) return
  const existingCfg = await db.dailyInventoryStoreConfig.findUnique({ where: { storeKey } })
  if (!existingCfg) {
    await db.dailyInventoryStoreConfig.create({
      data: {
        id: `disc-${storeKey}`,
        storeKey,
        earliestTime: STORE_EARLIEST_TIMES[storeKey] || '21:45',
      },
    })
  }
  const existingCount = await db.dailyInventoryStoreItem.count({ where: { storeKey } })
  if (existingCount > 0) return
  const items = await db.dailyInventoryItem.findMany({
    where: { isActive: true },
    include: { category: { select: { code: true } } },
  })
  const toCreate = []
  for (const item of items) {
    const enabled = defaultStoreItemState(storeKey, item.category?.code, item.name)
    if (enabled === null) continue
    toCreate.push({
      id: `disi-${storeKey}-${item.id}`,
      storeKey,
      itemId: item.id,
      enabled,
    })
  }
  if (toCreate.length > 0) {
    await db.dailyInventoryStoreItem.createMany({ data: toCreate, skipDuplicates: true })
  }
}
