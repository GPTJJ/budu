// 通知中心 API：站内消息列表 / 未读数 / 已读 / 删除 / 签收 / 模板
import { Router } from 'express'
import { prisma, dbReady } from './pg.js'
import { httpError } from './pos-core.js'
import { ensureNotificationTemplates } from './notification-center.js'
import { MODULE_KEYS, hasModuleAccess } from '../shared/accountPermissions.js'

export const notificationRouter = Router()

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res)
  } catch (err) {
    const status = err.status || 500
    if (status >= 500) console.error('[notifications]', err)
    res.status(status).json({ error: err.message || '服务器错误' })
  }
}

function serialize(row) {
  return {
    id: row.id,
    templateKey: row.templateKey,
    title: row.title,
    content: row.content,
    priority: row.priority,
    status: row.status,
    ackStatus: row.ackStatus,
    ackAt: row.ackAt,
    ackBy: row.ackBy,
    target: row.target,
    refType: row.refType,
    refId: row.refId,
    readAt: row.readAt,
    createdAt: row.createdAt,
  }
}

const NOTIFICATION_TARGET_MODULE_KEYS = Object.freeze(Object.values(MODULE_KEYS))

export function allowedTargets(user) {
  return ['', ...NOTIFICATION_TARGET_MODULE_KEYS.filter((key) => hasModuleAccess(user, key))]
}

async function loadDeletedBusinessRecordExclusion(db = prisma) {
  const [mailing, invoices, transfers, purchases] = await Promise.all([
    db.mailingRecord.findMany({ where: { deletedAt: { not: null } }, select: { id: true } }),
    db.invoice.findMany({ where: { deletedAt: { not: null } }, select: { id: true } }),
    db.transferRequest.findMany({ where: { deletedAt: { not: null } }, select: { id: true } }),
    db.purchaseRequest.findMany({ where: { deletedAt: { not: null } }, select: { id: true } }),
  ])
  const excluded = [
    ['mailing', mailing], ['invoice', invoices], ['transfer', transfers],
    ['purchase', purchases],
  ].filter(([, rows]) => rows.length).map(([refType, rows]) => ({ refType, refId: { in: rows.map((row) => row.id) } }))
  return excluded.length ? excluded : null
}

function applyDeletedExclusion(where, excluded) {
  return excluded ? { ...where, NOT: { OR: excluded } } : where
}

async function notificationCounts(user, preloadedExclusion = undefined) {
  const excluded = preloadedExclusion === undefined
    ? await loadDeletedBusinessRecordExclusion()
    : preloadedExclusion
  const rows = await prisma.notification.groupBy({
    by: ['status'],
    where: applyDeletedExclusion({
      username: user.username,
      status: { not: 'deleted' },
      target: { in: allowedTargets(user) },
    }, excluded),
    _count: { _all: true },
  })
  return rows.reduce((counts, row) => {
    const count = Number(row._count?._all || 0)
    counts.totalCount += count
    if (row.status === 'unread') counts.unreadCount += count
    return counts
  }, { totalCount: 0, unreadCount: 0 })
}

/** 消息列表（分页；默认不含已删除；支持 status/unread 筛选） */
notificationRouter.get('/notifications', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const user = req.user
  if (user.role === 'public' || user.role === 'cashier') throw httpError('无权限', 403)
  const { status, unread, priority, type, limit = 50, cursor } = req.query
  const where = { username: user.username, status: { not: 'deleted' }, target: { in: allowedTargets(user) } }
  if (status && ['unread', 'read'].includes(String(status))) where.status = String(status)
  if (unread === '1') where.status = 'unread'
  if (priority && ['high', 'normal', 'low'].includes(String(priority))) where.priority = String(priority)
  if (type) where.refType = String(type)
  if (cursor) where.createdAt = { lt: new Date(String(cursor)) }
  const excluded = await loadDeletedBusinessRecordExclusion()
  const rows = await prisma.notification.findMany({
    where: applyDeletedExclusion(where, excluded),
    orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
    take: Math.min(Number(limit) || 50, 200),
  })
  const counts = await notificationCounts(user, excluded)
  res.json({
    ok: true,
    rows: rows.map(serialize),
    nextCursor: rows.length >= Number(limit) ? rows[rows.length - 1].createdAt.toISOString() : null,
    ...counts,
  })
}))

/** 未读数 */
notificationRouter.get('/notifications/unread-count', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (req.user.role === 'public' || req.user.role === 'cashier') {
    return res.json({ ok: true, count: 0 })
  }
  const { unreadCount } = await notificationCounts(req.user)
  res.json({ ok: true, count: unreadCount, unreadCount })
}))

/** 标记已读（单条 / 全部） */
notificationRouter.post('/notifications/read', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const body = req.body || {}
  const ids = Array.isArray(body.ids) ? body.ids.slice(0, 200) : []
  let result = { count: 0 }
  if (body.all === true) {
    const through = body.through ? new Date(String(body.through)) : null
    if (through && Number.isNaN(through.getTime())) throw httpError('已读截止时间无效', 400)
    result = await prisma.notification.updateMany({
      where: {
        username: req.user.username,
        status: 'unread',
        target: { in: allowedTargets(req.user) },
        ...(through ? { createdAt: { lte: through } } : {}),
      },
      data: { status: 'read', readAt: new Date() },
    })
  } else if (ids.length) {
    result = await prisma.notification.updateMany({
      where: { id: { in: ids }, username: req.user.username, status: 'unread', target: { in: allowedTargets(req.user) } },
      data: { status: 'read', readAt: new Date() },
    })
  }
  const counts = await notificationCounts(req.user)
  res.json({ ok: true, updatedCount: result.count, ...counts })
}))

/** 删除（软删） */
notificationRouter.delete('/notifications/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  await prisma.notification.updateMany({
    where: { id: req.params.id, username: req.user.username, target: { in: allowedTargets(req.user) } },
    data: { status: 'deleted', deletedAt: new Date() },
  })
  res.json({ ok: true })
}))

/** 签收（工资条等 ack 消息） */
notificationRouter.post('/notifications/:id/ack', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const row = await prisma.notification.findUnique({ where: { id: req.params.id } })
  if (!row || row.username !== req.user.username || !allowedTargets(req.user).includes(row.target || '')) throw httpError('消息不存在', 404)
  if (row.ackStatus === 'confirmed') {
    return res.json({ ok: true, row: serialize(row) })
  }
  const updated = await prisma.notification.update({
    where: { id: row.id },
    data: { ackStatus: 'confirmed', ackAt: new Date(), ackBy: req.user.username, status: 'read', readAt: new Date() },
  })
  res.json({ ok: true, row: serialize(updated) })
}))

/** 模板列表 */
notificationRouter.get('/notifications/templates', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  await ensureNotificationTemplates()
  const rows = await prisma.notificationTemplate.findMany({ where: { active: true }, orderBy: { key: 'asc' } })
  const targets = new Set(allowedTargets(req.user))
  res.json({ ok: true, rows: rows.filter((t) => targets.has(t.target || '')).map((t) => ({ key: t.key, name: t.name, description: t.description, target: t.target, defaultPriority: t.defaultPriority })) })
}))
