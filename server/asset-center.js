import crypto from 'node:crypto'
import { Router } from 'express'
import { prisma, dbReady } from './pg.js'
import { listUsers, updateUser } from './user-store.js'
import { httpError } from './pos-core.js'
import { storeAssetData, readAssetData, assetObjectKey } from './asset-storage.js'
import { MODULE_KEYS, hasModuleAccess, isSuperUser, normalizeAccountPermissions } from '../shared/accountPermissions.js'

export const assetCenterRouter = Router()

const BUILTIN_CATEGORIES = [
  { key: 'license', name: '企业证照', sort: 1 },
  { key: 'brand', name: '品牌信息', sort: 2 },
  { key: 'contract', name: '合同中心', sort: 3 },
  { key: 'quality', name: '产品质检', sort: 4 },
  { key: 'other', name: '其他文件', sort: 5 },
]

const MAX_VERSIONS = 20
const STORAGE_SOFT_LIMIT_BYTES = 1024 * 1024 * 1024

async function categoryRows() {
  if (!dbReady()) return BUILTIN_CATEGORIES.map((c) => ({ ...c, builtin: true, createdAt: null, updatedAt: null }))
  try {
    const rows = await prisma.assetCategory.findMany({ orderBy: { sort: 'asc' } })
    return rows.length > 0
      ? rows
      : BUILTIN_CATEGORIES.map((c) => ({ ...c, builtin: true, createdAt: null, updatedAt: null }))
  } catch {
    return BUILTIN_CATEGORIES.map((c) => ({ ...c, builtin: true, createdAt: null, updatedAt: null }))
  }
}

async function categoryKeys() {
  return (await categoryRows()).map((r) => r.key)
}

const DAY_MS = 24 * 60 * 60 * 1000

const wrap = (handler) => async (req, res) => {
  try {
    await handler(req, res)
  } catch (error) {
    const status = error.status || 500
    if (status >= 500) console.error('[asset-center]', error)
    res.status(status).json({ error: error.message || '服务器错误' })
  }
}

export function canViewAssets(user) {
  return hasModuleAccess(user, MODULE_KEYS.ASSET_CENTER)
}

export function canUseAiAssetCenterTool(user) {
  // 严格 fail-closed：仅向拥有 budu 档案馆权限的管理层（developer/admin）开放；manager 默认拒绝全公司档案。
  if (!user || user.role === 'manager' || !['developer', 'admin'].includes(user.role)) return false
  return canViewAssets(user)
}

function assetStatusWithWindow(file, now = new Date(), expiringWithinDays = 30) {
  if (file.category !== 'license' || !file.expiryDate || file.isPermanent) return 'normal'
  const daysLeft = Math.ceil((new Date(file.expiryDate).getTime() - now.getTime()) / DAY_MS)
  if (daysLeft < 0) return 'expired'
  if (daysLeft <= expiringWithinDays) return 'expiring'
  return 'normal'
}

function clampPositiveInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) return fallback
  return n
}

