import { useCallback, useRef, useState } from 'react'
import { ArrowLeft, ClipboardList, LayoutGrid, SlidersHorizontal } from 'lucide-react'
import { t } from '../../utils/text'
import DailyInventoryCountTab from './DailyInventoryCountTab'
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
  const [tab, setTab] = useState('count') // 'count' | 'overview' | 'config'
  const [jumpTarget, setJumpTarget] = useState({ storeKey: '', date: '' })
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
    { key: 'count', label: '每日盘点', icon: ClipboardList },
    ...(canViewOverview ? [{ key: 'overview', label: '盘点总览', icon: LayoutGrid }] : []),
    ...(canManageConfig ? [{ key: 'config', label: '模板配置', icon: SlidersHorizontal }] : []),
  ]

  const handleJumpToStore = (storeKey, date) => {
    setJumpTarget({ storeKey, date })
    setTab('count')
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
          <h2 className="truncate text-lg font-bold text-slate-800 sm:text-xl">{t('每日库存盘点')}</h2>
          <p className="truncate text-xs text-slate-400">
            {t('晚班手机极速盘点 · 一键沿用昨日 · 自动归属与缺货标红')}
          </p>
        </div>
      </div>

      {/* 顶部轻量 Tab 切换（超过 1 个视角时展示） */}
      {tabs.length > 1 && (
        <div className="mx-auto flex w-full max-w-3xl gap-1.5 rounded-2xl bg-white p-1.5 shadow-sm ring-1 ring-slate-100">
          {tabs.map((item) => {
            const Icon = item.icon
            const active = tab === item.key
            return (
              <button
                key={item.key}
                type="button"
                data-testid={`daily-inv-tab-${item.key}`}
                onClick={() => {
                  if (item.key === tab) return
                  runWithGuard(() => setTab(item.key))
                }}
                className={`flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl px-2 text-xs font-bold transition sm:text-sm ${
                  active
                    ? 'bg-budu-500 text-white shadow-sm'
                    : 'text-slate-500 hover:bg-slate-50 hover:text-slate-800'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            )
          })}
        </div>
      )}

      {tab === 'count' && (
        <DailyInventoryCountTab
          user={user}
          initialStoreKey={jumpTarget.storeKey}
          initialDate={jumpTarget.date}
          registerNavigationGuard={handleRegisterGuard}
          canCreateTransfer={canCreateTransfer}
          onCreateTransfer={onCreateTransfer}
        />
      )}
      {tab === 'overview' && canViewOverview && (
        <DailyInventoryOverviewTab
          user={user}
          onJumpToStore={handleJumpToStore}
          canCreateTransfer={canCreateTransfer}
          onCreateTransfer={onCreateTransfer}
        />
      )}
      {tab === 'config' && canManageConfig && (
        <DailyInventoryConfigTab />
      )}
    </div>
  )
}
