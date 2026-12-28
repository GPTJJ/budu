export const ACTIVE_ROLES = Object.freeze(['developer', 'admin', 'finance', 'manager', 'staff', 'cashier'])

export const ROLE_LABELS = Object.freeze({
  developer: '开发者',
  admin: '管理员',
  finance: '财务',
  manager: '店长',
  staff: '员工',
  cashier: '门店收银',
})

export const MODULE_KEYS = Object.freeze({
  OVERVIEW: 'overview',
  ANALYSIS: 'analysis',
  STAFF: 'staff',
  STAFF_PAYROLL: 'staff-payroll',
  STORE_ENTRY: 'store-entry',
  STORE_SCHEDULE: 'store-schedule',
  STORE_MAILING: 'store-mailing',
  STORE_POS: 'store-pos',
  PRODUCT_CENTER: 'product-center',
  INVENTORY_TRANSFER: 'inventory-transfer',
  INVENTORY_PURCHASE: 'inventory-purchase',
  INVENTORY_DAILY_COUNT: 'inventory-daily-count',
  PARTNER_MANAGEMENT: 'partner-management',
  PARTNER_REPLENISHMENT_REVIEW: 'partner-replenishment-review',
  PRODUCT_MATERIAL_MANAGEMENT: 'product-material-management',
  FINANCE: 'finance',
  FINANCE_INVOICE: 'finance-invoice',
  APPROVAL: 'approval',
  ASSET_CENTER: 'asset-center',
  SETTINGS: 'settings',
  EMPLOYEE_PROFILE: 'employee-profile',
  SWEET_CARD: 'sweet-card',
})

export const MODULE_GROUPS = Object.freeze([
  { key: 'workspace', label: '工作台', modules: [
    { key: MODULE_KEYS.OVERVIEW, label: '首页' },
    { key: MODULE_KEYS.ANALYSIS, label: '经营分析' },
  ] },
  { key: 'personnel', label: '人员管理', modules: [
    { key: MODULE_KEYS.STAFF, label: '雇员' },
    { key: MODULE_KEYS.STAFF_PAYROLL, label: '工资条' },
    { key: MODULE_KEYS.EMPLOYEE_PROFILE, label: '员工档案' },
  ] },
  { key: 'store', label: '门店经营', modules: [
    { key: MODULE_KEYS.STORE_ENTRY, label: '门店业绩录入' },
    { key: MODULE_KEYS.STORE_SCHEDULE, label: '门店排班' },
    { key: MODULE_KEYS.STORE_MAILING, label: '门店邮寄' },
    { key: MODULE_KEYS.STORE_POS, label: 'POS 点单（含订单记录）' },
    { key: MODULE_KEYS.PRODUCT_CENTER, label: '商品中心' },
    { key: MODULE_KEYS.PRODUCT_MATERIAL_MANAGEMENT, label: '商品中心 · 物料管理' },
  ] },
  { key: 'inventory', label: '库存管理', modules: [
    { key: MODULE_KEYS.INVENTORY_DAILY_COUNT, label: '每日盘点' },
    { key: MODULE_KEYS.INVENTORY_TRANSFER, label: '门店调拨' },
    { key: MODULE_KEYS.INVENTORY_PURCHASE, label: '采购入库' },
  ] },
  { key: 'partner', label: '合作商管理', modules: [
    { key: MODULE_KEYS.PARTNER_MANAGEMENT, label: '合作商档案' },
  ] },
  { key: 'finance', label: '财务管理', modules: [
    { key: MODULE_KEYS.FINANCE, label: '报表中心' },
    { key: MODULE_KEYS.FINANCE_INVOICE, label: '发票开具' },
  ] },
  { key: 'collaboration', label: '协同管理', modules: [
    { key: MODULE_KEYS.APPROVAL, label: '审批中心' },
    { key: MODULE_KEYS.ASSET_CENTER, label: 'budu档案馆' },
  ] },
  { key: 'customerValue', label: '客户权益', modules: [
    { key: MODULE_KEYS.SWEET_CARD, label: 'budu 甜意卡' },
  ] },
  { key: 'system', label: '系统管理', modules: [
    { key: MODULE_KEYS.SETTINGS, label: '系统设置' },
  ] },
])