export function classifyFileKind(mimeType) {
  const s = String(mimeType || '').trim()
  if (/pdf/i.test(s)) return 'pdf'
  if (/^image\//i.test(s)) return 'image'
  return 'other'
}

/**
 * 纯本地 PG 的 budu 档案馆只读元数据摘要（供 AI 助手 v1.3/v1.4 使用）。
 * 严格 DB 层 select 白名单：不查询也不返回 dataUrl、storageKey、storageProvider、
 * thumbnail、licenseNo、issuingAuthority、description 或任何下载/签名链接。
 * search 仅匹配 name 与 tags，禁止匹配 licenseNo / description。
 */
export async function buildAssetCenterSummarySafe(user, options = {}, db = prisma) {
  if (!canUseAiAssetCenterTool(user)) {
    throw httpError('当前账号无 budu 档案馆查看权限', 403)
  }
  if (db === prisma && !dbReady()) {
    throw httpError('数据库未配置', 503)
  }

  const now = options.now instanceof Date ? options.now : new Date()
  const expiringWithinDays = clampPositiveInt(options.expiringWithinDays, 30, 1, 365)
  const limit = clampPositiveInt(options.limit, 10, 1, 20)
  const rawStatus = String(options.status || 'all').trim().toLowerCase()
  const status = ['all', 'normal', 'expiring', 'expired'].includes(rawStatus) ? rawStatus : 'all'
  const search = String(options.search || '').trim().slice(0, 50)
  const rawCategory = String(options.category || '').trim().slice(0, 40)

  let categories = BUILTIN_CATEGORIES
  if (db?.assetCategory?.findMany) {
    try {
      const catRows = await db.assetCategory.findMany({ orderBy: { sort: 'asc' } })
      if (Array.isArray(catRows) && catRows.length > 0) categories = catRows
    } catch {
      /* 回退内置分类映射 */
    }
  }
  const categoryByKey = new Map(categories.map((c) => [c.key, c.name]))
  const categoryByName = new Map(categories.map((c) => [c.name, c.key]))
  let category = ''
  if (rawCategory) {
    if (categoryByKey.has(rawCategory)) category = rawCategory
    else if (categoryByName.has(rawCategory)) category = categoryByName.get(rawCategory)
    else category = rawCategory
  }

  const windowEnd = new Date(now.getTime() + expiringWithinDays * DAY_MS)
  const default30End = new Date(now.getTime() + 30 * DAY_MS)
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)

  const where = { deletedAt: null }
  if (category) where.category = category
  const andClauses = []
  if (status === 'expired') {
    where.category = category || 'license'
    where.isPermanent = false
    where.expiryDate = { lt: now }
  } else if (status === 'expiring') {
    where.category = category || 'license'
    where.isPermanent = false
    where.expiryDate = { gte: now, lte: windowEnd }
  } else if (status === 'normal' && (!category || category === 'license')) {
    andClauses.push({
      OR: [
        { isPermanent: true },
        { expiryDate: null },
        { expiryDate: { gt: windowEnd } },
      ],
    })
  }
  if (search) {
    // 严格仅搜 name 与 tags，禁止搜索 licenseNo / description 防反推证件号
    andClauses.push({
      OR: [
        { name: { contains: search, mode: 'insensitive' } },
        { tags: { array_contains: [search] } },
      ],
    })
  }
  if (andClauses.length > 0) where.AND = andClauses

  const [
    total,
    expiring30Days,
    expired,
    addedThisMonth,
    versionAgg,
    categoryGroups,
    matchedTotal,
    rows,
    reminders,
  ] = await Promise.all([
    db.assetFile.count({ where: { deletedAt: null } }),
    db.assetFile.count({
      where: {
        deletedAt: null,
        category: 'license',
        isPermanent: false,
        expiryDate: { gte: now, lte: default30End },
      },
    }),
    db.assetFile.count({
      where: {
        deletedAt: null,
        category: 'license',
        isPermanent: false,
        expiryDate: { lt: now },
      },
    }),
    db.assetFile.count({
      where: { deletedAt: null, createdAt: { gte: monthStart } },
    }),
    db.assetFileVersion?.aggregate
      ? db.assetFileVersion.aggregate({ _sum: { fileSize: true }, _count: true })
      : Promise.resolve({ _sum: { fileSize: 0 }, _count: 0 }),
    db.assetFile.groupBy
      ? db.assetFile.groupBy({ by: ['category'], where: { deletedAt: null }, _count: { _all: true } })
      : Promise.resolve([]),
    db.assetFile.count({ where }),
    db.assetFile.findMany({
      where,
      select: {
        id: true,
        name: true,
        category: true,
        storeKey: true,
        tags: true,
        fileType: true,
        fileSize: true,
        currentVersion: true,
        expiryDate: true,
        isPermanent: true,
        updatedAt: true,
      },
      orderBy: [{ expiryDate: 'asc' }, { updatedAt: 'desc' }],
      take: limit,
    }),
    db.assetReminder?.findMany
      ? db.assetReminder.findMany({
          select: {
            fileName: true,
            storeKey: true,
            remindType: true,
            daysLeft: true,
            sent: true,
            notifiedAt: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        })
      : Promise.resolve([]),
  ])

  const categoryCounts = {}
  for (const g of categoryGroups || []) {
    const key = String(g?.category || '')
    if (!key) continue
    categoryCounts[key] = {
      name: categoryByKey.get(key) || key,
      count: Number(g?._count?._all ?? g?._count ?? 0),
    }
  }

  return {
    overview: {
      total: Number(total || 0),
      expiring30Days: Number(expiring30Days || 0),
      expired: Number(expired || 0),
      addedThisMonth: Number(addedThisMonth || 0),
      storageBytes: Number(versionAgg?._sum?.fileSize || 0),
      storageSoftLimitBytes: STORAGE_SOFT_LIMIT_BYTES,
      versionCount: Number(versionAgg?._count || 0),
      categoryCounts,
    },
    filters: {
      category: category || 'all',
      status,
      expiringWithinDays,
      search,
      limit,
    },
    matchedTotal: Number(matchedTotal || 0),
    matchedFileIds: (rows || []).map((row) => String(row?.id || '')).filter(Boolean),
    items: (rows || []).map((row) => {
      const categoryLabel = categoryByKey.get(row.category) || String(row.category || '')
      return {
        name: String(row.name || ''),
        category: String(row.category || ''),
        categoryName: categoryLabel,
        categoryLabel,
        storeKey: String(row.storeKey || ''),
        status: assetStatusWithWindow(row, now, expiringWithinDays),
        expiryDate: row.expiryDate ? new Date(row.expiryDate).toISOString().slice(0, 10) : null,
        isPermanent: Boolean(row.isPermanent),
        daysLeft: daysLeftOf(row, now),
        currentVersion: Number(row.currentVersion || 1),
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
        tags: Array.isArray(row.tags) ? row.tags.map((t) => String(t)).slice(0, 20) : [],
        fileKind: classifyFileKind(row.fileType),
        hasFile: Number(row.fileSize || 0) > 0 || Boolean(String(row.fileType || '').trim()),
      }
    }),
    reminders: (reminders || []).map((r) => ({
      fileName: String(r.fileName || ''),
      storeKey: String(r.storeKey || ''),
      remindType: String(r.remindType || ''),
      daysLeft: Number(r.daysLeft || 0),
      sent: Boolean(r.sent),
      notifiedAt: r.notifiedAt ? new Date(r.notifiedAt).toISOString() : null,
    })),
    privacyNotice: '仅返回档案馆元数据摘要，已严格剔除证件号码、下载/签名链接、原件二进制与合同正文。',
  }
}

/**
 * 侧信道卡片查询（仅供 Node 后端直传给已鉴权前端，严禁进入 DeepSeek 上下文或审计日志）。
 * 严格 fail-closed：仅 developer 或具备 asset-center 权限的 admin 可调用，manager 始终返回 []。
 */
export async function loadArchiveCardsByIds(user, fileIds = [], db = prisma, options = {}) {
  if (!canUseAiAssetCenterTool(user)) return []
  if (db === prisma && !dbReady()) return []
  const ids = [...new Set(
    (Array.isArray(fileIds) ? fileIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  )].slice(0, 6)
  if (ids.length === 0 || !db?.assetFile?.findMany) return []

  const now = options.now instanceof Date ? options.now : new Date()
  const expiringWithinDays = clampPositiveInt(options.expiringWithinDays, 30, 1, 365)

  let categories = BUILTIN_CATEGORIES
  if (db?.assetCategory?.findMany) {
    try {
      const catRows = await db.assetCategory.findMany({ orderBy: { sort: 'asc' } })
      if (Array.isArray(catRows) && catRows.length > 0) categories = catRows
    } catch {
      /* 回退内置分类映射 */
    }
  }
  const categoryByKey = new Map(categories.map((c) => [c.key, c.name]))

  const rows = await db.assetFile.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: {
      id: true,
      name: true,
      category: true,
      storeKey: true,
      fileType: true,
      fileSize: true,
      currentVersion: true,
      licenseNo: true,
      issuingAuthority: true,
      description: true,
      expiryDate: true,
      isPermanent: true,
      updatedAt: true,
    },
  })
  const byId = new Map((rows || []).map((row) => [String(row.id || ''), row]))
  const ordered = []
  for (const id of ids) {
    const row = byId.get(id)
    if (!row) continue
    const mimeType = String(row.fileType || '')
    const sizeBytes = Number(row.fileSize || 0)
    const downloadPath = `/api/v2/asset-center/files/${row.id}/download`
    ordered.push({
      id: String(row.id),
      name: String(row.name || ''),
      categoryLabel: categoryByKey.get(row.category) || String(row.category || ''),
      storeKey: String(row.storeKey || ''),
      expiryDate: row.expiryDate ? new Date(row.expiryDate).toISOString().slice(0, 10) : null,
      isPermanent: Boolean(row.isPermanent),
      status: assetStatusWithWindow(row, now, expiringWithinDays),
      daysLeft: daysLeftOf(row, now),
      mimeType,
      fileKind: classifyFileKind(mimeType),
      sizeBytes,
      hasFile: sizeBytes > 0 || Boolean(mimeType.trim()),
      currentVersion: Number(row.currentVersion || 1),
      licenseNo: String(row.licenseNo || '').trim(),
      issuingAuthority: String(row.issuingAuthority || '').trim(),
      invoiceInfo: String(row.description || '').trim(),
      downloadPath,
      previewPath: downloadPath,
      updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    })
  }
  return ordered
}

