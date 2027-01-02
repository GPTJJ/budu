import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import Sidebar from './Sidebar'
import Header from './Header'
import HomeWorkspace from './HomeWorkspace'
import MobileBottomNav from './MobileBottomNav'
import PwaInstallPrompt from './PwaInstallPrompt'
import ComplianceFooter from './ComplianceFooter'
import PageLoading from './LoadingSkeleton'
import PullToRefresh from './PullToRefresh'
import { allStores } from '../utils/selectors'
import { loadUserData } from '../utils/userData'
import { t } from '../utils/text'
import { PublicModeProvider } from '../visibility'
import ErrorBoundary from './ErrorBoundary'
import { lazyRetry } from '../utils/lazyRetry'
import useSwipeBack from '../hooks/useSwipeBack'
import { canUseAiAssistant, firstAccessibleModule, hasModuleAccess, hasPageAccess, hasSweetCardCapability, SWEET_CARD_CAPABILITIES } from '../../shared/accountPermissions'
import { api } from '../utils/api'
import { consumeNotificationDeepLink } from '../utils/notificationNavigation'
import AiAssistantFab from './ai/AiAssistantFab'
import { useOverlayPresence } from './overlay/OverlayPrimitives'

// 功能页面按需加载（登录后进入对应板块才下载，首屏不再包含它们）
const BusinessAnalysisPage = lazy(() => import('./BusinessAnalysisPage'))
const PersonnelPage = lazy(() => import('./PersonnelPage'))
const EmployeeProfilePage = lazy(() => import('./EmployeeProfilePage'))
const PayrollPage = lazy(() => import('./PayrollPage'))
const StoreEntryPage = lazy(() => import('./StoreEntryPage'))
const SchedulePage = lazy(() => import('./SchedulePage'))
const StoreMailingPage = lazy(() => import('./StoreMailingPage'))
const OrderRecordsPage = lazy(() => import('./OrderRecordsPage'))
const SettingsPage = lazy(() => import('./SettingsPage'))
const AccountAdminPage = lazy(() => import('./AccountAdminPage'))
const ProductCenterPage = lazy(() => import('./ProductCenterPage'))
const PosPage = lazyRetry(() => import('./PosPage'))
const InventoryRequestPage = lazy(() => import('./InventoryRequestPage'))
const PurchaseReceiptPage = lazy(() => import('./PurchaseReceiptPage'))
const DailyInventoryPage = lazy(() => import('./daily-inventory/DailyInventoryPage'))
const PartnerManagementPage = lazy(() => import('./PartnerManagementPage'))
const PartnerReplenishmentReviewPage = lazy(() => import('./PartnerReplenishmentReviewPage'))
const PartnerAfterSalesPage = lazy(() => import('./PartnerAfterSalesPage'))
const ReportCenterPage = lazy(() => import('./ReportCenterPage'))
const InvoicePage = lazy(() => import('./InvoicePage'))
const ApprovalCenterPage = lazy(() => import('./ApprovalCenterPage'))
const AssetCenterPage = lazy(() => import('./AssetCenterPage'))
const SweetCardPage = lazy(() => import('./SweetCardPage'))
const AiAssistantDrawer = lazy(() => import('./ai/AiAssistantDrawer'))
const YoubaiLiveOverlay = lazy(() => import('./ai/YoubaiLiveOverlay'))

const pageTitles = {
  analysis: '经营分析',
  staff: '雇员',
  'employee-profile': '员工档案',
  'staff-payroll': '工资条',
  'store-entry': '门店业绩录入',
  'store-schedule': '门店排班',
  'store-mailing': '门店邮寄',
  'store-orders': '订单记录',
  'store-pos': 'POS 点单',
  'product-center': '商品中心',
  'inventory-daily-count': '每日盘点',
  'inventory-transfer': '门店调拨',
  'inventory-purchase': '采购入库',
  'partner-management': '合作商档案',
  'partner-replenishment-review': '补货订单',
  'partner-after-sales': '售后处理',
  'product-material-management': '商品中心',
  finance: '报表中心',
  'finance-invoice': '发票开具',
  approval: '审批中心',
  'asset-center': 'budu档案馆',
  'sweet-card': 'budu 甜意卡',
  settings: '系统设置',
  'account-admin': '账号管理',
}

