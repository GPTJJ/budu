/** 库存申请实时通知（未读状态存 localStorage）
 *  调货/采购申请：开发者/店长全量可见；「隋晓」等额外账号按绑定门店全量可见；普通店员仅看自己提交的申请 */
import { loadUserData, getInventoryRequests } from './userData'
import { api } from './api'
import { hasInventoryTransferAll } from '../../shared/accountPermissions'

const SEEN_KEY = 'budu-inventory-seen-at'
const MUTED_KEY = 'budu-alert-muted'
const POLL_MS = 8000
let state = { unread: 0, total: 0, items: [], stock: [] }
let listeners = []
let timer = null
let currentUserKey = null
let currentCanNotify = false
let currentUserName = ''
let currentIsRequestNotifier = false
let currentCanSeeInvoices = false
let currentCanSeeMailings = false
let currentCanSeeAssets = false
let currentCanSeePayrolls = false
let currentCanSeeApprovals = false
let initialized = false
const seenUnreadIds = new Set()
let audioCtx = null
let refreshInFlight = null
let visibilityListenerAttached = false
let currentInvoices = []
let currentMailings = []
let currentAssetReminders = []
let currentPayrolls = []
let currentApprovalNotes = []
let currentCenterNotes = []
let currentCenterUnreadCount = 0
let lastCapsKey = ''

export function approvalNoticePhase(templateKey) {
  if (templateKey === 'approval_todo') return 'todo'
  if (templateKey === 'approval_result') return 'result'
  if (templateKey === 'approval_cc') return 'cc'
  return ''
}

/** 去除旧审批表与新通知中心同单同阶段的重复通知 */
export function dedupeApprovalItems(approvalItems, centerItems) {
  const typedKeys = new Set()
  const untypedIds = new Set()
  for (const note of centerItems || []) {
    if (note?.refType !== 'approval' || !note?.refId) continue
    const phase = approvalNoticePhase(note.templateKey)
    if (phase) typedKeys.add(`${note.refId}:${phase}`)
    else untypedIds.add(String(note.refId))
  }
  if (typedKeys.size === 0 && untypedIds.size === 0) return approvalItems || []
  return (approvalItems || []).filter((item) => {
    const reqId = String(item?.requestId || '')
    if (!reqId) return true
    if (untypedIds.has(reqId)) return false
    const phase = String(item?.noticeType || item?.type || '')
    return !(phase && typedKeys.has(`${reqId}:${phase}`))
  })
}

/** 基于 seenIds 检测新到达未读项（首次加载只登记不响；点读首条后次条顶上不误响） */
export function detectNewlyArrivedAlerts(items, seenIds, isInitialized) {
  const ids = (items || []).map((item) => item?.id).filter(Boolean)
  if (!isInitialized) {
    for (const id of ids) seenIds.add(id)
    return false
  }
  let hasNew = false
  for (const id of ids) {
    if (!seenIds.has(id)) {
      hasNew = true
      seenIds.add(id)
    }
  }
  return hasNew
}

export function shouldSkipBackgroundPoll(doc = globalThis.document) {
  return Boolean(doc && doc.hidden === true)
}

function capsKey(user) {
  const isSuper = Boolean(user && (user.role === 'developer' || user.role === 'finance'))
  return [
    Boolean(user && ['developer', 'manager'].includes(user.role)),
    hasInventoryTransferAll(user),
    Boolean(user && user.role !== 'public'),
    isSuper,
    Boolean(user && (isSuper || user.assetCenter === true)),
    Boolean(user && user.role !== 'public' && user.role !== 'cashier'),
  ].join('|')
}

function muted() {
  try {
    return localStorage.getItem(MUTED_KEY) === '1'
  } catch {
    return false
  }
}

/** 首次用户点击后解锁音频（浏览器自动播放策略） */
export function unlockAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    audioCtx = audioCtx || new Ctx()
    if (audioCtx.state === 'suspended') audioCtx.resume()
  } catch {
    /* 忽略 */
  }
}

