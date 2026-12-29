import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Banknote,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  Loader2,
  Paperclip,
  Receipt,
  Trash2,
  Truck,
  XCircle,
} from 'lucide-react'
import { api } from '../../utils/api'

const QUICK_DIFF_REASONS = [
  '当日现金收款',
  '现金采购/支出',
  '现金存入/交回总部',
  '找零/长短款',
]

function formatCountdown(expiresAtIso, nowMs) {
  if (!expiresAtIso) return ''
  const target = new Date(expiresAtIso).getTime()
  if (!Number.isFinite(target)) return ''
  const remainSec = Math.max(0, Math.ceil((target - nowMs) / 1000))
  const mm = String(Math.floor(remainSec / 60)).padStart(2, '0')
  const ss = String(remainSec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function formatTimeShort(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

export default function AiActionProposalCard({ proposal, onStatusChange, onNavigateApproval }) {
  const preview = proposal?.preview || {}
  const isCash = proposal?.actionType === 'daily_cash_count'
  const isInventory = proposal?.actionType === 'daily_inventory_count'
  const isWaste = proposal?.actionType === 'store_waste'
  const isTransferDraft = proposal?.actionType === 'transfer_draft'
  const isReimbursementDraft = proposal?.actionType === 'reimbursement_draft'
  const status = String(proposal?.status || 'PENDING').toUpperCase()

  const [nowMs, setNowMs] = useState(() => Date.now())
  const [commitMode, setCommitMode] = useState(
    preview.defaultMode === 'submit' ? 'submit' : (preview.defaultMode === 'revise' ? 'revise' : 'draft'),
  )
  const [earlyConfirmed, setEarlyConfirmed] = useState(false)
  const [needEarlyPrompt, setNeedEarlyPrompt] = useState(Boolean(preview.requiresEarlyConfirm))
  const [diffReason, setDiffReason] = useState(String(preview.diffReason || ''))
  const [needDiffPrompt, setNeedDiffPrompt] = useState(Boolean(preview.requiresDiffReason))
  const [reviseReason, setReviseReason] = useState('')
  const [needRevisePrompt, setNeedRevisePrompt] = useState(Boolean(preview.requiresReviseReason))
  const [expandedItems, setExpandedItems] = useState(false)
  const [busy, setBusy] = useState('') // '' | 'confirm' | 'cancel'
  const [localError, setLocalError] = useState('')

  useEffect(() => {
    setCommitMode(
      preview.defaultMode === 'submit' ? 'submit' : (preview.defaultMode === 'revise' ? 'revise' : 'draft'),
    )
    setNeedEarlyPrompt(Boolean(preview.requiresEarlyConfirm))
    setNeedDiffPrompt(Boolean(preview.requiresDiffReason))
    setNeedRevisePrompt(Boolean(preview.requiresReviseReason))
  }, [proposal?.id, preview.defaultMode, preview.requiresEarlyConfirm, preview.requiresDiffReason, preview.requiresReviseReason])

  const isExpiredByClock = useMemo(() => {
    if (status !== 'PENDING' || !proposal?.expiresAt) return false
    const target = new Date(proposal.expiresAt).getTime()
    return Number.isFinite(target) && target <= nowMs
  }, [status, proposal?.expiresAt, nowMs])

  useEffect(() => {
    if (status !== 'PENDING' || !proposal?.expiresAt) return undefined
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [status, proposal?.expiresAt])

  const effectiveStatus = isExpiredByClock ? 'EXPIRED' : status
  const isPending = effectiveStatus === 'PENDING'
  const showEarlyBox = isInventory && isPending && commitMode === 'submit' && (needEarlyPrompt || preview.requiresEarlyConfirm)
  const showDiffBox = isCash && isPending && (needDiffPrompt || preview.requiresDiffReason)
  const showReviseBox = isPending && (needRevisePrompt || preview.requiresReviseReason)

  const inventoryItems = Array.isArray(preview.items) ? preview.items : []
  const visibleInventoryItems = expandedItems ? inventoryItems : inventoryItems.slice(0, 6)
  const wasteItems = isWaste && Array.isArray(preview.items) ? preview.items : []
  const visibleWasteItems = expandedItems ? wasteItems : wasteItems.slice(0, 6)
  const transferItems = isTransferDraft && Array.isArray(preview.items) ? preview.items : []
  const visibleTransferItems = expandedItems ? transferItems : transferItems.slice(0, 6)
  const cashDenominations = Array.isArray(preview.denominations) ? preview.denominations : []
  const warnings = Array.isArray(preview.warnings) ? preview.warnings : []

  const handleConfirm = async () => {
    if (!isPending || busy) return
    setLocalError('')

    if (showEarlyBox && !earlyConfirmed) {
      setLocalError(`请先勾选「确认提前提交（早于本店 ${preview.earliestTime || '21:45'}）」`)
      return
    }
    if (showDiffBox && diffReason.trim().length < 2) {
      setLocalError('晚班与早班存在差额，请先填写不少于 2 个字的差额原因')
      return
    }
    if (showReviseBox && reviseReason.trim().length < 2) {
      setLocalError('受控修正必须填写不少于 2 个字的修正原因')
      return
    }

    setBusy('confirm')
    try {
      // 严格仅发送白名单确认项，绝不回传品项数量或面额等业务 payload
      const body = {}
      if (isInventory && preview.allowModeSwitch) {
        body.commitMode = commitMode === 'submit' ? 'submit' : 'draft'
      }
      if (showEarlyBox || earlyConfirmed) {
        body.earlyConfirmed = earlyConfirmed === true
      }
      if (showDiffBox || diffReason.trim()) {
        body.diffReason = diffReason.trim()
      }
      if (showReviseBox || reviseReason.trim()) {
        body.reviseReason = reviseReason.trim()
      }

      const res = await api(`/v2/ai/actions/${encodeURIComponent(proposal.id)}/confirm`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      if (res?.proposal) {
        onStatusChange?.(res.proposal)
      }
    } catch (err) {
      const code = err?.data?.code || err?.code || ''
      const updated = err?.data?.proposal
      if (code === 'EARLY_CONFIRM_REQUIRED') {
        setNeedEarlyPrompt(true)
        setLocalError(err?.message || '当前早于本店规定盘点时间，请勾选确认后重试')
      } else if (code === 'DIFF_REASON_REQUIRED') {
        setNeedDiffPrompt(true)
        setLocalError(err?.message || '请填写不少于 2 个字的差额原因后再确认')
      } else if (code === 'REASON_REQUIRED') {
        setNeedRevisePrompt(true)
        setLocalError(err?.message || '请填写不少于 2 个字的修正原因后再确认')
      } else {
        setLocalError(err?.message || '确认录入失败，请稍后重试')
      }
      if (updated) {
        onStatusChange?.(updated)
      }
    } finally {
      setBusy('')
    }
  }

  const handleCancel = async () => {
    if (!isPending || busy) return
    setLocalError('')
    setBusy('cancel')
    try {
      const res = await api(`/v2/ai/actions/${encodeURIComponent(proposal.id)}/cancel`, {
        method: 'POST',
      })
      if (res?.proposal) {
        onStatusChange?.(res.proposal)
      }
    } catch (err) {
      setLocalError(err?.message || '取消失败，请稍后重试')
      if (err?.data?.proposal) {
        onStatusChange?.(err.data.proposal)
      }
    } finally {
      setBusy('')
    }
  }

  const statusBadge = (() => {
    if (effectiveStatus === 'CONFIRMED') {
      return {
        label: isWaste ? '已报损' : (isTransferDraft || isReimbursementDraft) ? '已存草稿' : '已录入',
        cls: 'border-emerald-200 bg-emerald-50 text-emerald-700',
      }
    }
    if (effectiveStatus === 'CANCELLED') {
      return {
        label: '已取消',
        cls: 'border-slate-200 bg-slate-100 text-slate-500',
      }
    }
    if (effectiveStatus === 'EXPIRED') {
      return {
        label: '已过期',
        cls: 'border-slate-200 bg-slate-100 text-slate-500',
      }
    }
    if (effectiveStatus === 'CONFLICTED') {
      return {
        label: '数据已变更',
        cls: 'border-amber-200 bg-amber-50 text-amber-800',
      }
    }
    if (effectiveStatus === 'FAILED') {
      return {
        label: '未生效',
        cls: 'border-rose-200 bg-rose-50 text-rose-700',
      }
    }
    if (effectiveStatus === 'EXECUTING') {
      return {
        label: isWaste ? '报损中…' : (isTransferDraft || isReimbursementDraft) ? '保存中…' : '录入中…',
        cls: isWaste
          ? 'border-rose-200 bg-rose-50 text-rose-700'
          : isTransferDraft
            ? 'border-sky-200 bg-sky-50 text-sky-700'
            : isReimbursementDraft
              ? 'border-indigo-200 bg-indigo-50 text-indigo-700'
              : 'border-budu-200 bg-budu-50 text-budu-700',
      }
    }
    const cd = formatCountdown(proposal?.expiresAt, nowMs)
    return {
      label: cd ? `待确认 ${cd}` : '待确认',
      cls: 'border-amber-200 bg-amber-50 text-amber-800',
    }
  })()

  const confirmResult = proposal?.result || null
  const resultActionLabel = (() => {
    if (!confirmResult) return ''
    if (confirmResult.action === 'reimbursement_draft') {
      return confirmResult.requestNo
        ? `已存草稿（${confirmResult.requestNo} · 未提交审批）`
        : '已存报销草稿（未提交审批）'
    }
    if (confirmResult.action === 'transfer_draft') {
      return '已存调拨草稿（未发企微群）'
    }
    if (confirmResult.action === 'store_waste') {
      return confirmResult.totalQuantity ? `已报损扣减（共 ${confirmResult.totalQuantity} 件）` : '已报损并扣减库存'
    }
    if (confirmResult.mode === 'draft') return '已存草稿'
    if (confirmResult.action === 'same_day_edit') return '已执行当日修改'
    if (confirmResult.action === 'admin_revise') {
      if (confirmResult.targetShift === 'closing') return '已执行管理员修正（晚班）'
      if (confirmResult.targetShift === 'opening') return '已执行管理员修正（早班）'
      return '已执行管理员修正'
    }
    if (confirmResult.shift === 'opening') return '已录入早班开档'
    if (confirmResult.shift === 'closing') return '已录入晚班闭店'
    return '已正式提交'
  })()

  const cardBorderCls = effectiveStatus === 'CONFIRMED'
    ? 'border-emerald-200/90 bg-emerald-50/95'
    : effectiveStatus === 'PENDING'
      ? (isWaste ? 'border-rose-200/90 bg-white' : isTransferDraft ? 'border-sky-200/90 bg-white' : isReimbursementDraft ? 'border-indigo-200/90 bg-white' : 'border-budu-200/90 bg-white')
      : 'border-slate-200/90 bg-slate-50/95'

  return (
    <div
      data-testid="ai-action-proposal-card"
      data-action-id={proposal?.id || ''}
      data-status={effectiveStatus}
      className={`w-full max-w-full min-w-0 overflow-hidden rounded-2xl border p-3 shadow-[0_1px_3px_rgba(15,23,42,0.05)] transition-colors ${cardBorderCls}`}
    >
      {/* 卡片头部 */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <span
            className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg ${
              isWaste
                ? 'bg-rose-50 text-rose-600'
                : isTransferDraft
                  ? 'bg-sky-50 text-sky-600'
                  : isReimbursementDraft
                    ? 'bg-indigo-50 text-indigo-600'
                    : isCash
                      ? 'bg-amber-50 text-amber-700'
                      : 'bg-budu-50 text-budu-600'
            }`}
          >
            {isWaste ? <Trash2 className="h-4 w-4" /> : isTransferDraft ? <Truck className="h-4 w-4" /> : isReimbursementDraft ? <Receipt className="h-4 w-4" /> : isCash ? <Banknote className="h-4 w-4" /> : <ClipboardCheck className="h-4 w-4" />}
          </span>
          <div className="min-w-0">
            <p className="text-[12.5px] font-bold leading-snug text-ink">
              {preview.title || (isWaste ? '门店报损确认' : isTransferDraft ? '调拨草稿确认' : isReimbursementDraft ? '费用报销草稿确认' : isCash ? '现金盘点录入' : '每日盘点录入')}
            </p>
            <p className="mt-0.5 break-words text-[10.5px] leading-snug text-ink-tertiary">
              {isReimbursementDraft
                ? `${preview.expenseType || '费用'}报销 · ${preview.occurredDate || proposal?.businessDate}`
                : isTransferDraft && preview.fromStoreName && preview.toStoreName
                  ? `${preview.fromStoreName} → ${preview.toStoreName} · ${proposal?.businessDate}`
                  : `${proposal?.storeName || proposal?.storeKey} · ${proposal?.businessDate}`}
            </p>
          </div>
        </div>
        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${statusBadge.cls}`}
        >
          {isPending && <Clock className="h-2.5 w-2.5" />}
          {effectiveStatus === 'CONFIRMED' && <CheckCircle2 className="h-2.5 w-2.5" />}
          {(effectiveStatus === 'CANCELLED' || effectiveStatus === 'EXPIRED') && <XCircle className="h-2.5 w-2.5" />}
          {statusBadge.label}
        </span>
      </div>

      {/* 每日盘点：草稿 / 直接提交 切换 */}
      {isInventory && isPending && preview.allowModeSwitch && (
        <div className="mt-2.5 grid grid-cols-2 gap-1.5 rounded-xl bg-slate-100/90 p-1">
          <button
            type="button"
            disabled={Boolean(busy)}
            data-testid="proposal-mode-draft"
            onClick={() => {
              setCommitMode('draft')
              setLocalError('')
            }}
            className={`min-h-[32px] rounded-lg px-2 text-[11px] font-semibold transition ${
              commitMode === 'draft'
                ? 'bg-white text-ink shadow-sm'
                : 'text-ink-secondary hover:text-ink'
            }`}
          >
            保存草稿{preview.defaultMode === 'draft' ? '（推荐）' : ''}
          </button>
          <button
            type="button"
            disabled={Boolean(busy)}
            data-testid="proposal-mode-submit"
            onClick={() => {
              setCommitMode('submit')
              setLocalError('')
            }}
            className={`min-h-[32px] rounded-lg px-2 text-[11px] font-semibold transition ${
              commitMode === 'submit'
                ? 'bg-budu-500 text-white shadow-sm'
                : 'text-ink-secondary hover:text-ink'
            }`}
          >
            直接提交
          </button>
        </div>
      )}

      {/* 警示提示区 */}
      {isWaste && isPending && (
        <div
          data-testid="proposal-waste-irreversible-warning"
          className="mt-2.5 flex items-start gap-1.5 rounded-xl border border-rose-200 bg-rose-50/90 px-2.5 py-2 text-[11px] font-medium leading-snug text-rose-800"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
          <span className="min-w-0 break-words">
            {warnings[0] || '报损不可撤销：确认后将立即扣减门店库存并写入库存台账与报损记录，请核对明细与原因。'}
          </span>
        </div>
      )}
      {isTransferDraft && isPending && (
        <div
          data-testid="proposal-transfer-draft-notice"
          className="mt-2.5 flex items-start gap-1.5 rounded-xl border border-sky-200 bg-sky-50/90 px-2.5 py-2 text-[11px] font-medium leading-snug text-sky-900"
        >
          <Truck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-600" />
          <span className="min-w-0 break-words">
            {warnings[0] || '仅保存为草稿，不会发送企微备货群提醒。确认后可前往「门店调拨 → 草稿」核对并正式提交。'}
          </span>
        </div>
      )}
      {isReimbursementDraft && isPending && (
        <div
          data-testid="proposal-reimbursement-draft-notice"
          className="mt-2.5 flex items-start gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50/90 px-2.5 py-2 text-[11px] font-medium leading-snug text-indigo-900"
        >
          <Receipt className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-600" />
          <span className="min-w-0 break-words">
            仅存为报销草稿，不会自动提交审批。确认后可前往「审批中心」核对并手动提交。
          </span>
        </div>
      )}
      {isReimbursementDraft && preview.titleCheck?.status === 'mismatch' && (
        <div
          data-testid="proposal-title-check-mismatch"
          className="mt-2 flex items-start gap-1.5 rounded-xl border border-rose-200 bg-rose-50/95 px-2.5 py-2 text-[11px] font-semibold leading-snug text-rose-800"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
          <span className="min-w-0 break-words">
            {preview.titleCheck.warning || `抬头不符：识别为「${preview.titleCheck.companyName}」，法定抬头应为「北京三三得久」。`}
          </span>
        </div>
      )}
      {isReimbursementDraft && preview.titleCheck?.status === 'missing_title' && (
        <div
          data-testid="proposal-title-check-missing"
          className="mt-2 flex items-start gap-1.5 rounded-xl border border-amber-200 bg-amber-50/90 px-2.5 py-2 text-[11px] font-medium leading-snug text-amber-900"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
          <span className="min-w-0 break-words">
            {preview.titleCheck.warning || '无公司抬头：未识别到购买方公司抬头，请核对是否属合规报销票据。'}
          </span>
        </div>
      )}
      {isReimbursementDraft && preview.duplicateWarning?.message && (
        <div
          data-testid="proposal-reimbursement-duplicate-warning"
          className="mt-2 flex items-start gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] font-semibold leading-snug text-amber-900"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
          <span className="min-w-0 break-words">{preview.duplicateWarning.message}</span>
        </div>
      )}
      {!isWaste && !isTransferDraft && !isReimbursementDraft && warnings.length > 0 && isPending && (
        <div className="mt-2.5 space-y-1 rounded-xl border border-amber-200/80 bg-amber-50/75 px-2.5 py-2 text-[11px] leading-snug text-amber-900">
          {warnings.map((w, idx) => (
            <p key={idx} className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-600" />
              <span className="min-w-0 break-words">{w}</span>
            </p>
          ))}
        </div>
      )}

      {/* 门店报损明细 */}
      {isWaste && wasteItems.length > 0 && (
        <div className="mt-2.5 overflow-hidden rounded-xl border border-rose-200/70 bg-rose-50/30">
          <div className="flex items-center justify-between border-b border-rose-200/60 bg-white/85 px-2.5 py-1.5 text-[10.5px] font-semibold text-ink-tertiary">
            <span>本次报损 {preview.itemCount || wasteItems.length} 项</span>
            <span className="tabular-nums text-rose-700">
              合计扣减 -{preview.totalQuantity || wasteItems.reduce((s, it) => s + Number(it.wasteQty || 0), 0)} 件
            </span>
          </div>
          <div className="divide-y divide-rose-100/80">
            {visibleWasteItems.map((it) => (
              <div key={it.itemId || it.itemName} className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11.5px]">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold text-ink">{it.itemName}</p>
                  <p className="mt-0.5 break-words text-[10.5px] text-ink-secondary">
                    原因：{it.reason}
                    <span className="ml-1 rounded bg-slate-100 px-1 py-0.5 text-[9.5px] font-medium text-ink-tertiary">[柚白]</span>
                  </p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                  <div className="flex items-center gap-1">
                    <span className="text-[11px] text-ink-tertiary">{it.currentQty}</span>
                    <span className="text-[10px] text-slate-400">→</span>
                    <span className="font-bold text-rose-700">{it.projectedQty}</span>
                    <span className="rounded bg-rose-100 px-1 py-0.5 text-[10px] font-bold text-rose-700">
                      -{it.wasteQty}
                    </span>
                  </div>
                  {it.lowStockAfter && (
                    <span className="rounded bg-amber-100 px-1 py-0.5 text-[9.5px] font-semibold text-amber-800">
                      将触发低库存
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
          {wasteItems.length > 6 && (
            <button
              type="button"
              onClick={() => setExpandedItems((prev) => !prev)}
              className="flex w-full items-center justify-center gap-1 border-t border-rose-200/60 bg-white/85 py-1.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
            >
              {expandedItems ? (
                <>
                  收起明细 <ChevronUp className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  展开其余 {wasteItems.length - 6} 项 <ChevronDown className="h-3.5 w-3.5" />
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* 费用报销草稿明细 */}
      {isReimbursementDraft && (
        <div className="mt-2.5 overflow-hidden rounded-xl border border-indigo-200/70 bg-indigo-50/25">
          <div className="flex items-center justify-between gap-2 border-b border-indigo-200/60 bg-white/90 px-2.5 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10.5px] font-semibold text-indigo-800">
                {preview.expenseType || '其他'}
              </span>
              {preview.titleCheck?.status === 'matched' && (
                <span
                  data-testid="proposal-title-check-matched"
                  className="inline-flex items-center gap-0.5 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700"
                >
                  <CheckCircle2 className="h-2.5 w-2.5" />
                  抬头一致
                </span>
              )}
              {preview.titleCheck?.status === 'mismatch' && (
                <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                  抬头不符
                </span>
              )}
              {preview.titleCheck?.status === 'missing_title' && (
                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                  无抬头
                </span>
              )}
            </div>
            <span className="shrink-0 text-[15px] font-extrabold tabular-nums text-ink">
              {preview.amountText || (Number.isFinite(Number(preview.amountYuan)) ? `¥${Number(preview.amountYuan).toFixed(2)}` : '')}
            </span>
          </div>
          <div className="space-y-1 px-2.5 py-2 text-[11px] text-ink-secondary">
            <div className="flex items-center justify-between gap-2">
              <span className="text-ink-tertiary">发生日期</span>
              <span className="font-medium tabular-nums text-ink">{preview.occurredDate || proposal?.businessDate}</span>
            </div>
            {preview.sellerName && (
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0 text-ink-tertiary">销售方</span>
                <span className="min-w-0 break-words text-right font-medium text-ink">{preview.sellerName}</span>
              </div>
            )}
            {preview.invoiceNo && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-ink-tertiary">发票号码</span>
                <span className="font-mono text-[10.5px] font-medium tabular-nums text-ink">{preview.invoiceNo}</span>
              </div>
            )}
            {preview.companyName && (
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0 text-ink-tertiary">发票抬头</span>
                <span className={`min-w-0 break-words text-right font-medium ${preview.titleCheck?.status === 'mismatch' ? 'text-rose-700' : 'text-ink'}`}>
                  {preview.companyName}
                </span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span className="text-ink-tertiary">票据附件</span>
              <span className="inline-flex items-center gap-1 font-medium text-ink">
                <Paperclip className="h-3 w-3 text-indigo-500" />
                {Number(preview.attachmentCount) > 0 ? `${preview.attachmentCount} 张已暂存` : '无附件'}
              </span>
            </div>
            {preview.remark && (
              <p className="mt-1 border-t border-indigo-100/80 pt-1.5 break-words text-[10.5px] text-ink-secondary">
                备注：{preview.remark}
              </p>
            )}
          </div>
        </div>
      )}

      {/* 调拨草稿明细 */}
      {isTransferDraft && transferItems.length > 0 && (
        <div className="mt-2.5 overflow-hidden rounded-xl border border-sky-200/70 bg-sky-50/25">
          <div className="flex items-center justify-between border-b border-sky-200/60 bg-white/85 px-2.5 py-1.5 text-[10.5px] font-semibold text-ink-tertiary">
            <span>{preview.fromStoreName} → {preview.toStoreName}</span>
            <span className="tabular-nums text-sky-700">共 {preview.itemCount || transferItems.length} 种</span>
          </div>
          <div className="divide-y divide-sky-100/80">
            {visibleTransferItems.map((it) => (
              <div key={it.itemId || it.itemName} className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11.5px]">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-semibold text-ink">
                    <span className="text-[10.5px] font-normal text-ink-tertiary">{it.categoryLabel || (it.category === 'material' ? '物料' : '产品')} · </span>
                    {it.itemName}
                  </p>
                  {it.note && <p className="mt-0.5 break-words text-[10.5px] text-ink-secondary">备注：{it.note}</p>}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-0.5 tabular-nums">
                  <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[10.5px] font-bold text-sky-800">{it.quantityLabel}</span>
                  {it.estWeightLabel && <span className="text-[9.5px] text-ink-tertiary">{it.estWeightLabel}</span>}
                </div>
              </div>
            ))}
          </div>
          {transferItems.length > 6 && (
            <button
              type="button"
              onClick={() => setExpandedItems((prev) => !prev)}
              className="flex w-full items-center justify-center gap-1 border-t border-sky-200/60 bg-white/85 py-1.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
            >
              {expandedItems ? (
                <>
                  收起明细 <ChevronUp className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  展开其余 {transferItems.length - 6} 项 <ChevronDown className="h-3.5 w-3.5" />
                </>
              )}
            </button>
          )}
          {preview.note && (
            <div className="border-t border-sky-100/80 bg-white/80 px-2.5 py-1.5 text-[10.5px] text-ink-secondary">
              整单备注：{preview.note}
            </div>
          )}
        </div>
      )}

      {/* 每日盘点 Diff 明细 */}
      {isInventory && inventoryItems.length > 0 && (
        <div className="mt-2.5 overflow-hidden rounded-xl border border-slate-200/80 bg-slate-50/50">
          <div className="flex items-center justify-between border-b border-slate-200/70 bg-white/80 px-2.5 py-1.5 text-[10.5px] font-semibold text-ink-tertiary">
            <span>本次更新 {preview.updateCount || inventoryItems.length} 项</span>
            <span className="tabular-nums">
              {preview.unfilledCount > 0 ? `整单尚余 ${preview.unfilledCount} 项未填` : '整单已全部覆盖'}
            </span>
          </div>
          <div className="divide-y divide-slate-200/60">
            {visibleInventoryItems.map((it) => (
              <div key={it.itemId || `${it.categoryName}-${it.itemName}`} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11.5px]">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-ink">
                    <span className="text-[10.5px] text-ink-tertiary">{it.categoryName} · </span>
                    {it.itemName}
                  </p>
                  {it.prevText && (
                    <p className="text-[10px] text-ink-tertiary">上次参考：{it.prevText}</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1 tabular-nums">
                  <span className="text-[11px] text-ink-tertiary">{it.oldText || '未填'}</span>
                  <span className="text-[10px] text-slate-400">→</span>
                  <span className={`font-bold ${it.changed ? 'text-budu-700' : 'text-ink'}`}>
                    {it.newText}
                  </span>
                  {it.alertSeverity === 'out' && (
                    <span className="rounded bg-rose-100 px-1 py-0.5 text-[9.5px] font-semibold text-rose-700">缺货</span>
                  )}
                  {it.alertSeverity === 'low' && (
                    <span className="rounded bg-sky-100 px-1 py-0.5 text-[9.5px] font-semibold text-sky-700">偏低</span>
                  )}
                </div>
              </div>
            ))}
          </div>
          {inventoryItems.length > 6 && (
            <button
              type="button"
              onClick={() => setExpandedItems((prev) => !prev)}
              className="flex w-full items-center justify-center gap-1 border-t border-slate-200/70 bg-white/80 py-1.5 text-[11px] font-medium text-ink-secondary hover:text-ink"
            >
              {expandedItems ? (
                <>
                  收起明细 <ChevronUp className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  展开其余 {inventoryItems.length - 6} 项 <ChevronDown className="h-3.5 w-3.5" />
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* 现金盘点 Diff 与六档面额核对 */}
      {isCash && (
        <div className="mt-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 text-[12px]">
            <span className="text-ink-secondary">{preview.shiftLabel || '现金总额'}</span>
            <div className="flex items-center gap-1.5 tabular-nums">
              <span className="text-[11px] text-ink-tertiary">{preview.oldTotalText || '未填'}</span>
              <span className="text-[10px] text-slate-400">→</span>
              <span className="text-[14px] font-extrabold text-ink">{preview.newTotalText}</span>
              <span className="text-[10.5px] text-ink-tertiary">（{preview.totalCount || 0}张）</span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            {cashDenominations.map((d) => (
              <div
                key={d.denom}
                data-testid={`proposal-cash-denom-${d.denom}`}
                data-mentioned={d.mentioned ? 'true' : 'false'}
                className={`rounded-lg border px-2 py-1.5 text-center ${
                  d.mentioned
                    ? 'border-budu-200 bg-budu-50/50'
                    : 'border-dashed border-amber-300 bg-amber-50/60'
                }`}
              >
                <div className="flex items-center justify-center gap-1">
                  <span className="text-[11px] font-bold text-ink">¥{d.denom}</span>
                  {!d.mentioned && (
                    <span className="rounded bg-amber-200/80 px-1 py-0.2 text-[9px] font-semibold text-amber-900">
                      补0
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] font-semibold tabular-nums text-ink">
                  {d.count}张
                </p>
                <p className="text-[9.5px] tabular-nums text-ink-tertiary">
                  ¥{d.subtotalYuan}
                </p>
              </div>
            ))}
          </div>

          {(preview.expectedDiffText || preview.previousClosing?.closingText) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-100/80 px-2.5 py-1.5 text-[11px]">
              {preview.expectedDiffText && (
                <span className="font-semibold tabular-nums text-ink">
                  预计差额（晚−早）：
                  <span className={preview.expectedDiffCents === 0 ? 'text-emerald-700' : 'text-amber-800'}>
                    {preview.expectedDiffText}
                  </span>
                </span>
              )}
              {preview.previousClosing?.closingText && (
                <span className="text-[10.5px] text-ink-tertiary">
                  昨日晚班参考：{preview.previousClosing.closingText}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* 条件补充确认项：提前提交勾选 */}
      {showEarlyBox && (
        <label className="mt-2.5 flex cursor-pointer items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-2.5 py-2 text-[11.5px] text-amber-900">
          <input
            type="checkbox"
            data-testid="proposal-early-confirm-checkbox"
            checked={earlyConfirmed}
            onChange={(e) => {
              setEarlyConfirmed(e.target.checked)
              setLocalError('')
            }}
            className="mt-0.5 h-4 w-4 shrink-0 rounded border-amber-400 text-budu-500 focus:ring-budu-400"
          />
          <span>
            当前早于本店规定盘点时间（{preview.earliestTime || '21:45'}），我确认提前提交
          </span>
        </label>
      )}

      {/* 条件补充确认项：现金差额说明 */}
      {showDiffBox && (
        <div className="mt-2.5 space-y-1.5 rounded-xl border border-amber-200 bg-amber-50/50 p-2.5">
          <p className="text-[11px] font-semibold text-amber-900">
            差额原因（必填，至少 2 个字）
          </p>
          <input
            type="text"
            data-testid="proposal-diff-reason-input"
            value={diffReason}
            onChange={(e) => {
              setDiffReason(e.target.value)
              setLocalError('')
            }}
            maxLength={300}
            placeholder="例如：当日现金收款 ¥120"
            className="h-9 w-full rounded-lg border border-amber-200 bg-white px-2.5 text-[12px] text-ink outline-none focus:border-budu-400"
          />
          <div className="flex flex-wrap gap-1">
            {QUICK_DIFF_REASONS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setDiffReason(preset)
                  setLocalError('')
                }}
                className="rounded-md border border-amber-200/80 bg-white px-2 py-0.5 text-[10.5px] font-medium text-amber-900 hover:bg-amber-100/60"
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 条件补充确认项：管理员修正原因 */}
      {showReviseBox && (
        <div className="mt-2.5 space-y-1.5 rounded-xl border border-violet-200 bg-violet-50/50 p-2.5">
          <p className="text-[11px] font-semibold text-violet-900">
            管理员修正原因（必填，至少 2 个字）
          </p>
          <input
            type="text"
            data-testid="proposal-revise-reason-input"
            value={reviseReason}
            onChange={(e) => {
              setReviseReason(e.target.value)
              setLocalError('')
            }}
            maxLength={300}
            placeholder="请填写修正原因，将写入审计留痕"
            className="h-9 w-full rounded-lg border border-violet-200 bg-white px-2.5 text-[12px] text-ink outline-none focus:border-violet-400"
          />
        </div>
      )}

      {/* 终态结果与错误提示 */}
      {effectiveStatus === 'CONFIRMED' && (
        <div
          data-testid="proposal-confirmed-summary"
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/90 px-2.5 py-2 text-[11px] text-emerald-800"
        >
          <span className="min-w-0 break-words font-semibold">
            {resultActionLabel} · 来源：柚白
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {isReimbursementDraft && typeof onNavigateApproval === 'function' && (
              <button
                type="button"
                data-testid="proposal-goto-approval-btn"
                onClick={() => onNavigateApproval()}
                className="inline-flex items-center gap-0.5 rounded-md bg-emerald-600 px-2 py-0.5 text-[10.5px] font-semibold text-white transition hover:bg-emerald-700"
              >
                前往审批中心
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
            <span className="tabular-nums text-[10px] text-emerald-700/80">
              {formatTimeShort(proposal?.confirmedAt)}
              {confirmResult?.version ? ` · v${confirmResult.version}` : ''}
            </span>
          </div>
        </div>
      )}

      {(localError || (effectiveStatus !== 'PENDING' && effectiveStatus !== 'CONFIRMED' && proposal?.errorMessage)) && (
        <p className="mt-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] font-medium text-rose-700">
          {localError || proposal?.errorMessage}
        </p>
      )}

      {/* 底部确认 / 取消按钮 */}
      {isPending && (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            disabled={Boolean(busy)}
            data-testid="proposal-cancel-btn"
            onClick={() => void handleCancel()}
            className="inline-flex min-h-[38px] flex-1 items-center justify-center rounded-xl border border-slate-200 bg-white px-3 text-[12px] font-semibold text-ink-secondary transition hover:bg-slate-50 active:scale-[0.99] disabled:opacity-50"
          >
            {busy === 'cancel' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : '取消'}
          </button>
          <button
            type="button"
            disabled={Boolean(busy)}
            data-testid="proposal-confirm-btn"
            onClick={() => void handleConfirm()}
            className={`inline-flex min-h-[38px] flex-[1.7] items-center justify-center gap-1.5 rounded-xl px-3 text-[12px] font-bold text-white shadow-sm transition active:scale-[0.99] disabled:opacity-55 ${
              isWaste
                ? 'bg-rose-600 hover:bg-rose-700'
                : isTransferDraft
                  ? 'bg-sky-600 hover:bg-sky-700'
                  : isReimbursementDraft
                    ? 'bg-indigo-600 hover:bg-indigo-700'
                    : 'bg-budu-500 hover:bg-budu-600'
            }`}
          >
            {busy === 'confirm' ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {isWaste ? '报损中…' : (isTransferDraft || isReimbursementDraft) ? '保存中…' : '录入中…'}
              </>
            ) : (
              isWaste ? '确认报损' : isTransferDraft ? '保存调拨草稿' : isReimbursementDraft ? '存为报销草稿' : '确认录入'
            )}
          </button>
        </div>
      )}
    </div>
  )
}
