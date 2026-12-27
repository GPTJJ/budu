import { useState } from 'react'
import {
  LayoutDashboard,
  ChartNoAxesCombined,
  Store,
  Users,
  Package,
  Warehouse,
  Wallet,
  Settings,
  FolderArchive,
  ChevronDown,
  ClipboardCheck,
  Gift,
  Handshake,
} from 'lucide-react'
import { t } from '../utils/text'
import AccountMenu from './AccountMenu'
import BrandSlot from './BrandSlot'
import BuduWordmark, { BuduBrandText } from './brand/BuduWordmark'
import { APP_VERSION } from '../version'
import { MODULE_KEYS, SWEET_CARD_CAPABILITIES, hasModuleAccess, hasPageAccess, hasSweetCardCapability, isSuperUser } from '../../shared/accountPermissions'

// 与服务端 requireCatalogManager 保持一致的入口可见性（不可见 ≠ 越权，接口侧仍会 403）
const canManageOnlineCatalog = (user) =>
  Boolean(isSuperUser(user) || (user?.role === 'manager' && user?.status !== 'disabled' && hasModuleAccess(user, MODULE_KEYS.PRODUCT_CENTER)))

const menus = [
  { key: 'overview', label: '首页概览', icon: LayoutDashboard },
  { key: 'analysis', label: '经营分析', icon: ChartNoAxesCombined },
  { key: 'staff', label: '人员管理', icon: Users },
  { key: 'store', label: '门店经营', icon: Store },
  { key: 'inventory', label: '库存调拨', icon: Warehouse },
  { key: 'partner-management', label: '合作商管理', icon: Handshake },
  { key: 'finance', label: '报表中心', icon: Wallet },
  { key: 'finance-invoice', label: '发票开具', icon: Wallet },
  { key: 'approval', label: '审批中心', icon: ClipboardCheck },
  { key: 'asset-center', label: 'budu档案馆', icon: FolderArchive },
  { key: 'sweet-card', label: 'budu 甜意卡', icon: Gift },
  { key: 'settings', label: '系统设置', icon: Settings },
]

const subMenus = {
  staff: [
    { key: 'staff', label: '雇员' },
    { key: 'staff-payroll', label: '工资条' },
    { key: 'employee-profile', label: '员工档案' },
  ],
  store: [
    { key: 'store-entry', label: '门店业绩录入' },
    { key: 'store-schedule', label: '门店排班' },
    { key: 'store-mailing', label: '门店邮寄' },
    { key: 'store-pos', label: 'POS 点单' },
    { key: 'product-center', label: '商品中心' },
    { key: 'online-catalog', label: '小程序管理台', href: '/mini-program' },
  ],
  inventory: [
    { key: 'inventory-daily-count', label: '每日盘点' },
    { key: 'inventory-transfer', label: '门店调拨' },
    { key: 'inventory-purchase', label: '采购入库' },
  ],
  'partner-management': [
    { key: 'partner-management', label: '合作商档案' },
    { key: 'partner-replenishment-review', label: '补货订单' },
    { key: 'partner-after-sales', label: '售后处理', moduleKey: 'partner-management' },
  ],
}

