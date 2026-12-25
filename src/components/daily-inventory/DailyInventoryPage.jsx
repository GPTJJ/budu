import { useCallback, useRef, useState } from 'react'
import { ArrowLeft, Banknote, ClipboardList, LayoutGrid, Settings } from 'lucide-react'
import { t } from '../../utils/text'
import DailyInventoryCountTab from './DailyInventoryCountTab'
import DailyInventoryCashTab from './DailyInventoryCashTab'
import DailyInventoryOverviewTab from './DailyInventoryOverviewTab'
import DailyInventoryConfigTab from './DailyInventoryConfigTab'

export default function DailyInventoryPage({
  user,
  onBack,
  registerNavigationGuard,
  canCreateTransfer = false,
  onCreateTransfer,
}) {
  const canViewOverview = Boolean(user && ['developer', 'admin', 'finance', 'manager'].includes(user.role))
  const canManageConfig = Boolean(user && ['developer', 'admin'].includes(user.role))
  const [tab, setTab] = useState('count') // 'count' | 'cash' | 'overview' | 'config'
  const [sharedStoreKey, setSharedStoreKey] = useState('')
  const [jumpDate, setJumpDate] = useState('')
  const innerGuardRef = useRef(null)

  const handleRegisterGuard = useCallback(
    (guard) => {
      innerGuardRef.current = guard
      registerNavigationGuard?.(guard)
    },
    [registerNavigationGuard],
  )

  const runWithGuard = (action) => {
    if (innerGuardRef.current) return innerGuardRef.current(action)
    return action()
  }

  const tabs = [
    { key: 'count', label: '库存盘点', icon: ClipboardList },
    { key: 'cash', label: '现金盘点', icon: Banknote },
    ...(canViewOverview ? [{ key: 'overview', label: '盘点总览', icon: LayoutGrid }] : []),
    ...(canManageConfig ? [{ key: 'config', label: '模板配置', icon: Settings, iconOnly: true }] : []),
  ]

  const handleJumpToStore = (storeKey, date) => {
    if (storeKey) setSharedStoreKey(storeKey)
    if (date) setJumpDate(date)
    setTab('count')
  }

  const handleJumpToCash = (storeKey, date) => {
    if (storeKey) setSharedStoreKey(storeKey)
    if (date) setJumpDate(date)
    setTab('cash')
  }

  return (
    <div className="space-y-3 sm:space-y-4">
      {/* 顶部标题 + 返回 */}
      <div className="mx-auto flex w-full max-w-3xl items-center gap-3">
        <button
          type="button"
          onClick={() => runWithGuard(() => onBack?.())}
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-2xl bg-white px-3 text-sm font-medium text-slate-500 shadow-card transition hover:text-budu-600 active:scale-95"
        >
          <ArrowLeft className="h-4 w-4" />
          <span className="hidden sm:inline">{t('返回首页')}</span>
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-lg font-bold text-slate-800 sm:text-xl">{t('每日盘点')}</h2>
          <p className="truncate text-xs text-slate-400">
            {t('库存盘点 · 早晚班现金面额点钞 · 自动汇总差额与审计留痕')}
          </p>
        </div>
      </div>

      {/* 顶部轻量 Tab 切换（3 主 Tab 平分 + 右侧紧凑齿轮图标按钮，375px 单行零溢出） */}
      {tabs.length > 1 && (
        <div
          data-testid="daily-inv-tab-bar"
          className="mx-auto flex w-full max-w-3xl gap-1 rounded-2xl bg-white p-1 shadow-sm ring-1 ring-slate-100 sm:gap-1.5 sm:p-1.5"
        >
          {tabs.map((item) => {
            const Icon = item.icon
            const active = tab === item.key
            const isIconOnly = Boolean(item.iconOnly)
            return (
              <button
                key={item.key}
                type="button"
                aria-label={isIconOnly ? item.label : undefined}
                title={isIconOnly ? item.label : undefined}
                data-testid={`daily-inv-tab-${item.key}`}
                onClick={() => {
                  if (item.key === tab) return
                  runWithGuard(() => setTab(item.key))
                }}
                className={`flex min-h-11 items-center justify-center whitespace-nowrap rounded-xl font-bold transition ${
                  isIconOnly
                    ? 'w-11 shrink-0'
                    : 'min-w-0 flex-1 gap-1.5 px-1.5 text-xs sm:px-2.5 sm:text-sm'
                } ${
                  active
                    ? 'bg-budu-500 text-white shadow-sm'
                    : 'text-slate-500 hover:bg-slate-50 hover:text-slate-800'
                }`}
              >
                <Icon className="h-[18px] w-[18px] shrink-0 sm:h-5 sm:w-5" />
                {!isIconOnly && <span>{item.label}</span>}
              </button>
            )
          })}
        </div>
      )}

      {tab === 'count' && (
        <DailyInventoryCountTab
          user={user}
          storeKey={sharedStoreKey}
          onStoreChange={setSharedStoreKey}
          initialStoreKey={sharedStoreKey}
          initialDate={jumpDate}
          registerNavigationGuard={handleRegisterGuard}
          canCreateTransfer={canCreateTransfer}
          onCreateTransfer={onCreateTransfer}
        />
      )}
      {tab === 'cash' && (
        <DailyInventoryCashTab
          storeKey={sharedStoreKey}
          onStoreChange={setSharedStoreKey}
          initialStoreKey={sharedStoreKey}
          initialDate={jumpDate}
          registerNavigationGuard={handleRegisterGuard}
        />
      )}
      {tab === 'overview' && canViewOverview && (
        <DailyInventoryOverviewTab
          user={user}
          onJumpToStore={handleJumpToStore}
          onJumpToCash={handleJumpToCash}
          canCreateTransfer={canCreateTransfer}
          onCreateTransfer={onCreateTransfer}
        />
      )}
      {tab === 'config' && canManageConfig && (
        <DailyInventoryConfigTab
          storeKey={sharedStoreKey}
          onStoreChange={setSharedStoreKey}
        />
      )}
    </div>
  )
}
