/**
 * ONLINE-CATALOG-ADMIN-001
 *
 * OS-side management authority for the MiniProgram catalog.
 *
 * Postgres owns the editable profile; the CloudBase `products` collection is a
 * published read model consumed by the existing `catalog` cloud function. This
 * module never changes the MiniProgram read path and never writes CloudBase
 * directly during a page save — publishing is an explicit, auditable action.
 */
import crypto from 'node:crypto'
import { Router } from 'express'
import { Prisma } from '@prisma/client'
import { prisma, dbReady } from './pg.js'
import { httpError, parseCents } from './pos-core.js'
import { isV2BuyGiftDoc, buyGiftWriteDecision, buyGiftV2Summary, BUY_GIFT_V2_READ_ONLY_REASON } from './buy-gift-guard.js'
import { hasModuleAccess, isSuperUser, MODULE_KEYS, MP_CONSOLE_MODULE_KEYS, canManageMpConsoleAccess, hasMpConsoleAccess, mpConsoleModulesOf, normalizeAccountPermissions } from '../shared/accountPermissions.js'
import { getOnlineCatalogPublisher, buildProductDoc, checksum } from './online-catalog-publisher.js'
import { enumerateOnlineSkus } from './online-catalog-coverage.js'
import { createOnlineFulfillment } from './online-fulfillment.js'
import { registerWechatShipping, uploadLegacyShipping } from './online-console-bridge.js'
import { shipLegacyArchiveOrder, syncLegacyWechatShipping } from './mini-program-legacy-shipping.js'
import { withDisplayMedia, withDisplayMediaOne, resolveTempUrls, getCloudBaseClient } from './online-catalog-media.js'
import { syncOrderArchive, normalizeArchiveGifts } from './order-archive-sync.js'
import { uploadCatalogImage } from './online-catalog-upload.js'
import { DEFAULT_BANNERS } from './online-banner-defaults.js'
import { normalizeCouponTemplate, newCouponTemplateId, serializeCouponTemplate } from './mini-program-coupons.js'

export const ONLINE_CATALOG_NAMESPACE = 'cloudbase-miniprogram'
export const ONLINE_CATALOG_STATUSES = ['DRAFT', 'ON', 'OFF']

const COUPON_SOURCE_LABELS_HINT = {
  newcomer: '新人券',
  campaign: '活动券',
  repurchase: '首单复购券',
  share: '分享券',
  'repurchase-code': '复购码券',
  manual: '后台手动发放',
}

const wrap = (handler) => async (req, res) => {
  try {
    await handler(req, res)
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return res.status(409).json({ error: '商品名称、SKU 或小程序商品 ID 已存在' })
    }
    const status = error.status || 500
    if (status >= 500) console.error('[online-catalog]', error)
    res.status(status).json({ error: error.message || '服务器错误' })
  }
}

function requireCatalogManager(user) {
  if (!user || (!isSuperUser(user) && !(user.role === 'manager' && hasModuleAccess(user, MODULE_KEYS.PRODUCT_CENTER)))) {
    throw httpError('无权限', 403)
  }
}

/**
 * 小程序管理台模块门控：传入多个模块键时命中任意一个即放行。
 * 授权来自 User.permissions.mpConsole（开发者分配），角色默认见 normalizeMpConsole。
 */
function requireConsole(user, ...modules) {
  if (!modules.some((key) => hasMpConsoleAccess(user, key))) {
    throw httpError('该功能尚未授权给当前账号', 403)
  }
}

function requireConsoleEntry(user) {
  const modules = mpConsoleModulesOf(user)
  if (!MP_CONSOLE_MODULE_KEYS.some((key) => modules[key] === true)) {
    throw httpError('当前账号没有小程序管理台权限', 403)
  }
}

export function text(value, max, label, required = false) {
  const result = String(value ?? '').trim()
  if (required && !result) throw httpError(`请填写${label}`)
  if (result.length > max) throw httpError(`${label}不能超过 ${max} 个字符`)
  return result
}

export function integer(value, label, { min = -999999, max = 999999, fallback = 0 } = {}) {
  if (value === '' || value === null || value === undefined) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < min || number > max) throw httpError(`${label}必须是 ${min} 至 ${max} 的整数`)
  return number
}

export function yuanToCentsValue(value, label = '金额') {
  const input = String(value ?? '').trim()
  if (!/^\d+(\.\d{1,2})?$/.test(input)) throw httpError(`${label}格式不正确`)
  const [yuan, decimal = ''] = input.split('.')
  const cents = BigInt(yuan) * 100n + BigInt(decimal.padEnd(2, '0') || '0')
  if (cents > 99999999999n) throw httpError(`${label}超出允许范围`)
  return cents
}

export function priceCentsFrom(body, label = '线上售价') {
  if (body.priceCents !== undefined && body.priceCents !== null && body.priceCents !== '') {
    return parseCents(body.priceCents, label)
  }
  if (body.price !== undefined && body.price !== null && body.price !== '') {
    return yuanToCentsValue(body.price, label)
  }
  return null
}

export function hasPriceInput(body) {
  const source = body && typeof body === 'object' ? body : {}
  return (source.priceCents !== undefined && source.priceCents !== null && source.priceCents !== '') ||
    (source.price !== undefined && source.price !== null && source.price !== '')
}

export function normalizeMedia(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const strings = (list, maxItems, label) => {
    if (list === undefined || list === null) return []
    if (!Array.isArray(list)) throw httpError(`${label}必须是数组`)
    if (list.length > maxItems) throw httpError(`${label}最多 ${maxItems} 张`)
    return list.map((item) => {
      const src = String(item ?? '').trim()
      if (src.length > 600000) throw httpError(`${label}图片过大`)
      if (src && !/^(data:image\/(png|jpe?g|webp|gif);base64,|cloud:\/\/|https:\/\/|\/images\/)/i.test(src)) {
        throw httpError(`${label}图片格式不正确`)
      }
      return src
    }).filter(Boolean)
  }
  const cover = String(source.cover ?? '').trim()
  if (cover.length > 600000) throw httpError('封面图过大')
  if (cover && !/^(data:image\/(png|jpe?g|webp|gif);base64,|cloud:\/\/|https:\/\/|\/images\/)/i.test(cover)) {
    throw httpError('封面图格式不正确')
  }
  return {
    cover,
    gallery: strings(source.gallery, 9, '轮播图'),
    detail: strings(source.detail, 20, '详情图'),
  }
}

export function normalizeMpId(value, required = false) {
  const id = String(value ?? '').trim()
  if (!id) {
    if (required) throw httpError('请填写小程序商品 ID')
    return ''
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw httpError('小程序商品 ID 只能使用小写字母、数字、下划线和短横线')
  return id
}

/** Deterministic SKU identity used by orders/online-catalog.js for single, combo, and variant products. */
export function onlineSkuId(mpId, choices = null) {
  let normalized = null
  if (Array.isArray(choices)) {
    normalized = choices.slice().sort()
  } else if (choices && typeof choices === 'object' && typeof choices.variantId === 'string' && choices.variantId.trim()) {
    normalized = { variantId: choices.variantId.trim() }
  }
  return 'sku-' + crypto.createHash('sha256')
    .update(JSON.stringify([mpId, normalized]))
    .digest('hex')
}

export const VARIANT_MAX_COUNT = 30
const VARIANT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const VARIANT_IMAGE_RE = /^(data:image\/(png|jpe?g|webp|gif);base64,|cloud:\/\/|https:\/\/|\/images\/)/i

/** 校验并归一化多规格子款式数组 */
export function normalizeVariants(value, { combo = null } = {}) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw httpError('多规格列表必须是数组')
  if (!value.length) return []
  if (combo) throw httpError('组合商品不能同时配置多规格子款式')
  if (value.length > VARIANT_MAX_COUNT) throw httpError(`多规格最多 ${VARIANT_MAX_COUNT} 个`)

  const seenIds = new Set()
  const seenLabels = new Set()
  const seenItems = new Set()

  const rows = value.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw httpError('规格项格式不正确')
    const rawId = String(raw.id ?? '').trim()
    const id = rawId || `ov-${crypto.randomUUID()}`
    if (!VARIANT_ID_RE.test(id)) throw httpError(`规格 ID 无效：${id}`)
    if (seenIds.has(id)) throw httpError(`规格 ID 重复：${id}`)
    seenIds.add(id)

    const label = text(raw.label, 30, '规格展示名', true)
    if (seenLabels.has(label)) throw httpError(`规格展示名重复：${label}`)
    seenLabels.add(label)

    const inventoryItemId = text(raw.inventoryItemId, 120, '绑定 OS 商品', true)
    if (seenItems.has(inventoryItemId)) throw httpError(`同一 OS SKU 不能重复绑定到多个规格：${label}`)
    seenItems.add(inventoryItemId)

    let priceCents = null
    if (raw.priceCents !== undefined && raw.priceCents !== null && raw.priceCents !== '') {
      priceCents = parseCents(raw.priceCents, `规格「${label}」售价`)
    } else if (raw.price !== undefined && raw.price !== null && raw.price !== '') {
      priceCents = yuanToCentsValue(raw.price, `规格「${label}」售价`)
    }
    if (priceCents !== null && priceCents <= 0n) {
      throw httpError(`规格「${label}」售价必须大于 0`)
    }

    const image = String(raw.image ?? '').trim()
    if (image.length > 600000) throw httpError(`规格「${label}」缩略图过大`)
    if (image && !VARIANT_IMAGE_RE.test(image)) throw httpError(`规格「${label}」缩略图格式不正确`)

    return {
      id,
      label,
      inventoryItemId,
      priceCents,
      image,
      sortOrder: integer(raw.sortOrder !== undefined ? raw.sortOrder : idx, '规格排序'),
      isActive: raw.isActive !== false,
    }
  })

  if (!rows.some((r) => r.isActive)) {
    throw httpError('多规格商品至少需要保留 1 个启用中的规格')
  }
  return rows.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
}

/** 同步多规格商品的 online_product_policies（不删历史单品 policy，停用规格自动 disable） */
export async function syncVariantPolicies(tx, { mpId, variants, enabled, userId }) {
  const activeVariants = (variants || []).filter((v) => v && v.isActive !== false)
  const base = { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: mpId }
  const activeSkuIds = []

  for (const v of activeVariants) {
    const externalSkuId = onlineSkuId(mpId, { variantId: v.id })
    activeSkuIds.push(externalSkuId)
    await tx.onlineProductPolicy.upsert({
      where: { namespace_externalProductId_externalSkuId: { ...base, externalSkuId } },
      update: { productId: v.inventoryItemId, enabled: Boolean(enabled), updatedById: userId },
      create: {
        id: `opp-${crypto.randomUUID()}`,
        ...base,
        externalSkuId,
        productId: v.inventoryItemId,
        enabled: Boolean(enabled),
        updatedById: userId,
      },
    })
  }

  // 停用已被移除或关闭的规格 policy（保留无规格单品 policy 供旧版小程序兼容）
  const baseSingleSkuId = onlineSkuId(mpId, null)
  const keepSkuIds = [...activeSkuIds, baseSingleSkuId]
  await tx.onlineProductPolicy.updateMany({
    where: { ...base, externalSkuId: { notIn: keepSkuIds } },
    data: { enabled: false, updatedById: userId },
  })
  return activeSkuIds
}

const MP_ID_PREFIX = {
  '生巧克力': 'c',
  '糖果': 's',
  '糖果-礼盒': 'g',
  '巧克力豆': 'b',
}

export async function suggestMpId(tx, categoryName) {
  const prefix = MP_ID_PREFIX[categoryName] || 'p'
  const rows = await tx.onlineProductProfile.findMany({
    where: { mpId: { startsWith: prefix } },
    select: { mpId: true },
  })
  let max = 0
  for (const row of rows) {
    const match = row.mpId.match(new RegExp(`^${prefix}(\\d+)$`))
    if (match) max = Math.max(max, Number(match[1]))
  }
  let next = max + 1
  while (rows.some((row) => row.mpId === `${prefix}${next}`)) next += 1
  return `${prefix}${next}`
}

/** 枚举某个组合商品的全部可售 SKU（与结算侧同一套规则） */
export function comboSkus(mpId, combo) {
  const flavors = (combo?.flavorIds || []).map((id) => ({ id, status: 'on', combo: null }))
  const rows = enumerateOnlineSkus([{ id: mpId, status: 'on', combo }, ...flavors])
  return rows.filter((row) => row.productId === mpId).map((row) => row.skuId)
}

export const COMBO_MAX_SKUS = 500

/**
 * 组合商品每次保存都重建 SKU 映射：新增组合全部可用，被删掉的口味组合则停用。
 * 结算侧（online-checkout）按 externalSkuId 精确查映射，缺一条就 CATALOG_MAPPING_REQUIRED。
 */
export async function syncComboPolicies(tx, { mpId, combo, productId, enabled, userId }) {
  const skuIds = comboSkus(mpId, combo)
  if (!skuIds.length) throw httpError('该组合配置没有任何可售搭配，请检查口味与口味数')
  if (skuIds.length > COMBO_MAX_SKUS) throw httpError(`组合搭配超过 ${COMBO_MAX_SKUS} 种，请减少口味或口味数`)
  const base = { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: mpId }
  await tx.onlineProductPolicy.createMany({
    data: skuIds.map((externalSkuId) => ({
      id: `opp-${crypto.randomUUID()}`,
      ...base,
      externalSkuId,
      productId,
      enabled,
      updatedById: userId,
    })),
    skipDuplicates: true,
  })
  await tx.onlineProductPolicy.updateMany({
    where: { ...base, externalSkuId: { in: skuIds } },
    data: { productId, enabled, updatedById: userId },
  })
  await tx.onlineProductPolicy.updateMany({
    where: { ...base, externalSkuId: { notIn: skuIds } },
    data: { enabled: false, updatedById: userId },
  })
  return skuIds.length
}

export const COMBO_MAX_SLOTS = 12
export const COMBO_MAX_FLAVORS = 24

/**
 * 校验并归一化组合配置。槽位/口味范围由管理页维护；unitPriceCent 永远由线上价派生，
 * 不接受前端传入（避免和 priceCents 打架）。
 */