export const ALL_MODULE_KEYS = Object.freeze(MODULE_GROUPS.flatMap((group) => group.modules.map((item) => item.key)))

/**
 * 小程序管理台（/mini-program）的模块级授权。
 * 与 POS 侧 MODULE_KEYS 相互独立：进入管理台只看这里的 mpConsole.modules。
 */
export const MP_CONSOLE_MODULE_KEYS = Object.freeze([
  'overview', 'products', 'orders', 'after-sales', 'shipments', 'marketing', 'data', 'settings',
])

export const MP_CONSOLE_MODULES = Object.freeze([
  { key: 'overview', label: '概览', note: '今日概览与待办入口' },
  { key: 'products', label: '商品', note: '商品列表、分类管理、组合商品、发布' },
  { key: 'orders', label: '订单', note: '订单检索、详情与发货' },
  { key: 'after-sales', label: '售后', note: '退款台账（只读）' },
  { key: 'shipments', label: '发货', note: '待发货/已发货工作台' },
  { key: 'marketing', label: '营销', note: '首页轮播管理与发布' },
  { key: 'data', label: '数据', note: '交易分析与商品表现' },
  { key: 'settings', label: '设置', note: '发布记录与权限分配' },
])

/** 常用角色模板：开发者可按模板一键分配，再按需微调 */
export const MP_CONSOLE_PRESETS = Object.freeze([
  { key: 'all', label: '全部权限', modules: [...MP_CONSOLE_MODULE_KEYS] },
  { key: 'ops', label: '运营', modules: ['overview', 'products', 'orders', 'after-sales', 'marketing', 'data'] },
  { key: 'support', label: '客服', modules: ['overview', 'orders', 'after-sales'] },
  { key: 'readonly', label: '只读观察', modules: ['overview', 'data'] },
  { key: 'none', label: '无权限', modules: [] },
])

function defaultMpConsoleModules(role, modules) {
  if (role === 'developer' || role === 'admin' || role === 'finance') {
    return Object.fromEntries(MP_CONSOLE_MODULE_KEYS.map((key) => [key, true]))
  }
  if (role === 'manager' && modules[MODULE_KEYS.PRODUCT_CENTER] === true) {
    return Object.fromEntries(MP_CONSOLE_MODULE_KEYS.map((key) => [key, true]))
  }
  return Object.fromEntries(MP_CONSOLE_MODULE_KEYS.map((key) => [key, false]))
}

/**
 * mpConsole = { modules, explicit, updatedAt, updatedBy }
 * explicit=true 表示由开发者在管理台显式分配过，优先级高于角色默认。
 * 开发者账号强制保留 settings（权限分配入口），避免把所有人锁在门外。
 */
export function normalizeMpConsole(value, role, modules) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  const explicit = Boolean(source && source.modules && typeof source.modules === 'object')
  const defaults = defaultMpConsoleModules(role, modules)
  const assigned = {}
  for (const key of MP_CONSOLE_MODULE_KEYS) {
    assigned[key] = explicit
      ? source.modules[key] === true
      : defaults[key] === true
  }
  if (role === 'developer') assigned.settings = true
  return {
    modules: assigned,
    explicit,
    updatedAt: source && typeof source.updatedAt === 'string' ? source.updatedAt : '',
    updatedBy: source && typeof source.updatedBy === 'string' ? source.updatedBy : '',
  }
}

export function mpConsoleModulesOf(user) {
  if (!user || user.status === 'disabled') {
    return Object.fromEntries(MP_CONSOLE_MODULE_KEYS.map((key) => [key, false]))
  }
  return normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true).mpConsole.modules
}