export default function Dashboard({ user, onLogout, onUserChange }) {
  const needsBinding =
    user &&
    ['manager', 'staff'].includes(user.role) &&
    (user.bindingComplete === false || (user.bindingComplete === undefined && (!user.storeKeys || user.storeKeys.length === 0))) &&
    user.bindingLegacyExempt !== true
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [hideBottomNav, setHideBottomNav] = useState(false)
  const { rendered: sidebarScrimRendered, dataState: sidebarScrimState } = useOverlayPresence(sidebarOpen, 200)
  const [aiOpen, setAiOpen] = useState(false)
  const [aiLiveOpen, setAiLiveOpen] = useState(false)
  const [aiLiveMounted, setAiLiveMounted] = useState(false)
  const [aiLiveOrigin, setAiLiveOrigin] = useState(null)
  const [aiLiveLaunchToken, setAiLiveLaunchToken] = useState(0)
  const [aiMounted, setAiMounted] = useState(false)
  const [aiOrigin, setAiOrigin] = useState(null)
  const [aiStatus, setAiStatus] = useState({
    allowed: false,
    enabled: false,
    remainingToday: null,
    dailyLimit: null,
    canViewPayroll: false,
    canViewMpConsole: false,
    canViewAssetCenter: false,
    canViewSalesReport: false,
    canViewAllStores: false,
    quickPrompts: null,
  })

  const openAiAssistant = useCallback((origin) => {
    setAiLiveOpen(false)
    setAiLiveMounted(false)
    setAiOrigin(origin || null)
    setAiMounted(true)
    setAiOpen(true)
  }, [])

  const openAiLive = useCallback((origin) => {
    setAiOpen(false)
    setAiLiveOrigin(origin || null)
    setAiLiveLaunchToken((n) => n + 1)
    setAiLiveMounted(true)
    setAiLiveOpen(true)
  }, [])

  const closeAiLive = useCallback(() => {
    setAiLiveOpen(false)
  }, [])

  const handleAiLiveExited = useCallback(() => {
    setAiLiveMounted(false)
  }, [])

  const closeAiAssistant = useCallback(() => {
    setAiOpen(false)
  }, [])

  const handleAiExited = useCallback(() => {
    setAiMounted(false)
  }, [])
  const [month, setMonth] = useState(() => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  })
  const [store, setStore] = useState(() => {
    if (user?.role === 'developer' || user?.role === 'public' || user?.role === 'finance' || user?.role === 'admin') return 'all'
    const list = allStores().filter((s) => (user.storeKeys || []).includes(s.key))
    return list[0] ? list[0].key : 'all'
  })
  const [day, setDay] = useState(() => {
    const d = new Date()
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` // 默认当天
  })
  const [weekStart, setWeekStart] = useState(null)
  const [view, setView] = useState(() => {
    const deepLinkTarget = consumeNotificationDeepLink((target) => hasModuleAccess(user, target))
    if (deepLinkTarget) return deepLinkTarget
    if (typeof window !== 'undefined' && window.location.hash === '#pos' && hasModuleAccess(user, 'store-pos')) return 'store-pos'
    return firstAccessibleModule(user)
  })
  const [pageKey, setPageKey] = useState(0)
  // 从人员管理跳转员工档案时的初始搜索目标（员工姓名/员工编号）
  const [profileTarget, setProfileTarget] = useState('')
  // Gate 7：有稳定 Employee.id 时直接以 id 打开档案（重名员工不再按姓名命中错误档案）
  const [profileTargetId, setProfileTargetId] = useState('')
  const [pendingPosOrder, setPendingPosOrder] = useState(null)
  // 从每日盘点一键带入门店调拨新建页的预填载荷（数量严格留空）
  const [pendingTransferPrefill, setPendingTransferPrefill] = useState(null)
  // 移动端右滑返回的轻量页面栈：记录进入顺序，返回时回到真正的“上一页”
  const viewStackRef = useRef([])
  // 页面本地 draft 未保存时，统一拦截侧栏、底栏、返回与刷新。
  const pageNavigationGuardRef = useRef(null)
  const registerPageNavigationGuard = useCallback((guard) => {
    pageNavigationGuardRef.current = guard
  }, [])

  const runNavigationGuard = (action) => {
    if (pageNavigationGuardRef.current) return pageNavigationGuardRef.current(action)
    return action()
  }

  const openEmployeeProfile = (name, id) => {
    setProfileTarget(name || '')
    setProfileTargetId(id || '')
    handleNavigate('employee-profile')
  }

  // 桌面端空闲时预加载 POS；移动端/省流网络不抢占首页图表和数据带宽。
  useEffect(() => {
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection
    const isMobile = window.matchMedia?.('(max-width: 1023px)').matches
    const isConstrained = connection?.saveData || ['slow-2g', '2g', '3g'].includes(connection?.effectiveType)
    if (isMobile || isConstrained) return undefined

    const preload = () => {
      import('./PosPage').catch(() => {})
      import('./OrderRecordsPage').catch(() => {})
    }
    if ('requestIdleCallback' in window) {
      const idleId = window.requestIdleCallback(preload, { timeout: 6000 })
      return () => window.cancelIdleCallback(idleId)
    }
    const timer = window.setTimeout(preload, 3000)
    return () => window.clearTimeout(timer)
  }, [])

  const isStaffView = view === 'staff'
  const isEmployeeProfileView = view === 'employee-profile'
  const isAnalysisView = view === 'analysis'
  const isPayrollView = view === 'staff-payroll'
  const isStoreEntryView = view === 'store-entry'
  const isScheduleView = view === 'store-schedule'
  const isMailingView = view === 'store-mailing'
  const isOrdersView = view === 'store-orders'
  const isPosView = view === 'store-pos'
  const isSettingsView = view === 'settings'
  const isAccountAdminView = view === 'account-admin'
  const isProductCenterView = view === 'product-center' || view === 'product-material-management'
  const isInventoryTransferView = view === 'inventory-transfer'
  const isInventoryPurchaseView = view === 'inventory-purchase'
  const isDailyInventoryView = view === 'inventory-daily-count'
  const isPartnerManagementView = view === 'partner-management'
  const isPartnerReplenishmentReviewView = view === 'partner-replenishment-review'
  const isPartnerAfterSalesView = view === 'partner-after-sales'
  const isFinanceView = view === 'finance'
  const isInvoiceView = view === 'finance-invoice'
  const isApprovalView = view === 'approval'
  const isAssetCenterView = view === 'asset-center'
  const isSweetCardView = view === 'sweet-card'

  const performReturnToOverview = () => {
    viewStackRef.current = []
    setView(hasModuleAccess(user, 'overview') ? 'overview' : firstAccessibleModule(user))
    if (typeof window !== 'undefined' && window.location.hash === '#pos') {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
    }
    window.scrollTo?.({ top: 0, behavior: 'smooth' })
  }

  const returnToOverview = () => runNavigationGuard(performReturnToOverview)

  // 右滑返回：优先回到进入当前页之前的“上一页”（与动画快照一致），栈空则回首页
  const handleSwipeBack = () => {
    runNavigationGuard(() => {
      const prev = viewStackRef.current.pop()
      if (prev && hasPageAccess(user, prev)) {
        setView(prev)
        window.scrollTo?.({ top: 0, behavior: 'smooth' })
      } else {
        performReturnToOverview()
      }
    })
  }

  const swipeBack = useSwipeBack({
    enabled: Boolean(view) && view !== 'overview' && !isPosView,
    onBack: () => {
      if (sidebarOpen) setSidebarOpen(false)
      else handleSwipeBack()
    },
  })

  useEffect(() => {
    if (view && hasPageAccess(user, view)) return
    const fallback = firstAccessibleModule(user)
    if (fallback !== view) setView(fallback)
  }, [user?.permissions, user?.role, view])

  // 仅对可能具备 AI 权限的管理层账号探测一次 /v2/ai/status；staff/cashier/public/finance 彻底静默
  useEffect(() => {
    if (!canUseAiAssistant(user, { allowBoundManager: true })) {
      setAiStatus({
        allowed: false,
        enabled: false,
        remainingToday: null,
        dailyLimit: null,
        canViewPayroll: false,
        canViewMpConsole: false,
        canViewAssetCenter: false,
        canViewSalesReport: false,
        canViewAllStores: false,
        quickPrompts: null,
      })
      setAiOpen(false)
      setAiLiveOpen(false)
      setAiLiveMounted(false)
      return undefined
    }
    let cancelled = false
    api('/v2/ai/status')
      .then((res) => {
        if (cancelled || !res?.ok) return
        setAiStatus({
          allowed: Boolean(res.allowed),
          enabled: Boolean(res.enabled),
          remainingToday: typeof res.remainingToday === 'number' ? res.remainingToday : null,
          dailyLimit: typeof res.dailyLimit === 'number' ? res.dailyLimit : null,
          canViewPayroll: Boolean(res.canViewPayroll),
          canViewMpConsole: Boolean(res.canViewMpConsole),
          canViewAssetCenter: Boolean(res.canViewAssetCenter),
          canViewSalesReport: Boolean(res.canViewSalesReport),
          canViewAllStores: Boolean(res.canViewAllStores),
          quickPrompts: Array.isArray(res.quickPrompts) ? res.quickPrompts : null,
        })
      })
      .catch(() => {
        if (!cancelled) {
          setAiStatus({
            allowed: false,
            enabled: false,
            remainingToday: null,
            dailyLimit: null,
            canViewPayroll: false,
            canViewMpConsole: false,
            canViewAssetCenter: false,
            canViewSalesReport: false,
            canViewAllStores: false,
            quickPrompts: null,
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [user?.id, user?.role, user?.status, user?.bindingComplete]) // eslint-disable-line react-hooks/exhaustive-deps

  if (needsBinding) {
    return (
      <div className="grid min-h-[70vh] place-items-center px-4">
        <div className="card w-full max-w-md p-8 text-center">
          <p className="text-4xl">🏬</p>
          <h2 className="mt-4 text-lg font-bold text-slate-800">{t('账号尚未绑定门店')}</h2>
          <p className="mt-2 text-sm leading-6 text-slate-400">
            {t('请联系开发者为你绑定门店后再使用；绑定后即可查看和操作本店数据')}
          </p>
          <button
            onClick={onLogout}
            className="mt-6 rounded-xl bg-budu-500 px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:opacity-90"
          >
            {t('退出登录')}
          </button>
        </div>
      </div>
    )
  }

  // 门店收银：仅 POS 点单，全屏进入（无侧边栏/首页/其他功能），退出 POS 即退出登录
  if (user?.role === 'cashier') {
    return (
      <PublicModeProvider isPublic={false} isStore={false}>
        <ErrorBoundary>
          <Suspense fallback={<PageLoading />}>
            <PosPage user={user} onExit={onLogout} />
          </Suspense>
        </ErrorBoundary>
      </PublicModeProvider>
    )
  }

  const handleNavigate = (nextView) => {
    if (!hasPageAccess(user, nextView)) return
    runNavigationGuard(() => {
      if (nextView !== view) {
        // 记录来源页并捕获其快照（右滑返回时作为“上一页”真实参与过渡）
        viewStackRef.current.push(view)
        swipeBack.capture()
      }
      setView(nextView)
      if (nextView === 'store-pos') window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#pos`)
      else if (window.location.hash === '#pos') window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
      window.scrollTo({ top: 0, behavior: 'smooth' })
    })
  }

  const openTransferFromDailyCount = (payload) => {
    if (!hasModuleAccess(user, 'inventory-transfer')) return
    if (!payload?.toStoreKey || !Array.isArray(payload.items) || payload.items.length === 0) return
    runNavigationGuard(() => {
      setPendingTransferPrefill({ ...payload, token: Date.now() })
      if (view !== 'inventory-transfer') {
        viewStackRef.current.push(view)
        swipeBack.capture()
      }
      setView('inventory-transfer')
      if (window.location.hash === '#pos') window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
      window.scrollTo({ top: 0, behavior: 'smooth' })
    })
  }

  const exitPos = () => {
    setPendingPosOrder(null)
    returnToOverview()
  }

  /** 局部刷新：先拉取最新共享数据，再重挂载当前页面组件（Header/Sidebar 保持不动） */
  const handleRefresh = async () => runNavigationGuard(async () => {
    try {
      await loadUserData()
    } catch {
      /* 网络异常时仍重挂载当前页，页面会读取本地缓存 */
    }
    setPageKey((v) => v + 1)
  })

  if (isPosView && hasModuleAccess(user, 'store-pos')) {
    return (
      <PublicModeProvider isPublic={false} isStore={false}>
        <ErrorBoundary>
          <Suspense fallback={<PageLoading />}>
            <PosPage user={user} onExit={exitPos} initialOrder={pendingPosOrder} />
          </Suspense>
        </ErrorBoundary>
      </PublicModeProvider>
    )
  }

  return (
    <PullToRefresh onRefresh={handleRefresh}>
      <PublicModeProvider isPublic={user?.role === 'public'} isStore={user?.role === 'store'}>
        <div className="flex min-h-screen min-h-[100dvh] bg-canvas">
        {sidebarScrimRendered && (
          <div
            aria-hidden="true"
            data-testid="mobile-sidebar-scrim"
            data-state={sidebarScrimState}
            className="budu-motion-scrim budu-sidebar-scrim fixed inset-0 z-40 lg:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}

        <Sidebar
          open={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          view={view}
          onNavigate={handleNavigate}
          user={user}
          onUserChange={onUserChange}
          onLogout={onLogout}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <Header
            month={month}
            store={store}
            day={day}
            weekStart={weekStart}
            title={view === 'overview' ? null : pageTitles[view]}
            showOverviewTools={view === 'overview' || isAnalysisView}
            user={user}
            onNavigate={handleNavigate}
            onDaySelect={(m, d) => {
              setMonth(m)
              setDay(d)
              setWeekStart(null)
            }}
            onWeekSelect={(start, anchorMonth) => {
              setMonth(anchorMonth || start.slice(0, 7))
              setDay(null)
              setWeekStart(start)
            }}
            onMonthChange={(m) => {
              setMonth(m)
              setDay(null)
              setWeekStart(null)
            }}
            onStoreChange={setStore}
            onMenuClick={() => setSidebarOpen(true)}
            onBack={isSettingsView ? returnToOverview : undefined}
            onRefresh={handleRefresh}
          />

          <main className="mx-auto w-full max-w-[1600px] flex-1 space-y-4 px-3 py-4 pb-[calc(6rem+env(safe-area-inset-bottom))] sm:space-y-6 sm:px-5 sm:py-6 sm:pb-[calc(6rem+env(safe-area-inset-bottom))] lg:px-8 lg:pb-6">
            <ErrorBoundary key={`${view}-${pageKey}`}>
              <Suspense
                fallback={<PageLoading />}
              >
              {!view ? (
                <div className="card mx-auto max-w-lg p-8 text-center">
                  <p className="text-4xl">🔒</p>
                  <h2 className="mt-4 text-lg font-bold text-slate-800">{t('暂未授权功能')}</h2>
                  <p className="mt-2 text-sm text-slate-400">{t('请联系开发者为当前账号开通所需版块')}</p>
                </div>
              ) : isAnalysisView && hasModuleAccess(user, 'analysis') ? (
                <BusinessAnalysisPage
                  month={month}
                  store={store}
                  day={day}
                  weekStart={weekStart}
                  user={user}
                  onBack={returnToOverview}
                />
              ) : isStaffView && hasModuleAccess(user, 'staff') ? (
                <PersonnelPage
                  onBack={returnToOverview}
                  canDelete={user?.role === 'developer' || user?.role === 'finance' || user?.role === 'admin'}
                  canManage={user?.role === 'developer' || user?.role === 'finance' || user?.role === 'admin'}
                  user={user}
                  onOpenProfile={openEmployeeProfile}
                />
              ) : isEmployeeProfileView && hasModuleAccess(user, 'employee-profile') ? (
                <EmployeeProfilePage
                  user={user}
                  onBack={returnToOverview}
                  initialQuery={profileTarget}
                  initialId={profileTargetId}
                />
              ) : isPayrollView && hasModuleAccess(user, 'staff-payroll') ? (
                <PayrollPage user={user} onBack={returnToOverview} onOpenProfile={openEmployeeProfile} />
              ) : isStoreEntryView && hasModuleAccess(user, 'store-entry') ? (
                <StoreEntryPage user={user} onBack={returnToOverview} onNavigate={handleNavigate} registerNavigationGuard={registerPageNavigationGuard} />
              ) : isScheduleView && hasModuleAccess(user, 'store-schedule') ? (
                <SchedulePage
                  user={user}
                  onBack={returnToOverview}
                  canEdit={user?.role !== 'public' && user?.role !== 'staff'}
                  registerNavigationGuard={registerPageNavigationGuard}
                />
              ) : isMailingView && hasModuleAccess(user, 'store-mailing') ? (
                <StoreMailingPage currentUser={user} onBack={returnToOverview} />
              ) : isOrdersView && hasModuleAccess(user, 'store-pos') ? (
                <OrderRecordsPage
                  user={user}
                  onBack={returnToOverview}
                  onPay={(order) => {
                    setPendingPosOrder(order)
                    handleNavigate('store-pos')
                  }}
                />
              ) : isProductCenterView && hasPageAccess(user, 'product-center') ? (
                <ProductCenterPage user={user} initialMaterials={view === 'product-material-management'} onBack={returnToOverview} />
              ) : isSettingsView && hasModuleAccess(user, 'settings') ? (
                <SettingsPage user={user} onBack={returnToOverview} />
              ) : isAccountAdminView && user?.role === 'developer' ? (
                <AccountAdminPage currentUser={user} onBack={returnToOverview} />
              ) : isDailyInventoryView && hasModuleAccess(user, 'inventory-daily-count') ? (
                <DailyInventoryPage
                  user={user}
                  onBack={returnToOverview}
                  registerNavigationGuard={registerPageNavigationGuard}
                  canCreateTransfer={hasModuleAccess(user, 'inventory-transfer')}
                  onCreateTransfer={openTransferFromDailyCount}
                />
              ) : isInventoryTransferView && hasModuleAccess(user, 'inventory-transfer') ? (
                <InventoryRequestPage
                  type="transfer"
                  currentUser={user}
                  onBack={returnToOverview}
                  initialTransferPrefill={pendingTransferPrefill}
                  onConsumeTransferPrefill={() => setPendingTransferPrefill(null)}
                />
              ) : isInventoryPurchaseView && hasModuleAccess(user, 'inventory-purchase') ? (
                <PurchaseReceiptPage
                  currentUser={user}
                  onBack={returnToOverview}
                />
              ) : isPartnerManagementView && hasModuleAccess(user, 'partner-management') ? (
                <PartnerManagementPage currentUser={user} onBack={returnToOverview} />
              ) : isPartnerReplenishmentReviewView && hasModuleAccess(user, 'partner-replenishment-review') ? (
                <PartnerReplenishmentReviewPage currentUser={user} onBack={returnToOverview} />
              ) : isPartnerAfterSalesView && hasModuleAccess(user, 'partner-management') ? (
                <PartnerAfterSalesPage onBack={returnToOverview} />
              ) : isFinanceView && hasModuleAccess(user, 'finance') ? (
                <ReportCenterPage currentUser={user} onBack={returnToOverview} onNavigate={handleNavigate} />
              ) : isInvoiceView && hasModuleAccess(user, 'finance-invoice') ? (
                <InvoicePage currentUser={user} onBack={returnToOverview} />
              ) : isApprovalView && hasModuleAccess(user, 'approval') ? (
                <ApprovalCenterPage user={user} onBack={returnToOverview} onBottomNavHiddenChange={setHideBottomNav} />
              ) : isAssetCenterView && hasModuleAccess(user, 'asset-center') ? (
                <AssetCenterPage user={user} onBack={returnToOverview} />
              ) : isSweetCardView && hasModuleAccess(user, 'sweet-card') && hasSweetCardCapability(user, SWEET_CARD_CAPABILITIES.VIEW) ? (
                <SweetCardPage user={user} onBack={returnToOverview} />
              ) : (
                <>
                  <HomeWorkspace
                    month={month}
                    store={store}
                    day={day}
                    weekStart={weekStart}
                    user={user}
                    onNavigate={handleNavigate}
                    onSelectStore={setStore}
                  />
                </>
              )}
              </Suspense>
            </ErrorBoundary>

            <ComplianceFooter className="pb-2 pt-1" />
          </main>
        </div>
        {!(isApprovalView && hideBottomNav) && (
          <MobileBottomNav
            view={view}
            user={user}
            aiOpen={aiOpen}
            liveOpen={aiLiveOpen}
            liveOrbDetached={aiLiveOpen || aiLiveMounted}
            onNavigate={handleNavigate}
            onMore={() => setSidebarOpen(true)}
            onOpenAi={openAiAssistant}
            onLongPressAi={openAiLive}
          />
        )}
        <PwaInstallPrompt authenticated />
        {!isPosView && (
          <AiAssistantFab onClick={openAiAssistant} hidden={aiOpen} />
        )}
        {(aiLiveMounted || aiLiveOpen) && (
          <Suspense fallback={null}>
            <YoubaiLiveOverlay
              open={aiLiveOpen}
              origin={aiLiveOrigin}
              launchToken={aiLiveLaunchToken}
              allowed={Boolean(aiStatus.allowed)}
              serviceEnabled={Boolean(aiStatus.enabled)}
              onRemainingChange={(remainingToday) => setAiStatus((prev) => ({ ...prev, remainingToday }))}
              onClose={closeAiLive}
              onExited={handleAiLiveExited}
            />
          </Suspense>
        )}
        {(aiMounted || aiOpen) && (
          <Suspense fallback={null}>
            <AiAssistantDrawer
              open={aiOpen}
              origin={aiOrigin}
              allowed={Boolean(aiStatus.allowed)}
              serviceEnabled={Boolean(aiStatus.enabled)}
              remainingToday={aiStatus.remainingToday}
              dailyLimit={aiStatus.dailyLimit}
              canViewPayroll={Boolean(aiStatus.canViewPayroll)}
              canViewMpConsole={Boolean(aiStatus.canViewMpConsole)}
              canViewAssetCenter={Boolean(aiStatus.canViewAssetCenter)}
              canViewSalesReport={Boolean(aiStatus.canViewSalesReport)}
              canViewAllStores={Boolean(aiStatus.canViewAllStores)}
              quickPrompts={aiStatus.quickPrompts}
              onRemainingChange={(remainingToday) => setAiStatus((prev) => ({ ...prev, remainingToday }))}
              onNavigateApproval={() => {
                closeAiAssistant()
                handleNavigate('approval')
              }}
              onClose={closeAiAssistant}
              onExited={handleAiExited}
            />
          </Suspense>
        )}
        </div>
      </PublicModeProvider>
    </PullToRefresh>
  )
}