export function normalizeComboInput(value, { priceCents = null, mpId = '' } = {}) {
  if (value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw httpError('组合配置格式不正确')
  const slots = integer(value.slots, '每盒口味数', { min: 1, max: COMBO_MAX_SLOTS })
  if (typeof value.repeat !== 'boolean') throw httpError('组合配置缺少「可否重复选」')
  if (!Array.isArray(value.flavorIds)) throw httpError('请选择可选口味')
  const flavorIds = [...new Set(value.flavorIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
  if (!flavorIds.length) throw httpError('组合商品至少要有 1 个可选口味')
  if (flavorIds.length > COMBO_MAX_FLAVORS) throw httpError(`可选口味最多 ${COMBO_MAX_FLAVORS} 个`)
  if (mpId && flavorIds.includes(mpId)) throw httpError('组合商品不能把自己选为口味')
  if (!value.repeat && slots > flavorIds.length) {
    throw httpError('不允许重复选口味时，每盒口味数不能超过可选口味数量')
  }
  const unitPriceCent = priceCents === null || priceCents === undefined ? null : Number(priceCents)
  return { slots, repeat: value.repeat, flavorIds, ...(unitPriceCent === null ? {} : { unitPriceCent }) }
}

/** 口味必须是已存在的线上商品，且处于上架状态；否则小程序端会枚举不出组合 */
export async function assertComboFlavors(client, combo, selfMpId) {
  if (!combo) return
  const ids = combo.flavorIds.filter((id) => id !== selfMpId)
  if (!ids.length) throw httpError('请至少选择 1 个口味商品')
  const rows = await client.onlineProductProfile.findMany({ where: { mpId: { in: ids } }, select: { mpId: true, status: true, combo: true } })
  const found = new Map(rows.map((row) => [row.mpId, row]))
  const missing = ids.filter((id) => !found.has(id))
  if (missing.length) throw httpError(`口味商品不存在：${missing.join('、')}`)
  const nested = ids.filter((id) => found.get(id)?.combo)
  if (nested.length) throw httpError(`口味不能是组合商品：${nested.join('、')}`)
  const offline = ids.filter((id) => found.get(id)?.status !== 'ON')
  if (offline.length) throw httpError(`口味商品未上架：${offline.join('、')}`)
}

export function productProfileData(body, { existing = null, item = null } = {}) {
  const status = String(body.status ?? existing?.status ?? 'DRAFT').toUpperCase()
  if (!ONLINE_CATALOG_STATUSES.includes(status)) throw httpError('状态只能是 DRAFT、ON 或 OFF')
  // 空字符串视同“未填写”：新建时默认跟随 POS 售价，编辑时保留原线上价。
  // 前端表单始终会带上 price: ''，若按“已提供”处理会把新商品的上架价变成 null。
  const priceCents = hasPriceInput(body)
    ? priceCentsFrom(body, '线上售价')
    : priceCentsFrom({ priceCents: existing?.priceCents ?? item?.salePriceCents ?? null }, '线上售价')
  if (status === 'ON' && (priceCents === null || priceCents <= 0n)) throw httpError('上架前请填写大于 0 的线上售价')
  // 组合商品一旦建成，直接清空会让小程序端失去口味选择器；要停售请改用下架
  if (body.combo === null && existing?.combo) throw httpError('组合商品不能直接取消组合，请改用下架')
  return {
    title: text(body.title !== undefined ? body.title : existing?.title || item?.name || '', 50, '线上标题', status === 'ON'),
    subtitle: text(body.subtitle !== undefined ? body.subtitle : existing?.subtitle || '', 80, '副标题'),
    spec: text(body.spec !== undefined ? body.spec : existing?.spec || item?.spec || '', 60, '规格'),
    unit: text(body.unit !== undefined ? body.unit : existing?.unit || item?.unit || '份', 20, '单位'),
    priceCents,
    shelfLife: text(body.shelfLife !== undefined ? body.shelfLife : existing?.shelfLife || '', 40, '保质期'),
    storage: text(body.storage !== undefined ? body.storage : existing?.storage || '', 40, '保存方式'),
    media: normalizeMedia(body.media !== undefined ? body.media : existing?.media || {}),
    combo: body.combo !== undefined
      ? normalizeComboInput(body.combo, {
        priceCents: priceCents ?? existing?.combo?.unitPriceCent ?? null,
        mpId: String(body.mpId ?? existing?.mpId ?? '').trim(),
      })
      : (existing?.combo ?? null),
    sortOrder: integer(body.sortOrder !== undefined ? body.sortOrder : existing?.sortOrder ?? 0, '排序'),
    status,
  }
}

export function serializeProfile(profile) {
  if (!profile) return null
  return {
    id: profile.id,
    inventoryItemId: profile.inventoryItemId,
    mpId: profile.mpId,
    onlineCategoryId: profile.onlineCategoryId,
    title: profile.title,
    subtitle: profile.subtitle,
    spec: profile.spec,
    unit: profile.unit,
    priceCents: profile.priceCents === null || profile.priceCents === undefined ? null : String(profile.priceCents),
    shelfLife: profile.shelfLife,
    storage: profile.storage,
    media: profile.media || {},
    combo: profile.combo || null,
    variants: Array.isArray(profile.variants)
      ? profile.variants.map((v) => ({
        id: v.id,
        profileId: v.profileId,
        inventoryItemId: v.inventoryItemId,
        label: v.label,
        priceCents: v.priceCents === null || v.priceCents === undefined ? null : String(v.priceCents),
        image: v.image || '',
        sortOrder: v.sortOrder ?? 0,
        isActive: v.isActive !== false,
        item: v.inventoryItem ? {
          id: v.inventoryItem.id,
          name: v.inventoryItem.name,
          sku: v.inventoryItem.sku,
          salePriceCents: v.inventoryItem.salePriceCents === null ? null : String(v.inventoryItem.salePriceCents),
          isActive: v.inventoryItem.isActive,
        } : null,
      }))
      : [],
    sortOrder: profile.sortOrder,
    status: profile.status,
    publishState: profile.publishState,
    publishedVersion: profile.publishedVersion,
    publishedAt: profile.publishedAt,
    lastError: profile.lastError,
    version: profile.version,
    updatedAt: profile.updatedAt,
    category: profile.category ? {
      id: profile.category.id,
      name: profile.category.name,
      sortOrder: profile.category.sortOrder,
      isActive: profile.category.isActive,
      meta: profile.category.meta || {},
    } : null,
    item: profile.inventoryItem ? {
      id: profile.inventoryItem.id,
      name: profile.inventoryItem.name,
      sku: profile.inventoryItem.sku,
      salePriceCents: profile.inventoryItem.salePriceCents === null ? null : String(profile.inventoryItem.salePriceCents),
      costPriceCents: profile.inventoryItem.costPriceCents === null ? null : String(profile.inventoryItem.costPriceCents),
      unit: profile.inventoryItem.unit,
      spec: profile.inventoryItem.spec,
      isActive: profile.inventoryItem.isActive,
    } : null,
  }
}

function previewMedia(media) {
  const summarize = (value) => (typeof value === 'string' && /^data:image\//i.test(value)
    ? `[embedded image ${Math.round(value.length / 1024)}KB]`
    : value)
  const source = media && typeof media === 'object' ? media : {}
  return {
    cover: summarize(source.cover || ''),
    gallery: Array.isArray(source.gallery) ? source.gallery.map(summarize) : [],
    detail: Array.isArray(source.detail) ? source.detail.map(summarize) : [],
  }
}

const profileInclude = {
  category: true,
  inventoryItem: true,
  variants: {
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    include: { inventoryItem: true },
  },
}

async function loadProfile(id) {
  const profile = await prisma.onlineProductProfile.findUnique({ where: { id }, include: profileInclude })
  if (!profile) throw httpError('线上商品不存在', 404)
  return profile
}

/**
 * 发布前阻断：组合商品的口味必须全部「在架」。
 * - DB 侧：口味档案存在、status=ON、本身不是组合；
 * - 线上侧：CloudBase 文档存在且 status=on（否则小程序端根本选不到该口味）。
 */
export async function assertComboOnShelf(profile, { docs = null, client = prisma, readCatalog = null } = {}) {
  if (!profile?.combo) return
  await assertComboFlavors(client, profile.combo, profile.mpId)
  const catalog = docs || (readCatalog ? await readCatalog() : [])
  const byId = new Map((catalog || []).map((doc) => [doc.id, doc]))
  const offline = []
  for (const id of profile.combo.flavorIds) {
    if (id === profile.mpId) continue
    const doc = byId.get(id)
    if (!doc || doc.status !== 'on') offline.push(`${id}${doc?.name ? `（${doc.name}）` : ''}`)
  }
  if (offline.length) {
    throw httpError(`发布前检查未通过：口味商品未在架 ${offline.join('、')}，请先上架后再发布`, 409)
  }
}

async function publishOne(profile, { catalogDocs = null } = {}) {
  const publisher = await getOnlineCatalogPublisher()
  const category = profile.category
  if (!category) throw httpError('请先选择线上分类', 409)
  if (!category.isActive) throw httpError('分类已停用，不能发布', 409)
  if (!profile.inventoryItem || profile.inventoryItem.isActive !== true) throw httpError('对应 OS 商品未启用，不能发布', 409)
  await assertComboOnShelf(profile, { docs: catalogDocs, readCatalog: () => publisher.readAllProducts() })

  const categories = await prisma.onlineCategory.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
  await publisher.publishCategories(categories)
  const result = await publisher.publishProduct({ profile, category, item: profile.inventoryItem })
  await prisma.onlineProductProfile.update({
    where: { id: profile.id },
    data: {
      publishState: 'PUBLISHED',
      publishedVersion: profile.version,
      publishedAt: new Date(),
      lastError: '',
    },
  })
  return result
}

/**
 * 导入时定位 OS 商品：优先用已有的 SKU 映射反查（权威），再退回名称精确匹配。
 * 线上名与 OS 名经常不完全一致（如「Balls-礼盒」vs「Balls 自选四款礼盒」），
 * 只靠名称会漏收编。
 */
export async function findImportItem(client, doc) {
  const policy = await client.onlineProductPolicy.findFirst({
    where: { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: doc.id, enabled: true },
  })
  if (policy?.productId) {
    const byPolicy = await client.inventoryItem.findUnique({ where: { id: policy.productId } })
    if (byPolicy) return byPolicy
  }
  return client.inventoryItem.findFirst({ where: { name: String(doc.name || '').trim(), category: 'product' } })
}

export const onlineCatalogRouter = Router()

onlineCatalogRouter.get('/online-catalog/status', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsoleEntry(req.user)
  const [categories, products] = await Promise.all([
    prisma.onlineCategory.count(),
    prisma.onlineProductProfile.count(),
  ])
  res.json({
    ok: true,
    cloudbase: {
      configured: Boolean(process.env.TCB_ENV_ID && process.env.TCB_SECRET_ID && process.env.TCB_SECRET_KEY),
      envId: String(process.env.TCB_ENV_ID || ''),
    },
    counts: { categories, products },
  })
}))

// 图片先入云存储，档案里只存 cloud:// 文件 ID（不再把 base64 写进库）
onlineCatalogRouter.post('/online-catalog/uploads', wrap(async (req, res) => {
  requireConsole(req.user, 'products')
  const { fileId, cloudPath, size } = await uploadCatalogImage(req.body && req.body.data)
  const lookup = await resolveTempUrls([fileId])
  res.status(201).json({ ok: true, fileId, cloudPath, size, url: lookup[fileId] || '' })
}))

function maskOrderRef(orderNo, payNo) {
  const raw = String(orderNo || payNo || '').trim()
  if (!raw) return '—'
  if (raw.length <= 6) return `***${raw.slice(-4)}`
  return `${raw.slice(0, 4)}***${raw.slice(-4)}`
}

export async function buildOnlineCatalogOverview(user, db = prisma) {
  requireConsole(user, 'overview')
  const now = new Date()
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
  const todayStart = new Date(now)
  todayStart.setHours(0, 0, 0, 0)
  // 净成交：已支付且未整单退款
  const settledWhere = (from) => ({ paidAt: { gte: from }, status: { not: 'REFUNDED' } })

  const [
    productTotal,
    productOn,
    productDraft,
    productFailed,
    last7,
    today,
    refundPending,
    refundTotal,
    paidRows,
    shippedRows,
    archiveLast7,
    archiveToday,
    archivePending,
    archiveMeta,
    archiveGrouped,
  ] = await Promise.all([
    db.onlineProductProfile.count(),
    db.onlineProductProfile.count({ where: { status: 'ON' } }),
    db.onlineProductProfile.count({ where: { status: 'DRAFT' } }),
    db.onlineProductProfile.count({ where: { publishState: 'FAILED' } }),
    db.onlineSettlement.aggregate({ where: settledWhere(since), _count: { _all: true }, _sum: { totalCents: true } }),
    db.onlineSettlement.aggregate({ where: settledWhere(todayStart), _count: { _all: true }, _sum: { totalCents: true } }),
    db.onlineRefund.count({ where: { status: 'PENDING' } }),
    db.onlineRefund.count(),
    // 只有「已支付且未整单退款」的订单才可能待发货
    db.onlineSettlement.findMany({ where: { paidAt: { not: null }, status: { not: 'REFUNDED' } }, select: { id: true } }),
    db.onlineFulfillmentAuthorization.findMany({ select: { settlementId: true } }),
    // 小程序订单（legacy）在 OS 只读镜像里；概览必须一起算，否则「今日成交额 ¥0」
    // 会和交易分析（已并入归档）自相矛盾。
    db.onlineOrderArchive.aggregate({
      where: { paidAt: { not: null }, createdAt: { gte: since } },
      _count: { _all: true }, _sum: { paidCents: true },
    }),
    db.onlineOrderArchive.aggregate({
      where: { paidAt: { not: null }, createdAt: { gte: todayStart } },
      _count: { _all: true }, _sum: { paidCents: true },
    }),
    db.onlineOrderArchive.count({ where: { status: 'PENDING_SHIPMENT' } }),
    db.onlineOrderArchive.aggregate({ _max: { importedAt: true } }),
    db.onlineOrderArchive.groupBy({ by: ['status'], _count: { _all: true } }),
  ])
  const shippedIds = new Set(shippedRows.map((row) => row.settlementId))
  const pendingFulfillment = paidRows.filter((row) => !shippedIds.has(row.id)).length
  const latestImported = archiveMeta?._max?.importedAt || null

  return {
    ok: true,
    generatedAt: now.toISOString(),
    archiveLatestImportedAt: latestImported ? new Date(latestImported).toISOString() : null,
    archiveByState: Object.fromEntries((archiveGrouped || []).map((g) => [g.status, g._count._all])),
    products: { total: productTotal, on: productOn, draft: productDraft, failed: productFailed },
    orders: {
      last7: last7._count._all + archiveLast7._count._all,
      last7Cents: Number(last7._sum.totalCents || 0) + Number(archiveLast7._sum.paidCents || 0),
      today: today._count._all + archiveToday._count._all,
      todayCents: Number(today._sum.totalCents || 0) + Number(archiveToday._sum.paidCents || 0),
      archiveToday: archiveToday._count._all,
      archiveTodayCents: Number(archiveToday._sum.paidCents || 0),
    },
    fulfillment: { paid: paidRows.length, shipped: shippedIds.size, pending: pendingFulfillment + archivePending },
    refunds: { pending: refundPending, total: refundTotal },
  }
}

// 概览（只读）：商品结构 + 近 7 日与今日成交 + 待处理售后/发货
onlineCatalogRouter.get('/online-catalog/overview', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  res.json(await buildOnlineCatalogOverview(req.user))
}))

// ---------------- 订单（P1，只读 + 发货） ----------------

const ORDER_PAGE_SIZE = 20
/** 邮寄订单发货满 N 天自动视为已完成（派生状态，不写库） */
const ORDER_AUTO_COMPLETE_DAYS = 7
const ORDER_STATE_LABEL = { TO_SHIP: '待发货', SHIPPED: '已发货', COMPLETED: '已完成', REFUNDED: '已退款', CANCELLED: '已取消', PENDING: '待支付' }
const TENDER_LABEL = { WECHAT: '微信支付', SWEET_CARD: '甜意卡', SWEETCARD: '甜意卡' }

export function autoCompleteCutoff(now = Date.now()) {
  return new Date(now - ORDER_AUTO_COMPLETE_DAYS * 24 * 60 * 60 * 1000)
}

/**
 * 订单状态派生（与 orderStateWhere 必须保持同一套规则）：
 * - REFUNDED / CANCELLED 优先；
 * - PAID + 自提授权（PICKUP）→ COMPLETED（取货即完成）；
 * - PAID + 邮寄授权（DELIVERY）→ 发货满 7 天 COMPLETED，未满 SHIPPED；
 * - PAID 无授权 → TO_SHIP；其余 → PENDING。
 */
export function orderStateOf(status, fulfillment) {
  if (status === 'REFUNDED') return 'REFUNDED'
  if (status === 'CANCELLED') return 'CANCELLED'
  if (status === 'PAID') {
    if (!fulfillment) return 'TO_SHIP'
    if (fulfillment.method === 'PICKUP') return 'COMPLETED'
    const shippedAt = fulfillment.createdAt ? new Date(fulfillment.createdAt).getTime() : null
    if (shippedAt && Date.now() - shippedAt >= ORDER_AUTO_COMPLETE_DAYS * 24 * 60 * 60 * 1000) return 'COMPLETED'
    return 'SHIPPED'
  }
  return 'PENDING'
}

/** 与 orderStateOf 同口径的数据库筛选条件（避免取回后在内存里过滤、漏掉窗口外订单） */
export function orderStateWhere(state, cutoff = autoCompleteCutoff()) {
  if (state === 'REFUNDED') return { status: 'REFUNDED' }
  if (state === 'CANCELLED') return { status: 'CANCELLED' }
  if (state === 'PENDING') return { status: { notIn: ['PAID', 'REFUNDED', 'CANCELLED'] } }
  if (state === 'TO_SHIP') return { status: 'PAID', fulfillmentAuthorization: { is: null } }
  if (state === 'SHIPPED') return { status: 'PAID', fulfillmentAuthorization: { method: 'DELIVERY', createdAt: { gt: cutoff } } }
  if (state === 'COMPLETED') {
    return { status: 'PAID', fulfillmentAuthorization: { OR: [{ method: 'PICKUP' }, { method: 'DELIVERY', createdAt: { lte: cutoff } }] } }
  }
  return null
}

/** 搜索词归一化：列表展示的顾客是派生标签「顾客 XXXX」，用户照着搜要去掉前缀才能命中 username */
export function normalizeOrderKeyword(raw) {
  return String(raw || '').replace(/^顾客\s*/i, '').trim()
}

function orderLinesFromSnapshot(snapshot) {
  const lines = Array.isArray(snapshot?.lines) ? snapshot.lines : []
  return lines.map((line) => ({
    name: String(line.name || line.productId || '商品'),
    skuId: String(line.skuId || ''),
    spec: String(line.spec || ''),
    quantity: Number(line.quantity) || 0,
    amountCents: String(line.lineAmountCents ?? line.unitPriceCents ?? '0'),
    comboFlavors: Array.isArray(line.comboFlavors) ? line.comboFlavors : null,
  }))
}

function paymentMethodOf(tenders) {
  const types = [...new Set((tenders || []).filter((tender) => tender.status === 'SUCCEEDED' || tender.status === 'CAPTURED').map((tender) => tender.type))]
  if (!types.length) return '—'
  return types.map((type) => TENDER_LABEL[type] || type).join(' + ')
}