export function hasMpConsoleAccess(user, moduleKey) {
  if (!MP_CONSOLE_MODULE_KEYS.includes(moduleKey)) return false
  return mpConsoleModulesOf(user)[moduleKey] === true
}

export function canEnterMpConsole(user) {
  return MP_CONSOLE_MODULE_KEYS.some((key) => hasMpConsoleAccess(user, key))
}

/** 仅在职开发者可以分配管理台权限（与 /admin/users 的账号治理同口径） */
export function canManageMpConsoleAccess(user) {
  return Boolean(user && user.status !== 'disabled' && user.role === 'developer')
}

const MANAGER_DEFAULTS = Object.freeze([
  MODULE_KEYS.OVERVIEW, MODULE_KEYS.ANALYSIS, MODULE_KEYS.STAFF, MODULE_KEYS.STAFF_PAYROLL,
  MODULE_KEYS.STORE_ENTRY, MODULE_KEYS.STORE_SCHEDULE, MODULE_KEYS.STORE_MAILING, MODULE_KEYS.STORE_POS,
  MODULE_KEYS.PRODUCT_CENTER, MODULE_KEYS.INVENTORY_DAILY_COUNT, MODULE_KEYS.INVENTORY_TRANSFER, MODULE_KEYS.INVENTORY_PURCHASE,
  MODULE_KEYS.PRODUCT_MATERIAL_MANAGEMENT,
  MODULE_KEYS.FINANCE_INVOICE, MODULE_KEYS.APPROVAL, MODULE_KEYS.SETTINGS,
  MODULE_KEYS.EMPLOYEE_PROFILE,
])

const STAFF_DEFAULTS = Object.freeze(MANAGER_DEFAULTS.filter((key) => key !== MODULE_KEYS.PRODUCT_CENTER && key !== MODULE_KEYS.PRODUCT_MATERIAL_MANAGEMENT && key !== MODULE_KEYS.EMPLOYEE_PROFILE))

export const ACCOUNT_PERMISSION_KEYS = Object.freeze({
  INVENTORY_TRANSFER_ALL: 'inventoryTransferAll',
  PURCHASE_MANAGE: 'purchaseManage',
  EXTERNAL_ORDER_CREATE: 'externalOrderCreate',
  EXTERNAL_SETTLEMENT_CONFIRM: 'externalSettlementConfirm',
  MANUAL_EXTERNAL_REFUND_RECORD: 'manualExternalRefundRecord',
  MANUAL_EXTERNAL_REFUND_CONFIRM: 'manualExternalRefundConfirm',
  REPORT_SALES_VIEW: 'reportSalesView',
  REPORT_ALL_STORES: 'reportAllStores',
  REPORT_COST_VIEW: 'reportCostView',
  REPORT_LABOR_VIEW: 'reportLaborView',
  REPORT_COST_MANAGE: 'reportCostManage',
  DEVELOPER_SENSITIVE_RECORD_DELETE: 'developerSensitiveRecordDelete',
  DAILY_ENTRY: 'dailyEntry',
  SWEET_CARD: 'sweetCard',
  SWEET_CARD_PRODUCTION_TEST: 'sweetCardProductionTest',
  AI_ASSISTANT: 'aiAssistant',
  SWEET_CARD_POS_REDEEM: 'sweetCardPosRedeem',
})

export const SWEET_CARD_CAPABILITIES = Object.freeze({
  VIEW: 'view', ISSUE: 'issue', MANAGE: 'manage', ACTIVATE: 'activate',
  FREEZE: 'freeze', VOID: 'void', AUDIT: 'audit',
})

function normalizeSweetCardCapabilities(value, role) {
  const privileged = role === 'developer' || role === 'admin'
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return Object.fromEntries(Object.values(SWEET_CARD_CAPABILITIES).map((key) => [
    key,
    privileged || source[key] === true,
  ]))
}

