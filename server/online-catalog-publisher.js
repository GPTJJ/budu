/**
 * ONLINE-CATALOG-ADMIN-001 — CloudBase publisher.
 *
 * The OS server is the management authority; this module projects one profile
 * into the MiniProgram `products` collection and updates `_meta.categories`.
 * It never deletes unknown documents and never performs a full collection
 * overwrite.
 */
import crypto from 'node:crypto'
import { httpError } from './pos-core.js'

const COLLECTION = 'products'
const META_DOC = '_meta'
const DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i
const EXT = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp', gif: 'gif' }

let cachedPublisher = null

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = stable(value[key])
      return out
    }, {})
  }
  return value
}

export function checksum(value) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

/** 组合商品：保留口味槽位定义；若已声明单盒价，则跟随线上价一起更新 */
export function normalizeCombo(value, unitPriceCent) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const combo = { ...value }
  if ('unitPriceCent' in combo) combo.unitPriceCent = unitPriceCent
  return combo
}

/** 多规格子款式：仅投影启用项，字段白名单与小程序端契约一致 */
export function normalizeVariantsForDoc(variants) {
  if (!Array.isArray(variants) || !variants.length) return []
  return variants
    .filter((v) => v && v.isActive !== false && typeof v.id === 'string' && v.id.trim() !== '')
    .map((v, idx) => {
      const rawPrice = v.unitPriceCent !== undefined && v.unitPriceCent !== null
        ? v.unitPriceCent
        : (v.priceCents !== undefined && v.priceCents !== null ? v.priceCents : v.inventoryItem?.salePriceCents)
      const priceCent = rawPrice === undefined || rawPrice === null ? 0 : Number(rawPrice)
      if (!Number.isSafeInteger(priceCent) || priceCent < 0) throw httpError(`规格「${v.label || v.id}」售价无效`, 409)
      return {
        id: String(v.id).trim(),
        label: String(v.label || '').trim(),
        unitPriceCent: priceCent,
        image: typeof v.image === 'string' ? v.image.trim() : '',
        sortOrder: Number.isFinite(Number(v.sortOrder)) ? Number(v.sortOrder) : idx,
      }
    })
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id))
}

export function buildProductDoc({ profile, category, item, combo = null, variants = null }) {
  if (!profile?.mpId) throw httpError('缺少小程序商品 ID', 409)
  if (!category?.name) throw httpError('缺少线上分类', 409)
  const resolvedCombo = normalizeCombo(combo, 0)
  const resolvedVariants = normalizeVariantsForDoc(variants !== null ? variants : profile.variants)
  if (resolvedCombo && resolvedVariants.length > 0) {
    throw httpError('组合商品不能同时配置多规格子款式', 409)
  }
  const price = profile.priceCents !== null && profile.priceCents !== undefined ? profile.priceCents : item?.salePriceCents
  const baseUnitPriceCent = price === null || price === undefined ? 0 : Number(price)
  const unitPriceCent = resolvedVariants.length > 0
    ? Math.min(...resolvedVariants.map((v) => v.unitPriceCent))
    : baseUnitPriceCent
  if (!Number.isSafeInteger(unitPriceCent) || unitPriceCent < 0) throw httpError('线上售价无效', 409)
  if (profile.status === 'ON' && unitPriceCent <= 0) throw httpError('上架商品必须有大于 0 的售价', 409)
  if (profile.status === 'ON' && resolvedVariants.some((v) => v.unitPriceCent <= 0)) {
    throw httpError('上架商品的所有启用规格售价必须大于 0', 409)
  }
  return {
    id: profile.mpId,
    name: profile.title || item?.name || '',
    category: category.name,
    status: profile.status === 'ON' ? 'on' : 'off',
    sortOrder: profile.sortOrder || 0,
    unit: profile.unit || item?.unit || '份',
    spec: profile.spec || item?.spec || '',
    unitPriceCent,
    shelfLife: profile.shelfLife || '',
    storage: profile.storage || '',
    subtitle: profile.subtitle || '',
    media: profile.media && typeof profile.media === 'object' ? profile.media : {},
    combo: normalizeCombo(combo, unitPriceCent),
    variants: resolvedVariants,
    categoryMeta: category.meta && typeof category.meta === 'object' ? category.meta : {},
  }
}