function serializeOrderRow(row, fulfillment) {
  const lines = orderLinesFromSnapshot(row.quote?.snapshot)
  const state = orderStateOf(row.status, fulfillment)
  const refundCents = (row.refunds || []).reduce((sum, refund) => sum + Number(refund.totalCents || 0), 0)
  return {
    id: row.id,
    orderNo: row.externalOrderId || row.id,
    state,
    stateLabel: ORDER_STATE_LABEL[state] || state,
    currency: row.currency,
    totalCents: String(row.totalCents),
    createdAt: row.createdAt,
    paidAt: row.paidAt,
    customer: {
      name: row.user?.displayName
        || (row.user?.username?.startsWith('wx_') ? `顾客 ${String(row.user.username).slice(-4)}` : (row.user?.username || '顾客')),
    },
    payment: paymentMethodOf(row.tenders),
    fulfillment: fulfillment ? {
      method: fulfillment.method,
      carrierCode: fulfillment.carrierCode || '',
      trackingNo: fulfillment.trackingNo || '',
      shippedAt: fulfillment.createdAt,
    } : null,
    refund: refundCents > 0 ? { count: (row.refunds || []).length, totalCents: String(refundCents) } : null,
    lines: lines.slice(0, 3),
    lineCount: lines.reduce((count, line) => count + line.quantity, 0),
  }
}

const orderInclude = {
  user: { select: { id: true, displayName: true, username: true } },
  quote: { select: { snapshot: true } },
  tenders: true,
  refunds: true,
  fulfillmentAuthorization: true,
}

onlineCatalogRouter.get('/online-catalog/orders', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders', 'shipments')
  const keyword = normalizeOrderKeyword(text(req.query.q, 60, '搜索词'))
  const state = text(req.query.state, 20, '状态')
  const page = integer(req.query.page, '页码', { min: 1, max: 1000, fallback: 1 })
  if (state && !ORDER_STATE_LABEL[state]) throw httpError(`未知订单状态：${state}`, 400)

  // 状态筛选下推到数据库（orderStateWhere 与 orderStateOf 同口径），
  // 分页用 count + skip/take——之前「取 300 条再内存过滤分页」会漏掉窗口外订单。
  const conditions = []
  if (keyword) {
    conditions.push({
      OR: [
        { externalOrderId: { contains: keyword } },
        { id: { contains: keyword } },
        { user: { is: { displayName: { contains: keyword } } } },
        { user: { is: { username: { contains: keyword } } } },
      ],
    })
  }
  const stateWhere = state ? orderStateWhere(state) : null
  if (stateWhere) conditions.push(stateWhere)
  const where = conditions.length ? { AND: conditions } : undefined

  const [rows, total] = await Promise.all([
    prisma.onlineSettlement.findMany({
      where,
      include: orderInclude,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * ORDER_PAGE_SIZE,
      take: ORDER_PAGE_SIZE,
    }),
    prisma.onlineSettlement.count({ where }),
  ])
  const orders = rows.map((row) => serializeOrderRow(row, row.fulfillmentAuthorization))

  res.json({
    ok: true,
    total,
    page,
    pageSize: ORDER_PAGE_SIZE,
    orders,
  })
}))

onlineCatalogRouter.get('/online-catalog/orders/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders', 'shipments')
  const row = await prisma.onlineSettlement.findUnique({ where: { id: String(req.params.id) }, include: orderInclude })
  if (!row) throw httpError('订单不存在', 404)
  const fulfillment = await prisma.onlineFulfillmentAuthorization.findUnique({ where: { settlementId: row.id } })
  const summary = serializeOrderRow(row, fulfillment)
  const logistics = fulfillment ? await prisma.onlineLogisticsTrace.findUnique({ where: { settlementId: row.id } }) : null

  const timeline = []
  timeline.push({ at: row.createdAt, label: '订单创建' })
  if (row.paidAt) timeline.push({ at: row.paidAt, label: `支付成功（${summary.payment}）` })
  if (fulfillment) {
    timeline.push({
      at: fulfillment.createdAt,
      label: fulfillment.method === 'PICKUP'
        ? '顾客已取货'
        : `已发货${fulfillment.carrierCode ? ` · ${fulfillment.carrierCode}` : ''}${fulfillment.trackingNo ? ` ${fulfillment.trackingNo}` : ''}`,
    })
    if (fulfillment.method === 'PICKUP') {
      // 自提即完成：取货时间就是完成时间
      timeline.push({ at: fulfillment.createdAt, label: '已完成（自提取货）' })
    } else if (summary.state === 'COMPLETED') {
      const completedAt = new Date(new Date(fulfillment.createdAt).getTime() + ORDER_AUTO_COMPLETE_DAYS * 24 * 60 * 60 * 1000)
      timeline.push({ at: completedAt, label: `已完成（发货满 ${ORDER_AUTO_COMPLETE_DAYS} 天自动确认）` })
    }
  }
  for (const refund of row.refunds || []) {
    timeline.push({ at: refund.createdAt, label: `退款${refund.status === 'SETTLED' ? '已到账' : '处理中'}${refund.totalCents ? ` · ¥${(Number(refund.totalCents) / 100).toFixed(2)}` : ''}` })
  }
  if (row.cancelledAt) timeline.push({ at: row.cancelledAt, label: '订单已取消' })
  timeline.sort((a, b) => new Date(a.at) - new Date(b.at))

  res.json({
    ok: true,
    order: {
      ...summary,
      lines: orderLinesFromSnapshot(row.quote?.snapshot),
      merchandiseCents: String(row.merchandiseCents),
      shippingCents: String(row.shippingCents),
      discountCents: String(row.quote?.snapshot?.discountCents || 0),
      tenders: (row.tenders || []).map((tender) => ({ type: tender.type, label: TENDER_LABEL[tender.type] || tender.type, status: tender.status, amountCents: String(tender.amountCents) })),
      logistics: logistics ? { status: logistics.status, waybillToken: logistics.waybillToken || '', syncedAt: logistics.syncedAt || null } : null,
      timeline,
    },
  })
}))

onlineCatalogRouter.post('/online-catalog/orders/:id/fulfill', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders', 'shipments')
  const body = req.body || {}
  const method = body.method === 'PICKUP' ? 'PICKUP' : 'DELIVERY'
  const carrierCode = method === 'DELIVERY' ? text(body.carrierCode, 40, '物流公司', true) : null
  const trackingNo = method === 'DELIVERY' ? text(body.trackingNo, 80, '运单号', true) : null

  const settlement = await prisma.onlineSettlement.findUnique({ where: { id: String(req.params.id) } })
  if (!settlement) throw httpError('订单不存在', 404)
  if (settlement.status !== 'PAID' || !settlement.paidAt) throw httpError('只有已支付且未退款的订单可以发货', 409)

  // 幂等键由履约内容派生：重复点击 / 网络重试返回同一份授权
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ method, carrierCode, trackingNo })).digest('hex').slice(0, 16)
  const requestKey = `os-${settlement.id}-${fingerprint}`
  const service = createOnlineFulfillment(prisma, { authorize: async () => ({ actorId: req.user.id }) })
  const receipt = await service.authorize({
    settlementId: settlement.id,
    actor: { id: req.user.id },
    requestKey,
    method,
    carrierCode,
    trackingNo,
  })

  // 微信「发货信息管理」登记：复用运行时同一套客户端，失败只记录，不影响发货事实
  let shippingSync = { ok: true, skipped: true }
  try {
    const result = await registerWechatShipping(settlement.id)
    shippingSync = { ok: true, status: result?.status || 'REGISTERED' }
  } catch (error) {
    shippingSync = { ok: false, error: String(error?.message || error).slice(0, 120) }
  }

  res.json({
    ok: true,
    fulfillment: {
      id: receipt.id,
      method: receipt.method,
      carrierCode: receipt.carrierCode || '',
      trackingNo: receipt.trackingNo || '',
      shippedAt: receipt.authorizedAt,
    },
    shippingSync,
  })
}))

// ---------------- 售后（P2，只读台账） ----------------

const REFUND_STATE_LABEL = { PENDING: '处理中', SETTLED: '已到账', FAILED: '失败' }

function serializeRefundRow(row) {
  return {
    id: row.id,
    orderId: row.settlementId,
    orderNo: row.settlement?.externalOrderId || row.settlementId,
    customer: {
      name: row.settlement?.user?.displayName
        || (row.settlement?.user?.username?.startsWith('wx_') ? `顾客 ${String(row.settlement.user.username).slice(-4)}` : (row.settlement?.user?.username || '顾客')),
    },
    status: row.status,
    statusLabel: REFUND_STATE_LABEL[row.status] || row.status,
    totalCents: String(row.totalCents),
    wechatCents: String(row.wechatCents || 0),
    sweetCardCents: String(row.sweetCardCents || 0),
    reason: row.approvalReason || '',
    sequence: row.sequence,
    createdAt: row.createdAt,
  }
}

onlineCatalogRouter.get('/online-catalog/refunds', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'after-sales')
  const status = text(req.query.status, 20, '状态')
  const rows = await prisma.onlineRefund.findMany({
    where: status ? { status } : undefined,
    include: {
      settlement: { select: { externalOrderId: true, totalCents: true, user: { select: { displayName: true, username: true } } } },
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  const settled = rows.filter((row) => row.status === 'SETTLED').length
  const totalCents = rows.reduce((sum, row) => sum + Number(row.totalCents || 0), 0)
  res.json({
    ok: true,
    total: rows.length,
    settled,
    totalCents: String(totalCents),
    refunds: rows.map(serializeRefundRow),
  })
}))

onlineCatalogRouter.get('/online-catalog/refunds/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'after-sales')
  const row = await prisma.onlineRefund.findUnique({
    where: { id: String(req.params.id) },
    include: {
      settlement: {
        select: {
          id: true, externalOrderId: true, totalCents: true, paidAt: true, status: true,
          user: { select: { displayName: true, username: true } },
          quote: { select: { snapshot: true } },
          tenders: true,
        },
      },
    },
  })
  if (!row) throw httpError('退款记录不存在', 404)
  const summary = serializeRefundRow(row)
  const snapshotLines = Array.isArray(row.settlement?.quote?.snapshot?.lines) ? row.settlement.quote.snapshot.lines : []
  res.json({
    ok: true,
    refund: {
      ...summary,
      eligibleCents: String(row.eligibleCents),
      ineligibleCents: String(row.ineligibleCents),
      shippingCents: String(row.shippingCents),
      paidAt: row.settlement?.paidAt || null,
      orderTotalCents: String(row.settlement?.totalCents || 0),
      tenders: (row.settlement?.tenders || []).map((tender) => ({
        type: tender.type,
        label: TENDER_LABEL[tender.type] || tender.type,
        status: tender.status,
        amountCents: String(tender.amountCents),
      })),
      lines: snapshotLines.map((line) => ({
        name: String(line.name || line.productId || '商品'),
        spec: String(line.spec || ''),
        quantity: Number(line.quantity) || 0,
        amountCents: String(line.lineAmountCents ?? line.unitPriceCents ?? '0'),
      })),
    },
  })
}))

// ---------------- 数据（P2，只读聚合） ----------------

/**
 * 把小程序历史订单并入分析累加器（buckets / products 原地更新）。
 * 口径（用户 2026-11-15 确认）：已退款订单**不计入成交额**，只计入退款笔数与金额；
 * 未支付、已取消只计入订单数；成交按支付日归档。
 */
/**
 * 东八区自然日键（YYYY-MM-DD）。
 *
 * 原来用 `toISOString().slice(0,10)` 取的是 UTC 日期，凌晨 00:00–07:59（北京）
 * 的订单会被算到前一天，曲线和「今日成交额」对不上。按门店所在时区取日。
 */
export function shanghaiDayKey(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

export function mergeArchiveAnalytics(acc, rows) {
  const out = { orders: 0, paidOrders: 0, netOrders: 0, netCents: 0, grossCents: 0, refundedOrders: 0, refundCents: 0, cancelled: 0 }
  for (const row of rows || []) {
    out.orders += 1
    const amount = Number(row.paidCents || 0)
    const refunded = row.status === 'REFUNDED'
    const paid = Boolean(row.paidAt) && amount > 0
    if (row.status === 'CANCELLED') out.cancelled += 1

    const stamp = row.paidAt || row.createdAt
    const day = shanghaiDayKey(stamp)
    if (!acc.buckets.has(day)) acc.buckets.set(day, { date: day, orders: 0, paidCents: 0 })
    acc.buckets.get(day).orders += 1

    if (!paid) {
      if (refunded) out.refundedOrders += 1
      continue
    }
    out.paidOrders += 1
    out.grossCents += amount
    if (refunded) {
      out.refundedOrders += 1
      out.refundCents += amount
      continue
    }
    out.netOrders += 1
    out.netCents += amount
    acc.buckets.get(day).paidCents += amount

    for (const line of Array.isArray(row.items) ? row.items : []) {
      const key = String(line.productId || line.name || 'unknown')
      if (!acc.products.has(key)) acc.products.set(key, { id: key, name: String(line.productName || line.name || key), quantity: 0, amountCents: 0, orders: 0 })
      const target = acc.products.get(key)
      target.quantity += Number(line.qty) || 0
      target.amountCents += Number(line.lineAmountCent || 0)
      target.orders += 1
    }
  }
  return out
}

export async function buildOnlineCatalogAnalytics(user, { days = 30, productLimit = 10 } = {}, db = prisma) {
  requireConsole(user, 'data')
  const safeDays = integer(days, '统计天数', { min: 7, max: 90, fallback: 30 })
  const safeProductLimit = integer(productLimit, '商品榜数量', { min: 1, max: 50, fallback: 10 })
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000)

  const [rows, archiveRows, archiveMeta] = await Promise.all([
    db.onlineSettlement.findMany({
      where: { createdAt: { gte: since } },
      include: { quote: { select: { snapshot: true } }, refunds: { select: { totalCents: true, status: true } } },
      orderBy: { createdAt: 'asc' },
      take: 500,
    }),
    db.onlineOrderArchive.findMany({
      where: { createdAt: { gte: since } },
      select: {
        createdAt: true,
        status: true,
        paidAt: true,
        paidCents: true,
        refundCents: true,
        items: true,
        importedAt: true,
      },
      take: 2000,
    }),
    db.onlineOrderArchive.aggregate({ _max: { importedAt: true } }),
  ])

  const buckets = new Map()
  const products = new Map()
  let paidCents = 0
  let grossCents = 0
  let paidOrders = 0
  let refundedOrders = 0
  let refundCents = 0
  let cancelled = 0

  for (const row of rows) {
    const day = shanghaiDayKey(row.createdAt)
    if (!buckets.has(day)) buckets.set(day, { date: day, orders: 0, paidCents: 0 })
    const bucket = buckets.get(day)
    bucket.orders += 1
    if (row.status === 'CANCELLED') cancelled += 1
    if (row.paidAt) {
      paidOrders += 1
      const amount = Number(row.totalCents || 0)
      const refunded = Number(row.status === 'REFUNDED' ? amount : 0)
      const net = amount - refunded
      paidCents += net
      grossCents += amount
      if (row.status === 'REFUNDED') refundedOrders += 1
      bucket.paidCents += net
    }
    refundCents += (row.refunds || []).reduce((sum, refund) => sum + Number(refund.totalCents || 0), 0)

    const lines = Array.isArray(row.quote?.snapshot?.lines) ? row.quote.snapshot.lines : []
    for (const line of lines) {
      const key = String(line.productId || line.skuId || line.name || 'unknown')
      if (!products.has(key)) products.set(key, { id: key, name: String(line.name || key), quantity: 0, amountCents: 0, orders: 0 })
      const target = products.get(key)
      target.quantity += Number(line.quantity) || 0
      target.amountCents += Number(line.lineAmountCents ?? line.unitPriceCents ?? 0)
      target.orders += 1
    }
  }

  // 历史订单（CloudBase 归档）：并入同一条曲线（口径见 mergeArchiveAnalytics）
  const archive = mergeArchiveAnalytics({ buckets, products }, archiveRows)
  paidOrders += archive.paidOrders
  grossCents += archive.grossCents
  paidCents += archive.netCents
  refundedOrders += archive.refundedOrders
  refundCents += archive.refundCents
  cancelled += archive.cancelled

  const series = [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date))
  const top = [...products.values()].sort((a, b) => b.amountCents - a.amountCents).slice(0, safeProductLimit)
  const latestImported = archiveMeta?._max?.importedAt || null

  return {
    ok: true,
    days: safeDays,
    generatedAt: new Date().toISOString(),
    archiveLatestImportedAt: latestImported ? new Date(latestImported).toISOString() : null,
    totals: {
      orders: rows.length + archive.orders,
      paidOrders,
      cancelled,
      paidCents,
      grossCents,
      refundCents,
      refundedOrders,
      refundRate: paidOrders ? Math.round((refundedOrders / paidOrders) * 1000) / 10 : 0,
      avgOrderCents: paidOrders ? Math.round(grossCents / paidOrders) : 0,
    },
    series,
    top,
    archive: { orders: archive.orders, paidOrders: archive.netOrders, paidCents: archive.netCents },
    productCount: products.size,
  }
}

onlineCatalogRouter.get('/online-catalog/analytics', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  res.json(await buildOnlineCatalogAnalytics(req.user, {
    days: req.query.days,
    productLimit: req.query.productLimit,
  }))
}))

const DRILLDOWN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DRILLDOWN_DAY_MS = 24 * 60 * 60 * 1000
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

