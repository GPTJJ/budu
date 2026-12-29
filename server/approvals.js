// 审批中心 API（通用审批引擎）：
// 模板 / 单据（草稿·提交·撤回·审批·归档）/ 附件 / 抄送 / 意见 / 日志 / 站内通知
// 一期模板：工资审批（payroll）、报销审批（expense）；审批人=developer（老板），抄送=财务+相关人
// 通知 channel 预留 wechat/wecom（二期接入 server/wechat-alert.js）
import { Router } from 'express'
import crypto from 'node:crypto'
import { prisma, dbReady } from './pg.js'
import { isSuperUser } from '../shared/accountPermissions.js'
import { listUsers, getUserByUsername } from './user-store.js'
import { notify } from './notification-center.js'
import { httpError } from './pos-core.js'
import { storeAssetData, readAssetData, assetObjectKey } from './asset-storage.js'
import { decryptSensitive, maskBank, logAudit, BANK_REVEAL_ROLES } from './employee-profile.js'
import {
  canViewRequest,
  canCreate,
  canEdit,
  canSubmit,
  canWithdraw,
  canDecide,
  canArchive,
  canDelete,
  isApproverFor,
  isSubmitter,
  validateFormData,
  resolveCcUsers,
  genRequestNo,
  resolveApprovalChain,
  APPROVAL_CHAIN,
  APPROVAL_CC_USERS,
} from './approvals-core.js'

export const approvalRouter = Router()

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res)
  } catch (err) {
    const status = err.status || 500
    if (status >= 500) console.error('[approvals]', err)
    res.status(status).json({ error: err.message || '服务器错误' })
  }
}

const MAX_ATTACH_SIZE = 8 * 1024 * 1024 // 8MB
const ALLOWED_MIME = /^(image\/(png|jpe?g|webp|gif)|application\/pdf|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|application\/vnd\.ms-excel)$/

function text(value, max, label, required = false) {
  const out = String(value ?? '').trim()
  if (required && !out) throw httpError(`${label}不能为空`)
  if (out.length > max) throw httpError(`${label}长度不能超过 ${max} 字符`)
  return out
}

function validDataUrl(value) {
  const dataUrl = String(value ?? '')
  if (!/^data:([^;,]+);base64,[A-Za-z0-9+/=\s]+$/.test(dataUrl)) throw httpError('附件数据格式不正确')
  return dataUrl
}

function decodeSize(dataUrl) {
  try {
    return Buffer.from(String(dataUrl).split(',')[1] || '', 'base64').length
  } catch {
    return 0
  }
}

/** 内置模板（启动时 ensure，可随时调整 schema 无需新迁移） */
export async function ensureApprovalTemplates() {
  if (!dbReady()) return
  const now = new Date()
  const templates = [
    {
      key: 'payroll',
      name: '工资审批',
      description: '员工工资发放审批：提交人到老板审批，通过后自动抄送财务与员工',
      sort: 1,
      schema: [
        { key: 'periodStart', label: '周期开始', type: 'date', required: true },
        { key: 'periodEnd', label: '周期结束', type: 'date', required: true },
        { key: 'store', label: '门店', type: 'store', required: true },
        { key: 'employee', label: '员工', type: 'employee', required: true },
        { key: 'grossPay', label: '应发（元）', type: 'money', required: true },
        { key: 'socialSecurity', label: '社保（元）', type: 'money' },
        { key: 'incomeTax', label: '个税（元）', type: 'money' },
        { key: 'netPay', label: '实发（元）', type: 'money', required: true, amount: true },
        { key: 'bankName', label: '银行名', type: 'bankCard' },
        { key: 'bankBranch', label: '支行名', type: 'bankCard' },
        { key: 'cardNumber', label: '卡号', type: 'bankCard' },
        { key: 'remark', label: '备注', type: 'textarea', maxLength: 500 },
      ],
      approverRule: { type: 'role', role: 'admin' },
      ccRule: [
        { type: 'submitter' },
        { type: 'role', role: 'finance' },
      ],
    },
    {
      key: 'expense',
      name: '报销审批',
      description: '费用报销审批：员工提交到老板审批，通过后抄送财务与提交人',
      sort: 2,
      schema: [
        {
          key: 'expenseType',
          label: '报销类型',
          type: 'select',
          required: true,
          options: ['餐饮', '交通', '办公', '物料', '其他'],
        },
        { key: 'amount', label: '金额（元）', type: 'money', required: true, amount: true },
        { key: 'occurredDate', label: '发生日期', type: 'date', required: true },
        { key: 'remark', label: '备注', type: 'textarea', maxLength: 500 },
      ],
      approverRule: { type: 'role', role: 'admin' },
      ccRule: [
        { type: 'submitter' },
        { type: 'role', role: 'finance' },
      ],
    },
    {
      key: 'utilities',
      name: '水电费',
      description: '门店水费、电费等缴费审批：提交后流转审批并抄送财务',
      sort: 3,
      schema: [
        { key: 'store', label: '门店', type: 'store', required: true },
        {
          key: 'utilityType',
          label: '费用类型',
          type: 'select',
          required: true,
          options: ['电费', '水费', '水电费', '其他'],
        },
        { key: 'billingMonth', label: '计费月份', type: 'month', required: true },
        { key: 'amount', label: '金额（元）', type: 'money', required: true, amount: true },
        { key: 'accountName', label: '缴费账户名', type: 'text', maxLength: 100, placeholder: '收款户名 / 物业或供电单位' },
        { key: 'accountNumber', label: '缴费账号/户号', type: 'text', maxLength: 100, placeholder: '银行账号或水电缴费户号' },
        { key: 'bankName', label: '开户行', type: 'text', maxLength: 100, placeholder: '对公转账开户行（选填）' },
        { key: 'remark', label: '备注', type: 'textarea', maxLength: 500 },
      ],
      approverRule: { type: 'role', role: 'admin' },
      ccRule: [
        { type: 'submitter' },
        { type: 'role', role: 'finance' },
      ],
    },
  ]
  // 所有模板统一使用全局审批链（胡东辉 → 杨梦彤），抄送含提交人与金晶
  const GLOBAL_STEPS = APPROVAL_CHAIN.map((username) => ({ username }))
  const GLOBAL_CC = [{ type: 'submitter' }, ...APPROVAL_CC_USERS.map((username) => ({ type: 'username', username }))]
  for (const t of templates) {
    t.approverRule = { type: 'steps', steps: GLOBAL_STEPS }
    t.ccRule = GLOBAL_CC
  }
  for (const t of templates) {
    const exists = await prisma.approvalTemplate.findUnique({ where: { key: t.key } })
    if (exists) {
      await prisma.approvalTemplate.update({
        where: { key: t.key },
        data: { name: t.name, description: t.description, schema: t.schema, approverRule: t.approverRule, ccRule: t.ccRule, active: true, sort: t.sort, updatedAt: now },
      })
    } else {
      await prisma.approvalTemplate.create({ data: { ...t, createdAt: now, updatedAt: now } })
    }
  }
}