export function isAlertMuted() {
  return muted()
}

export function setAlertMuted(value) {
  try {
    localStorage.setItem(MUTED_KEY, value ? '1' : '0')
  } catch {
    /* 忽略 */
  }
}

/** 短提示音（三连音） */
function playChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext
    if (!Ctx) return
    const ctx = audioCtx || new Ctx()
    audioCtx = ctx
    if (ctx.state === 'suspended') ctx.resume()
    const now = ctx.currentTime
    ;[880, 1174.66, 1567.98].forEach((freq, i) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      const t = now + i * 0.12
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, t)
      gain.gain.exponentialRampToValueAtTime(0.22, t + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.5)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(t)
      osc.stop(t + 0.55)
    })
  } catch {
    /* 忽略音频异常 */
  }
}

function notify() {
  for (const fn of listeners) fn(state)
}

function compute({ markInitialized = false, allowChime = false } = {}) {
  let seenAt = ''
  try {
    seenAt = localStorage.getItem(SEEN_KEY) || ''
  } catch {
    /* SSR / 隐私模式忽略 */
  }
  const reqItems = getInventoryRequests()
    .filter((r) => (r.status === 'pending' || r.status === 'in_transit') && (!seenAt || r.createdAt > seenAt))
    .filter((r) => currentCanNotify || currentIsRequestNotifier || r.createdBy === currentUserName)
  const invItems = currentCanSeeInvoices
    ? currentInvoices
        .filter((r) => !seenAt || String(r.createdAt) > seenAt)
        .map((r) => ({ ...r, type: 'invoice' }))
    : []
  const mailItems = currentCanSeeMailings
    ? currentMailings
        .filter((r) => !seenAt || String(r.createdAt) > seenAt)
        .map((r) => ({ ...r, type: 'mailing' }))
    : []
  const assetItems = currentCanSeeAssets
    ? currentAssetReminders
        .filter((r) => !seenAt || String(r.createdAt) > seenAt)
        .map((r) => ({ ...r, type: 'asset' }))
    : []
  // 工资条：未签收的工资条常驻提示（不随已读清空，签收后消失）
  const payrollItems = currentCanSeePayrolls
    ? currentPayrolls.filter((r) => r.status === 'pending').map((r) => ({ ...r, type: 'payroll' }))
    : []
  // 通知中心：统一站内消息（工资条/审批/调货等），未读的显示；target 供点击跳转
  const centerItems = currentCanSeeApprovals
    ? currentCenterNotes.filter((r) => r.status === 'unread').map((r) => ({ ...r, type: 'center' }))
    : []
  // 审批中心：旧表未读通知，若新通知中心已存在同审批单同阶段条目则自动去重
  const rawApprovalItems = currentCanSeeApprovals
    ? currentApprovalNotes.filter((r) => !r.readAt).map((r) => ({ ...r, type: 'approval', noticeType: r.type }))
    : []
  const approvalItems = dedupeApprovalItems(rawApprovalItems, centerItems)
  const nonCenterItems = [...reqItems, ...invItems, ...mailItems, ...assetItems, ...payrollItems, ...approvalItems]
  const items = [...nonCenterItems, ...centerItems].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt)),
  )
  const centerUnread = Number.isFinite(currentCenterUnreadCount) ? currentCenterUnreadCount : centerItems.length
  const unread = nonCenterItems.length + centerUnread
  state = {
    ...state,
    unread,
    total: unread,
    items,
  }
  notify()

  // 首次完成拉取时仅登记已有 ID 不响铃；后续仅在出现从未见过的新未读 ID 时响铃
  if (markInitialized && !initialized) {
    detectNewlyArrivedAlerts(items, seenUnreadIds, false)
    initialized = true
  } else if (allowChime && initialized) {
    const hasNew = detectNewlyArrivedAlerts(items, seenUnreadIds, true)
    if (hasNew && state.unread > 0 && !muted()) playChime()
  }
}