export function createOnlineCatalogPublisher({ app, envId = '', logger = console } = {}) {
  if (!app) throw httpError('CloudBase publisher 未初始化', 503)
  const db = app.database()

  async function uploadDataUrl(dataUrl, mpId, slot, index = 0) {
    const match = String(dataUrl || '').match(DATA_URL_RE)
    if (!match) return dataUrl
    const ext = EXT[match[1].toLowerCase()] || 'jpg'
    const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
    if (!buffer.length) throw httpError('图片内容为空', 409)
    if (buffer.length > 600000) throw httpError('图片超过 600KB，请压缩后重试', 409)
    const cloudPath = `product-cover/${mpId}/${slot}-${index}.${ext}`
    const result = await app.uploadFile({ cloudPath, fileContent: buffer })
    const fileID = result?.fileID || result?.fileId
    if (!fileID) throw httpError('CloudBase 图片上传未返回 fileID', 502)
    return fileID
  }

  async function materializeMedia(media, mpId) {
    const source = media && typeof media === 'object' ? media : {}
    const output = { ...source }
    if (typeof source.cover === 'string' && DATA_URL_RE.test(source.cover)) {
      output.cover = await uploadDataUrl(source.cover, mpId, 'cover')
    }
    for (const key of ['gallery', 'detail']) {
      if (Array.isArray(source[key])) {
        output[key] = []
        for (let index = 0; index < source[key].length; index += 1) {
          const value = source[key][index]
          output[key].push(typeof value === 'string' && DATA_URL_RE.test(value)
            ? await uploadDataUrl(value, mpId, key, index)
            : value)
        }
      }
    }
    return output
  }

  async function readProduct(mpId) {
    const result = await db.collection(COLLECTION).where({ id: mpId }).limit(1).get()
    return (result?.data || [])[0] || null
  }

  async function readAllProducts() {
    const result = await db.collection(COLLECTION).limit(200).get()
    return (result?.data || []).filter((doc) => doc && doc.id && doc.id !== META_DOC)
  }

  async function publishProduct({ profile, category, item }) {
    const existing = await readProduct(profile.mpId)
    // 档案没存组合定义时，沿用 CloudBase 现有值，避免把 combo 覆盖成 null
    const doc = buildProductDoc({ profile, category, item, combo: profile.combo ?? existing?.combo ?? null, variants: profile.variants })
    doc.media = await materializeMedia(doc.media, doc.id)
    if (Array.isArray(doc.variants) && doc.variants.length > 0) {
      for (let i = 0; i < doc.variants.length; i += 1) {
        const v = doc.variants[i]
        if (typeof v.image === 'string' && DATA_URL_RE.test(v.image)) {
          v.image = await uploadDataUrl(v.image, doc.id, `variant-${v.id}`, i)
        }
      }
    }
    if (existing) {
      // @cloudbase/node-sdk document.update/add/set take the payload directly
      // (unlike the wx client SDK's { data: ... } wrapper).
      await db.collection(COLLECTION).doc(existing._id).update(doc)
    } else {
      await db.collection(COLLECTION).add(doc)
    }
    // CloudBase is eventually consistent: retry the read-back so a stale
    // snapshot right after the write does not fail checksum verification.
    let readBack = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      readBack = await readProduct(doc.id)
      if (!readBack) continue
      const actual = checksum({
        id: readBack.id,
        name: readBack.name,
        category: readBack.category,
        status: readBack.status,
        sortOrder: readBack.sortOrder,
        unit: readBack.unit,
        spec: readBack.spec,
        unitPriceCent: readBack.unitPriceCent,
        shelfLife: readBack.shelfLife,
        storage: readBack.storage,
        subtitle: readBack.subtitle,
        media: readBack.media || {},
        combo: readBack.combo ?? null,
        variants: Array.isArray(readBack.variants) ? readBack.variants : [],
        categoryMeta: readBack.categoryMeta || {},
      })
      if (checksum(doc) === actual) {
        logger.info?.('[online-catalog] published', { mpId: doc.id, envId, action: existing ? 'updated' : 'created', checksum: actual, attempts: attempt + 1 })
        return { action: existing ? 'updated' : 'created', checksum: actual, doc }
      }
    }
    if (!readBack) throw httpError('发布后回读不到商品', 502)
    throw httpError('发布回读校验失败，请重试', 502)
  }

  const BANNER_COLLECTION = 'home_banners'
  const BANNER_DOC = 'config'

  async function readBannerConfig() {
    try {
      const result = await db.collection(BANNER_COLLECTION).doc(BANNER_DOC).get()
      // @cloudbase/node-sdk 的 doc().get() 返回 { data: [doc] }（数组），
      // 集合/文档不存在时 data 为空数组（truthy！）——必须先解出文档再判空，
      // 否则「首次发布」会被误判为「已存在」而走 update，静默写不进去。
      const data = result?.data
      const doc = Array.isArray(data) ? data[0] : data
      return doc && typeof doc === 'object' ? doc : null
    } catch {
      // 集合/文档不存在时返回 null（首次发布走 set）
      return null
    }
  }

  /**
   * 轮播整包覆盖：小程序端只读一个文档。
   * 用「单文档数组」而不是多文档，是为了让一次发布成为原子替换 —— 排序、增删、
   * 启停在客户端看来不会出现「删到一半」的中间态。
   */
  async function publishBanners(banners, { version = 1 } = {}) {
    const payload = {
      id: BANNER_DOC,
      version,
      updatedAt: new Date().toISOString(),
      banners: (banners || []).map((banner) => ({
        image: banner.image,
        mobile_image: banner.mobileImage || '',
        title: banner.title,
        en: banner.en || '',
        subtitle: banner.subtitle || '',
        date_text: banner.dateText || '',
        cta_text: banner.ctaText || '',
        link_type: banner.linkType || 'none',
        link_value: banner.linkValue || '',
        sort_order: banner.sortOrder || 0,
      })),
    }
    if (!payload.banners.length) throw httpError('至少要有 1 张启用的轮播图才能发布', 409)

    const ref = db.collection(BANNER_COLLECTION).doc(BANNER_DOC)
    const existing = await readBannerConfig()
    if (existing) await ref.update(payload)
    else await ref.set(payload)

    const expected = checksum({ version: payload.version, banners: payload.banners })
    let readBack = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      readBack = await readBannerConfig()
      if (!readBack) continue
      const actual = checksum({ version: readBack.version, banners: readBack.banners || [] })
      if (actual === expected) {
        logger.info?.('[online-catalog] banners published', { envId, count: payload.banners.length, version: payload.version, attempts: attempt + 1 })
        // 返回给发布状态表存储的指纹只含「启用条目内容」（不含 version），
        // 与脏检查 bannerChecksum(rows) 同口径——否则每次发布后都会被误判为
        // 「有改动未同步」（version 每次发布必然变化）。
        // 回读校验仍用带 version 的指纹，防止把旧版本文档误认成本次发布结果。
        return { action: existing ? 'updated' : 'created', checksum: checksum(payload.banners), count: payload.banners.length, version: payload.version }
      }
    }
    if (!readBack) throw httpError('轮播发布后回读不到配置', 502)
    throw httpError('轮播发布回读校验失败，请重试', 502)
  }

  async function publishCategories(categories) {    const names = (categories || []).map((category) => category.name).filter(Boolean)
    if (!names.length) throw httpError('没有可发布的线上分类', 409)
    const metaRef = db.collection(COLLECTION).doc(META_DOC)
    let existing = null
    try { existing = await metaRef.get() } catch { existing = null }
    if (existing?.data && !Array.isArray(existing.data)) await metaRef.update({ categories: names })
    else await metaRef.set({ categories: names })
    logger.info?.('[online-catalog] categories published', { envId, count: names.length })
    return { categories: names }
  }

  // ---- 券模板（coupon_templates）----
  // 券的权威在 CloudBase：小程序 `coupon` 云函数直接读这个集合，所以管理台保存即生效，
  // 不需要像商品那样「发布」——发布是为了把 OS 的档案投影成小程序文档，这里没有第二份档案。
  const COUPON_COLLECTION = 'coupon_templates'

  function pickCouponDoc(result) {
    const data = result?.data
    const doc = Array.isArray(data) ? data[0] : data
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null
  }

  async function listCouponTemplates() {
    try {
      const result = await db.collection(COUPON_COLLECTION).limit(200).get()
      return (result?.data || []).filter((doc) => doc && typeof doc === 'object' && !Array.isArray(doc))
    } catch {
      // 集合还不存在时按空列表处理（首次使用）
      return []
    }
  }

  async function readCouponTemplate(id) {
    try {
      return pickCouponDoc(await db.collection(COUPON_COLLECTION).doc(String(id)).get())
    } catch {
      return null
    }
  }

  /**
   * 写入券模板。
   * - 已存在：update（不动 issuedQty —— 那是运行态计数，由云函数的条件自增维护）
   * - 不存在：add，_id 由调用方给定（业务可读 id）
   * 回读校验失败按 502 抛出，避免管理台显示成功但库里没变。
   */
  async function writeCouponTemplate(doc) {
    const id = String(doc?._id || '')
    if (!id) throw httpError('券模板缺少 id', 409)
    const payload = { ...doc }
    delete payload._id
    delete payload.issuedQty

    const existing = await readCouponTemplate(id)
    if (existing) {
      await db.collection(COUPON_COLLECTION).doc(id).update(payload)
    } else {
      await db.collection(COUPON_COLLECTION).add({ _id: id, ...payload, issuedQty: 0 })
    }

    let readBack = null
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
      readBack = await readCouponTemplate(id)
      if (!readBack) continue
      const same = readBack.name === payload.name
        && Number(readBack.faceCent) === Number(payload.faceCent)
        && Number(readBack.thresholdCent) === Number(payload.thresholdCent)
        && String(readBack.status) === String(payload.status)
      if (same) {
        logger.info?.('[online-catalog] coupon template saved', { id, envId, action: existing ? 'updated' : 'created' })
        return { action: existing ? 'updated' : 'created', doc: readBack }
      }
    }
    if (!readBack) throw httpError('保存后回读不到券模板', 502)
    throw httpError('券模板回读校验失败，请重试', 502)
  }

  return {
    publishProduct,
    publishCategories,
    publishBanners,
    readProduct,
    readAllProducts,
    readBannerConfig,
    listCouponTemplates,
    readCouponTemplate,
    writeCouponTemplate,
    uploadDataUrl,
    buildProductDoc,
    envId
  }
}

export async function getOnlineCatalogPublisher() {
  if (cachedPublisher) return cachedPublisher
  const envId = String(process.env.TCB_ENV_ID || '').trim()
  const secretId = String(process.env.TCB_SECRET_ID || '').trim()
  const secretKey = String(process.env.TCB_SECRET_KEY || '').trim()
  if (!envId || !secretId || !secretKey) {
    throw httpError('CloudBase 发布凭据未配置（TCB_ENV_ID / TCB_SECRET_ID / TCB_SECRET_KEY）', 503)
  }
  const imported = await import('@cloudbase/node-sdk').catch(() => {
    throw httpError('CloudBase SDK 未安装，请先执行 npm install', 503)
  })
  const sdk = imported.default || imported
  let app
  try {
    app = sdk.init({ env: envId, secretId, secretKey })
  } catch (error) {
    throw httpError(`CloudBase 初始化失败：${error.message || error}`, 503)
  }
  cachedPublisher = createOnlineCatalogPublisher({ app, envId })
  return cachedPublisher
}