function shanghaiStartOfDayUtc(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d) - SHANGHAI_OFFSET_MS)
}

function shanghaiTodayDateStr(nowMs = Date.now()) {
  const shifted = new Date(nowMs + SHANGHAI_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function addDaysToDateStr(dateStr, deltaDays) {
  const ms = shanghaiStartOfDayUtc(dateStr).getTime() + SHANGHAI_OFFSET_MS + deltaDays * DRILLDOWN_DAY_MS
  const dt = new Date(ms)
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function diffDaysInclusive(startStr, endStr) {
  const startMs = shanghaiStartOfDayUtc(startStr).getTime()
  const endMs = shanghaiStartOfDayUtc(endStr).getTime()
  return Math.floor((endMs - startMs) / DRILLDOWN_DAY_MS) + 1
}

function calcDelta(current, previous) {
  const cur = Number(current) || 0
  const prev = Number(previous) || 0
  const abs = Math.round((cur - prev) * 100) / 100
  const pct = prev === 0 ? null : Math.round(((cur - prev) / prev) * 1000) / 10
  return { current: cur, previous: prev, diff: abs, diffPct: pct }
}

const ARCHIVE_DELIVERY_LABEL = {
  pickup: '门店自提',
  delivery: '快递配送',
  unknown: '未标记',
}

function normalizeDeliveryType(value) {
  const v = String(value || '').trim().toLowerCase()
  if (v === 'pickup') return 'pickup'
  if (v === 'delivery') return 'delivery'
  return 'unknown'
}

const DELIVERY_SORT_ORDER = { pickup: 0, delivery: 1, unknown: 2 }

function aggregateArchivePeriod(archiveRows = []) {
  const byDay = new Map()
  const byProduct = new Map()
  const byStatus = new Map()
  const byRefundStatus = new Map()
  const byDelivery = new Map()
  const byStore = new Map()
  const byCarrier = new Map()
  const byCoupon = new Map()
  const byCancelReason = new Map()
  const byWechatShipping = new Map()
  const byGift = new Map()
  const byPickupDate = new Map()

  let orders = 0
  let paidOrders = 0
  let cancelled = 0
  let refundedOrders = 0
  let grossCents = 0
  let paidCents = 0
  let goodsCents = 0
  let shippingCents = 0
  let totalCents = 0
  let discountCents = 0
  let refundCents = 0
  let promoAdjustCents = 0
  let cancelledGoodsCents = 0
  let cancelledShippingCents = 0
  let cancelledTotalCents = 0
  let pendingPaymentOrders = 0
  let pendingPaymentGoodsCents = 0
  let pendingPaymentTotalCents = 0
  let freeShippingOrders = 0
  let paidShippingOrders = 0
  let shippedOrders = 0
  let receivedOrders = 0
  let shipDurationMsSum = 0
  let shipDurationCount = 0
  let couponOrders = 0
  let couponPaidOrders = 0
  let couponDrivenRevenueCents = 0
  let giftOrders = 0
  let giftQtyTotal = 0
  let pickupOrders = 0
  let wechatShippingSynced = 0
  let wechatShippingPending = 0
  let wechatShippingUnsupported = 0
  let wechatShippingUnrecorded = 0

  for (const row of archiveRows) {
    orders += 1
    const status = String(row.status || 'UNKNOWN')
    const statusLabel = ARCHIVE_STATE_LABEL[status] || status
    if (!byStatus.has(status)) {
      byStatus.set(status, { status, statusLabel, orders: 0, paidCents: 0, refundCents: 0 })
    }
    const stBucket = byStatus.get(status)
    stBucket.orders += 1

    const dType = normalizeDeliveryType(row.deliveryType)
    if (!byDelivery.has(dType)) {
      byDelivery.set(dType, {
        deliveryType: dType,
        deliveryLabel: ARCHIVE_DELIVERY_LABEL[dType] || '未标记',
        orders: 0,
        paidOrders: 0,
        paidCents: 0,
        refundedOrders: 0,
        refundCents: 0,
      })
    }
    const dBucket = byDelivery.get(dType)
    dBucket.orders += 1

    const storeLabel = String(row.storeName || '').trim() || '未指定门店'
    if (!byStore.has(storeLabel)) {
      byStore.set(storeLabel, { storeName: storeLabel, orders: 0, paidOrders: 0, paidCents: 0, refundedOrders: 0, refundCents: 0 })
    }
    const storeBucket = byStore.get(storeLabel)
    storeBucket.orders += 1

    const carrierLabel = String(row.carrier || '').trim() || '未填写承运商'
    if (!byCarrier.has(carrierLabel)) {
      byCarrier.set(carrierLabel, { carrier: carrierLabel, orders: 0, paidOrders: 0, paidCents: 0, shippedOrders: 0 })
    }
    const carrierBucket = byCarrier.get(carrierLabel)
    carrierBucket.orders += 1

    const rowDiscount = Math.max(0, Number(row.discountCents || 0))
    const rowCouponName = String(row.couponName || '').trim()
    const rowCouponTplId = String(row.couponTemplateId || '').trim()
    const hasCoupon = rowDiscount > 0 || Boolean(rowCouponName) || Boolean(rowCouponTplId)
    let couponBucket = null
    if (hasCoupon) {
      couponOrders += 1
      const cKey = rowCouponTplId || rowCouponName || 'unknown_coupon'
      if (!byCoupon.has(cKey)) {
        byCoupon.set(cKey, {
          couponTemplateId: rowCouponTplId,
          couponName: rowCouponName || '未记录券名',
          orders: 0,
          paidOrders: 0,
          discountCents: 0,
          drivenRevenueCents: 0,
        })
      }
      couponBucket = byCoupon.get(cKey)
      couponBucket.orders += 1
    }

    const rowWxStatusRaw = String(row.wechatShippingStatus || '').trim().toUpperCase()
    const shouldTrackWxShipping = Boolean(rowWxStatusRaw) || Boolean(row.shippedAt) || ['SHIPPED', 'PENDING_REVIEW', 'COMPLETED'].includes(status)
    if (shouldTrackWxShipping) {
      const wxKey = rowWxStatusRaw === 'SYNCED' || rowWxStatusRaw === 'PENDING' || rowWxStatusRaw === 'UNSUPPORTED'
        ? rowWxStatusRaw
        : 'UNRECORDED'
      if (!byWechatShipping.has(wxKey)) {
        byWechatShipping.set(wxKey, { status: wxKey, orders: 0 })
      }
      byWechatShipping.get(wxKey).orders += 1
      if (wxKey === 'SYNCED') wechatShippingSynced += 1
      else if (wxKey === 'PENDING') wechatShippingPending += 1
      else if (wxKey === 'UNSUPPORTED') wechatShippingUnsupported += 1
      else wechatShippingUnrecorded += 1
    }

    const rowGifts = normalizeArchiveGifts(row.giftsJson)
    if (rowGifts.length > 0) {
      giftOrders += 1
      const seenGiftKeys = new Set()
      for (const g of rowGifts) {
        const gKey = g.productId || g.name || g.label || 'unknown_gift'
        if (!byGift.has(gKey)) {
          byGift.set(gKey, {
            name: g.name || g.label || '未命名赠品',
            category: g.category || '',
            qty: 0,
            orders: 0,
          })
        }
        const gb = byGift.get(gKey)
        const gQty = Number(g.qty || 0)
        gb.qty += gQty
        giftQtyTotal += gQty
        if (!seenGiftKeys.has(gKey)) {
          gb.orders += 1
          seenGiftKeys.add(gKey)
        }
      }
    }

    const rowPickupDate = String(row.pickupDate || '').trim()
    let pickupBucket = null
    if (dType === 'pickup' || rowPickupDate) {
      pickupOrders += 1
      const pdKey = rowPickupDate || '未记录自提日'
      if (!byPickupDate.has(pdKey)) {
        byPickupDate.set(pdKey, { pickupDate: pdKey, orders: 0, paidOrders: 0, paidCents: 0 })
      }
      pickupBucket = byPickupDate.get(pdKey)
      pickupBucket.orders += 1
    }

    const rowGoods = Math.max(0, Number(row.goodsCents || 0))
    const rowShipping = Math.max(0, Number(row.shippingCents || 0))
    const rowTotal = Math.max(0, Number(row.totalCents || 0))
    const rowPaidAmount = Math.max(0, Number(row.paidCents || 0))

    if (row.shippedAt) {
      shippedOrders += 1
      carrierBucket.shippedOrders += 1
      if (row.paidAt) {
        const diffMs = new Date(row.shippedAt).getTime() - new Date(row.paidAt).getTime()
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          shipDurationMsSum += diffMs
          shipDurationCount += 1
        }
      }
    }
    if (row.receivedAt) receivedOrders += 1

    const day = shanghaiDayKey(row.createdAt)
    if (!byDay.has(day)) {
      byDay.set(day, { date: day, orders: 0, paidOrders: 0, paidCents: 0, grossCents: 0, refundCents: 0, refundedOrders: 0, cancelled: 0 })
    }
    const dayBucket = byDay.get(day)
    dayBucket.orders += 1

    if (status === 'CANCELLED') {
      cancelled += 1
      dayBucket.cancelled += 1
      const reason = String(row.cancelReason || '').trim() || '用户主动取消/未记录'
      if (!byCancelReason.has(reason)) {
        byCancelReason.set(reason, { reason, orders: 0 })
      }
      byCancelReason.get(reason).orders += 1
    }

    const rowRefund = Math.max(0, Number(row.refundCents || 0))
    const isRefunded = status === 'REFUNDED' || rowRefund > 0
    const effectiveRefund = (status === 'REFUNDED' && rowRefund === 0) ? rowPaidAmount : rowRefund
    if (isRefunded) {
      refundedOrders += 1
      dayBucket.refundedOrders += 1
      dBucket.refundedOrders += 1
      storeBucket.refundedOrders += 1
      if (!byRefundStatus.has(status)) {
        byRefundStatus.set(status, { status, statusLabel, orders: 0, refundCents: 0 })
      }
      const rfBucket = byRefundStatus.get(status)
      rfBucket.orders += 1
      rfBucket.refundCents += effectiveRefund
    }
    refundCents += effectiveRefund
    dayBucket.refundCents += effectiveRefund
    stBucket.refundCents += effectiveRefund
    dBucket.refundCents += effectiveRefund
    storeBucket.refundCents += effectiveRefund

    const isPaid = Boolean(row.paidAt) || (status !== 'PENDING_PAYMENT' && status !== 'CANCELLED' && Number(row.paidCents || 0) > 0)
    if (isPaid) {
      paidOrders += 1
      dayBucket.paidOrders += 1
      dBucket.paidOrders += 1
      storeBucket.paidOrders += 1
      carrierBucket.paidOrders += 1
      goodsCents += rowGoods
      shippingCents += rowShipping
      totalCents += rowTotal
      discountCents += rowDiscount
      promoAdjustCents += (rowGoods - rowDiscount + rowShipping) - rowPaidAmount
      if (dType === 'delivery') {
        if (rowShipping > 0) paidShippingOrders += 1
        else freeShippingOrders += 1
      } else if (rowShipping > 0) {
        paidShippingOrders += 1
      }
      const net = Math.max(0, rowPaidAmount - effectiveRefund)
      grossCents += rowPaidAmount
      paidCents += net
      dayBucket.grossCents += rowPaidAmount
      dayBucket.paidCents += net
      stBucket.paidCents += net
      dBucket.paidCents += net
      storeBucket.paidCents += net
      carrierBucket.paidCents += net
      if (couponBucket) {
        couponPaidOrders += 1
        couponDrivenRevenueCents += net
        couponBucket.paidOrders += 1
        couponBucket.discountCents += rowDiscount
        couponBucket.drivenRevenueCents += net
      }
      if (pickupBucket) {
        pickupBucket.paidOrders += 1
        pickupBucket.paidCents += net
      }

      const items = Array.isArray(row.items) ? row.items : []
      for (const item of items) {
        const key = String(item?.productId || item?.productName || item?.name || 'unknown')
        const name = String(item?.productName || item?.name || key)
        const spec = String(item?.spec || '').trim()
        if (!byProduct.has(key)) {
          byProduct.set(key, { id: key, name, spec, quantity: 0, orders: 0, amountCents: 0 })
        }
        const p = byProduct.get(key)
        p.quantity += Number(item?.qty ?? item?.quantity ?? 0) || 0
        p.orders += 1
        p.amountCents += Number(item?.lineAmountCent ?? item?.lineAmountCents ?? 0) || 0
      }
    } else if (status === 'CANCELLED') {
      cancelledGoodsCents += rowGoods
      cancelledShippingCents += rowShipping
      cancelledTotalCents += rowTotal
    } else {
      pendingPaymentOrders += 1
      pendingPaymentGoodsCents += rowGoods
      pendingPaymentTotalCents += rowTotal
    }
  }

  const refundRate = paidOrders ? Math.round((refundedOrders / paidOrders) * 1000) / 10 : 0
  const avgOrderCents = paidOrders ? Math.round(grossCents / paidOrders) : 0
  const avgShipHours = shipDurationCount > 0 ? Math.round((shipDurationMsSum / shipDurationCount / 3600000) * 10) / 10 : null

  return {
    totals: {
      orders,
      paidOrders,
      cancelled,
      goodsCents,
      shippingCents,
      totalCents,
      discountCents,
      promoAdjustCents,
      grossCents,
      paidCents,
      refundCents,
      refundedOrders,
      refundRate,
      avgOrderCents,
      freeShippingOrders,
      paidShippingOrders,
      couponOrders,
      couponPaidOrders,
      couponDrivenRevenueCents,
      giftOrders,
      giftQtyTotal,
    },
    unpaidOrCancelled: {
      cancelledOrders: cancelled,
      cancelledGoodsCents,
      cancelledShippingCents,
      cancelledTotalCents,
      pendingPaymentOrders,
      pendingPaymentGoodsCents,
      pendingPaymentTotalCents,
    },
    fulfillmentSummary: {
      shippedOrders,
      receivedOrders,
      cancelledOrders: cancelled,
      avgShipHours,
    },
    couponOverview: {
      couponOrders,
      couponPaidOrders,
      discountCents,
      drivenRevenueCents: couponDrivenRevenueCents,
    },
    wechatShippingSummary: {
      synced: wechatShippingSynced,
      pending: wechatShippingPending,
      unsupported: wechatShippingUnsupported,
      unrecorded: wechatShippingUnrecorded,
    },
    giftOverview: {
      giftOrders,
      giftQtyTotal,
    },
    pickupSummary: {
      pickupOrders,
      codedOrders: 0,
    },
    byDay,
    byProduct,
    byStatus,
    byRefundStatus,
    byDelivery,
    byStore,
    byCarrier,
    byCoupon,
    byCancelReason,
    byWechatShipping,
    byGift,
    byPickupDate,
  }
}

/**
 * AI 只读「满血下钻分析版」小程序经营查询（纯本地 PG，零 PII）。
 * 严禁 select/返回 recipientName/recipientPhone/recipientAddress/trackingNo/transactionId/raw。
 */
export async function buildOnlineCatalogDrilldown(user, {
  startDate = '',
  endDate = '',
  days = 7,
  groupBy = 'summary',
  deliveryType = 'all',
  status = 'all',
  storeName = '',
  carrier = '',
  comparePrev = false,
  includeAnomalies = false,
  limit = 20,
} = {}, db = prisma) {
  requireConsole(user, 'data')

  const validGroup = [
    'summary', 'day', 'product', 'status', 'refund', 'delivery', 'store', 'carrier',
    'coupon', 'cancel_reason', 'wechat_shipping', 'gift', 'pickup',
  ].includes(groupBy) ? groupBy : 'summary'
  const validDelivery = ['all', 'pickup', 'delivery', 'unknown'].includes(deliveryType) ? deliveryType : 'all'
  const rawStatus = String(status || 'all').trim()
  const validStatus = rawStatus === 'all' || Object.prototype.hasOwnProperty.call(ARCHIVE_STATE_LABEL, rawStatus) ? rawStatus : 'all'
  const storeFilter = String(storeName || '').trim().slice(0, 40)
  const carrierFilter = String(carrier || '').trim().slice(0, 40)
  const safeLimit = integer(limit, '条数上限', { min: 1, max: 30, fallback: 20 })
  const todayStr = shanghaiTodayDateStr()

  let endStr = String(endDate || '').trim() || todayStr
  if (!DRILLDOWN_DATE_RE.test(endStr)) throw httpError('结束日期格式应为 YYYY-MM-DD')

  let startStr = String(startDate || '').trim()
  if (!startStr) {
    const safeDays = integer(days, '统计天数', { min: 1, max: 90, fallback: 7 })
    startStr = addDaysToDateStr(endStr, -(safeDays - 1))
  }
  if (!DRILLDOWN_DATE_RE.test(startStr)) throw httpError('开始日期格式应为 YYYY-MM-DD')

  const spanDays = diffDaysInclusive(startStr, endStr)
  if (spanDays < 1) throw httpError('开始日期不能晚于结束日期')
  if (spanDays > 90) throw httpError('单次分析时间跨度不能超过 90 天')

  const rangeStart = shanghaiStartOfDayUtc(startStr)
  const rangeEnd = new Date(shanghaiStartOfDayUtc(addDaysToDateStr(endStr, 1)).getTime() - 1)

  // 纵深防御：严禁在 select 中读取 pickupCode / raw / 收件人 PII / 运单号 / 交易号。
  const archiveSelect = {
    createdAt: true,
    status: true,
    deliveryType: true,
    storeName: true,
    carrier: true,
    goodsCents: true,
    shippingCents: true,
    totalCents: true,
    discountCents: true,
    couponName: true,
    couponTemplateId: true,
    cancelReason: true,
    wechatShippingStatus: true,
    giftsJson: true,
    pickupDate: true,
    paidAt: true,
    paidCents: true,
    refundCents: true,
    shippedAt: true,
    receivedAt: true,
    cancelledAt: true,
    items: true,
    importedAt: true,
  }

  const buildArchiveWhere = (gte, lte) => {
    const where = { createdAt: { gte, lte } }
    if (validDelivery === 'pickup' || validDelivery === 'delivery') {
      where.deliveryType = validDelivery
    } else if (validDelivery === 'unknown') {
      where.deliveryType = { notIn: ['pickup', 'delivery'] }
    }
    if (validStatus !== 'all') {
      where.status = validStatus
    }
    if (storeFilter) {
      where.storeName = { contains: storeFilter }
    }
    if (carrierFilter) {
      where.carrier = { equals: carrierFilter }
    }
    return where
  }

  const queries = [
    db.onlineOrderArchive.findMany({
      where: buildArchiveWhere(rangeStart, rangeEnd),
      select: archiveSelect,
      take: 3000,
    }),
    db.onlineOrderArchive.aggregate({ _max: { importedAt: true } }),
    db.onlineOrderArchive.count
      ? db.onlineOrderArchive.count({ where: { ...buildArchiveWhere(rangeStart, rangeEnd), pickupCode: { not: '' } } })
      : Promise.resolve(0),
  ]

  let prevRange = null
  if (comparePrev) {
    const prevEndStr = addDaysToDateStr(startStr, -1)
    const prevStartStr = addDaysToDateStr(prevEndStr, -(spanDays - 1))
    prevRange = {
      startDate: prevStartStr,
      endDate: prevEndStr,
      gte: shanghaiStartOfDayUtc(prevStartStr),
      lte: new Date(shanghaiStartOfDayUtc(addDaysToDateStr(prevEndStr, 1)).getTime() - 1),
    }
    queries.push(
      db.onlineOrderArchive.findMany({
        where: buildArchiveWhere(prevRange.gte, prevRange.lte),
        select: archiveSelect,
        take: 3000,
      }),
    )
  } else {
    queries.push(Promise.resolve([]))
  }

  if (validGroup === 'refund' && db.onlineRefund?.findMany) {
    queries.push(
      db.onlineRefund.findMany({
        where: { createdAt: { gte: rangeStart, lte: rangeEnd } },
        select: { status: true, approvalReason: true, totalCents: true, wechatCents: true, sweetCardCents: true, createdAt: true },
        take: 500,
      }),
    )
  } else {
    queries.push(Promise.resolve([]))
  }

  if (includeAnomalies && db.onlineProductProfile?.findMany) {
    queries.push(
      db.onlineProductProfile.findMany({
        where: {
          OR: [
            { publishState: 'FAILED' },
            { lastError: { not: '' } },
            { status: 'ON', publishState: { not: 'PUBLISHED' } },
          ],
        },
        select: { mpId: true, title: true, status: true, publishState: true, lastError: true, updatedAt: true },
        orderBy: [{ updatedAt: 'desc' }],
        take: 30,
      }),
    )
  } else {
    queries.push(Promise.resolve([]))
  }

  const [archiveRows, archiveMeta, codedPickupOrders, prevArchiveRows, settlementRefundRows, anomalyRows] = await Promise.all(queries)
  const latestImported = archiveMeta?._max?.importedAt || null

  const current = aggregateArchivePeriod(archiveRows)
  const pickupSummary = {
    ...current.pickupSummary,
    codedOrders: Number(codedPickupOrders) || 0,
  }
  const deliverySummary = [...current.byDelivery.values()].sort(
    (a, b) => (DELIVERY_SORT_ORDER[a.deliveryType] ?? 9) - (DELIVERY_SORT_ORDER[b.deliveryType] ?? 9),
  )
  const appliedFilters = {
    storeName: storeFilter || '全部门店',
    startDate: startStr,
    endDate: endStr,
    deliveryType: validDelivery,
    deliveryLabel: validDelivery === 'all' ? '全部配送方式' : (ARCHIVE_DELIVERY_LABEL[validDelivery] || '未标记'),
    status: validStatus,
    ...(carrierFilter ? { carrier: carrierFilter } : {}),
  }
  const deliveryTypeCounts = {
    pickup: {
      label: ARCHIVE_DELIVERY_LABEL.pickup || '门店自提',
      orders: current.byDelivery.get('pickup')?.orders ?? 0,
      paidOrders: current.byDelivery.get('pickup')?.paidOrders ?? 0,
    },
    delivery: {
      label: ARCHIVE_DELIVERY_LABEL.delivery || '快递配送',
      orders: current.byDelivery.get('delivery')?.orders ?? 0,
      paidOrders: current.byDelivery.get('delivery')?.paidOrders ?? 0,
    },
    unknown: {
      label: ARCHIVE_DELIVERY_LABEL.unknown || '未标记',
      orders: current.byDelivery.get('unknown')?.orders ?? 0,
      paidOrders: current.byDelivery.get('unknown')?.paidOrders ?? 0,
    },
  }
  const result = {
    ok: true,
    groupBy: validGroup,
    deliveryType: validDelivery,
    appliedFilters,
    filters: {
      deliveryType: validDelivery,
      status: validStatus,
      ...(storeFilter ? { storeName: storeFilter } : {}),
      ...(carrierFilter ? { carrier: carrierFilter } : {}),
    },
    range: { startDate: startStr, endDate: endStr, days: spanDays },
    archiveLatestImportedAt: latestImported ? new Date(latestImported).toISOString() : null,
    truncated: archiveRows.length >= 3000,
    totals: current.totals,
    unpaidOrCancelled: current.unpaidOrCancelled,
    deliveryTypeCounts,
    fulfillmentSummary: current.fulfillmentSummary,
    deliverySummary,
    couponOverview: current.couponOverview,
    wechatShippingSummary: current.wechatShippingSummary,
    giftOverview: current.giftOverview,
    pickupSummary,
  }

  if (comparePrev && prevRange) {
    const prev = aggregateArchivePeriod(prevArchiveRows)
    result.previousRange = { startDate: prevRange.startDate, endDate: prevRange.endDate, days: spanDays }
    result.comparison = {
      orders: calcDelta(current.totals.orders, prev.totals.orders),
      paidOrders: calcDelta(current.totals.paidOrders, prev.totals.paidOrders),
      paidCents: calcDelta(current.totals.paidCents, prev.totals.paidCents),
      avgOrderCents: calcDelta(current.totals.avgOrderCents, prev.totals.avgOrderCents),
      refundedOrders: calcDelta(current.totals.refundedOrders, prev.totals.refundedOrders),
      refundCents: calcDelta(current.totals.refundCents, prev.totals.refundCents),
      refundRate: calcDelta(current.totals.refundRate, prev.totals.refundRate),
    }
  }

  if (validGroup === 'day') {
    result.dailySeries = [...current.byDay.values()].sort((a, b) => a.date.localeCompare(b.date))
  } else if (validGroup === 'product') {
    result.topProducts = [...current.byProduct.values()]
      .sort((a, b) => b.amountCents - a.amountCents || b.quantity - a.quantity)
      .slice(0, safeLimit)
  } else if (validGroup === 'status') {
    result.statusBreakdown = [...current.byStatus.values()].sort((a, b) => b.orders - a.orders)
  } else if (validGroup === 'delivery') {
    result.deliveryBreakdown = deliverySummary
  } else if (validGroup === 'store') {
    result.storeBreakdown = [...current.byStore.values()].sort((a, b) => b.orders - a.orders || b.paidCents - a.paidCents)
  } else if (validGroup === 'carrier') {
    result.carrierBreakdown = [...current.byCarrier.values()].sort((a, b) => b.orders - a.orders || b.paidCents - a.paidCents)
  } else if (validGroup === 'coupon') {
    result.couponBreakdown = [...current.byCoupon.values()]
      .sort((a, b) => b.drivenRevenueCents - a.drivenRevenueCents || b.orders - a.orders)
      .slice(0, safeLimit)
  } else if (validGroup === 'cancel_reason') {
    result.cancelReasonBreakdown = [...current.byCancelReason.values()].sort((a, b) => b.orders - a.orders)
  } else if (validGroup === 'wechat_shipping') {
    result.wechatShippingBreakdown = [...current.byWechatShipping.values()].sort((a, b) => b.orders - a.orders)
  } else if (validGroup === 'gift') {
    result.giftBreakdown = [...current.byGift.values()]
      .sort((a, b) => b.qty - a.qty || b.orders - a.orders)
      .slice(0, safeLimit)
  } else if (validGroup === 'pickup') {
    result.pickupDateBreakdown = [...current.byPickupDate.values()]
      .sort((a, b) => b.pickupDate.localeCompare(a.pickupDate))
      .slice(0, safeLimit)
  } else if (validGroup === 'refund') {
    const reasonMap = new Map()
    const settleStatusMap = new Map()
    for (const r of settlementRefundRows || []) {
      const reason = String(r.approvalReason || '').trim() || '未填写原因'
      if (!reasonMap.has(reason)) reasonMap.set(reason, { reason, count: 0, totalCents: 0 })
      const rb = reasonMap.get(reason)
      rb.count += 1
      rb.totalCents += Number(r.totalCents || 0)

      const st = String(r.status || 'UNKNOWN')
      if (!settleStatusMap.has(st)) settleStatusMap.set(st, { status: st, count: 0, totalCents: 0 })
      const sb = settleStatusMap.get(st)
      sb.count += 1
      sb.totalCents += Number(r.totalCents || 0)
    }
    result.refundBreakdown = {
      archiveByStatus: [...current.byRefundStatus.values()].sort((a, b) => b.orders - a.orders),
      settlementByStatus: [...settleStatusMap.values()].sort((a, b) => b.count - a.count),
      settlementByReason: [...reasonMap.values()].sort((a, b) => b.count - a.count).slice(0, safeLimit),
    }
  }

  if (includeAnomalies) {
    result.anomalies = (anomalyRows || []).map((p) => ({
      mpId: p.mpId,
      title: p.title,
      status: p.status,
      publishState: p.publishState,
      lastError: String(p.lastError || '').slice(0, 120),
      updatedAt: p.updatedAt ? new Date(p.updatedAt).toISOString() : null,
    }))
  }

  return result
}

/** AI 只读脱敏版退款汇总：绝不读取或返回顾客姓名/昵称/username/openid。 */
export async function listOnlineRefundsSummarySafe(user, { status = '', limit = 15 } = {}, db = prisma) {
  requireConsole(user, 'after-sales')
  const safeStatus = text(status, 20, '状态')
  const safeLimit = integer(limit, '条数', { min: 1, max: 30, fallback: 15 })
  const [rows, archiveRefundAgg, archiveMeta] = await Promise.all([
    db.onlineRefund.findMany({
      where: safeStatus ? { status: safeStatus } : undefined,
      select: {
        id: true,
        status: true,
        totalCents: true,
        wechatCents: true,
        sweetCardCents: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }),
    db.onlineOrderArchive.aggregate({
      where: { status: 'REFUNDED' },
      _count: { _all: true },
      _sum: { refundCents: true, paidCents: true },
    }),
    db.onlineOrderArchive.aggregate({ _max: { importedAt: true } }),
  ])
  const pending = rows.filter((r) => r.status === 'PENDING').length
  const settled = rows.filter((r) => r.status === 'SETTLED').length
  const totalCents = rows.reduce((sum, r) => sum + Number(r.totalCents || 0), 0)
  const latestImported = archiveMeta?._max?.importedAt || null
  return {
    ok: true,
    archiveLatestImportedAt: latestImported ? new Date(latestImported).toISOString() : null,
    settlementRefunds: {
      total: rows.length,
      pending,
      settled,
      totalCents: String(totalCents),
      recent: rows.slice(0, safeLimit).map((r) => ({
        refundRef: maskOrderRef(r.id, ''),
        status: r.status,
        statusLabel: REFUND_STATE_LABEL[r.status] || r.status,
        totalCents: String(r.totalCents || 0),
        wechatCents: String(r.wechatCents || 0),
        sweetCardCents: String(r.sweetCardCents || 0),
        createdAt: r.createdAt,
      })),
    },
    archiveRefunds: {
      count: archiveRefundAgg?._count?._all || 0,
      refundCents: String(archiveRefundAgg?._sum?.refundCents || archiveRefundAgg?._sum?.paidCents || 0),
    },
  }
}

/** AI 只读脱敏版小程序归档订单列表：数据库层显式 select 剔除姓名/手机/地址/交易号/运单号/raw。 */
export async function listOnlineArchiveOrdersSafe(user, { state = '', search = '', limit = 15 } = {}, db = prisma) {
  requireConsole(user, 'orders', 'shipments')
  const safeState = text(state, 20, '状态')
  const safeSearch = text(search, 50, '搜索词')
  const safeLimit = integer(limit, '条数', { min: 1, max: 30, fallback: 15 })
  const where = {}
  if (safeState) where.status = safeState
  if (safeSearch) {
    where.OR = [
      { orderNo: { contains: safeSearch } },
      { payNo: { contains: safeSearch } },
    ]
  }
  const [total, rows, grouped, archiveMeta] = await Promise.all([
    db.onlineOrderArchive.count({ where }),
    db.onlineOrderArchive.findMany({
      where,
      select: {
        id: true,
        payNo: true,
        orderNo: true,
        status: true,
        deliveryType: true,
        storeName: true,
        paidCents: true,
        goodsCents: true,
        shippingCents: true,
        totalCents: true,
        discountCents: true,
        couponName: true,
        cancelReason: true,
        wechatShippingStatus: true,
        pickupDate: true,
        refundCents: true,
        items: true,
        carrier: true,
        paidAt: true,
        shippedAt: true,
        createdAt: true,
        importedAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
    }),
    db.onlineOrderArchive.groupBy({ by: ['status'], _count: { _all: true } }),
    db.onlineOrderArchive.aggregate({ _max: { importedAt: true } }),
  ])
  const latestImported = archiveMeta?._max?.importedAt || null
  return {
    ok: true,
    archiveLatestImportedAt: latestImported ? new Date(latestImported).toISOString() : null,
    total,
    byState: Object.fromEntries((grouped || []).map((g) => [g.status, g._count._all])),
    orders: rows.map((row) => ({
      orderRef: maskOrderRef(row.orderNo, row.payNo),
      state: row.status,
      stateLabel: ARCHIVE_STATE_LABEL[row.status] || row.status,
      deliveryType: row.deliveryType,
      deliveryLabel: row.deliveryType === 'pickup' ? '门店自提' : row.deliveryType === 'delivery' ? '快递配送' : '—',
      storeName: row.storeName || '',
      paidCents: String(row.paidCents || 0),
      discountCents: String(row.discountCents || 0),
      couponName: row.couponName || '',
      cancelReason: row.cancelReason || '',
      wechatShippingStatus: row.wechatShippingStatus || '',
      pickupDate: row.pickupDate || '',
      refundCents: String(row.refundCents || 0),
      carrier: row.carrier || '',
      createdAt: row.createdAt,
      paidAt: row.paidAt,
      shippedAt: row.shippedAt,
      items: (Array.isArray(row.items) ? row.items : []).slice(0, 6).map((it) => ({
        name: String(it?.productName || it?.name || ''),
        spec: String(it?.spec || ''),
        quantity: Number(it?.qty ?? it?.quantity) || 0,
      })),
    })),
  }
}

/** AI 只读版小程序商品档案摘要：纯本地 PG，不调 CloudBase withDisplayMedia。 */
export async function listOnlineProductProfilesSummary(user, { status = '', search = '', limit = 30 } = {}, db = prisma) {
  requireConsole(user, 'products')
  const safeStatus = String(status || '').trim().toUpperCase()
  const safeSearch = text(search, 50, '搜索词')
  const safeLimit = integer(limit, '条数', { min: 1, max: 30, fallback: 30 })

  const whereParts = []
  if (safeStatus === 'FAILED') whereParts.push({ publishState: 'FAILED' })
  else if (['ON', 'OFF', 'DRAFT'].includes(safeStatus)) whereParts.push({ status: safeStatus })
  if (safeSearch) {
    whereParts.push({
      OR: [
        { title: { contains: safeSearch } },
        { mpId: { contains: safeSearch } },
      ],
    })
  }
  const where = whereParts.length ? { AND: whereParts } : undefined
  const [rows, totalCount, onCount, offCount, draftCount, failedCount, archiveMeta] = await Promise.all([
    db.onlineProductProfile.findMany({
      where,
      select: {
        mpId: true,
        title: true,
        status: true,
        publishState: true,
        combo: true,
        publishedAt: true,
        category: { select: { name: true } },
        inventoryItem: { select: { salePriceCents: true } },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      take: safeLimit,
    }),
    db.onlineProductProfile.count(),
    db.onlineProductProfile.count({ where: { status: 'ON' } }),
    db.onlineProductProfile.count({ where: { status: 'OFF' } }),
    db.onlineProductProfile.count({ where: { status: 'DRAFT' } }),
    db.onlineProductProfile.count({ where: { publishState: 'FAILED' } }),
    db.onlineOrderArchive.aggregate({ _max: { importedAt: true } }),
  ])
  const latestImported = archiveMeta?._max?.importedAt || null
  return {
    ok: true,
    archiveLatestImportedAt: latestImported ? new Date(latestImported).toISOString() : null,
    summary: { total: totalCount, on: onCount, off: offCount, draft: draftCount, publishFailed: failedCount },
    products: rows.map((p) => ({
      mpId: p.mpId || '',
      title: p.title || '',
      categoryName: p.category?.name || '',
      status: p.status,
      publishState: p.publishState || '',
      salePriceCents: p.inventoryItem?.salePriceCents != null ? String(p.inventoryItem.salePriceCents) : null,
      combo: Boolean(p.combo),
      publishedAt: p.publishedAt || null,
    })),
  }
}

// ---------------- 首页轮播（营销） ----------------

const BANNER_MAX = 10
const BANNER_LINK_TYPES = ['product', 'collection', 'shop', 'page', 'none']
const BANNER_PUBLISH_ID = 'default'

function bannerImage(value, label = '轮播图') {
  const image = String(value ?? '').trim()
  if (!image) throw httpError(`请上传${label}`)
  if (image.length > 600000) throw httpError(`${label}过大`)
  if (!/^(cloud:\/\/|https:\/\/)/i.test(image)) throw httpError(`${label}必须是云存储文件或 https 地址`)
  return image
}

/**
 * 轮播条目校验。链接类型决定 linkValue 的必填与格式：
 * - product / collection：小程序商品 id 或合集 id
 * - page：必须以 /pages/ 开头的站内路径
 * - shop：无需值（跳转商城 tab）
 */
export function bannerData(body, { existing = null } = {}) {
  const source = body && typeof body === 'object' ? body : {}
  const pick = (key) => (source[key] !== undefined ? source[key] : existing?.[key])
  const linkType = String(pick('linkType') ?? 'none').trim() || 'none'
  if (!BANNER_LINK_TYPES.includes(linkType)) throw httpError('跳转类型不正确')
  const rawLinkValue = String(pick('linkValue') ?? '').trim()
  if (linkType === 'page' && !rawLinkValue.startsWith('/pages/')) throw httpError('页面路径必须以 /pages/ 开头')
  if (linkType === 'product' && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawLinkValue)) throw httpError('请填写有效的小程序商品 ID')
  if (linkType === 'collection' && !rawLinkValue) throw httpError('请填写合集 ID')
  if (['shop', 'none'].includes(linkType) && rawLinkValue) throw httpError('该跳转类型不需要填写目标值')

  return {
    image: bannerImage(pick('image')),
    // mobileImage 不落库（Prisma 模型无此列，写入会被严格校验拒绝）；
    // 发布器写 CloudBase 时补 mobile_image: ''，小程序契约不变。
    title: text(pick('title'), 20, '标题', true),
    en: text(pick('en'), 40, '英文标题'),
    subtitle: text(pick('subtitle'), 40, '副标题'),
    dateText: text(pick('dateText'), 30, '日期文案'),
    ctaText: text(pick('ctaText'), 12, '按钮文案'),
    linkType,
    linkValue: linkType === 'shop' || linkType === 'none' ? '' : rawLinkValue,
    sortOrder: integer(pick('sortOrder'), '排序', { min: 0, max: 999, fallback: 0 }),
    enabled: pick('enabled') === undefined ? (existing?.enabled ?? true) : Boolean(pick('enabled')),
  }
}

export function serializeBanner(row) {
  return {
    id: row.id,
    image: row.image,
    mobileImage: row.mobileImage || '',
    title: row.title,
    en: row.en || '',
    subtitle: row.subtitle || '',
    dateText: row.dateText || '',
    ctaText: row.ctaText || '',
    linkType: row.linkType || 'none',
    linkValue: row.linkValue || '',
    sortOrder: row.sortOrder,
    enabled: row.enabled,
    updatedAt: row.updatedAt,
  }
}

/** 当前「启用中的条目」指纹，用于判断是否存在未发布改动 */
export function bannerChecksum(rows) {
  return checksum((rows || []).filter((row) => row.enabled).map((row) => ({
    image: row.image,
    mobile_image: row.mobileImage || '',
    title: row.title,
    en: row.en || '',
    subtitle: row.subtitle || '',
    date_text: row.dateText || '',
    cta_text: row.ctaText || '',
    link_type: row.linkType || 'none',
    link_value: row.linkValue || '',
    sort_order: row.sortOrder || 0,
  })))
}

async function loadBanners() {
  const [rows, publish] = await Promise.all([
    prisma.onlineBanner.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
    prisma.onlineBannerPublish.findUnique({ where: { id: BANNER_PUBLISH_ID } }),
  ])
  const current = bannerChecksum(rows)
  return {
    rows,
    publish: {
      state: publish?.state || 'DRAFT',
      version: publish?.version || 0,
      publishedAt: publish?.publishedAt || null,
      lastError: publish?.lastError || '',
      dirty: !publish?.publishedAt || publish.checksum !== current,
      checksum: publish?.checksum || '',
    },
  }
}

onlineCatalogRouter.get('/online-catalog/banners', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const { rows, publish } = await loadBanners()
  // 浏览器无法渲染 cloud:// 文件 ID，展示用临时链接单独返回，绝不回写数据库
  const lookup = await resolveTempUrls(rows.map((row) => row.image).filter(Boolean))
  res.json({
    ok: true,
    banners: rows.map((row) => ({ ...serializeBanner(row), imageDisplay: lookup[row.image] || row.image })),
    publish,
  })
}))

onlineCatalogRouter.post('/online-catalog/banners', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const total = await prisma.onlineBanner.count()
  if (total >= BANNER_MAX) throw httpError(`轮播最多 ${BANNER_MAX} 条，请先删除不用的条目`)
  const data = bannerData(req.body)
  const last = await prisma.onlineBanner.findFirst({ orderBy: { sortOrder: 'desc' } })
  const created = await prisma.onlineBanner.create({
    data: {
      id: `bn-${crypto.randomUUID()}`,
      ...data,
      sortOrder: req.body && req.body.sortOrder !== undefined ? data.sortOrder : (last?.sortOrder ?? 0) + 1,
      updatedById: req.user.id,
    },
  })
  const createdLookup = await resolveTempUrls([created.image])
  res.status(201).json({ ok: true, banner: { ...serializeBanner(created), imageDisplay: createdLookup[created.image] || created.image } })
}))