async function runRefresh() {
  try {
    await loadUserData()
  } catch {
    /* 网络异常时保留当前状态 */
  }
  compute()
  if (currentCanNotify) {
    try {
      const res = await api('/v2/stock/alerts')
      state = { ...state, stock: Array.isArray(res.rows) ? res.rows : [] }
      notify()
    } catch {
      /* v2 不可用时忽略 */
    }
  }
  if (currentCanSeeInvoices) {
    try {
      const res = await api('/v2/invoices?status=pending')
      currentInvoices = Array.isArray(res.rows) ? res.rows : []
    } catch {
      /* v2 不可用时忽略 */
    }
  }
  if (currentCanSeeMailings) {
    try {
      const res = await api('/v2/mailing-records?status=pending')
      currentMailings = Array.isArray(res.rows) ? res.rows : []
    } catch {
      /* v2 不可用时忽略 */
    }
  }
  if (currentCanSeeAssets) {
    try {
      const res = await api('/v2/asset-center/reminders')
      currentAssetReminders = Array.isArray(res.rows) ? res.rows : []
    } catch {
      /* 资产中心不可用时忽略 */
    }
  }
  if (currentCanSeePayrolls) {
    try {
      const res = await api('/v2/payroll-notices?status=pending')
      currentPayrolls = Array.isArray(res.rows) ? res.rows : []
    } catch {
      /* 工资条不可用时忽略 */
    }
  }
  if (currentCanSeeApprovals) {
    try {
      const res = await api('/v2/approvals/notifications?unread=1')
      currentApprovalNotes = Array.isArray(res.rows) ? res.rows : []
    } catch {
      /* 审批中心不可用时忽略 */
    }
  }
  if (currentCanSeeApprovals) {
    try {
      const res = await api('/v2/notifications?unread=1')
      currentCenterNotes = Array.isArray(res.rows) ? res.rows : []
      currentCenterUnreadCount = Number.isFinite(Number(res.unreadCount)) ? Number(res.unreadCount) : currentCenterNotes.length
    } catch {
      /* 通知中心不可用时忽略 */
    }
  }
  compute(initialized ? { allowChime: true } : { markInitialized: true })
}

function refresh() {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = runRefresh().finally(() => {
    refreshInFlight = null
  })
  return refreshInFlight
}

function pollTick() {
  if (shouldSkipBackgroundPoll()) return
  void refresh()
}

function handleVisibilityChange() {
  if (!shouldSkipBackgroundPoll() && currentUserKey) {
    void refresh()
  }
}

function attachVisibilityListener() {
  if (visibilityListenerAttached || typeof document === 'undefined' || !document.addEventListener) return
  document.addEventListener('visibilitychange', handleVisibilityChange)
  visibilityListenerAttached = true
}

function detachVisibilityListener() {
  if (!visibilityListenerAttached || typeof document === 'undefined' || !document.removeEventListener) return
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  visibilityListenerAttached = false
}

/** 启动全局数据同步（所有登录账号，8 秒一次） */
function applyUserCaps(user) {
  currentCanNotify = Boolean(user && ['developer', 'manager'].includes(user.role))
  currentIsRequestNotifier = hasInventoryTransferAll(user)
  currentCanSeeInvoices = Boolean(user && user.role !== 'public')
  currentCanSeeMailings = Boolean(user && (user.role === 'developer' || user.role === 'finance'))
  currentCanSeeAssets = Boolean(user && (user.role === 'developer' || user.role === 'finance' || user.assetCenter === true))
  currentCanSeePayrolls = Boolean(user && user.role !== 'public' && user.role !== 'cashier')
  currentCanSeeApprovals = Boolean(user && user.role !== 'public' && user.role !== 'cashier')
}

