// 柚白按角色快捷追问 Chips 规则引擎（纯确定性规则，严禁 LLM 生成、严禁落库）
// 每条候选快捷提示与追问均绑定权限谓词，经当前 req.user 二次过滤后下发。
import {
  MODULE_KEYS,
  canUseAiPayrollTool,
  hasModuleAccess,
  hasMpConsoleAccess,
  hasReportAllStores,
  hasReportCostView,
  hasReportLaborView,
  hasReportSalesView,
} from '../shared/accountPermissions.js'
import { isOverviewRole } from './daily-inventory.js'
import { canUseAiAssetCenterTool } from './asset-center.js'

const MAX_INITIAL_QUICK_PROMPTS = 6
const MAX_FOLLOW_UPS = 3

function hasProfitPermission(user) {
  return hasReportSalesView(user) && hasReportCostView(user) && hasReportLaborView(user)
}

function hasAnyApprovalOrAlertAccess(user) {
  return Boolean(
    user
    && user.status === 'active'
    && (hasModuleAccess(user, MODULE_KEYS.APPROVAL) || isOverviewRole(user)),
  )
}

/**
 * 欢迎区初始快捷提问（通过 GET /api/v2/ai/status 权威下发）。
 * 严格区分全店与单店权限，单店账号绝不出现“各门店对比”文案。
 */
export function buildInitialQuickPrompts(user) {
  if (!user || user.status !== 'active') return []
  const candidates = []

  if (hasReportSalesView(user)) {
    if (hasReportAllStores(user)) {
      candidates.push(
        { id: 'sales_stores_yesterday', label: '昨日各店营收对比', prompt: '昨日各门店营收对比', category: 'sales' },
        { id: 'sales_7d_trend_top', label: '近 7 天趋势与热销 TOP 10', prompt: '近 7 天各门店营收趋势和热销单品 TOP 10', category: 'sales' },
      )
    } else {
      candidates.push(
        { id: 'sales_own_yesterday', label: '本店昨日营收与满减', prompt: '本店昨日营收与满100减6情况', category: 'sales' },
        { id: 'sales_own_7d_top', label: '本店近 7 天热销 TOP 10', prompt: '本店近 7 天热销单品 TOP 10', category: 'sales' },
      )
    }
  }

  if (isOverviewRole(user)) {
    candidates.push({
      id: 'daily_inv_cash',
      label: '今日盘点与现金班次',
      prompt: '今日盘点进度、缺货预警与现金早晚班状态',
      category: 'inventory',
    })
  }

  if (hasModuleAccess(user, MODULE_KEYS.STORE_SCHEDULE)) {
    candidates.push({
      id: 'schedule_today',
      label: '今日排班与值班',
      prompt: '今天排班与值班安排',
      category: 'schedule',
    })
  }

  if (hasAnyApprovalOrAlertAccess(user)) {
    candidates.push({
      id: 'approvals_alerts',
      label: '待审批与库存预警',
      prompt: '当前待审批事项与库存预警',
      category: 'ops',
    })
  }

  if (hasMpConsoleAccess(user, 'data')) {
    candidates.push({
      id: 'mp_7d_overview',
      label: '小程序 7 天成交与用券',
      prompt: '小程序近 7 天成交、用券带动与发货异常',
      category: 'miniprogram',
    })
  } else if (hasMpConsoleAccess(user, 'overview')) {
    candidates.push({
      id: 'mp_today_overview',
      label: '小程序今日成交与待发货',
      prompt: '小程序今日成交与待发货概况',
      category: 'miniprogram',
    })
  }

  if (canUseAiAssetCenterTool(user)) {
    candidates.push({
      id: 'archive_expiring',
      label: '30 天内到期证照',
      prompt: '哪些证照 30 天内到期或已过期',
      category: 'archive',
    })
  }

  if (canUseAiPayrollTool(user)) {
    candidates.push({
      id: 'payroll_month',
      label: '本月薪酬与人效',
      prompt: '本月员工薪酬与人效汇总',
      category: 'payroll',
    })
  }

  return candidates.slice(0, MAX_INITIAL_QUICK_PROMPTS)
}

/**
 * 回答后动态追问 Chips（随实时 SSE side_channel / 非流式 /chat 下发，严禁落库）。
 * 基于本轮真实 toolExecutions 与权限谓词确定性生成 2–3 条高价值下一步追问。
 */