function requireAssetAccess(user) {
  if (!canViewAssets(user)) throw httpError('无权限', 403)
}

function licenseStatus(file, now = new Date()) {
  if (file.category !== 'license' || !file.expiryDate || file.isPermanent) return 'normal'
  const daysLeft = Math.ceil((new Date(file.expiryDate).getTime() - now.getTime()) / DAY_MS)
  if (daysLeft < 0) return 'expired'
  if (daysLeft <= 30) return 'expiring'
  return 'normal'
}

function daysLeftOf(file, now = new Date()) {
  if (!file.expiryDate || file.isPermanent) return null
  return Math.ceil((new Date(file.expiryDate).getTime() - now.getTime()) / DAY_MS)
}

function serializeFile(file) {
  const latest = (file.versions && file.versions[0]) || null
  return {
    id: file.id,
    name: file.name,
    category: file.category,
    thumbnail: file.thumbnail || '',
    tags: Array.isArray(file.tags) ? file.tags : [],
    description: file.description,
    fileName: latest ? latest.name : '',
    fileType: latest ? latest.fileType : file.fileType,
    fileSize: latest ? latest.fileSize : file.fileSize,
    currentVersion: file.currentVersion,
    issuingAuthority: file.issuingAuthority,
    licenseNo: file.licenseNo,
    issueDate: file.issueDate,
    expiryDate: file.expiryDate,
    isPermanent: file.isPermanent,
    status: licenseStatus(file),
    daysLeft: daysLeftOf(file),
    createdBy: file.createdBy,
    updatedBy: file.updatedBy,
    createdAt: file.createdAt,
    updatedAt: file.updatedAt,
  }
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return []
  return value.map((tag) => String(tag).trim().slice(0, 30)).filter(Boolean).slice(0, 20)
}