export const DAILY_ENTRY_CAPABILITIES = Object.freeze({
  VIEW: 'view',
  EDIT: 'edit',
  CONFIRM: 'confirm',
  REVISE: 'revise',
})

// admin is the existing top-level administrator role; finance is not included.
export function canCorrectDailyPerformance(user) {
  return Boolean(user && user.status !== 'disabled' && ['developer', 'admin'].includes(user.role)
    && hasDailyEntryCapability(user, DAILY_ENTRY_CAPABILITIES.REVISE))
}

export const DAILY_ENTRY_CAPABILITY_OPTIONS = Object.freeze([
  { key: DAILY_ENTRY_CAPABILITIES.VIEW, label: '查看每日录入' },
  { key: DAILY_ENTRY_CAPABILITIES.EDIT, label: '编辑未确认录入' },
  { key: DAILY_ENTRY_CAPABILITIES.CONFIRM, label: '确认当日录入' },
  { key: DAILY_ENTRY_CAPABILITIES.REVISE, label: '修正已确认历史' },
])

function defaultDailyEntryCapabilities(role, modules) {
  const moduleEnabled = modules[MODULE_KEYS.STORE_ENTRY] === true
  const elevated = ['developer', 'admin', 'finance', 'manager'].includes(role)
  return {
    [DAILY_ENTRY_CAPABILITIES.VIEW]: moduleEnabled,
    [DAILY_ENTRY_CAPABILITIES.EDIT]: moduleEnabled,
    [DAILY_ENTRY_CAPABILITIES.CONFIRM]: moduleEnabled,
    [DAILY_ENTRY_CAPABILITIES.REVISE]: moduleEnabled && elevated,
  }
}

function normalizeDailyEntryCapabilities(value, role, modules) {
  if (role === 'developer') {
    return Object.fromEntries(Object.values(DAILY_ENTRY_CAPABILITIES).map((key) => [key, true]))
  }
  if (role === 'cashier' || role === 'public') {
    return Object.fromEntries(Object.values(DAILY_ENTRY_CAPABILITIES).map((key) => [key, false]))
  }
  const defaults = defaultDailyEntryCapabilities(role, modules)
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  return Object.fromEntries(Object.values(DAILY_ENTRY_CAPABILITIES).map((key) => [
    key,
    source && Object.prototype.hasOwnProperty.call(source, key) ? source[key] === true : defaults[key],
  ]))
}

export function defaultModuleKeys(role, legacyAssetCenter = false) {
  if (role === 'developer' || role === 'admin' || role === 'finance') return [...ALL_MODULE_KEYS]
  if (role === 'cashier') return [MODULE_KEYS.STORE_POS]
  const base = role === 'manager' ? [...MANAGER_DEFAULTS] : role === 'staff' ? [...STAFF_DEFAULTS] : []
  if (legacyAssetCenter && !base.includes(MODULE_KEYS.ASSET_CENTER)) base.push(MODULE_KEYS.ASSET_CENTER)
  return base
}

function normalizeModules(value, role, legacyAssetCenter) {
  if (role === 'developer') return Object.fromEntries(ALL_MODULE_KEYS.map((key) => [key, true]))
  if (role === 'cashier') return Object.fromEntries(ALL_MODULE_KEYS.map((key) => [key, key === MODULE_KEYS.STORE_POS]))
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : null
  const defaults = new Set(defaultModuleKeys(role, legacyAssetCenter))
  return Object.fromEntries(ALL_MODULE_KEYS.map((key) => {
    if (key === MODULE_KEYS.PARTNER_MANAGEMENT) return [key, role === 'developer' || role === 'admin']
    const compatDefault =
      key === MODULE_KEYS.PRODUCT_MATERIAL_MANAGEMENT ||
      key === MODULE_KEYS.INVENTORY_DAILY_COUNT
    return [key,
      source
        ? (compatDefault && !Object.prototype.hasOwnProperty.call(source, key)
            ? defaults.has(key)
            : source[key] === true)
        : defaults.has(key),
    ]
  }))
}