export function ensurePolling(user) {
  const key = user ? user.username : null
  if (currentUserKey === key) {
    applyUserCaps(user)
    compute()
    const nextCapsKey = capsKey(user)
    if (nextCapsKey !== lastCapsKey) {
      lastCapsKey = nextCapsKey
      refresh()
    }
    return
  }
  currentUserKey = key
  currentUserName = user ? user.username : ''
  applyUserCaps(user)
  lastCapsKey = capsKey(user)
  currentInvoices = []
  currentMailings = []
  currentAssetReminders = []
  currentPayrolls = []
  currentApprovalNotes = []
  currentCenterNotes = []
  currentCenterUnreadCount = 0
  initialized = false
  seenUnreadIds.clear()
  refreshInFlight = null
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  if (!key) {
    detachVisibilityListener()
    return
  }
  attachVisibilityListener()
  compute()
  void refresh()
  timer = setInterval(pollTick, POLL_MS)
}

export function markSeen() {
  const latest = state.items
    .filter((item) => item.type !== 'center' && item.type !== 'approval' && item.type !== 'payroll')
    .map((item) => item.createdAt)
    .filter(Boolean)
    .sort()
    .at(-1)
  if (latest) {
    try {
      localStorage.setItem(SEEN_KEY, latest)
    } catch {
      /* 忽略 */
    }
  }
  compute()
}

export function subscribe(fn) {
  listeners.push(fn)
  return () => {
    listeners = listeners.filter((x) => x !== fn)
  }
}

export function getAlerts() {
  return state
}

/** 手动触发一次全量刷新（如工资条签收后移除未签收项） */
export function refreshAlerts() {
  return refresh()
}

/** 通知中心：单条标记已读；若为审批双写条目，同步标记旧审批通知表已读。 */
export async function markNotificationRead(ids) {
  const normalized = [...new Set((ids || []).filter(Boolean))]
  if (normalized.length === 0) return state
  const readIds = new Set(normalized)
  const pairedApprovalIds = []
  for (const centerRow of currentCenterNotes) {
    if (!readIds.has(centerRow.id)) continue
    if (centerRow.refType !== 'approval' || !centerRow.refId) continue
    const phase = approvalNoticePhase(centerRow.templateKey)
    for (const appRow of currentApprovalNotes) {
      if (String(appRow.requestId || '') !== String(centerRow.refId)) continue
      if (!phase || String(appRow.type || '') === phase) {
        pairedApprovalIds.push(appRow.id)
      }
    }
  }
  const uniquePairedIds = [...new Set(pairedApprovalIds.filter(Boolean))]

  const centerPromise = api('/v2/notifications/read', { method: 'POST', body: JSON.stringify({ ids: normalized }) })
  const approvalPromise = uniquePairedIds.length > 0
    ? api('/v2/approvals/notifications/read', { method: 'POST', body: JSON.stringify({ ids: uniquePairedIds }) })
    : Promise.resolve(null)

  const [centerRes, approvalRes] = await Promise.allSettled([centerPromise, approvalPromise])
  if (centerRes.status === 'fulfilled') {
    currentCenterNotes = currentCenterNotes.filter((row) => !readIds.has(row.id))
    currentCenterUnreadCount = Number.isFinite(Number(centerRes.value?.unreadCount))
      ? Number(centerRes.value.unreadCount)
      : currentCenterNotes.length
  }
  if (uniquePairedIds.length > 0 && approvalRes.status === 'fulfilled') {
    const pairedSet = new Set(uniquePairedIds)
    currentApprovalNotes = currentApprovalNotes.filter((row) => !pairedSet.has(row.id))
  }
  compute()
  await refresh()
  if (centerRes.status === 'rejected') throw centerRes.reason
  if (uniquePairedIds.length > 0 && approvalRes.status === 'rejected') throw approvalRes.reason
  return state
}