function text(value, max, label, required = false) {
  const result = String(value ?? '').trim()
  if (required && !result) throw httpError(`请填写${label}`)
  if (result.length > max) throw httpError(`${label}不能超过 ${max} 个字符`)
  return result
}

function parseDate(value, label) {
  if (!value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) throw httpError(`${label}格式不正确`)
  return d
}

function validDataUrl(value) {
  const dataUrl = String(value || '')
  if (!dataUrl) throw httpError('请选择文件')
  if (!/^data:[^;,]{2,80};base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) throw httpError('文件数据格式不正确')
  if (dataUrl.length > 12000000) throw httpError('文件过大，请压缩后上传（最大约 9MB）')
  return dataUrl
}

function validThumbnail(value) {
  const dataUrl = String(value || '')
  if (!dataUrl) return ''
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) throw httpError('缩略图格式不正确')
  if (dataUrl.length > 300000) throw httpError('缩略图过大')
  return dataUrl
}

function decodeSize(dataUrl) {
  try {
    const base64 = dataUrl.split(',')[1] || ''
    return Buffer.from(base64, 'base64').length
  } catch {
    return 0
  }
}

async function logAction(user, action, input = {}) {
  await prisma.assetOperationLog.create({
    data: {
      id: `alog-${crypto.randomUUID()}`,
      action,
      userId: user.id,
      username: user.username,
      fileId: input.fileId || '',
      fileName: String(input.fileName || '').slice(0, 100),
      storeKey: input.storeKey || '',
      detail: String(input.detail || '').slice(0, 300),
    },
  }).catch((error) => console.error('[asset-log]', error.message))
}