onlineCatalogRouter.put('/online-catalog/banners/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const existing = await prisma.onlineBanner.findUnique({ where: { id: String(req.params.id) } })
  if (!existing) throw httpError('轮播条目不存在', 404)
  const data = bannerData(req.body, { existing })
  const updated = await prisma.onlineBanner.update({
    where: { id: existing.id },
    data: { ...data, version: { increment: 1 }, updatedById: req.user.id },
  })
  const updatedLookup = await resolveTempUrls([updated.image])
  res.json({ ok: true, banner: { ...serializeBanner(updated), imageDisplay: updatedLookup[updated.image] || updated.image } })
}))

onlineCatalogRouter.delete('/online-catalog/banners/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const existing = await prisma.onlineBanner.findUnique({ where: { id: String(req.params.id) } })
  if (!existing) throw httpError('轮播条目不存在', 404)
  await prisma.onlineBanner.delete({ where: { id: existing.id } })
  res.json({ ok: true })
}))

// 首次接手：把当前小程序包内的 7 条默认轮播导入成可编辑数据
onlineCatalogRouter.post('/online-catalog/banners/import-defaults', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const total = await prisma.onlineBanner.count()
  if (total > 0) throw httpError('已经有轮播数据，不能重复导入', 409)
  await prisma.onlineBanner.createMany({
    data: DEFAULT_BANNERS.map((banner) => ({
      id: `bn-${crypto.randomUUID()}`,
      ...banner,
      updatedById: req.user.id,
    })),
  })
  const { rows, publish } = await loadBanners()
  res.status(201).json({ ok: true, imported: rows.length, banners: rows.map(serializeBanner), publish })
}))