/** 审批通知：单条标记已读；若新通知中心存在同审批单同阶段条目，同步标记已读。 */
export async function markApprovalRead(ids) {
  const normalized = [...new Set((ids || []).filter(Boolean))]
  if (normalized.length === 0) return state
  const readIds = new Set(normalized)
  const pairedCenterIds = []
  for (const appRow of currentApprovalNotes) {
    if (!readIds.has(appRow.id)) continue
    const reqId = String(appRow.requestId || '')
    const phase = String(appRow.type || '')
    if (!reqId) continue
    for (const centerRow of currentCenterNotes) {
      if (centerRow.refType !== 'approval' || String(centerRow.refId || '') !== reqId) continue
      const cPhase = approvalNoticePhase(centerRow.templateKey)
      if (!cPhase || cPhase === phase) pairedCenterIds.push(centerRow.id)
    }
  }
  const uniquePairedCenterIds = [...new Set(pairedCenterIds.filter(Boolean))]

  const approvalPromise = api('/v2/approvals/notifications/read', { method: 'POST', body: JSON.stringify({ ids: normalized }) })
  const centerPromise = uniquePairedCenterIds.length > 0
    ? api('/v2/notifications/read', { method: 'POST', body: JSON.stringify({ ids: uniquePairedCenterIds }) })
    : Promise.resolve(null)

  const [approvalRes, centerRes] = await Promise.allSettled([approvalPromise, centerPromise])
  if (approvalRes.status === 'fulfilled') {
    currentApprovalNotes = currentApprovalNotes.filter((row) => !readIds.has(row.id))
  }
  if (uniquePairedCenterIds.length > 0 && centerRes.status === 'fulfilled') {
    const pairedSet = new Set(uniquePairedCenterIds)
    currentCenterNotes = currentCenterNotes.filter((row) => !pairedSet.has(row.id))
    currentCenterUnreadCount = Number.isFinite(Number(centerRes.value?.unreadCount))
      ? Number(centerRes.value.unreadCount)
      : currentCenterNotes.length
  }
  compute()
  await refresh()
  if (approvalRes.status === 'rejected') throw approvalRes.reason
  if (uniquePairedCenterIds.length > 0 && centerRes.status === 'rejected') throw centerRes.reason
  return { ...state, approvalUnreadCount: approvalRes.value?.unreadCount }
}

/**
 * 当前通知快照全部已读：服务端按点击时刻截止，避免并发新通知被吞掉。
 * 任一持久化失败时不执行 legacy 本地 seen 清零，并以安全刷新恢复真实状态。
 */
export async function markAllAlertsRead() {
  const through = new Date().toISOString()
  const operations = []
  if (currentCenterUnreadCount > 0 || currentCenterNotes.length > 0) {
    operations.push({
      type: 'center',
      promise: api('/v2/notifications/read', { method: 'POST', body: JSON.stringify({ all: true, through }) }),
    })
  }
  if (currentApprovalNotes.length > 0) {
    operations.push({
      type: 'approval',
      promise: api('/v2/approvals/notifications/read', { method: 'POST', body: JSON.stringify({ all: true, through }) }),
    })
  }

  const results = await Promise.allSettled(operations.map((operation) => operation.promise))
  let failure = null
  results.forEach((result, index) => {
    const operation = operations[index]
    if (result.status === 'rejected') {
      failure ||= result.reason
      return
    }
    if (operation.type === 'center') {
      currentCenterNotes = currentCenterNotes.filter((row) => String(row.createdAt) > through)
      currentCenterUnreadCount = Number.isFinite(Number(result.value.unreadCount))
        ? Number(result.value.unreadCount)
        : currentCenterNotes.length
    } else {
      currentApprovalNotes = currentApprovalNotes.filter((row) => String(row.createdAt) > through)
    }
  })

  if (!failure) markSeen()
  else compute()
  await refresh()
  if (failure) throw failure
  return state
}