export default function Sidebar({ open, onClose, view, onNavigate, user, onUserChange, onLogout }) {
  const [expandedKeys, setExpandedKeys] = useState({})
  const groupModules = {
    staff: [MODULE_KEYS.STAFF, MODULE_KEYS.STAFF_PAYROLL, MODULE_KEYS.EMPLOYEE_PROFILE],
    store: [MODULE_KEYS.STORE_ENTRY, MODULE_KEYS.STORE_SCHEDULE, MODULE_KEYS.STORE_MAILING, MODULE_KEYS.STORE_POS, MODULE_KEYS.PRODUCT_CENTER, MODULE_KEYS.PRODUCT_MATERIAL_MANAGEMENT],
    inventory: [MODULE_KEYS.INVENTORY_DAILY_COUNT, MODULE_KEYS.INVENTORY_TRANSFER, MODULE_KEYS.INVENTORY_PURCHASE],
    'partner-management': [MODULE_KEYS.PARTNER_MANAGEMENT, MODULE_KEYS.PARTNER_REPLENISHMENT_REVIEW],
  }
  const visibleMenus = menus.filter((item) => {
    if (item.key === MODULE_KEYS.SWEET_CARD) return hasModuleAccess(user, item.key) && hasSweetCardCapability(user, SWEET_CARD_CAPABILITIES.VIEW)
    const keys = groupModules[item.key]
    // 「门店经营」组额外考虑小程序商品管理入口（finance/admin 可无门店模块但可管理线上目录）
    if (item.key === 'store' && !keys.some((key) => hasModuleAccess(user, key)) && canManageOnlineCatalog(user)) return true
    return keys ? keys.some((key) => hasModuleAccess(user, key)) : hasModuleAccess(user, item.key)
  })

  const toggleExpand = (key) =>
    setExpandedKeys((s) => ({ ...s, [key]: !s[key] }))

  const isSubmenuOpen = (key) => expandedKeys[key] || (view && (view === key || view.startsWith(`${key}-`)))

  const handleNavigate = (key) => {
    onNavigate(key)
    onClose()
  }

  return (
    <aside
      data-pull-to-refresh-ignore="true"
      data-open={open ? 'true' : 'false'}
      data-testid="mobile-sidebar-drawer"
      className={`budu-sidebar-drawer fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col border-r border-slate-200/70 bg-surface/95 backdrop-blur-xl lg:sticky lg:top-0 lg:z-30 lg:h-screen lg:translate-x-0 lg:bg-surface ${
        open ? 'translate-x-0' : '-translate-x-full'
      }`}
      style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      {/* Logo */}
      <div className="flex items-center px-6 pb-5 pt-6 lg:pb-6 lg:pt-7">
        <BrandSlot />
      </div>

      {/* 菜单（移动端内容超出时可滚动，底部渐变提示可继续滑动） */}
      <nav className="relative flex-1 space-y-1.5 overflow-y-auto overscroll-y-contain px-4">
        <p className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-widest text-ink-tertiary">
          {t('运营管理')}
        </p>
        {visibleMenus.map((item) => {
          const Icon = item.icon
          // 商品中心已并入「门店经营」：staff 无商品权限，子菜单中隐藏（与页面权限一致）
          const subs = (subMenus[item.key] || []).filter((sub) => (sub.href ? canManageOnlineCatalog(user) : hasPageAccess(user, sub.moduleKey || sub.key)))
          const openSub = isSubmenuOpen(item.key)
          const active = item.key === 'overview' ? view === 'overview' : openSub

          if (subs.length > 0) {
            return (
              <div key={item.key}>
                <button
                  onClick={() => toggleExpand(item.key)}
                  className={`group flex min-h-11 w-full items-center gap-3 rounded-2xl px-3.5 py-2.5 text-sm font-medium transition ${
                    active
                      ? 'bg-budu-50 text-budu-700'
                      : 'text-ink-secondary hover:bg-slate-100 hover:text-ink'
                  }`}
                >
                  <Icon className={`h-[18px] w-[18px] ${active ? 'text-budu-600' : 'text-ink-tertiary group-hover:text-budu-600'}`} />
                  <BuduBrandText text={t(item.label)} height={11} wordmarkClassName={active ? 'text-budu-700' : 'text-ink'} />
                  <ChevronDown
                    className={`ml-auto h-4 w-4 transition-transform duration-200 ${
                      active ? 'text-budu-600' : 'text-ink-tertiary'
                    } ${openSub ? 'rotate-180' : ''}`}
                  />
                </button>

                {openSub && (
                  <div className="ml-[18px] mt-1 space-y-1 border-l-2 border-slate-200/80 pl-3">
                    {subs.map((sub) => {
                      const subActive = view === sub.key
                      // 独立路由入口（/online-catalog）：整页跳转而非内部 view 切换
                      if (sub.href) {
                        return (
                          <a
                            key={sub.key}
                            href={sub.href}
                            onClick={() => onClose()}
                            className="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] font-medium text-ink-secondary transition hover:bg-slate-100 hover:text-ink"
                          >
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-300" aria-hidden="true" />
                            {t(sub.label)}
                          </a>
                        )
                      }
                      return (
                        <button
                          key={sub.key}
                          onClick={() => handleNavigate(sub.key)}
                          className={`flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 py-2 text-[13px] font-medium transition ${
                            subActive
                              ? 'bg-budu-50 text-budu-700'
                              : 'text-ink-secondary hover:bg-slate-100 hover:text-ink'
                          }`}
                        >
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${subActive ? 'bg-budu-500' : 'bg-slate-300'}`} aria-hidden="true" />
                          {t(sub.label)}
                          {subActive && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-budu-500" />}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          }

          return (
            <button
              key={item.key}
              onClick={() => handleNavigate(item.key)}
              className={`group flex min-h-11 w-full items-center gap-3 rounded-2xl px-3.5 py-2.5 text-sm font-medium transition ${
                active
                  ? 'bg-budu-50 text-budu-700'
                  : 'text-ink-secondary hover:bg-slate-100 hover:text-ink'
              }`}
            >
              <Icon className={`h-[18px] w-[18px] ${active ? 'text-budu-600' : 'text-ink-tertiary group-hover:text-budu-600'}`} />
              <BuduBrandText text={t(item.label)} height={11} wordmarkClassName={active ? 'text-budu-700' : 'text-ink'} />
              {active && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-budu-500" />}
            </button>
          )
        })}
      </nav>

      {/* 底部用户卡片 */}
      <div className="px-4 pb-5 pt-4">
        <div className="rounded-xl bg-slate-50/80 p-2 ring-1 ring-slate-200/70">
          <AccountMenu
            user={user}
            onUserChange={onUserChange}
            onLogout={onLogout}
            onManageAccounts={() => onNavigate('account-admin')}
            variant="sidebar"
          />
        </div>
        <p className="mt-3 flex items-baseline justify-center gap-1 text-[11px] font-medium tracking-wide text-ink-tertiary">
          <BuduWordmark height={9} className="inline-block text-ink-secondary" />
          <span>Operating System {APP_VERSION}</span>
        </p>
      </div>
    </aside>
  )
}