onlineCatalogRouter.post('/online-catalog/banners/publish', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const { rows, publish } = await loadBanners()
  const enabled = rows.filter((row) => row.enabled)
  if (!enabled.length) throw httpError('至少要有 1 张启用的轮播图才能发布', 409)

  const version = (publish.version || 0) + 1
  const publisher = await getOnlineCatalogPublisher()
  try {
    const result = await publisher.publishBanners(enabled.map((row) => ({
      image: row.image,
      mobileImage: row.mobileImage,
      title: row.title,
      en: row.en,
      subtitle: row.subtitle,
      dateText: row.dateText,
      ctaText: row.ctaText,
      linkType: row.linkType,
      linkValue: row.linkValue,
      sortOrder: row.sortOrder,
    })), { version })
    await prisma.onlineBannerPublish.upsert({
      where: { id: BANNER_PUBLISH_ID },
      update: { state: 'PUBLISHED', version: result.version, checksum: result.checksum, publishedAt: new Date(), lastError: '' },
      create: { id: BANNER_PUBLISH_ID, state: 'PUBLISHED', version: result.version, checksum: result.checksum, publishedAt: new Date() },
    })
    res.json({ ok: true, published: { version: result.version, count: result.count, checksum: result.checksum }, publish: (await loadBanners()).publish })
  } catch (error) {
    await prisma.onlineBannerPublish.upsert({
      where: { id: BANNER_PUBLISH_ID },
      update: { state: 'FAILED', lastError: String(error?.message || error).slice(0, 300) },
      create: { id: BANNER_PUBLISH_ID, state: 'FAILED', lastError: String(error?.message || error).slice(0, 300) },
    }).catch(() => {})
    throw error
  }
}))

// ---- 小程序券模板 ----
// 券的权威在 CloudBase `coupon_templates`：小程序 `coupon` 云函数直接读它，
// 因此这里「保存即生效」，没有发布步骤。已发出的券是领取时的快照，改模板不影响它们。
// 买赠活动配置：写 CloudBase promotions/buy_gift，云函数下单时读同一份文档，保存即生效。
const BUY_GIFT_DOC = 'buy_gift'
function buyGiftDefaults() {
  return {
    active: false,
    triggerType: 'category',
    triggerCategory: '生巧克力',
    triggerProductIds: [],
    tiers: [],
    startAt: null,
    endAt: null,
  }
}
function normalizeBuyGift(input, products) {
  const source = input && typeof input === 'object' ? input : {}
  const byId = new Map(products.map((p) => [String(p.id), p]))
  const triggerType = source.triggerType === 'products' ? 'products' : 'category'
  const triggerCategory = String(source.triggerCategory || '').trim()
  const triggerProductIds = Array.isArray(source.triggerProductIds)
    ? [...new Set(source.triggerProductIds.map((x) => String(x)).filter((id) => byId.has(id)))]
    : []
  if (triggerType === 'category' && !triggerCategory) throw httpError('请选择触发分类', 400)
  if (triggerType === 'products' && !triggerProductIds.length) throw httpError('请至少选择一个触发商品', 400)

  const tiers = (Array.isArray(source.tiers) ? source.tiers : []).map((tier, index) => {
    const minQty = Number(tier && tier.minQty)
    const giftQty = Number(tier && tier.giftQty) || 1
    const giftProductId = String((tier && tier.giftProductId) || '')
    const label = String((tier && tier.label) || '').trim()
    if (!Number.isInteger(minQty) || minQty < 1 || minQty > 99) throw httpError(`第 ${index + 1} 档：满件数需为 1–99 的整数`, 400)
    if (!Number.isInteger(giftQty) || giftQty < 1 || giftQty > 10) throw httpError(`第 ${index + 1} 档：赠品数量需为 1–10`, 400)
    const gift = byId.get(giftProductId)
    if (!gift) throw httpError(`第 ${index + 1} 档：赠品不存在`, 400)
    if (String(gift.status || '') === 'off') throw httpError(`第 ${index + 1} 档：赠品已下架`, 400)
    if (label.length > 30) throw httpError(`第 ${index + 1} 档：文案不超过 30 字`, 400)
    return { minQty, giftProductId, giftQty, label }
  })
  if (!tiers.length) throw httpError('至少配置一个档位', 400)
  tiers.sort((a, b) => a.minQty - b.minQty)
  if (new Set(tiers.map((t) => t.minQty)).size !== tiers.length) throw httpError('档位件数不能重复', 400)

  const startAt = source.startAt == null || source.startAt === '' ? null : Number(source.startAt)
  const endAt = source.endAt == null || source.endAt === '' ? null : Number(source.endAt)
  if (startAt != null && !Number.isFinite(startAt)) throw httpError('开始时间无效', 400)
  if (endAt != null && !Number.isFinite(endAt)) throw httpError('结束时间无效', 400)
  if (startAt != null && endAt != null && endAt <= startAt) throw httpError('结束时间必须晚于开始时间', 400)

  return {
    active: !!source.active,
    triggerType,
    triggerCategory: triggerType === 'category' ? triggerCategory : '',
    triggerProductIds: triggerType === 'products' ? triggerProductIds : [],
    tiers,
    startAt,
    endAt,
  }
}

onlineCatalogRouter.get('/online-catalog/buy-gift', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const app = await getCloudBaseClient()
  if (!app) throw httpError('CloudBase 未配置', 503)
  const db = app.database({ throwOnNotFound: false })
  const doc = await db.collection('promotions').doc(BUY_GIFT_DOC).get().catch(() => null)
  const saved = doc && (Array.isArray(doc.data) ? doc.data[0] : doc.data)
  const rows = (await db.collection('products').limit(200).get()).data || []
  const products = rows.map((row) => ({
    id: String(row._id),
    name: String(row.name || ''),
    category: String(row.category || ''),
    status: String(row.status || ''),
    priceCent: Number(row.priceCent) || null,
  })).filter((row) => row.name)
  const categories = [...new Set(products.map((p) => p.category).filter(Boolean))].sort()
  res.json({
    ok: true,
    config: Object.assign(buyGiftDefaults(), saved || {}),
    products,
    categories,
    // v2 文档对旧面板只读：不回填成可编辑的 v1 表单，避免误保存整份覆盖 rules[]
    readOnly: isV2BuyGiftDoc(saved),
    ruleVersion: isV2BuyGiftDoc(saved) ? 2 : 1,
    readOnlyReason: isV2BuyGiftDoc(saved) ? BUY_GIFT_V2_READ_ONLY_REASON : '',
    v2: buyGiftV2Summary(saved),
  })
}))

onlineCatalogRouter.put('/online-catalog/buy-gift', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'marketing')
  const app = await getCloudBaseClient()
  if (!app) throw httpError('CloudBase 未配置', 503)
  const db = app.database({ throwOnNotFound: false })
  const rows = (await db.collection('products').limit(200).get()).data || []
  const products = rows.map((row) => ({
    id: String(row._id),
    name: String(row.name || ''),
    category: String(row.category || ''),
    status: String(row.status || ''),
  }))
  const config = normalizeBuyGift(req.body, products)
  // 写前重读（尽量靠近写入点，缩短与并发 v2 写入的窗口）：
  //  - 读到 v2（rules[]）→ 409 拒绝，绝不用 v1 结构整份覆盖；
  //  - 读取失败 → 503 中止，无法判断是否覆盖 v2 时必须 fail-closed。
  let existing = null
  try {
    const current = await db.collection('promotions').doc(BUY_GIFT_DOC).get()
    existing = current && (Array.isArray(current.data) ? current.data[0] : current.data)
  } catch (err) {
    throw httpError('无法确认现有买赠规则，已中止保存（未写入任何内容），请稍后重试', 503)
  }
  const decision = buyGiftWriteDecision(existing)
  if (!decision.allow) throw httpError(decision.message, decision.status)
  await db.collection('promotions').doc(BUY_GIFT_DOC).set(Object.assign({}, config, { updatedAt: Date.now(), updatedBy: String(req.user && req.user.username || '') }))
  res.json({ ok: true, config })
}))