export function normalizeAccountPermissions(value, role = 'staff', legacyAssetCenter = false) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const modules = normalizeModules(source.modules, role, legacyAssetCenter)
  return {
    modules,
    mpConsole: normalizeMpConsole(source.mpConsole, role, modules),
    purchaseManage: role === 'developer' || source.purchaseManage === true,
    [ACCOUNT_PERMISSION_KEYS.INVENTORY_TRANSFER_ALL]:
      source[ACCOUNT_PERMISSION_KEYS.INVENTORY_TRANSFER_ALL] === true,
    [ACCOUNT_PERMISSION_KEYS.EXTERNAL_ORDER_CREATE]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.EXTERNAL_ORDER_CREATE] === true),
    [ACCOUNT_PERMISSION_KEYS.EXTERNAL_SETTLEMENT_CONFIRM]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.EXTERNAL_SETTLEMENT_CONFIRM] === true),
    [ACCOUNT_PERMISSION_KEYS.MANUAL_EXTERNAL_REFUND_RECORD]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.MANUAL_EXTERNAL_REFUND_RECORD] === true),
    [ACCOUNT_PERMISSION_KEYS.MANUAL_EXTERNAL_REFUND_CONFIRM]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.MANUAL_EXTERNAL_REFUND_CONFIRM] === true),
    [ACCOUNT_PERMISSION_KEYS.REPORT_SALES_VIEW]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.REPORT_SALES_VIEW] === true),
    [ACCOUNT_PERMISSION_KEYS.REPORT_ALL_STORES]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.REPORT_ALL_STORES] === true),
    [ACCOUNT_PERMISSION_KEYS.REPORT_COST_VIEW]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.REPORT_COST_VIEW] === true),
    [ACCOUNT_PERMISSION_KEYS.REPORT_LABOR_VIEW]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.REPORT_LABOR_VIEW] === true),
    [ACCOUNT_PERMISSION_KEYS.REPORT_COST_MANAGE]:
      role === 'developer' || (role !== 'cashier' && source[ACCOUNT_PERMISSION_KEYS.REPORT_COST_MANAGE] === true),
    [ACCOUNT_PERMISSION_KEYS.DEVELOPER_SENSITIVE_RECORD_DELETE]: role === 'developer',
    [ACCOUNT_PERMISSION_KEYS.AI_ASSISTANT]:
      role === 'developer' || role === 'admin' || source[ACCOUNT_PERMISSION_KEYS.AI_ASSISTANT] === true,
    [ACCOUNT_PERMISSION_KEYS.DAILY_ENTRY]: normalizeDailyEntryCapabilities(
      source[ACCOUNT_PERMISSION_KEYS.DAILY_ENTRY],
      role,
      modules,
    ),
    [ACCOUNT_PERMISSION_KEYS.SWEET_CARD]: normalizeSweetCardCapabilities(
      source[ACCOUNT_PERMISSION_KEYS.SWEET_CARD],
      role,
    ),
    [ACCOUNT_PERMISSION_KEYS.SWEET_CARD_PRODUCTION_TEST]:
      source[ACCOUNT_PERMISSION_KEYS.SWEET_CARD_PRODUCTION_TEST] === true,
    [ACCOUNT_PERMISSION_KEYS.SWEET_CARD_POS_REDEEM]:
      source[ACCOUNT_PERMISSION_KEYS.SWEET_CARD_POS_REDEEM] === true,
  }
}

/** 独立高风险权限：不可下放，只有在职 developer 拥有。 */
export function hasDeveloperSensitiveRecordDelete(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role === 'developer' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.DEVELOPER_SENSITIVE_RECORD_DELETE],
  )
}