function baseWhere(req) {
  const q = String(req.query.q || '').trim()
  const category = String(req.query.category || '').trim()
  const tag = String(req.query.tag || '').trim()
  const status = String(req.query.status || '').trim()
  const where = { deletedAt: null }
  if (category) where.category = category
  if (tag) where.tags = { array_contains: [tag] }
  if (q) {
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
      { licenseNo: { contains: q, mode: 'insensitive' } },
    ]
  }
  if (status === 'expired') {
    where.category = 'license'
    where.isPermanent = false
    where.expiryDate = { lt: new Date() }
  } else if (status === 'expiring') {
    where.category = 'license'
    where.isPermanent = false
    where.expiryDate = { gte: new Date(), lte: new Date(Date.now() + 30 * DAY_MS) }
  } else if (status === 'normal' && category === 'license') {
    where.category = 'license'
    where.OR = [{ isPermanent: true }, { expiryDate: { gt: new Date(Date.now() + 30 * DAY_MS) } }]
  }
  return where
}

assetCenterRouter.get('/asset-center/config', wrap(async (req, res) => {
  requireAssetAccess(req.user)
  res.json({ enabled: true, role: req.user.role })
}))

assetCenterRouter.get('/asset-center/categories', wrap(async (req, res) => {
  requireAssetAccess(req.user)
  const rows = await categoryRows()
  res.json({
    rows: rows.map((r) => ({
      key: r.key,
      name: r.name,
      builtin: Boolean(r.builtin),
      sort: r.sort,
    })),
  })
}))

assetCenterRouter.post('/asset-center/categories', wrap(async (req, res) => {
  if (!isSuperUser(req.user)) throw httpError('无权限', 403)
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const name = text(req.body?.name, 20, '分类名称', true)
  const rows = await categoryRows()
  if (rows.some((r) => r.name === name)) throw httpError('分类名称已存在', 409)
  const key = `cat-${crypto.randomUUID()}`
  const created = await prisma.assetCategory.create({
    data: { key, name, builtin: false, sort: rows.length + 1 },
  })
  await logAction(req.user, 'category_add', { fileName: name, detail: `新增分类：${name}` })
  res.status(201).json({
    ok: true,
    row: { key: created.key, name: created.name, builtin: created.builtin, sort: created.sort },
  })
}))

assetCenterRouter.put('/asset-center/categories/:key', wrap(async (req, res) => {
  if (!isSuperUser(req.user)) throw httpError('无权限', 403)
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const key = String(req.params.key || '')
  const name = text(req.body?.name, 20, '分类名称', true)
  const existing = await prisma.assetCategory.findUnique({ where: { key } })
  if (!existing) throw httpError('分类不存在', 404)
  if (existing.builtin) throw httpError('内置分类名称固定，不能修改', 400)
  const rows = await categoryRows()
  if (rows.some((r) => r.key !== key && r.name === name)) throw httpError('分类名称已存在', 409)
  const updated = await prisma.assetCategory.update({ where: { key }, data: { name, updatedAt: new Date() } })
  await logAction(req.user, 'category_rename', { fileName: name, detail: `分类改名：${existing.name} → ${name}` })
  res.json({
    ok: true,
    row: { key: updated.key, name: updated.name, builtin: updated.builtin, sort: updated.sort },
  })
}))

assetCenterRouter.delete('/asset-center/categories/:key', wrap(async (req, res) => {
  if (!isSuperUser(req.user)) throw httpError('无权限', 403)
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const key = String(req.params.key || '')
  const existing = await prisma.assetCategory.findUnique({ where: { key } })
  if (!existing) throw httpError('分类不存在', 404)
  if (existing.builtin) throw httpError('内置分类不能删除', 400)
  await prisma.$transaction([
    prisma.assetFile.updateMany({ where: { category: key }, data: { category: 'other' } }),
    prisma.assetCategory.delete({ where: { key } }),
  ])
  await logAction(req.user, 'category_delete', { fileName: existing.name, detail: `删除分类：${existing.name}，文件移入其他文件` })
  res.json({ ok: true })
}))