/** 用户上下文：角色用户列表 + 员工绑定账号映射（来源 KV 共享数据） */
async function userCtx() {
  const users = await listUsers()
  const roleUsers = {}
  const staffKeyMap = {}
  for (const u of users) {
    const name = u.displayName || u.username
    roleUsers[u.role] = roleUsers[u.role] || []
    roleUsers[u.role].push({ username: u.username, name })
    if (u.staffKey) staffKeyMap[u.staffKey] = { username: u.username, name }
  }
  return { users, roleUsers, staffKeyMap }
}

/**
 * 审批链：全局步骤（胡东辉 → 杨梦彤），跳过提交人本人，过滤掉不存在的账号。
 * 旧模板的 role/username 规则仍兼容（仅作兜底）。
 */
function approverUsernames(template, users, submitter) {
  const rule = template?.approverRule || {}
  let list = []
  if (rule.type === 'steps') list = (rule.steps || []).map((step) => step?.username).filter(Boolean)
  else if (rule.type === 'username') list = [rule.username]
  else if (rule.type === 'role') list = (users || []).filter((u) => u.role === rule.role).map((u) => u.username)
  const known = new Set((users || []).map((u) => u.username))
  return list.filter((username) => username && known.has(username) && username !== submitter)
}

function serialize(row) {
  return {
    id: row.id,
    requestNo: row.requestNo,
    templateKey: row.templateKey,
    title: row.title,
    status: row.status,
    formData: row.formData,
    amountCents: row.amountCents.toString(),
    submitterUsername: row.submitterUsername,
    submitterName: row.submitterName,
    approvedAt: row.approvedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

// ---------------- 模板 ----------------
approvalRouter.get('/approvals/templates', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const rows = await prisma.approvalTemplate.findMany({ where: { active: true }, orderBy: { sort: 'asc' } })
  res.json({ ok: true, rows: rows.map((t) => ({ key: t.key, name: t.name, description: t.description, schema: t.schema, approverRule: t.approverRule, ccRule: t.ccRule })) })
}))

/** 可抄送账号候选（非公开/收银账号；用于表单「添加抄送人」） */
approvalRouter.get('/approvals/cc-candidates', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (!canCreate(req.user)) throw httpError('无权限', 403)
  const all = await listUsers()
  const users = all.filter((u) => u.role !== 'public' && u.role !== 'cashier')
  res.json({
    ok: true,
    rows: users.map((u) => ({ username: u.username, role: u.role, name: u.displayName || u.username })),
  })
}))

/**
 * 工资审批：员工档案银行卡信息（自动代入，不强制填写）
 * 默认返回掩码卡号；developer/admin/finance 返回完整卡号并审计留痕
 */
approvalRouter.get('/approvals/payroll-bank-info', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (!canCreate(req.user)) throw httpError('无权限', 403)
  const storeKey = String(req.query.storeKey || '').trim().slice(0, 30)
  const employeeName = String(req.query.employeeName || '').trim().slice(0, 50)
  if (!storeKey || !employeeName) throw httpError('员工参数不完整')
  const row = await prisma.employee.findFirst({
    where: { name: employeeName, currentStoreKey: storeKey },
    include: { bankAccounts: true },
  })
  if (!row) return res.json({ ok: true, bank: null, full: false })
  const active = row.bankAccounts
    .filter((b) => b.status === 'active')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  if (active.length === 0) return res.json({ ok: true, bank: null, full: false })
  const b = active[0]
  const masked = {
    bankName: b.bankName,
    bankBranch: b.bankBranch,
    accountName: b.accountName,
    cardLast4: b.cardLast4,
    maskedNumber: maskBank('', b.cardLast4),
    isPayroll: b.isPayroll,
  }
  if (BANK_REVEAL_ROLES.has(req.user.role)) {
    const cardNumber = decryptSensitive(b.cardNumberEnc)
    await logAudit(req.user, row.id, 'bank.reveal', {
      targetType: 'bank_account',
      targetId: b.id,
      source: 'approval-form',
    })
    return res.json({ ok: true, bank: { ...masked, cardNumber }, full: true })
  }
  res.json({ ok: true, bank: masked, full: false })
}))

/**
 * 水电费审批：历史缴费账户记忆（只读，按账户信息去重并保留最近使用）
 * 非超管账号按绑定 storeKeys 过滤门店范围（未绑定门店时仅看本人提交）
 */