export function hasModuleAccess(user, moduleKey) {
  if (!user || user.status === 'disabled' || user.role === 'public') return false
  // Candidate shell access only. The server re-evaluates the dynamic Guanshe
  // on-duty schedule authority for every queue/read/review request.
  if (moduleKey === MODULE_KEYS.PARTNER_REPLENISHMENT_REVIEW) {
    return ['developer', 'admin', 'manager', 'staff'].includes(user.role)
  }
  if (!ALL_MODULE_KEYS.includes(moduleKey)) return false
  if (moduleKey === MODULE_KEYS.PARTNER_MANAGEMENT) return user.role === 'developer' || user.role === 'admin'
  if (user.role === 'developer') return true
  if (user.role === 'cashier') return moduleKey === MODULE_KEYS.STORE_POS
  return normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true).modules[moduleKey] === true
}

/** Partner master data/provisioning is restricted to Developer and Admin. */
export function canManagePartnerDomain(user) {
  return Boolean(user && user.status !== 'disabled' && (user.role === 'developer' || user.role === 'admin'))
}

export function hasDailyEntryCapability(user, capability) {
  if (!user || user.status === 'disabled' || !Object.values(DAILY_ENTRY_CAPABILITIES).includes(capability)) return false
  return normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)
    [ACCOUNT_PERMISSION_KEYS.DAILY_ENTRY][capability] === true
}

export function hasSweetCardCapability(user, capability) {
  if (!user || user.status === 'disabled' || !Object.values(SWEET_CARD_CAPABILITIES).includes(capability)) return false
  return normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)
    [ACCOUNT_PERMISSION_KEYS.SWEET_CARD][capability] === true
}

/** Production grey-release authority: explicit User.id-bound allowlist, never role-derived. */
export function hasSweetCardProductionTestAccess(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)
        [ACCOUNT_PERMISSION_KEYS.SWEET_CARD_PRODUCTION_TEST] === true,
  )
}

/** Commercial POS authority: explicit User.id-bound capability, never role-derived. */
export function hasSweetCardPosRedeem(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)
        [ACCOUNT_PERMISSION_KEYS.SWEET_CARD_POS_REDEEM] === true,
  )
}

export function hasAnyModuleAccess(user, moduleKeys) {
  return Array.isArray(moduleKeys) && moduleKeys.some((key) => hasModuleAccess(user, key))
}

export function firstAccessibleModule(user) {
  return ALL_MODULE_KEYS.find((key) => hasPageAccess(user, key)) || ''
}

export function hasInventoryTransferAll(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      (isSuperUser(user) ||
        normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.INVENTORY_TRANSFER_ALL]),
  )
}

export function hasExternalOrderCreate(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.EXTERNAL_ORDER_CREATE],
  )
}

export function hasExternalSettlementConfirm(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.EXTERNAL_SETTLEMENT_CONFIRM],
  )
}

export function hasManualExternalRefundRecord(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.MANUAL_EXTERNAL_REFUND_RECORD],
  )
}

export function hasManualExternalRefundConfirm(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.MANUAL_EXTERNAL_REFUND_CONFIRM],
  )
}

export function hasReportSalesView(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.REPORT_SALES_VIEW],
  )
}

export function hasReportAllStores(user) {
  return Boolean(
    user &&
      user.status !== 'disabled' &&
      user.role !== 'public' &&
      normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.REPORT_ALL_STORES],
  )
}

export function hasReportCostView(user) {
  return Boolean(
    user && user.status !== 'disabled' && user.role !== 'public'
      && normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.REPORT_COST_VIEW],
  )
}

export function hasReportLaborView(user) {
  return Boolean(
    user && user.status !== 'disabled' && user.role !== 'public'
      && normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.REPORT_LABOR_VIEW],
  )
}

export function hasReportCostManage(user) {
  return Boolean(
    user && user.status !== 'disabled' && user.role !== 'public'
      && normalizeAccountPermissions(user.permissions, user.role, user.assetCenter === true)[ACCOUNT_PERMISSION_KEYS.REPORT_COST_MANAGE],
  )
}