assetCenterRouter.get('/asset-center/overview', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const now = new Date()
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1)
  const [total, expiring, expired, addedThisMonth, recent, versionAgg] = await Promise.all([
    prisma.assetFile.count({ where: { deletedAt: null } }),
    prisma.assetFile.count({
      where: { deletedAt: null, category: 'license', isPermanent: false, expiryDate: { gte: now, lte: new Date(Date.now() + 30 * DAY_MS) } },
    }),
    prisma.assetFile.count({ where: { deletedAt: null, category: 'license', isPermanent: false, expiryDate: { lt: now } } }),
    prisma.assetFile.count({ where: { deletedAt: null, createdAt: { gte: monthStart } } }),
    prisma.assetFile.findMany({ where: { deletedAt: null }, orderBy: { updatedAt: 'desc' }, take: 8, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } }),
    prisma.assetFileVersion.aggregate({ _sum: { fileSize: true }, _count: true }),
  ])
  res.json({
    total,
    expiring,
    expired,
    addedThisMonth,
    storageBytes: Number(versionAgg._sum.fileSize || 0),
    versionCount: versionAgg._count,
    storageSoftLimitBytes: STORAGE_SOFT_LIMIT_BYTES,
    recent: recent.map(serializeFile),
  })
}))

assetCenterRouter.get('/asset-center/files', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const page = Math.max(1, Number(req.query.page) || 1)
  const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50))
  const where = baseWhere(req)
  const [rows, total] = await Promise.all([
    prisma.assetFile.findMany({
      where,
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      orderBy: { updatedAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.assetFile.count({ where }),
  ])
  res.json({ rows: rows.map(serializeFile), total, page, pageSize })
}))

assetCenterRouter.get('/asset-center/files/:id/versions', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const versions = await prisma.assetFileVersion.findMany({
    where: { fileId: req.params.id },
    orderBy: { version: 'desc' },
  })
  if (versions.length === 0) throw httpError('文件不存在', 404)
  const rows = await Promise.all(versions.map(async (v) => ({
    id: v.id,
    version: v.version,
    name: v.name,
    fileType: v.fileType,
    fileSize: v.fileSize,
    uploaderName: v.uploaderName,
    note: v.note,
    createdAt: v.createdAt,
    dataUrl: await readAssetData(v.storageProvider, v.storageKey, v.dataUrl),
  })))
  res.json({
    rows,
  })
}))

assetCenterRouter.post('/asset-center/files', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const body = req.body || {}
  const category = text(body.category, 60, '类别', true)
  if (!(await categoryKeys()).includes(category)) throw httpError('分类不存在')
  const name = text(body.name, 100, '文件名称', true)
  const dataUrl = validDataUrl(body.dataUrl)
  const thumbnail = validThumbnail(body.thumbnailDataUrl)
  const file = await prisma.$transaction(async (tx) => {
    const id = `af-${crypto.randomUUID()}`
    const created = await tx.assetFile.create({
      data: {
        id,
        name,
        category,
        company: '',
        storeKey: '',
        thumbnail,
        tags: normalizeTags(body.tags),
        description: text(body.description, 300, '描述'),
        fileType: String(body.fileType || '').slice(0, 80),
        fileSize: decodeSize(dataUrl),
        issuingAuthority: text(body.issuingAuthority, 60, '发证机关'),
        licenseNo: text(body.licenseNo, 60, '证照编号'),
        issueDate: parseDate(body.issueDate, '发证日期'),
        expiryDate: parseDate(body.expiryDate, '到期日期'),
        isPermanent: body.isPermanent === true,
        createdBy: req.user.username,
        updatedBy: req.user.username,
      },
    })
    const storage = await storeAssetData(dataUrl, assetObjectKey(id, 1))
    await tx.assetFileVersion.create({
      data: {
        id: `afv-${crypto.randomUUID()}`,
        fileId: id,
        version: 1,
        name: String(body.fileName || name).slice(0, 120),
        fileType: String(body.fileType || '').slice(0, 80),
        fileSize: decodeSize(dataUrl),
        dataUrl: storage.dataUrl,
        storageProvider: storage.provider,
        storageKey: storage.storageKey,
        uploaderId: req.user.id,
        uploaderName: req.user.username,
        note: '初始版本',
      },
    })
    return tx.assetFile.findUnique({ where: { id }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } })
  })
  await logAction(req.user, 'upload', { fileId: file.id, fileName: file.name, storeKey: file.storeKey })
  res.status(201).json({ ok: true, file: serializeFile(file) })
}))