export function buildSuggestedFollowUps({
  user,
  toolExecutions = [],
  sideChannel = null,
} = {}) {
  if (!user || user.status !== 'active') return []
  const executions = Array.isArray(toolExecutions) ? toolExecutions : []
  if (executions.length === 0) return []

  const usedTools = new Set(executions.map((e) => String(e?.tool || '').trim()).filter(Boolean))
  const hasExported = usedTools.has('generate_export_file')
  const hasExportDataset = Boolean(sideChannel?.exportDatasets instanceof Map && sideChannel.exportDatasets.size > 0)
  const canAllStores = hasReportAllStores(user)
  const scopePrefix = canAllStores ? '' : '本店'

  const candidates = []
  const addCandidate = (id, label, prompt, canShow) => {
    if (!canShow) return
    candidates.push({ id, label, prompt })
  }

  for (const exec of executions) {
    const tool = String(exec?.tool || '')
    const args = exec?.args && typeof exec.args === 'object' ? exec.args : {}
    const res = exec?.result && typeof exec.result === 'object' ? exec.result : {}
    if (res.ok === false) continue

    if (tool === 'get_sales_summary') {
      if (!args.includeTrend) {
        addCandidate('fu_sales_trend', '近 7 天营收趋势图', `拉一下${scopePrefix}近 7 天营收趋势图`, hasReportSalesView(user))
      }
      if (!usedTools.has('get_top_selling_products')) {
        addCandidate('fu_sales_top_products', '同期热销单品 TOP 10', `看看${scopePrefix}同期热销单品 TOP 10`, hasReportSalesView(user))
      }
      if (!args.includePosDrilldown) {
        addCandidate('fu_sales_pos_drill', '满100减6与折扣拆解', `拆解${scopePrefix}同期满100减6与折扣情况`, hasReportSalesView(user))
      }
      if (!args.includeProfit) {
        addCandidate('fu_sales_profit', '算一下同期净利', `按成本和人工算一下${scopePrefix}同期净利`, hasProfitPermission(user))
      }
    }

    if (tool === 'get_daily_inventory_status') {
      const stores = Array.isArray(res.stores) ? res.stores : []
      const hasCashIssue = stores.some((s) => {
        if (!s?.cash) return false
        if (s.cash.status !== 'completed') return true
        const diff = s.cash.diffYuan !== null && s.cash.diffYuan !== undefined ? Number(s.cash.diffYuan) : 0
        return Number.isFinite(diff) && diff !== 0
      })
      if (hasCashIssue) {
        const isAdminOrDev = ['developer', 'admin'].includes(user.role)
        addCandidate(
          'fu_cash_check',
          '核对现金盘点异常',
          isAdminOrDev ? '核对异常门店的现金盘点明细，如需修正请先让我确认班次' : '核对异常门店的现金盘点明细',
          isOverviewRole(user),
        )
      }
      if (Number(res.alertsCount || 0) > 0 && !hasExported) {
        addCandidate('fu_inv_export', '导出缺货偏低清单', '把刚才查到的缺货和偏低品项导出成 Excel 清单', isOverviewRole(user))
      }
      if (!usedTools.has('get_store_transfers')) {
        addCandidate(
          'fu_inv_transfers',
          '查看近期门店调拨',
          '查看近期门店调拨记录',
          ['developer', 'admin'].includes(user.role) && hasModuleAccess(user, MODULE_KEYS.INVENTORY_TRANSFER),
        )
      }
    }

    if (tool === 'get_miniprogram_overview_and_orders') {
      const groupBy = String(args.groupBy || '')
      if (groupBy !== 'cancel_reason' && groupBy !== 'wechat_shipping') {
        addCandidate('fu_mp_cancel_wx', '取消原因与发货异常', '拆解小程序取消原因和微信发货异常单', hasMpConsoleAccess(user, 'data'))
      }
      if (!usedTools.has('get_mp_coupons')) {
        addCandidate('fu_mp_coupons', '优惠券核销与带动成交', '看看各优惠券核销与带动成交额', hasMpConsoleAccess(user, 'marketing'))
      }
      if (groupBy !== 'day') {
        addCandidate('fu_mp_daily', '近 7 天小程序趋势', '拉一下小程序近 7 天成交趋势图', hasMpConsoleAccess(user, 'data'))
      }
    }

    if (tool === 'get_top_selling_products') {
      if (!usedTools.has('get_sales_summary')) {
        addCandidate('fu_prod_sales', '查看同期营收汇总', `查看${scopePrefix}同期营收汇总与渠道占比`, hasReportSalesView(user))
      }
      if (args.sort !== 'salesQuantity') {
        addCandidate('fu_prod_qty', '按销量重排 TOP 10', `把${scopePrefix}热销单品按销量重排 TOP 10`, hasReportSalesView(user))
      }
    }

    if (tool === 'get_mp_coupons') {
      if (!args.includeReport) {
        addCandidate('fu_coupon_report', '看近 7 天核销效果', '查看小程序优惠券近 7 天核销与带动成交报表', hasMpConsoleAccess(user, 'marketing'))
      }
      if (!usedTools.has('get_miniprogram_overview_and_orders')) {
        addCandidate('fu_coupon_mp_orders', '看小程序整体成交', '看看小程序近 7 天成交趋势与用券分布', hasMpConsoleAccess(user, 'data'))
      }
    }

    if (tool === 'get_staff_payroll_and_roi') {
      if (args.sort !== 'roi') {
        addCandidate('fu_payroll_roi', '按人效 ROI 排行', '按人效 ROI 重新排列本月员工表现', canUseAiPayrollTool(user))
      }
      if (!usedTools.has('get_sales_summary')) {
        addCandidate('fu_payroll_profit', '结合成本看经营净利', '按成本和人工算一下本月经营净利', hasProfitPermission(user))
      }
    }

    if (tool === 'get_store_transfers') {
      if (!usedTools.has('get_daily_inventory_status')) {
        addCandidate('fu_transfer_inv', '核对今日盘点缺货', '看看今日盘点进度与缺货预警', isOverviewRole(user))
      }
    }

    if (tool === 'get_pending_approvals_and_alerts') {
      if (!usedTools.has('get_daily_inventory_status')) {
        addCandidate('fu_alert_daily_inv', '看盘点缺货与在途', '查看今日盘点进度与糖果缺货在途', isOverviewRole(user))
      }
    }
  }

  if (!hasExported && hasExportDataset) {
    addCandidate('fu_export_excel', '导出刚才的数据为 Excel', '把刚才的数据导出成 Excel', true)
  }

  const dedup = []
  const seenIds = new Set()
  const seenPrompts = new Set()
  for (const item of candidates) {
    if (seenIds.has(item.id) || seenPrompts.has(item.prompt)) continue
    seenIds.add(item.id)
    seenPrompts.add(item.prompt)
    dedup.push(item)
    if (dedup.length >= MAX_FOLLOW_UPS) break
  }
  return dedup
}