// 券效果报表：按模板统计「本期领取 / 已用 / 过期 / 未用 / 核销率」。
// 口径：本期 = 领取时间落在范围内的券（同期群），之后再变状态仍归属本期。
// 注：user_coupons 当前未存储带动订单实收金额（drivenRevenueYuan 暂无数据源）。
export async function buildOnlineCouponReport(
  user,
  { days = 30, minDays = 1, maxDays = 31 } = {},
  { getCloudBaseClient: injectedGetClient = getCloudBaseClient } = {},
) {
  requireConsole(user, 'marketing')
  const safeDays = integer(days, '统计天数', { min: minDays, max: maxDays, fallback: Math.min(Math.max(30, minDays), maxDays) })
  const since = Date.now() - safeDays * 24 * 60 * 60 * 1000

  const app = await injectedGetClient()
  if (!app) throw httpError('CloudBase 未配置', 503)
  const db = app.database({ throwOnNotFound: false })

  const templateRows = (await db.collection('coupon_templates').limit(200).get()).data || []
  const templates = new Map(templateRows.map((row) => [String(row._id), row]))

  const coupons = []
  let skip = 0
  let truncated = false
  while (true) {
    const page = (await db.collection('user_coupons').skip(skip).limit(100).get()).data || []
    coupons.push(...page)
    if (page.length < 100) break
    skip += 100
    if (skip >= 5000) { truncated = true; break }
  }

  const stamp = (value) => {
    if (typeof value === 'number') return value
    const ms = new Date(value).getTime()
    return Number.isFinite(ms) ? ms : 0
  }

  const buckets = new Map()
  const bucketOf = (templateId) => {
    if (!buckets.has(templateId)) {
      buckets.set(templateId, { templateId, received: 0, used: 0, expired: 0, locked: 0, unused: 0, usedCents: 0 })
    }
    return buckets.get(templateId)
  }

  let cohort = 0
  for (const coupon of coupons) {
    const receivedAt = stamp(coupon.receiveTime) || stamp(coupon.createdAt) || stamp(coupon.startTime)
    if (receivedAt < since) continue
    cohort += 1
    const bucket = bucketOf(String(coupon.templateId || ''))
    bucket.received += 1
    const status = String(coupon.status || '')
    if (status === 'used') { bucket.used += 1; bucket.usedCents += Number(coupon.discountCent) || 0 }
    else if (status === 'expired') bucket.expired += 1
    else if (status === 'locked') bucket.locked += 1
    else bucket.unused += 1
  }

  const rows = [...buckets.values()].map((bucket) => {
    const template = templates.get(bucket.templateId) || {}
    return {
      templateId: bucket.templateId,
      name: String(template.name || '(已删除模板)'),
      source: String(template.source || ''),
      sourceLabel: COUPON_SOURCE_LABELS_HINT[String(template.source || '')] || String(template.source || '—'),
      faceCent: Number(template.faceCent) || 0,
      thresholdCent: Number(template.thresholdCent) || 0,
      status: String(template.status || ''),
      validDays: Number(template.validDays) || 0,
      totalQty: template.totalQty == null ? null : Number(template.totalQty),
      issuedQty: Number(template.issuedQty) || 0,
      received: bucket.received,
      used: bucket.used,
      expired: bucket.expired,
      locked: bucket.locked,
      unused: bucket.unused,
      usedCents: bucket.usedCents,
      redeemRate: bucket.received ? Math.round((bucket.used / bucket.received) * 1000) / 10 : 0,
    }
  }).sort((a, b) => b.received - a.received || b.usedCents - a.usedCents)

  const totals = rows.reduce((sum, row) => ({
    received: sum.received + row.received,
    used: sum.used + row.used,
    expired: sum.expired + row.expired,
    locked: sum.locked + row.locked,
    unused: sum.unused + row.unused,
    usedCents: sum.usedCents + row.usedCents,
  }), { received: 0, used: 0, expired: 0, locked: 0, unused: 0, usedCents: 0 })
  totals.redeemRate = totals.received ? Math.round((totals.used / totals.received) * 1000) / 10 : 0

  return { ok: true, days: safeDays, since: new Date(since).toISOString(), cohort, truncated, rows, totals }
}

onlineCatalogRouter.get('/online-catalog/coupon-report', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  res.json(await buildOnlineCouponReport(req.user, {
    days: req.query.days,
    minDays: 7,
    maxDays: 365,
  }))
}))

onlineCatalogRouter.get('/online-catalog/coupon-templates', wrap(async (req, res) => {
  requireConsole(req.user, 'marketing')
  const publisher = await getOnlineCatalogPublisher()
  const rows = await publisher.listCouponTemplates()
  res.json({ ok: true, templates: rows.map(serializeCouponTemplate) })
}))

onlineCatalogRouter.post('/online-catalog/coupon-templates', wrap(async (req, res) => {
  requireConsole(req.user, 'marketing')
  const publisher = await getOnlineCatalogPublisher()
  const data = normalizeCouponTemplate(req.body, null)
  const id = newCouponTemplateId()
  const result = await publisher.writeCouponTemplate({ _id: id, ...data })
  res.status(201).json({ ok: true, template: serializeCouponTemplate(result.doc) })
}))

onlineCatalogRouter.put('/online-catalog/coupon-templates/:id', wrap(async (req, res) => {
  requireConsole(req.user, 'marketing')
  const publisher = await getOnlineCatalogPublisher()
  const existing = await publisher.readCouponTemplate(String(req.params.id))
  if (!existing) throw httpError('券模板不存在', 404)
  const data = normalizeCouponTemplate(req.body, existing)
  const result = await publisher.writeCouponTemplate({ _id: String(req.params.id), ...data })
  res.json({ ok: true, template: serializeCouponTemplate(result.doc) })
}))

onlineCatalogRouter.get('/online-catalog/categories', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const categories = await prisma.onlineCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] })
  res.json({ ok: true, categories })
}))

onlineCatalogRouter.post('/online-catalog/categories', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const body = req.body || {}
  const name = text(body.name, 20, '分类名称', true)
  const sortOrder = integer(body.sortOrder, '排序', { fallback: 0 })
  const category = await prisma.onlineCategory.create({
    data: { id: `oc-${crypto.randomUUID()}`, name, sortOrder, meta: body.meta && typeof body.meta === 'object' ? body.meta : {} },
  })
  res.status(201).json({ ok: true, category })
}))

onlineCatalogRouter.put('/online-catalog/categories/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const body = req.body || {}
  const existing = await prisma.onlineCategory.findUnique({ where: { id: req.params.id } })
  if (!existing) throw httpError('分类不存在', 404)
  const category = await prisma.onlineCategory.update({
    where: { id: existing.id },
    data: {
      name: body.name !== undefined ? text(body.name, 20, '分类名称', true) : existing.name,
      sortOrder: body.sortOrder !== undefined ? integer(body.sortOrder, '排序') : existing.sortOrder,
      isActive: body.isActive !== undefined ? body.isActive === true : existing.isActive,
      meta: body.meta !== undefined && body.meta && typeof body.meta === 'object' ? body.meta : existing.meta,
      version: { increment: 1 },
    },
  })
  res.json({ ok: true, category })
}))

onlineCatalogRouter.get('/online-catalog/items', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const query = text(req.query.q, 50, '搜索词')
  const includeBound = String(req.query.includeBound || '') === '1'
  const items = await prisma.inventoryItem.findMany({
    where: {
      category: 'product',
      isActive: true,
      ...(includeBound ? {} : { onlineProfile: { is: null } }),
      ...(query ? { OR: [{ name: { contains: query } }, { sku: { contains: query } }] } : {}),
    },
    orderBy: { name: 'asc' },
    take: 50,
    select: { id: true, name: true, sku: true, salePriceCents: true, costPriceCents: true, unit: true, spec: true, image: true },
  })
  res.json({ ok: true, items: items.map((item) => ({ ...item, salePriceCents: item.salePriceCents === null ? null : String(item.salePriceCents), costPriceCents: item.costPriceCents === null ? null : String(item.costPriceCents) })) })
}))

onlineCatalogRouter.get('/online-catalog/products', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const query = text(req.query.q, 50, '搜索词')
  const products = await prisma.onlineProductProfile.findMany({
    where: query ? { OR: [{ title: { contains: query } }, { mpId: { contains: query } }, { inventoryItem: { is: { name: { contains: query } } } }] } : undefined,
    include: profileInclude,
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  })
  products.sort((a, b) => ((a.category?.sortOrder ?? 999999) - (b.category?.sortOrder ?? 999999)) || (a.sortOrder - b.sortOrder))
  res.json({ ok: true, products: await withDisplayMedia(products.map(serializeProfile)) })
}))

onlineCatalogRouter.post('/online-catalog/products', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const body = req.body || {}
  const mode = body.mode === 'existing' ? 'existing' : 'new'
  const categoryId = text(body.onlineCategoryId, 120, '线上分类', true)
  const category = await prisma.onlineCategory.findUnique({ where: { id: categoryId } })
  if (!category || !category.isActive) throw httpError('线上分类不存在或已停用', 409)

  const created = await prisma.$transaction(async (tx) => {
    let item
    if (mode === 'existing') {
      item = await tx.inventoryItem.findUnique({ where: { id: String(body.inventoryItemId || '') } })
      if (!item) throw httpError('OS 商品不存在', 404)
      if (item.isActive !== true) throw httpError('OS 商品未启用', 409)
      const used = await tx.onlineProductProfile.findUnique({ where: { inventoryItemId: item.id } })
      if (used) throw httpError('该 OS 商品已有线上档案', 409)
    } else {
      const name = text(body.name, 50, '商品名称', true)
      const sku = text(body.sku, 64, 'SKU', true)
      const salePriceCents = yuanToCentsValue(body.salePrice, '售价')
      const costPriceCents = yuanToCentsValue(body.costPrice, '成本价')
      if (salePriceCents <= 0n) throw httpError('售价必须大于 0')
      let productCategoryId = null
      if (body.productCategoryId !== undefined && body.productCategoryId !== null && String(body.productCategoryId).trim() !== '') {
        const catId = text(body.productCategoryId, 120, 'OS 商品分类', true)
        const posCategory = await tx.productCategory.findUnique({ where: { id: catId } })
        if (!posCategory || !posCategory.isActive) throw httpError('OS 商品分类不存在或已停用', 409)
        productCategoryId = posCategory.id
      }
      item = await tx.inventoryItem.create({
        data: {
          id: `it-${crypto.randomUUID()}`,
          name,
          sku,
          unit: text(body.unit || '份', 20, '单位') || '份',
          spec: text(body.spec, 60, '规格'),
          category: 'product',
          productCategoryId,
          salePriceCents,
          costPriceCents,
          isActive: true,
          trackInventory: body.trackInventory === true,
        },
      })
    }
    const mpId = body.mpId ? normalizeMpId(body.mpId, true) : await suggestMpId(tx, category.name)
    const resolvedPriceCents = hasPriceInput(body)
      ? priceCentsFrom(body, '线上售价')
      : item.salePriceCents
    const data = productProfileData({
      title: body.title !== undefined ? body.title : item.name,
      subtitle: body.subtitle,
      spec: body.spec !== undefined ? body.spec : item.spec,
      unit: body.unit !== undefined ? body.unit : item.unit,
      priceCents: resolvedPriceCents,
      shelfLife: body.shelfLife,
      storage: body.storage,
      media: body.media,
      combo: body.combo,
      mpId,
      sortOrder: body.sortOrder,
      status: body.status,
    }, { item })
    if (data.combo) await assertComboFlavors(prisma, data.combo, mpId)
    const profile = await tx.onlineProductProfile.create({
      data: {
        id: `op-${crypto.randomUUID()}`,
        inventoryItemId: item.id,
        mpId,
        onlineCategoryId: category.id,
        ...data,
      },
      include: profileInclude,
    })
    if (data.combo) {
      await syncComboPolicies(tx, {
        mpId,
        combo: data.combo,
        productId: item.id,
        enabled: profile.status === 'ON',
        userId: req.user.id,
      })
    } else {
      const externalSkuId = onlineSkuId(mpId)
      await tx.onlineProductPolicy.upsert({
        where: { namespace_externalProductId_externalSkuId: { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: mpId, externalSkuId } },
        update: { productId: item.id, enabled: profile.status === 'ON', updatedById: req.user.id },
        create: {
          id: `opp-${crypto.randomUUID()}`,
          namespace: ONLINE_CATALOG_NAMESPACE,
          externalProductId: mpId,
          externalSkuId,
          productId: item.id,
          enabled: profile.status === 'ON',
          updatedById: req.user.id,
        },
      })
    }
    return profile
  })
  res.status(201).json({ ok: true, product: await withDisplayMediaOne(serializeProfile(created)) })
}))

onlineCatalogRouter.put('/online-catalog/products/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const body = req.body || {}
  const existing = await loadProfile(req.params.id)
  if (body.mpId !== undefined && normalizeMpId(body.mpId, true) !== existing.mpId) throw httpError('小程序商品 ID 创建后不能修改', 409)
  let category = existing.category
  if (body.onlineCategoryId !== undefined && body.onlineCategoryId !== existing.onlineCategoryId) {
    category = await prisma.onlineCategory.findUnique({ where: { id: String(body.onlineCategoryId || '') } })
    if (!category || !category.isActive) throw httpError('线上分类不存在或已停用', 409)
  }
  const data = productProfileData(body, { existing, item: existing.inventoryItem })
  if (data.combo) await assertComboFlavors(prisma, data.combo, existing.mpId)
  const hasVariantsInput = Object.prototype.hasOwnProperty.call(body, 'variants')
  const normalizedVariants = hasVariantsInput ? normalizeVariants(body.variants, { combo: data.combo }) : null
  if (data.status === 'ON' && existing.inventoryItem.isActive !== true) throw httpError('对应 OS 商品未启用，不能上架', 409)
  const updated = await prisma.$transaction(async (tx) => {
    if (hasVariantsInput && normalizedVariants.length > 0) {
      const itemIds = normalizedVariants.map((v) => v.inventoryItemId)
      const items = await tx.inventoryItem.findMany({ where: { id: { in: itemIds } } })
      const byId = new Map(items.map((it) => [it.id, it]))
      for (const v of normalizedVariants) {
        const it = byId.get(v.inventoryItemId)
        if (!it) throw httpError(`规格「${v.label}」绑定的 OS 商品不存在`, 404)
        if (it.isActive !== true) throw httpError(`规格「${v.label}」绑定的 OS 商品未启用`, 409)
        if (v.priceCents === null) {
          if (it.salePriceCents === null || it.salePriceCents <= 0n) {
            throw httpError(`规格「${v.label}」缺少有效售价，请填写独立售价`, 400)
          }
          v.priceCents = it.salePriceCents
        }
      }
      const keepIds = normalizedVariants.map((v) => v.id)
      await tx.onlineProductVariant.deleteMany({
        where: { profileId: existing.id, id: { notIn: keepIds } },
      })
      for (const v of normalizedVariants) {
        await tx.onlineProductVariant.upsert({
          where: { id: v.id },
          update: {
            inventoryItemId: v.inventoryItemId,
            label: v.label,
            priceCents: v.priceCents,
            image: v.image,
            sortOrder: v.sortOrder,
            isActive: v.isActive,
          },
          create: {
            id: v.id,
            profileId: existing.id,
            inventoryItemId: v.inventoryItemId,
            label: v.label,
            priceCents: v.priceCents,
            image: v.image,
            sortOrder: v.sortOrder,
            isActive: v.isActive,
          },
        })
      }
    } else if (hasVariantsInput && normalizedVariants.length === 0) {
      await tx.onlineProductVariant.deleteMany({ where: { profileId: existing.id } })
    }
    const profile = await tx.onlineProductProfile.update({
      where: { id: existing.id },
      data: {
        ...data,
        onlineCategoryId: category ? category.id : null,
        version: { increment: 1 },
      },
      include: profileInclude,
    })
    if (data.combo) {
      await syncComboPolicies(tx, {
        mpId: existing.mpId,
        combo: data.combo,
        productId: existing.inventoryItemId,
        enabled: profile.status === 'ON',
        userId: req.user.id,
      })
    } else if (Array.isArray(profile.variants) && profile.variants.length > 0) {
      await syncVariantPolicies(tx, {
        mpId: existing.mpId,
        variants: profile.variants,
        enabled: profile.status === 'ON',
        userId: req.user.id,
      })
      // 同步旧版单品默认 policy（兼容旧版小程序回退），其余停用
      await tx.onlineProductPolicy.upsert({
        where: { namespace_externalProductId_externalSkuId: { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: existing.mpId, externalSkuId: onlineSkuId(existing.mpId, null) } },
        update: { productId: existing.inventoryItemId, enabled: profile.status === 'ON', updatedById: req.user.id },
        create: {
          id: `opp-${crypto.randomUUID()}`,
          namespace: ONLINE_CATALOG_NAMESPACE,
          externalProductId: existing.mpId,
          externalSkuId: onlineSkuId(existing.mpId, null),
          productId: existing.inventoryItemId,
          enabled: profile.status === 'ON',
          updatedById: req.user.id,
        },
      })
    } else {
      await tx.onlineProductPolicy.updateMany({
        where: { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: existing.mpId },
        data: { enabled: profile.status === 'ON', productId: existing.inventoryItemId, updatedById: req.user.id },
      })
      if (hasVariantsInput) {
        // 清空全部规格时，停用残留的 variant policies，仅保留单品默认 policy
        await tx.onlineProductPolicy.updateMany({
          where: {
            namespace: ONLINE_CATALOG_NAMESPACE,
            externalProductId: existing.mpId,
            externalSkuId: { not: onlineSkuId(existing.mpId, null) },
          },
          data: { enabled: false, updatedById: req.user.id },
        })
      }
    }
    return profile
  })
  res.json({ ok: true, product: await withDisplayMediaOne(serializeProfile(updated)) })
}))