/** 业务最高权限角色；账号治理仍仅限 developer。 */
export function isSuperUser(user) {
  return Boolean(user && user.status !== 'disabled' && (user.role === 'developer' || user.role === 'finance' || user.role === 'admin'))
}

export function canManageAccounts(user) {
  return Boolean(user && user.status !== 'disabled' && user.role === 'developer')
}

/** 页面访问判定：账号治理是开发者保留能力，不属于可授权业务版块。 */
export function hasPageAccess(user, pageKey) {
  // Shell/navigation access only: keep the API module capabilities separate.
  if (pageKey === MODULE_KEYS.PRODUCT_CENTER) return hasModuleAccess(user, MODULE_KEYS.PRODUCT_CENTER) || hasModuleAccess(user, MODULE_KEYS.PRODUCT_MATERIAL_MANAGEMENT)
  if (pageKey === 'account-admin') return canManageAccounts(user)
  if (pageKey === 'partner-after-sales') return hasModuleAccess(user, MODULE_KEYS.PARTNER_MANAGEMENT)
  if (pageKey === MODULE_KEYS.STORE_ENTRY) {
    return hasModuleAccess(user, pageKey) && hasDailyEntryCapability(user, DAILY_ENTRY_CAPABILITIES.VIEW)
  }
  return hasModuleAccess(user, pageKey)
}

export function canAccessTransferStore(user, storeKey) {
  if (!user || user.role === 'public' || !hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER)) return false
  if (hasInventoryTransferAll(user)) return true
  return Array.isArray(user.storeKeys) && user.storeKeys.includes(storeKey)
}

export function canManageTransferStore(user, storeKey) {
  if (!user || user.role === 'public' || !hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER)) return false
  if (hasInventoryTransferAll(user)) return true
  return user.role === 'manager' && canAccessTransferStore(user, storeKey)
}

export function isProcurementDeveloper(user) {
  return Boolean(user?.role === 'developer' && user.status === 'active')
}
export function canUseProcurement(user) {
  return Boolean(user && user.status === 'active' && ['developer','admin','finance','manager','staff'].includes(user.role) && hasModuleAccess(user, MODULE_KEYS.INVENTORY_PURCHASE))
}
export function canManageProcurement(user) {
  return canUseProcurement(user) && (isProcurementDeveloper(user) || user.permissions?.purchaseManage === true)
}
export function canAccessProcurementStore(user, storeKey) {
  return canUseProcurement(user) && (isProcurementDeveloper(user) || (Array.isArray(user.storeKeys) && user.storeKeys.includes(storeKey)))
}

/** 柚白（AI 助手）访问判定（fail-closed）：默认仅在职 developer / admin；其他角色仅当账号授权显式开启 aiAssistant === true（或按配置放开给已绑定门店的 manager）时放行。 */
export function canUseAiAssistant(user, { allowBoundManager = false } = {}) {
  if (!user || user.status !== 'active') return false
  if (user.role === 'developer' || user.role === 'admin') return true
  if (user.permissions?.[ACCOUNT_PERMISSION_KEYS.AI_ASSISTANT] === true) return true
  if (allowBoundManager && user.role === 'manager') {
    const hasStores = Array.isArray(user.storeKeys) && user.storeKeys.some((key) => String(key || '').trim())
    return hasStores && user.bindingComplete !== false
  }
  return false
}

/** 管理层 AI 助手薪酬/人效工具权限：严格 fail-closed，仅在职 developer 或同时具备工资条与人工成本查看权限的 admin。 */
export function canUseAiPayrollTool(user) {
  if (!user || user.status !== 'active') return false
  if (user.role === 'developer') return true
  if (user.role === 'admin') {
    return hasModuleAccess(user, MODULE_KEYS.STAFF_PAYROLL) && hasReportLaborView(user)
  }
  return false
}