assetCenterRouter.put('/asset-center/files/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const body = req.body || {}
  const existing = await prisma.assetFile.findUnique({ where: { id: req.params.id } })
  if (!existing || existing.deletedAt) throw httpError('文件不存在', 404)
  const category = text(body.category || existing.category, 60, '类别', true)
  if (!(await categoryKeys()).includes(category)) throw httpError('分类不存在')
  const dataUrl = body.dataUrl ? validDataUrl(body.dataUrl) : null
  const thumbnail = dataUrl ? validThumbnail(body.thumbnailDataUrl) : existing.thumbnail
  const updated = await prisma.$transaction(async (tx) => {
    let currentVersion = existing.currentVersion
    let fileType = existing.fileType
    let fileSize = existing.fileSize
    let fileName = existing.name
    if (dataUrl) {
      currentVersion += 1
      fileType = String(body.fileType || existing.fileType || '').slice(0, 80)
      fileSize = decodeSize(dataUrl)
      fileName = String(body.fileName || existing.name || '').slice(0, 120)
      const storage = await storeAssetData(dataUrl, assetObjectKey(existing.id, currentVersion))
      await tx.assetFileVersion.create({
        data: {
          id: `afv-${crypto.randomUUID()}`,
          fileId: existing.id,
          version: currentVersion,
          name: fileName,
          fileType,
          fileSize,
          dataUrl: storage.dataUrl,
          storageProvider: storage.provider,
          storageKey: storage.storageKey,
          uploaderId: req.user.id,
          uploaderName: req.user.username,
          note: String(body.note || '').slice(0, 200),
        },
      })
      const extra = await tx.assetFileVersion.findMany({
        where: { fileId: existing.id },
        orderBy: { version: 'desc' },
        skip: MAX_VERSIONS,
        select: { id: true },
      })
      if (extra.length > 0) {
        await tx.assetFileVersion.deleteMany({ where: { id: { in: extra.map((v) => v.id) } } })
      }
    }
    await tx.assetFile.update({
      where: { id: existing.id },
      data: {
        name: text(body.name || existing.name, 100, '文件名称', true),
        category,
        thumbnail,
        tags: body.tags !== undefined ? normalizeTags(body.tags) : existing.tags,
        description: text(body.description !== undefined ? body.description : existing.description, 300, '描述'),
        ...(dataUrl ? { fileType, fileSize, currentVersion } : {}),
        issuingAuthority: text(body.issuingAuthority !== undefined ? body.issuingAuthority : existing.issuingAuthority, 60, '发证机关'),
        licenseNo: text(body.licenseNo !== undefined ? body.licenseNo : existing.licenseNo, 60, '证照编号'),
        issueDate: body.issueDate !== undefined ? parseDate(body.issueDate, '发证日期') : existing.issueDate,
        expiryDate: body.expiryDate !== undefined ? parseDate(body.expiryDate, '到期日期') : existing.expiryDate,
        isPermanent: body.isPermanent !== undefined ? body.isPermanent === true : existing.isPermanent,
        updatedBy: req.user.username,
        updatedAt: new Date(),
      },
    })
    return tx.assetFile.findUnique({ where: { id: existing.id }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } })
  })
  await logAction(req.user, dataUrl ? 'upload_version' : 'update', {
    fileId: existing.id,
    fileName: updated.name,
    storeKey: updated.storeKey,
    detail: dataUrl ? `更新到 V${updated.currentVersion}` : '修改资料',
  })
  res.json({ ok: true, file: serializeFile(updated) })
}))

assetCenterRouter.post('/asset-center/files/:id/restore', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const version = Number(req.body?.version)
  if (!Number.isInteger(version) || version < 1) throw httpError('版本号不正确')
  const target = await prisma.assetFileVersion.findUnique({
    where: { fileId_version: { fileId: req.params.id, version } },
  })
  if (!target) throw httpError('版本不存在', 404)
  const file = await prisma.assetFile.update({
    where: { id: req.params.id },
    data: {
      currentVersion: version,
      thumbnail: '',
      fileType: target.fileType,
      fileSize: target.fileSize,
      name: target.name.slice(0, 100) || undefined,
      updatedBy: req.user.username,
      updatedAt: new Date(),
    },
    include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
  })
  await logAction(req.user, 'restore', { fileId: file.id, fileName: file.name, storeKey: file.storeKey, detail: `恢复到 V${version}` })
  res.json({ ok: true, file: serializeFile(file) })
}))