onlineCatalogRouter.get('/online-catalog/products/:id/preview', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const profile = await loadProfile(req.params.id)
  if (!profile.category) throw httpError('请先选择线上分类', 409)
  const doc = buildProductDoc({ profile, category: profile.category, item: profile.inventoryItem })
  res.json({ ok: true, doc: { ...doc, media: previewMedia(doc.media) } })
}))

onlineCatalogRouter.post('/online-catalog/products/:id/publish', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const profile = await loadProfile(req.params.id)
  try {
    const result = await publishOne(profile)
    res.json({ ok: true, result })
  } catch (error) {
    await prisma.onlineProductProfile.update({
      where: { id: profile.id },
      data: { publishState: 'FAILED', lastError: String(error.message || '发布失败').slice(0, 500) },
    }).catch(() => {})
    throw error
  }
}))

onlineCatalogRouter.post('/online-catalog/import-existing', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const publisher = await getOnlineCatalogPublisher()
  const docs = await publisher.readAllProducts()
  const report = { created: [], skipped: [], unmatched: [], combo: [], inactive: [], failed: [] }
  for (const doc of docs) {
    try {
      if (!doc?.id) continue
      const existing = await prisma.onlineProductProfile.findUnique({ where: { mpId: doc.id } })
      if (existing) {
        report.skipped.push({ mpId: doc.id, reason: 'ALREADY_MANAGED' })
        continue
      }
      const item = await findImportItem(prisma, doc)
      if (!item) {
        report.unmatched.push({ mpId: doc.id, name: doc.name || '' })
        continue
      }
      if (item.isActive !== true) {
        report.inactive.push({ mpId: doc.id, name: doc.name || '', inventoryItemId: item.id })
        continue
      }
      const categoryName = String(doc.category || '未分类').trim() || '未分类'
      let category = await prisma.onlineCategory.findUnique({ where: { name: categoryName } })
      if (!category) {
        const max = await prisma.onlineCategory.aggregate({ _max: { sortOrder: true } })
        category = await prisma.onlineCategory.create({
          data: {
            id: `oc-${crypto.randomUUID()}`,
            name: categoryName,
            sortOrder: (max._max.sortOrder ?? -1) + 1,
            meta: doc.categoryMeta && typeof doc.categoryMeta === 'object' ? doc.categoryMeta : {},
          },
        })
      }
      const price = Number(doc.unitPriceCent)
      const priceCents = Number.isSafeInteger(price) && price >= 0 ? BigInt(price) : item.salePriceCents
      await prisma.$transaction(async (tx) => {
        await tx.onlineProductProfile.create({
          data: {
            id: `op-${crypto.randomUUID()}`,
            inventoryItemId: item.id,
            mpId: doc.id,
            onlineCategoryId: category.id,
            title: String(doc.name || item.name || '').slice(0, 50),
            subtitle: String(doc.subtitle || '').slice(0, 80),
            spec: String(doc.spec || item.spec || '').slice(0, 60),
            unit: String(doc.unit || item.unit || '份').slice(0, 20),
            priceCents,
            shelfLife: String(doc.shelfLife || '').slice(0, 40),
            storage: String(doc.storage || '').slice(0, 40),
            media: doc.media && typeof doc.media === 'object' ? doc.media : {},
            combo: doc.combo && typeof doc.combo === 'object' ? doc.combo : null,
            sortOrder: Number.isInteger(doc.sortOrder) ? doc.sortOrder : 0,
            status: doc.status === 'on' ? 'ON' : 'OFF',
            publishState: 'PUBLISHED',
            publishedVersion: 1,
            publishedAt: new Date(),
          },
        })
        // 组合商品的 SKU 是按口味组合逐条映射的（onlineSkuId(mpId, flavors)），
        // 这里不能建「无口味」那条，否则会污染结算映射。
        if (!doc.combo) {
          const externalSkuId = onlineSkuId(doc.id)
          await tx.onlineProductPolicy.upsert({
            where: { namespace_externalProductId_externalSkuId: { namespace: ONLINE_CATALOG_NAMESPACE, externalProductId: doc.id, externalSkuId } },
            update: { productId: item.id, enabled: doc.status === 'on', updatedById: req.user.id },
            create: {
              id: `opp-${crypto.randomUUID()}`,
              namespace: ONLINE_CATALOG_NAMESPACE,
              externalProductId: doc.id,
              externalSkuId,
              productId: item.id,
              enabled: doc.status === 'on',
              updatedById: req.user.id,
            },
          })
        }
      })
      report.created.push({ mpId: doc.id, name: doc.name || '', inventoryItemId: item.id, category: category.name })
      if (doc.combo) report.combo.push({ mpId: doc.id, name: doc.name || '', slots: doc.combo.slots ?? null })
    } catch (error) {
      report.failed.push({ mpId: doc?.id || '', error: error.message || '导入失败' })
    }
  }
  res.json({ ok: true, report })
}))

onlineCatalogRouter.post('/online-catalog/publish-batch', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'products')
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((id) => String(id)).filter(Boolean) : []
  if (!ids.length || ids.length > 100) throw httpError('请选择 1-100 个商品发布')
  // 批量发布时目录只读一次，避免每个商品都拉全量文档
  let catalogDocs = null
  try {
    const publisher = await getOnlineCatalogPublisher()
    catalogDocs = await publisher.readAllProducts()
  } catch {
    catalogDocs = null
  }
  const results = []
  for (const id of ids) {
    try {
      const profile = await loadProfile(id)
      const result = await publishOne(profile, { catalogDocs })
      results.push({ id, ok: true, result })
    } catch (error) {
      await prisma.onlineProductProfile.update({ where: { id }, data: { publishState: 'FAILED', lastError: String(error.message || '发布失败').slice(0, 500) } }).catch(() => {})
      results.push({ id, ok: false, error: error.message || '发布失败' })
    }
  }
  res.json({ ok: results.every((row) => row.ok), results })
}))

// ---------------- 历史订单归档（只读；来源 CloudBase `orders`） ----------------
//
// 小程序 1.0.x 下单写的是 CloudBase `orders`；OS 的 online_settlements 只覆盖
// 新结账链路，两者不是一套系统。历史订单归档到独立表，仅用于检索核对，
// 不参与发货、退款与财务结算（避免影响结算口径）。

const ARCHIVE_STATE_LABEL = {
  PENDING_PAYMENT: '待付款',
  PENDING_SHIPMENT: '待发货',
  PAID: '待发货',
  SHIPPED: '已发货',
  PENDING_REVIEW: '待评价',
  COMPLETED: '已完成',
  REFUNDED: '已退款',
  CANCELLED: '已取消',
}

export function serializeArchiveOrder(row) {
  const items = Array.isArray(row.items) ? row.items : []
  return {
    id: row.id,
    payNo: row.payNo,
    orderNo: row.orderNo,
    state: row.status,
    stateLabel: ARCHIVE_STATE_LABEL[row.status] || row.status,
    createdAt: row.createdAt,
    paidAt: row.paidAt,
    shippedAt: row.shippedAt,
    receivedAt: row.receivedAt,
    cancelledAt: row.cancelledAt,
    goodsCents: String(row.goodsCents),
    shippingCents: String(row.shippingCents),
    totalCents: String(row.totalCents),
    paidCents: String(row.paidCents),
    refundCents: String(row.refundCents),
    // 优先读结构化列，旧记录兜底 raw 快照（确保 BigInt 转字符串无序列化异常）。
    discountCents: String(
      Number(row.discountCents || 0) > 0
        ? Number(row.discountCents)
        : Number(((row.raw && row.raw.amountCent && row.raw.amountCent.discountCent) ||
          Math.round(Number((row.raw && row.raw.discountTotal) || 0) * 100)) || 0)
    ),
    couponName: String(row.couponName || (row.raw && row.raw.coupon && row.raw.coupon.name) || ''),
    couponTemplateId: String(row.couponTemplateId || (row.raw && row.raw.coupon && row.raw.coupon.templateId) || ''),
    cancelReason: String(row.cancelReason || (row.raw && row.raw.cancelReason) || ''),
    gifts: normalizeArchiveGifts(row.giftsJson && row.giftsJson.length ? row.giftsJson : row.raw?.gifts, row.raw?.gift),
    pickupCode: String(row.pickupCode || (row.raw && row.raw.pickupCode) || ''),
    pickupDate: String(row.pickupDate || (row.raw && row.raw.pickupDate) || ''),
    deliveryType: row.deliveryType,
    deliveryLabel: row.deliveryType === 'pickup' ? '门店自提' : row.deliveryType === 'delivery' ? '快递配送' : '—',
    storeName: row.storeName,
    carrier: row.carrier,
    trackingNo: row.trackingNo,
    transactionId: row.transactionId,
    wechatShippingStatus: String(row.wechatShippingStatus || (row.raw && row.raw.wechatShippingStatus) || ''),
    customer: { name: row.recipientName, phone: row.recipientPhone, address: row.recipientAddress },
    lines: items.map((item) => ({
      id: item.productId || '',
      name: item.productName || item.name || '',
      spec: item.spec || '',
      quantity: Number(item.qty) || 0,
      amountCents: String(item.lineAmountCent || 0),
    })),
    lineCount: items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0),
  }
}

onlineCatalogRouter.post('/online-catalog/order-archive/sync', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders')
  const result = await syncOrderArchive()
  res.json({ ok: true, ...result })
}))

// 已发货订单的微信发货信息补同步（只重传，不改订单状态）。
onlineCatalogRouter.post('/online-catalog/order-archive/:payNo/sync-shipping', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders', 'shipments')
  const payNo = text(req.params.payNo, 40, '订单号')
  const result = await syncLegacyWechatShipping({
    payNo,
    prisma,
    cloudbase: await getCloudBaseClient(),
    upload: uploadLegacyShipping,
  })
  res.json(result)
}))

// 小程序订单在 OS 直接发货：写回 CloudBase orders（权威）+ best-effort 同步微信。
onlineCatalogRouter.post('/online-catalog/order-archive/:payNo/ship', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders', 'shipments')
  const payNo = text(req.params.payNo, 40, '订单号')
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const result = await shipLegacyArchiveOrder({
    payNo,
    carrierCode: body.carrierCode,
    trackingNo: body.trackingNo,
    prisma,
    cloudbase: await getCloudBaseClient(),
    upload: uploadLegacyShipping,
  })
  res.json(result)
}))

onlineCatalogRouter.get('/online-catalog/order-archive', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'orders')
  const keyword = normalizeOrderKeyword(text(req.query.q, 50, '搜索词'))
  const state = text(req.query.state, 20, '状态')
  const page = integer(req.query.page, '页码', { min: 1, max: 1000, fallback: 1 })

  const where = {}
  if (state) where.status = state
  if (keyword) {
    where.OR = [
      { payNo: { contains: keyword } },
      { orderNo: { contains: keyword } },
      { recipientName: { contains: keyword } },
      { recipientPhone: { contains: keyword } },
    ]
  }

  const [total, rows, grouped, paid, net] = await Promise.all([
    prisma.onlineOrderArchive.count({ where }),
    prisma.onlineOrderArchive.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * ORDER_PAGE_SIZE,
      take: ORDER_PAGE_SIZE,
    }),
    prisma.onlineOrderArchive.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.onlineOrderArchive.aggregate({ where: { paidAt: { not: null } }, _count: { _all: true }, _sum: { paidCents: true } }),
    prisma.onlineOrderArchive.aggregate({
      where: { status: { in: ['PENDING_SHIPMENT', 'PAID', 'SHIPPED', 'PENDING_REVIEW', 'COMPLETED'] } },
      _count: { _all: true },
      _sum: { paidCents: true },
    }),
  ])

  res.json({
    ok: true,
    total,
    page,
    pageSize: ORDER_PAGE_SIZE,
    stats: {
      all: grouped.reduce((sum, group) => sum + group._count._all, 0),
      byState: Object.fromEntries(grouped.map((group) => [group.status, group._count._all])),
      paidOrders: paid._count._all,
      paidCents: String(paid._sum.paidCents || 0),
      netOrders: net._count._all,
      netCents: String(net._sum.paidCents || 0),
    },
    orders: rows.map(serializeArchiveOrder),
  })
}))

// ---------------- 小程序管理台：模块级授权（开发者分配） ----------------

/** 当前账号在管理台可用的模块 + 是否具备分配权 */
onlineCatalogRouter.get('/online-catalog/access', wrap(async (req, res) => {
  const modules = mpConsoleModulesOf(req.user)
  res.json({
    ok: true,
    modules,
    canManageAccess: canManageMpConsoleAccess(req.user),
    role: req.user?.role || '',
  })
}))

/** 授权清单：仅开发者可见（含每个账号的模块开关与分配痕迹） */
onlineCatalogRouter.get('/online-catalog/access/grants', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (!canManageMpConsoleAccess(req.user)) throw httpError('仅开发者可分配管理台权限', 403)
  const users = await prisma.user.findMany({
    where: { role: { not: 'public' } },
    select: { id: true, username: true, displayName: true, role: true, status: true, permissions: true, assetCenter: true },
    orderBy: [{ role: 'asc' }, { username: 'asc' }],
    take: 500,
  })
  res.json({
    ok: true,
    users: users.map((user) => {
      const normalized = normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)
      return {
        id: user.id,
        username: user.username,
        displayName: user.displayName || '',
        role: user.role,
        status: user.status,
        modules: normalized.mpConsole.modules,
        explicit: normalized.mpConsole.explicit,
        updatedAt: normalized.mpConsole.updatedAt,
        updatedBy: normalized.mpConsole.updatedBy,
        self: user.id === req.user.id,
      }
    }),
  })
}))

/** 分配/修改某账号的管理台模块（保存即生效：下一次请求按新权限校验） */
onlineCatalogRouter.put('/online-catalog/access/grants/:userId', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (!canManageMpConsoleAccess(req.user)) throw httpError('仅开发者可分配管理台权限', 403)
  const target = await prisma.user.findUnique({
    where: { id: String(req.params.userId) },
    select: { id: true, username: true, role: true, status: true, permissions: true, assetCenter: true },
  })
  if (!target) throw httpError('账号不存在', 404)
  if (target.id === req.user.id) throw httpError('不能修改自己的权限，请让其他开发者操作', 400)
  if (target.role === 'cashier') throw httpError('门店收银账号不进入小程序管理台', 400)
  if (target.role === 'public') throw httpError('该账号不是内部账号', 400)

  const body = req.body && typeof req.body === 'object' ? req.body : {}
  const incoming = body.modules && typeof body.modules === 'object' ? body.modules : {}
  const modules = {}
  for (const key of MP_CONSOLE_MODULE_KEYS) modules[key] = incoming[key] === true
  if (target.role === 'developer') modules.settings = true

  const base = target.permissions && typeof target.permissions === 'object' && !Array.isArray(target.permissions)
    ? target.permissions
    : {}
  const now = new Date()
  const updated = await prisma.user.update({
    where: { id: target.id },
    data: {
      permissions: {
        ...base,
        mpConsole: { modules, updatedAt: now.toISOString(), updatedBy: req.user.username },
      },
      permissionsUpdatedAt: now,
      permissionsUpdatedBy: req.user.username,
    },
    select: { id: true, username: true, role: true, permissions: true, assetCenter: true },
  })
  const normalized = normalizeAccountPermissions(updated.permissions, updated.role, updated.assetCenter === true)
  res.json({
    ok: true,
    user: {
      id: updated.id,
      username: updated.username,
      role: updated.role,
      modules: normalized.mpConsole.modules,
      explicit: normalized.mpConsole.explicit,
      updatedAt: normalized.mpConsole.updatedAt,
      updatedBy: normalized.mpConsole.updatedBy,
    },
  })
}))

/** 发布记录（设置模块专用，避免为了读状态而放开商品/轮播的接口权限） */
onlineCatalogRouter.get('/online-catalog/publish-records', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireConsole(req.user, 'settings')
  const [products, banner] = await Promise.all([
    prisma.onlineProductProfile.findMany({
      select: { mpId: true, title: true, status: true, publishState: true, publishedAt: true, lastError: true, sortOrder: true },
      orderBy: [{ sortOrder: 'asc' }],
      take: 300,
    }),
    prisma.onlineBannerPublish.findUnique({ where: { id: 'default' } }),
  ])
  res.json({
    ok: true,
    products: products.map((product) => ({
      mpId: product.mpId,
      title: product.title,
      status: product.status,
      publishState: product.publishState,
      publishedAt: product.publishedAt,
      lastError: product.lastError,
    })),
    banner: banner ? {
      state: banner.state,
      version: banner.version,
      publishedAt: banner.publishedAt,
      lastError: banner.lastError,
      checksum: banner.checksum,
    } : null,
  })
}))