approvalRouter.get('/approvals/utilities-payees', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (!canCreate(req.user)) throw httpError('无权限', 403)
  const storeKey = String(req.query.storeKey || '').trim().slice(0, 30)
  const superUser = isSuperUser(req.user)
  const userStoreKeys = Array.isArray(req.user?.storeKeys)
    ? req.user.storeKeys.map((k) => String(k || '').trim()).filter(Boolean)
    : []

  const history = await prisma.approvalRequest.findMany({
    where: { templateKey: 'utilities' },
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: {
      id: true,
      formData: true,
      submitterUsername: true,
      createdAt: true,
    },
  })

  const seen = new Set()
  const deduped = []
  for (const row of history) {
    const fd = row.formData && typeof row.formData === 'object' ? row.formData : {}
    const store = String(fd.store || '').trim()
    if (!superUser) {
      if (userStoreKeys.length > 0) {
        if (!userStoreKeys.includes(store)) continue
      } else if (row.submitterUsername !== req.user?.username) {
        continue
      }
    }
    const accountName = String(fd.accountName || '').trim()
    const accountNumber = String(fd.accountNumber || '').trim()
    const bankName = String(fd.bankName || '').trim()
    const utilityType = String(fd.utilityType || '').trim()
    if (!accountName && !accountNumber) continue
    const dedupKey = `${accountName}||${accountNumber}||${bankName}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    deduped.push({
      id: row.id,
      accountName,
      accountNumber,
      bankName,
      store,
      utilityType,
      lastUsedAt: row.createdAt ? new Date(row.createdAt).toISOString() : '',
    })
  }

  const ordered = storeKey
    ? [
        ...deduped.filter((item) => item.store === storeKey),
        ...deduped.filter((item) => item.store !== storeKey),
      ]
    : deduped

  res.json({ ok: true, rows: ordered.slice(0, 30) })
}))

/** 校验额外抄送人账号列表（去重；仅保留存在的非公开/收银账号） */
async function validateCcUsernames(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const users = await listUsers()
  const seen = new Set()
  const out = []
  for (const name of rawList.slice(0, 20)) {
    const uname = String(name || '').trim().slice(0, 30)
    if (!uname || seen.has(uname)) continue
    const u = users.find((x) => x.username === uname)
    if (!u) throw httpError(`抄送账号「${uname}」不存在`)
    if (u.role === 'public' || u.role === 'cashier') throw httpError(`「${uname}」不可作为抄送人`)
    seen.add(uname)
    out.push(uname)
  }
  return out
}

/** 抄送人集合：规则（提交人+财务等）+ 额外手动添加，返回 Map(username → name) */
async function ccNamesOf(template, submitterUsername, submitterName, formData, extraCc, ctx) {
  const ccUsers = resolveCcUsers(template.ccRule, {
    roleUsers: ctx.roleUsers,
    submitter: { username: submitterUsername, name: submitterName },
    formData: formData || {},
    staffKeyMap: ctx.staffKeyMap,
  })
  const ccNames = new Map()
  for (const u of ccUsers) ccNames.set(u.username, u.name || u.username)
  const nameByUser = new Map()
  for (const list of Object.values(ctx.roleUsers || {})) {
    for (const u of list) if (!nameByUser.has(u.username)) nameByUser.set(u.username, u.name || u.username)
  }
  for (const uname of extraCc || []) if (!ccNames.has(uname)) ccNames.set(uname, nameByUser.get(uname) || uname)
  return ccNames
}

/** 校验 payroll 周期起止日期 */
function validatePayrollPeriod(template, normalized) {
  if (template.key !== 'payroll') return
  const start = String(normalized.periodStart || '')
  const end = String(normalized.periodEnd || '')
  if (start && end && start > end) throw httpError('周期开始不能晚于周期结束')
}

/** 暂存未绑定审批附件（requestId 为空，草稿/提交时回填绑定） */
export async function stageApprovalAttachment({
  db = prisma,
  user,
  name,
  fileType,
  dataUrl,
  storeAsset = storeAssetData,
}) {
  if (!canCreate(user)) throw httpError('无权限', 403)
  const cleanName = text(name, 120, '附件名称', true)
  const cleanFileType = text(fileType, 80, '附件类型')
  if (!ALLOWED_MIME.test(cleanFileType)) throw httpError('仅支持图片、PDF、Excel 附件')
  const validUrl = validDataUrl(dataUrl)
  const size = decodeSize(validUrl)
  if (size <= 0) throw httpError('附件内容为空')
  if (size > MAX_ATTACH_SIZE) throw httpError('附件不能超过 8MB')
  const id = `aa-${crypto.randomUUID()}`
  const storage = await storeAsset(validUrl, assetObjectKey(id, 1))
  const row = await db.approvalAttachment.create({
    data: {
      id,
      name: cleanName,
      fileType: cleanFileType,
      fileSize: size,
      dataUrl: storage.dataUrl,
      storageProvider: storage.provider,
      storageKey: storage.storageKey,
      uploaderUsername: user.username,
    },
  })
  return { id: row.id, name: row.name, fileType: row.fileType, fileSize: row.fileSize, createdAt: row.createdAt }
}

// ---------------- 附件 ----------------
approvalRouter.post('/approvals/attachments', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const body = req.body || {}
  const attachment = await stageApprovalAttachment({
    db: prisma,
    user: req.user,
    name: body.name,
    fileType: body.fileType,
    dataUrl: body.dataUrl,
  })
  res.json({ ok: true, attachment })
}))

approvalRouter.get('/approvals/attachments/:id/download', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const row = await prisma.approvalAttachment.findUnique({ where: { id: req.params.id } })
  if (!row) throw httpError('附件不存在', 404)
  if (row.requestId) {
    const request = await prisma.approvalRequest.findUnique({ where: { id: row.requestId } })
    if (!request) throw httpError('附件不存在', 404)
    const ctx = await userCtx()
    const template = await prisma.approvalTemplate.findUnique({ where: { key: request.templateKey } })
    const ccs = await prisma.approvalCc.findMany({ where: { requestId: request.id } })
    if (!canViewRequest(req.user, request, { template, ccList: ccs })) throw httpError('无权查看该附件', 403)
  } else if (row.uploaderUsername !== req.user.username && !isSuperUser(req.user)) {
    throw httpError('无权查看该附件', 403)
  }
  const dataUrl = await readAssetData(row.storageProvider, row.storageKey, row.dataUrl)
  res.json({ ok: true, attachment: { id: row.id, name: row.name, fileType: row.fileType, fileSize: row.fileSize, dataUrl, createdAt: row.createdAt } })
}))

// ---------------- 单据 ----------------
/** 从表单中提取单据金额（分）：schema 中 amount:true 的字段 */
function amountFromForm(schema, formData) {
  const field = (schema || []).find((f) => f.amount === true)
  if (!field) return 0n
  const cents = Number(formData?.[field.key] || 0)
  return BigInt(Number.isSafeInteger(cents) ? cents : 0)
}

/** 生成标题（前端也可自定义，服务端兜底） */
function buildTitle(template, formData) {
  const d = formData || {}
  if (template.key === 'payroll') {
    const emp = String(d.employee || '').split('::')[1] || ''
    const start = d.periodStart || ''
    const end = d.periodEnd || ''
    return `${emp || '员工'} · ${start} ~ ${end} 工资`
  }
  if (template.key === 'expense') {
    return `${d.expenseType || '费用'}报销 ${Number(d.amount || 0) / 100} 元`
  }
  if (template.key === 'utilities') {
    return `${d.billingMonth || ''} ${d.utilityType || '水电费'} ${Number(d.amount || 0) / 100} 元`.trim()
  }
  return template.name
}

/**
 * 在事务内创建审批草稿（强制 status='draft'，零审批节点、零抄送、零站内/企微通知）
 * - 复核 canCreate(user)
 * - 校验并绑定本人未归属附件（requestId 必须为空）
 * - requestNo 含 P2002 唯一冲突重试保护
 */
export async function createApprovalDraftInTx(tx, {
  user,
  templateKey = 'expense',
  formData,
  title = '',
  attachmentIds = [],
  ccUsernames = [],
  extraMeta = null,
  now = new Date(),
  enforceUnboundAttachments = true,
}) {
  if (!canCreate(user)) throw httpError('无权限', 403)
  const key = text(templateKey, 30, '模板', true)
  const template = await tx.approvalTemplate.findUnique({ where: { key } })
  if (!template || !template.active) throw httpError('审批模板不存在或已停用')

  const { errors, normalized } = validateFormData(template.schema, formData)
  if (errors.length) throw httpError(`表单填写不完整：${errors[0]}`)
  validatePayrollPeriod(template, normalized)
  normalized._ccUsernames = Array.isArray(ccUsernames) ? ccUsernames : []
  if (extraMeta && typeof extraMeta === 'object') {
    for (const [k, v] of Object.entries(extraMeta)) {
      if (k.startsWith('_') && k !== '_ccUsernames' && v !== undefined && v !== null && String(v).trim() !== '') {
        normalized[k] = String(v).trim().slice(0, 100)
      }
    }
  }

  const finalTitle = text(title || buildTitle(template, normalized), 60, '标题')
  const amountCents = amountFromForm(template.schema, normalized)
  const id = `ar-${crypto.randomUUID()}`

  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)
  const dayEnd = new Date(dayStart.getTime() + 86400000)
  const todayCount = await tx.approvalRequest.count({ where: { createdAt: { gte: dayStart, lt: dayEnd } } })

  let request = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const baseNo = genRequestNo(now, todayCount + 1 + attempt)
    const candidateNo = attempt < 4
      ? baseNo
      : `${baseNo}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`
    try {
      request = await tx.approvalRequest.create({
        data: {
          id,
          requestNo: candidateNo,
          templateKey: template.key,
          title: finalTitle,
          status: 'draft',
          formData: normalized,
          amountCents,
          submitterUsername: user.username,
          submitterName: user.displayName || user.username,
        },
      })
      break
    } catch (err) {
      if (err?.code === 'P2002' && attempt < 4) continue
      throw err
    }
  }

  if (Array.isArray(attachmentIds) && attachmentIds.length > 0) {
    const uniqueIds = [...new Set(attachmentIds.slice(0, 10).map((aid) => String(aid || '').trim()).filter(Boolean))]
    const rows = await tx.approvalAttachment.findMany({ where: { id: { in: uniqueIds } } })
    for (const aid of uniqueIds) {
      const row = rows.find((r) => r.id === aid)
      if (!row) {
        const err = httpError(enforceUnboundAttachments ? '票据附件不存在或已过期清理，请重新拍票' : '附件不存在', enforceUnboundAttachments ? 409 : 400)
        if (enforceUnboundAttachments) err.code = 'CONFLICT_STALE_DATA'
        throw err
      }
      if (row.requestId && row.requestId !== id) {
        const err = httpError('附件已被其他单据使用', enforceUnboundAttachments ? 409 : 400)
        if (enforceUnboundAttachments) err.code = 'CONFLICT_STALE_DATA'
        throw err
      }
      if (row.uploaderUsername !== user.username && !isSuperUser(user)) throw httpError('无权使用该附件', 403)
      if (!row.requestId) await tx.approvalAttachment.update({ where: { id: row.id }, data: { requestId: id } })
    }
  }

  await tx.approvalLog.create({
    data: { id: `al-${crypto.randomUUID()}`, requestId: id, action: 'create', username: user.username, detail: '创建草稿' },
  })
  return request
}

approvalRouter.post('/approvals/requests', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (!canCreate(req.user)) throw httpError('无权限', 403)
  const body = req.body || {}
  const submit = body.submit === true
  const extraCc = await validateCcUsernames(body.ccUsernames)

  if (!submit) {
    const created = await prisma.$transaction(async (tx) => createApprovalDraftInTx(tx, {
      user: req.user,
      templateKey: body.templateKey,
      formData: body.formData,
      title: body.title || '',
      attachmentIds: Array.isArray(body.attachmentIds) ? body.attachmentIds : [],
      ccUsernames: extraCc,
      now: new Date(),
      enforceUnboundAttachments: false,
    }))
    return res.json({ ok: true, request: serialize(created) })
  }

  const template = await prisma.approvalTemplate.findUnique({ where: { key: text(body.templateKey, 30, '模板', true) } })
  if (!template || !template.active) throw httpError('审批模板不存在或已停用')

  const { errors, normalized } = validateFormData(template.schema, body.formData)
  if (errors.length) throw httpError(`表单填写不完整：${errors[0]}`)
  validatePayrollPeriod(template, normalized)
  normalized._ccUsernames = extraCc

  // 序号：当天单据数 + 1
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const dayEnd = new Date(dayStart.getTime() + 86400000)
  const todayCount = await prisma.approvalRequest.count({ where: { createdAt: { gte: dayStart, lt: dayEnd } } })

  const title = text(body.title || buildTitle(template, normalized), 60, '标题')
  const amountCents = amountFromForm(template.schema, normalized)
  const id = `ar-${crypto.randomUUID()}`
  const requestNo = genRequestNo(new Date(), todayCount + 1)
  const ctx = await userCtx()
  const approvers = approverUsernames(template, ctx.users, req.user.username)
  if (approvers.length === 0) throw httpError('审批人未配置，无法提交')

  const created = await prisma.$transaction(async (tx) => {
    const request = await tx.approvalRequest.create({
      data: {
        id,
        requestNo,
        templateKey: template.key,
        title,
        status: 'pending',
        formData: normalized,
        amountCents,
        submitterUsername: req.user.username,
        submitterName: req.user.displayName || req.user.username,
      },
    })
    // 绑定附件
    if (Array.isArray(body.attachmentIds)) {
      const rows = await tx.approvalAttachment.findMany({ where: { id: { in: body.attachmentIds.slice(0, 10) } } })
      const seen = new Set()
      for (const aid of body.attachmentIds.slice(0, 10)) {
        if (seen.has(aid)) continue
        seen.add(aid)
        const row = rows.find((r) => r.id === aid)
        if (!row) throw httpError('附件不存在')
        if (row.requestId && row.requestId !== id) throw httpError('附件已被其他单据使用')
        if (row.uploaderUsername !== req.user.username && !isSuperUser(req.user)) throw httpError('无权使用该附件')
        if (!row.requestId) await tx.approvalAttachment.update({ where: { id: row.id }, data: { requestId: id } })
      }
    }
    await tx.approvalLog.create({
      data: { id: `al-${crypto.randomUUID()}`, requestId: id, action: 'submit', username: req.user.username, detail: '提交审批' },
    })
    for (const [index, username] of approvers.entries()) {
      await tx.approvalNode.create({
        data: { id: `an-${crypto.randomUUID()}`, requestId: id, nodeIndex: index + 1, approverUsername: username, status: index === 0 ? 'pending' : 'waiting' },
      })
      if (index > 0) continue
      await tx.approvalNotification.create({
        data: {
          id: `anot-${crypto.randomUUID()}`,
          requestId: id,
          username,
          type: 'todo',
          title: '待你审批',
          content: `${req.user.username} 提交了${template.name}申请「${title}」`,
        },
      })
      // 通知中心（站内消息 + 微信提醒；与原通知并存，兼容零回归）
      notify({
        username,
        templateKey: 'approval_todo',
        data: { title, submitterName: req.user.displayName || req.user.username, templateName: template.name },
        priority: 'high',
        target: 'approval',
        refType: 'approval',
        refId: id,
      }).catch(() => {})
    }
    // 提交即建立抄送关系（提交人 + 财务 + 手动添加）
    const ccNames = await ccNamesOf(template, req.user.username, req.user.displayName || req.user.username, normalized, extraCc, ctx)
    for (const [uname, unameName] of ccNames) {
      await tx.approvalCc.upsert({
        where: { requestId_ccUsername: { requestId: id, ccUsername: uname } },
        create: { id: `acc-${crypto.randomUUID()}`, requestId: id, ccUsername: uname, ccName: unameName },
        update: {},
      })
    }
    return request
  })
  res.json({ ok: true, request: serialize(created) })
}))

/** 详情聚合 */
async function detailOf(requestId) {
  const request = await prisma.approvalRequest.findUnique({ where: { id: requestId } })
  if (!request) throw httpError('审批单不存在', 404)
  const [template, nodes, ccs, attachments, comments, logs] = await Promise.all([
    prisma.approvalTemplate.findUnique({ where: { key: request.templateKey } }),
    prisma.approvalNode.findMany({ where: { requestId }, orderBy: { nodeIndex: 'asc' } }),
    prisma.approvalCc.findMany({ where: { requestId }, orderBy: { createdAt: 'asc' } }),
    prisma.approvalAttachment.findMany({ where: { requestId } }),
    prisma.approvalComment.findMany({ where: { requestId }, orderBy: { createdAt: 'asc' } }),
    prisma.approvalLog.findMany({ where: { requestId }, orderBy: { createdAt: 'asc' } }),
  ])
  return {
    request: serialize(request),
    template: { key: template.key, name: template.name, description: template.description, schema: template.schema, approverRule: template.approverRule },
    nodes: nodes.map((n) => ({ id: n.id, nodeIndex: n.nodeIndex, approverUsername: n.approverUsername, status: n.status, comment: n.comment, actedAt: n.actedAt })),
    ccs: ccs.map((c) => ({ id: c.id, ccUsername: c.ccUsername, ccName: c.ccName, readAt: c.readAt })),
    attachments: await Promise.all(attachments.map(async (a) => ({
      id: a.id,
      name: a.name,
      fileType: a.fileType,
      fileSize: a.fileSize,
      dataUrl: await readAssetData(a.storageProvider, a.storageKey, a.dataUrl),
      createdAt: a.createdAt,
    }))),
    comments: comments.map((c) => ({ id: c.id, username: c.username, userRole: c.userRole, content: c.content, createdAt: c.createdAt })),
    logs: logs.map((l) => ({ id: l.id, action: l.action, username: l.username, detail: l.detail, createdAt: l.createdAt })),
  }
}

export async function listApprovalRequests(
  user,
  { scope = 'my', status = '', templateKey = '', limit = 200 } = {},
  { db = prisma, loadUserCtx = userCtx } = {},
) {
  if (!user || user.status === 'disabled' || user.role === 'public' || user.role === 'cashier') {
    throw httpError('无权限', 403)
  }
  const normalizedScope = String(scope || 'my')
  const normalizedStatus = String(status || '')
  const normalizedTemplateKey = String(templateKey || '')
  const take = Math.min(Math.max(1, Number(limit) || 200), 200)
  const where = {}
  if (normalizedScope === 'my') {
    where.submitterUsername = user.username
  } else if (normalizedScope === 'todo') {
    where.status = 'pending'
    // 超管审批权一致：todo 包含所有超管级审批节点的单据
    const ctx = await loadUserCtx()
    const approverNames = new Set([user.username])
    if (isSuperUser(user)) {
      for (const r of ['developer', 'finance', 'admin']) {
        for (const u of ctx.roleUsers[r] || []) approverNames.add(u.username)
      }
    }
    where.nodes = { some: { approverUsername: { in: [...approverNames] }, status: 'pending' } }
  } else if (normalizedScope === 'cc') {
    where.ccs = { some: { ccUsername: user.username } }
  } else if (normalizedScope === 'all') {
    // 超管（开发者/管理员/财务）查看全部；其他角色无权
    if (!isSuperUser(user)) throw httpError('无权查看全部审批', 403)
  } else {
    throw httpError('scope 不正确')
  }
  if (normalizedStatus && ['draft', 'pending', 'approved', 'rejected', 'withdrawn', 'archived'].includes(normalizedStatus)) {
    where.status = normalizedStatus
  }
  if (normalizedTemplateKey) where.templateKey = normalizedTemplateKey
  const rows = await db.approvalRequest.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take,
    include: { template: { select: { name: true, approverRule: true } } },
  })
  // todo 兜底权限过滤（模板规则变化时防御）
  let list = rows
  if (normalizedScope === 'todo') {
    list = rows.filter((r) => isApproverFor(user, r, r.template))
  }
  return list.map((r) => ({
    id: r.id,
    requestNo: r.requestNo,
    templateKey: r.templateKey,
    templateName: r.template?.name || r.templateKey,
    title: r.title,
    status: r.status,
    amountCents: r.amountCents.toString(),
    submitterUsername: r.submitterUsername,
    submitterName: r.submitterName,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }))
}

approvalRouter.get('/approvals/requests', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const rows = await listApprovalRequests(req.user, {
    scope: String(req.query.scope || 'my'),
    status: String(req.query.status || ''),
    templateKey: String(req.query.template || ''),
  })
  res.json({ ok: true, rows })
}))

approvalRouter.get('/approvals/requests/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const detail = await detailOf(req.params.id)
  if (!canViewRequest(req.user, detail.request, { template: detail.template, ccList: detail.ccs })) {
    throw httpError('无权查看该审批单', 403)
  }
  res.json({ ok: true, ...detail })
}))

/** 编辑：草稿 或 驳回后重新提交（仅表单与附件） */
approvalRouter.put('/approvals/requests/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id } })
  if (!request) throw httpError('审批单不存在', 404)
  if (!canEdit(req.user, request)) throw httpError('仅草稿或已驳回单据可编辑', 403)
  const body = req.body || {}
  const template = await prisma.approvalTemplate.findUnique({ where: { key: request.templateKey } })
  const { errors, normalized } = validateFormData(template.schema, body.formData || request.formData)
  if (errors.length) throw httpError(`表单填写不完整：${errors[0]}`)
  validatePayrollPeriod(template, normalized)
  const extraCc = body.ccUsernames !== undefined ? await validateCcUsernames(body.ccUsernames) : (request.formData?._ccUsernames || [])
  normalized._ccUsernames = extraCc
  const title = text(body.title || request.title, 60, '标题')
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.approvalRequest.updateMany({
      where: { id: request.id, status: request.status, updatedAt: request.updatedAt },
      data: { formData: normalized, title, amountCents: amountFromForm(template.schema, normalized) },
    })
    if (claimed.count !== 1) throw httpError('单据状态或内容已变化，请刷新后重试', 409)
    if (Array.isArray(body.attachmentIds)) {
      const rows = await tx.approvalAttachment.findMany({ where: { id: { in: body.attachmentIds.slice(0, 10) } } })
      const seen = new Set()
      for (const aid of body.attachmentIds.slice(0, 10)) {
        if (seen.has(aid)) continue
        seen.add(aid)
        const row = rows.find((r) => r.id === aid)
        if (!row) throw httpError('附件不存在')
        if (row.requestId && row.requestId !== request.id) throw httpError('附件已被其他单据使用')
        if (row.uploaderUsername !== req.user.username && !isSuperUser(req.user)) throw httpError('无权使用该附件')
        if (!row.requestId) await tx.approvalAttachment.update({ where: { id: row.id }, data: { requestId: request.id } })
      }
    }
    await tx.approvalLog.create({ data: { id: `al-${crypto.randomUUID()}`, requestId: request.id, action: 'edit', username: req.user.username, detail: '编辑单据' } })
  })
  res.json({ ok: true, request: serialize(await prisma.approvalRequest.findUnique({ where: { id: request.id } })) })
}))

/** 提交（草稿提交 / 驳回后重新提交） */
approvalRouter.post('/approvals/requests/:id/submit', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id } })
  if (!request) throw httpError('审批单不存在', 404)
  if (!canSubmit(req.user, request)) throw httpError('当前状态不可提交', 403)
  const template = await prisma.approvalTemplate.findUnique({ where: { key: request.templateKey } })
  const ctx = await userCtx()
  const approvers = approverUsernames(template, ctx.users, req.user.username)
  if (approvers.length === 0) throw httpError('审批人未配置，无法提交')
  const wasRejected = request.status === 'rejected'
  // 额外抄送人：优先使用本次提交携带的，否则沿用草稿已保存的
  const bodyCc = req.body && Array.isArray(req.body.ccUsernames) ? await validateCcUsernames(req.body.ccUsernames) : null
  const extraCc = bodyCc !== null ? bodyCc : (request.formData?._ccUsernames || [])
  // 规则抄送人（提交人 + 财务）+ 额外抄送人
  const ccNames = await ccNamesOf(template, request.submitterUsername, request.submitterName, request.formData, extraCc, ctx)
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.approvalRequest.updateMany({
      where: { id: request.id, status: request.status, updatedAt: request.updatedAt },
      data: { status: 'pending', approvedAt: null, archivedAt: null },
    })
    if (claimed.count !== 1) throw httpError('单据状态或内容已变化，请刷新后重试', 409)
    for (const [index, username] of approvers.entries()) {
      await tx.approvalNode.create({
        data: { id: `an-${crypto.randomUUID()}`, requestId: request.id, nodeIndex: index + 1, approverUsername: username, status: index === 0 ? 'pending' : 'waiting' },
      })
      if (index > 0) continue
      await tx.approvalNotification.create({
        data: {
          id: `anot-${crypto.randomUUID()}`,
          requestId: request.id,
          username,
          type: 'todo',
          title: '待你审批',
          content: `${req.user.username} 提交了${template.name}申请「${request.title}」`,
        },
      })
    }
    // 提交即建立抄送关系（提交人 + 财务 + 手动添加），审批通过后统一通知
    for (const [uname, unameName] of ccNames) {
      await tx.approvalCc.upsert({
        where: { requestId_ccUsername: { requestId: request.id, ccUsername: uname } },
        create: { id: `acc-${crypto.randomUUID()}`, requestId: request.id, ccUsername: uname, ccName: unameName },
        update: {},
      })
    }
    await tx.approvalLog.create({
      data: { id: `al-${crypto.randomUUID()}`, requestId: request.id, action: 'submit', username: req.user.username, detail: wasRejected ? '驳回后重新提交' : '提交审批' },
    })
  })
  // 仅在提交事务成功后发送通知中心消息（只通知当前审批人），避免回滚留下虚假待办。
  for (const username of approvers.slice(0, 1)) {
    notify({
      username,
      templateKey: 'approval_todo',
      data: { title: request.title, submitterName: req.user.displayName || req.user.username, templateName: template.name },
      priority: 'high',
      target: 'approval',
      refType: 'approval',
      refId: request.id,
    }).catch(() => {})
  }
  res.json({ ok: true, request: serialize(await prisma.approvalRequest.findUnique({ where: { id: request.id } })) })
}))

/** 撤回（待审批 → 已撤回，仅提交人） */
approvalRouter.post('/approvals/requests/:id/withdraw', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id } })
  if (!request) throw httpError('审批单不存在', 404)
  if (!canWithdraw(req.user, request)) throw httpError('仅提交人可在待审批时撤回', 403)
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.approvalRequest.updateMany({
      where: { id: request.id, status: 'pending' },
      data: { status: 'withdrawn' },
    })
    if (claimed.count !== 1) throw httpError('单据状态已变化，请刷新后重试', 409)
    await tx.approvalLog.create({ data: { id: `al-${crypto.randomUUID()}`, requestId: request.id, action: 'withdraw', username: req.user.username, detail: '撤回申请' } })
  })
  res.json({ ok: true, request: serialize(await prisma.approvalRequest.findUnique({ where: { id: request.id } })) })
}))

/** 审批：通过 / 驳回（驳回意见必填） */
approvalRouter.post('/approvals/requests/:id/decide', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id } })
  if (!request) throw httpError('审批单不存在', 404)
  const template = await prisma.approvalTemplate.findUnique({ where: { key: request.templateKey } })
  if (!canDecide(req.user, request, template)) throw httpError('无权审批该单据', 403)
  const body = req.body || {}
  const action = String(body.action || '')
  if (!['approve', 'reject'].includes(action)) throw httpError('审批操作不正确')
  const comment = text(body.comment, 300, '审批意见')
  if (action === 'reject' && comment.length < 2) throw httpError('驳回时必须填写审批意见')
  const ctx = await userCtx()
  // 顺序审批：只允许「当前待审节点」的审批人操作
  const currentNode = await prisma.approvalNode.findFirst({
    where: { requestId: request.id, status: 'pending' },
    orderBy: { nodeIndex: 'asc' },
  })
  if (!currentNode) throw httpError('审批节点异常，请联系管理员', 409)
  if (currentNode.approverUsername !== req.user.username) {
    const who = (ctx.users.find((u) => u.username === currentNode.approverUsername) || {}).displayName
      || currentNode.approverUsername
    // 2026-11-16：原来只说“你暂不能操作”，最常见的真实原因其实是这台设备登着别人的账号，
    // 用户无法自查。这里把当前登录账号一并说出来，并留一条服务端日志便于追溯。
    const me = req.user.displayName ? `${req.user.displayName}（${req.user.username}）` : req.user.username
    console.warn(`[approval-deny] decide requestNo=${request.requestNo || request.id} actor=${req.user.username} currentApprover=${currentNode.approverUsername}`)
    throw httpError(`当前轮到 ${who} 审批，你当前登录的是 ${me}，请切换账号后再操作`, 403)
  }

  let nextApprover = null
  await prisma.$transaction(async (tx) => {
    const acted = await tx.approvalNode.updateMany({
      where: { id: currentNode.id, status: 'pending' }, // 防并发重复审批
      data: { status: action === 'approve' ? 'approved' : 'rejected', comment, actedAt: new Date() },
    })
    if (acted.count !== 1) throw httpError('审批状态已变化，请刷新后重试', 409)

    if (comment) {
      await tx.approvalComment.create({
        data: { id: `ac-${crypto.randomUUID()}`, requestId: request.id, nodeId: currentNode.id, username: req.user.username, userRole: req.user.role, content: comment },
      })
    }

    // 通过：还有下一级就流转，否则整单通过；驳回：直接结束
    let final = action === 'reject'
    if (action === 'approve') {
      const next = await tx.approvalNode.findFirst({
        where: { requestId: request.id, status: 'waiting' },
        orderBy: { nodeIndex: 'asc' },
      })
      if (next) {
        await tx.approvalNode.update({ where: { id: next.id }, data: { status: 'pending' } })
        nextApprover = next.approverUsername
      } else {
        final = true
      }
    }

    if (final) {
      const updated = await tx.approvalRequest.updateMany({
        where: { id: request.id, status: 'pending' }, // 防并发重复审批
        data: { status: action === 'approve' ? 'approved' : 'rejected', approvedAt: action === 'approve' ? new Date() : null },
      })
      if (updated.count !== 1) throw httpError('单据状态已变化，请刷新后重试', 409)
    }

    await tx.approvalLog.create({
      data: {
        id: `al-${crypto.randomUUID()}`,
        requestId: request.id,
        action: action === 'approve' ? 'approve' : 'reject',
        username: req.user.username,
        detail: action === 'approve'
          ? (nextApprover ? `审批通过，流转至 ${nextApprover}` : '审批通过（末级）')
          : `审批驳回：${comment}`,
      },
    })

    if (nextApprover) {
      await tx.approvalNotification.create({
        data: {
          id: `anot-${crypto.randomUUID()}`,
          requestId: request.id,
          username: nextApprover,
          type: 'todo',
          title: '待你审批',
          content: `${req.user.username} 已通过${template.name}申请「${request.title}」，请继续审批`,
        },
      })
      return
    }

    // 末级通过 / 驳回：通知提交人（结果）
    await tx.approvalNotification.create({
      data: {
        id: `anot-${crypto.randomUUID()}`,
        requestId: request.id,
        username: request.submitterUsername,
        type: 'result',
        title: action === 'approve' ? '审批已通过' : '审批已驳回',
        content: `你的${template.name}申请「${request.title}」已被 ${req.user.username} ${action === 'approve' ? '通过' : '驳回'}${comment ? `：${comment}` : ''}`,
      },
    })
    // 通知中心
    notify({
      username: request.submitterUsername,
      templateKey: 'approval_result',
      data: {
        title: request.title,
        templateName: template.name,
        result: action === 'approve' ? '审批已通过' : '审批已驳回',
        resultText: action === 'approve' ? '通过' : `驳回：${comment}`,
        approverName: req.user.displayName || req.user.username,
      },
      priority: action === 'approve' ? 'normal' : 'high',
      target: 'approval',
      refType: 'approval',
      refId: request.id,
    }).catch(() => {})
    // 通过 → 通知抄送人（提交时已建立抄送关系：提交人 + 金晶 + 手动添加），排除提交人本人
    if (action === 'approve') {
      const ccRows = await tx.approvalCc.findMany({ where: { requestId: request.id } })
      for (const c of ccRows) {
        if (c.ccUsername === request.submitterUsername) continue
        await tx.approvalNotification.create({
          data: {
            id: `anot-${crypto.randomUUID()}`,
            requestId: request.id,
            username: c.ccUsername,
            type: 'cc',
            title: '抄送：审批已通过',
            content: `${template.name}申请「${request.title}」已通过审批，请查收`,
          },
        })
        // 通知中心
        notify({
          username: c.ccUsername,
          templateKey: 'approval_cc',
          data: { title: request.title, templateName: template.name },
          target: 'approval',
          refType: 'approval',
          refId: request.id,
        }).catch(() => {})
      }
    }
  })
  // 流转到下一级：通知下一个审批人（事务外发送，避免回滚留下虚假待办）
  if (nextApprover) {
    notify({
      username: nextApprover,
      templateKey: 'approval_todo',
      data: { title: request.title, submitterName: request.submitterName || request.submitterUsername, templateName: template.name },
      priority: 'high',
      target: 'approval',
      refType: 'approval',
      refId: request.id,
    }).catch(() => {})
  }
  res.json({ ok: true, request: serialize(await prisma.approvalRequest.findUnique({ where: { id: request.id } })) })
}))

/** 归档（已通过/已驳回 → 已归档，仅开发者） */
approvalRouter.post('/approvals/requests/:id/archive', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id } })
  if (!request) throw httpError('审批单不存在', 404)
  if (!canArchive(req.user, request)) throw httpError('仅开发者可归档已通过/已驳回单据', 403)
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.approvalRequest.updateMany({
      where: { id: request.id, status: request.status, updatedAt: request.updatedAt },
      data: { status: 'archived', archivedAt: new Date() },
    })
    if (claimed.count !== 1) throw httpError('单据状态或内容已变化，请刷新后重试', 409)
    await tx.approvalLog.create({ data: { id: `al-${crypto.randomUUID()}`, requestId: request.id, action: 'archive', username: req.user.username, detail: '归档单据' } })
  })
  res.json({ ok: true, request: serialize(await prisma.approvalRequest.findUnique({ where: { id: request.id } })) })
}))

/** 删除（开发者/管理员任意状态；其余角色仅自己草稿） */
approvalRouter.delete('/approvals/requests/:id', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const request = await prisma.approvalRequest.findUnique({ where: { id: req.params.id } })
  if (!request) throw httpError('审批单不存在', 404)
  if (!canDelete(req.user, request)) throw httpError('无权限删除该审批单', 403)
  // 管理员仍可删除任意状态；普通提交人的草稿权限在删除时原子复核。
  const privileged = req.user.role === 'developer' || req.user.role === 'admin'
  const deleted = await prisma.approvalRequest.deleteMany({
    where: { id: request.id, ...(privileged ? {} : { status: 'draft', submitterUsername: req.user.username }) },
  })
  if (deleted.count !== 1) throw httpError('单据状态已变化，请刷新后重试', 409)
  res.json({ ok: true })
}))

// ---------------- 站内通知 ----------------
approvalRouter.get('/approvals/notifications', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  if (req.user.role === 'public' || req.user.role === 'cashier') throw httpError('无权限', 403)
  const unreadOnly = req.query.unread === '1'
  const rows = await prisma.approvalNotification.findMany({
    where: { username: req.user.username, ...(unreadOnly ? { readAt: null } : {}) },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  res.json({
    ok: true,
    rows: rows.map((n) => ({ id: n.id, requestId: n.requestId, type: n.type, title: n.title, content: n.content, readAt: n.readAt, channel: n.channel, createdAt: n.createdAt })),
  })
}))

approvalRouter.post('/approvals/notifications/read', wrap(async (req, res) => {
  if (!dbReady()) throw httpError('数据库未配置', 503)
  const body = req.body || {}
  const ids = Array.isArray(body.ids) ? body.ids.slice(0, 200) : []
  let result = { count: 0 }
  if (body.all === true) {
    const through = body.through ? new Date(String(body.through)) : null
    if (through && Number.isNaN(through.getTime())) throw httpError('已读截止时间无效', 400)
    result = await prisma.approvalNotification.updateMany({
      where: { username: req.user.username, readAt: null, ...(through ? { createdAt: { lte: through } } : {}) },
      data: { readAt: new Date() },
    })
  } else if (ids.length) {
    result = await prisma.approvalNotification.updateMany({
      where: { id: { in: ids }, username: req.user.username },
      data: { readAt: new Date() },
    })
  }
  const unreadCount = await prisma.approvalNotification.count({ where: { username: req.user.username, readAt: null } })
  res.json({ ok: true, updatedCount: result.count, unreadCount })
}))