assetCenterRouter.delete('/asset-center/files/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const file = await prisma.assetFile.findUnique({ where: { id: req.params.id } })
  if (!file || file.deletedAt) throw httpError('文件不存在', 404)
  await prisma.assetFile.update({ where: { id: file.id }, data: { deletedAt: new Date(), updatedBy: req.user.username, updatedAt: new Date() } })
  await logAction(req.user, 'delete', { fileId: file.id, fileName: file.name, storeKey: file.storeKey })
  res.json({ ok: true })
}))

assetCenterRouter.get('/asset-center/files/:id/download', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const file = await prisma.assetFile.findUnique({ where: { id: req.params.id }, include: { versions: { orderBy: { version: 'desc' } } } })
  if (!file || file.deletedAt) throw httpError('文件不存在', 404)
  const version = file.versions.find((v) => v.version === file.currentVersion) || file.versions[0]
  if (!version) throw httpError('文件内容缺失', 404)
  const dataUrl = await readAssetData(version.storageProvider, version.storageKey, version.dataUrl)
  await logAction(req.user, 'download', { fileId: file.id, fileName: file.name, storeKey: file.storeKey, detail: `V${version.version}` })
  res.json({
    ok: true,
    name: version.name,
    fileType: version.fileType,
    fileSize: version.fileSize,
    version: version.version,
    dataUrl,
  })
}))

assetCenterRouter.get('/asset-center/reminders', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  requireAssetAccess(req.user)
  const rows = await prisma.assetReminder.findMany({ orderBy: { createdAt: 'desc' }, take: 100 })
  res.json({ rows })
}))

assetCenterRouter.get('/asset-center/grants', wrap(async (req, res) => {
  if (req.user?.role !== 'developer') throw httpError('无权限', 403)
  const all = await listUsers()
  const users = all.map((u) => ({
    id: u.id,
    username: u.username,
    role: u.role,
    assetCenter: hasModuleAccess(u, MODULE_KEYS.ASSET_CENTER),
  }))
  res.json({ users })
}))

assetCenterRouter.put('/asset-center/grants', wrap(async (req, res) => {
  if (req.user?.role !== 'developer') throw httpError('无权限', 403)
  const userId = String(req.body?.userId || '')
  const granted = req.body?.granted === true
  const users = await listUsers()
  const target = users.find((u) => u.id === userId)
  if (!target) throw httpError('账号不存在', 404)
  const permissions = normalizeAccountPermissions(target.permissions, target.role, granted)
  permissions.modules[MODULE_KEYS.ASSET_CENTER] = granted
  const updated = await updateUser(target.id, { assetCenter: granted, permissions: normalizeAccountPermissions(permissions, target.role) })
  await prisma.assetAccessGrant.upsert({
    where: { userId },
    update: { username: updated.username, grantedBy: req.user.username },
    create: { id: `aag-${crypto.randomUUID()}`, userId, username: updated.username, grantedBy: req.user.username },
  })
  await logAction(req.user, granted ? 'grant' : 'revoke', { fileName: updated.username, detail: `资产中心${granted ? '授权' : '取消授权'}` })
  res.json({ ok: true, user: { id: updated.id, username: updated.username, assetCenter: hasModuleAccess(updated, MODULE_KEYS.ASSET_CENTER) } })
}))

assetCenterRouter.get('/asset-center/logs', wrap(async (req, res) => {
  if (!isSuperUser(req.user)) throw httpError('无权限', 403)
  const rows = await prisma.assetOperationLog.findMany({ orderBy: { createdAt: 'desc' }, take: 100 })
  res.json({ rows })
}))

assetCenterRouter.post('/asset-center/package-log', wrap(async (req, res) => {
  requireAssetAccess(req.user)
  const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 50) : []
  await logAction(req.user, 'package', {
    fileName: files.join('、').slice(0, 100),
    detail: `开店资料包（${files.length} 个文件）`,
  })
  res.json({ ok: true })
}))
