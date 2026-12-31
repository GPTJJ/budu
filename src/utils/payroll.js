import { PAYABLE_HOURS_SOURCES } from '../../shared/payableHoursAuthority.js'

/** 中国大陆 2026 法定节假日（含调休补班） */
export const HOLIDAYS_2026 = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07',
])

/** 2026 年调休上班的周末（按工作日计算） */
export const WORKDAYS_2026 = new Set([
  '2026-01-04',
  '2026-02-14',
  '2026-02-28',
  '2026-05-09',
  '2026-09-20',
  '2026-10-10',
])

/** 中国大陆 2027 法定节假日（国务院办公厅 2026-11-05 通知，共 29 天） */
export const HOLIDAYS_2027 = new Set([
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
  '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04',
  '2027-10-05', '2027-10-06', '2027-10-07',
])

/** 2027 年调休上班的周末（按工作日计算，共 5 天） */
export const WORKDAYS_2027 = new Set([
  '2027-01-31',
  '2027-02-14',
  '2027-05-08',
  '2027-09-26',
  '2027-10-09',
])

/** 合并后的法定节假日集合（跨年统一入口，保留分年导出兼容历史重算） */
export const STATUTORY_HOLIDAYS = new Set([...HOLIDAYS_2026, ...HOLIDAYS_2027])

/** 合并后的调休上班集合（跨年统一入口，保留分年导出兼容历史重算） */
export const MAKEUP_WORKDAYS = new Set([...WORKDAYS_2026, ...WORKDAYS_2027])

/** 判断某天是否为节假日（周末或法定节假日；调休补班按工作日处理） */
export function isHoliday(dateStr) {
  const key = String(dateStr)
  if (STATUTORY_HOLIDAYS.has(key)) return true
  if (MAKEUP_WORKDAYS.has(key)) return false
  const d = new Date(`${key}T00:00:00`)
  if (Number.isNaN(d.getTime())) return false
  const dow = d.getDay()
  return dow === 0 || dow === 6
}

/** 各门店薪酬配置 */
export const STORE_PAY_CONFIG = {
  tongying: { onePersonHours: 12, target: 2000, holidayTarget: 5000 },
  xidan: { onePersonHours: 12, target: 2000 },
  chaowai: { onePersonHours: 11.5, target: 2000 },
  guanshe: { onePersonHours: 11, target: 2000 },
}

const DEFAULT_PAY_CONFIG = { onePersonHours: 12, target: 2000 }

/** 保留旧导入门店的历史别名解释；本次门店管理创建的稳定身份不使用名称匹配。 */
const STORE_ALIASES = [
  { key: 'tongying', names: ['通盈'] },
  { key: 'xidan', names: ['西单'] },
  { key: 'chaowai', names: ['朝外'] },
  { key: 'guanshe', names: ['官舍'] },
]

export function normalizeStoreKey(storeKey, storeName = '') {
  const key = String(storeKey || '')
  if (STORE_PAY_CONFIG[key]) return key
  // Managed stores use an immutable, independently generated identity. Naming
  // one after an existing shop must not inherit that shop's payroll policy.
  // Keep the legacy aliases below unchanged for historical imported records.
  if (/^store-[a-f0-9]{20}$/.test(key)) return key
  const combined = `${key} ${storeName}`
  for (const alias of STORE_ALIASES) {
    if (alias.names.some((n) => combined.includes(n))) return alias.key
  }
  return key
}

export function storePayConfig(storeKey, storeName = '') {
  return STORE_PAY_CONFIG[normalizeStoreKey(storeKey, storeName)] || DEFAULT_PAY_CONFIG
}

const BASE_RATE = 28
const OVERTIME_SUBSIDY = 2
const COMMISSION_STEP = 1000
const COMMISSION_PER_STEP = 5
export const TRANSFER_SUBSIDY_EFFECTIVE_DATE = '2026-08-01'
export const TRANSFER_SUBSIDY_RATE = 2
export const PAYABLE_HOURS_SOURCE = Object.freeze({
  ...PAYABLE_HOURS_SOURCES,
  LEGACY_DUTY_HOURS: 'LEGACY_DUTY_HOURS',
  ADJUSTMENT_ONLY: 'ADJUSTMENT_ONLY',
})

export const CALCULATION_DAY_POLICY = Object.freeze({
  HOLIDAY: 'HOLIDAY_POLICY',
  WORKDAY: 'WORKDAY_POLICY',
})

/** 当日值班工时：1 人按门店标准工时；2 人及以上各 8h */
export function dutyHours(storeKey, staffCount, storeName = '') {
  if (Number(staffCount) <= 1) return storePayConfig(storeKey, storeName).onePersonHours
  return 8
}

/**
 * 提成政策的单一权威选择点。rate 与 target 必须从同一次政策选择返回，
 * 解释元数据不得在调用方重算目标或日期分支。
 */
function commissionPolicy(storeKey, revenue, dateStr, storeName = '') {
  const normKey = normalizeStoreKey(storeKey, storeName)
  const cfg = storePayConfig(normKey)
  // 当前只有通盈的薪资目标存在节假日分支；该字段描述实际使用的工资政策，
  // 不是对自然日作“法定节假日”分类。
  const holidayPolicy = normKey === 'tongying' && isHoliday(dateStr)
  const target = normKey === 'tongying' && holidayPolicy ? cfg.holidayTarget : cfg.target
  const rev = Number(revenue) || 0
  const extra = rev < target ? null : Math.floor((rev - target) / COMMISSION_STEP)
  return {
    target,
    rate: extra == null ? 0 : COMMISSION_PER_STEP + extra * COMMISSION_PER_STEP,
    calculationDayPolicy: holidayPolicy
      ? CALCULATION_DAY_POLICY.HOLIDAY
      : CALCULATION_DAY_POLICY.WORKDAY,
  }
}

/** 阶梯提成时薪（元/h）：未达当日业绩目标为 0；达到目标奖励 5 元/h，之后每增加 1000 元再加 5 元/h */
export function commissionRate(storeKey, revenue, dateStr, storeName = '') {
  return commissionPolicy(storeKey, revenue, dateStr, storeName).rate
}

/** 官舍运营中心调货补贴：自 2026-08-01 起按实际官舍值班工时增加 2 元/h。 */
export function transferSubsidyRate(storeKey, dateStr, storeName = '') {
  const date = String(dateStr || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < TRANSFER_SUBSIDY_EFFECTIVE_DATE) return 0
  return normalizeStoreKey(storeKey, storeName) === 'guanshe' ? TRANSFER_SUBSIDY_RATE : 0
}

function round2(v) {
  return Math.round(v * 100) / 100
}

/**
 * 计算单个员工某日薪酬：基础薪资 + 业绩提成 + 官舍调货补贴。
 * payableHours 仅由 Employee.id 稳定路径显式传入；省略时保留 legacy dutyHours 口径。
 * 显式传入的稳定工时必须是有限非负数，禁止用默认班次替代损坏的考勤数据。
 */
export function calcDailyPay(input) {
  const { storeKey, storeName, revenue, date, staffCount } = input
  const normKey = normalizeStoreKey(storeKey, storeName)
  const hasPayableHours = Object.prototype.hasOwnProperty.call(input, 'payableHours')
  const explicitHours = Number(input.payableHours)
  if (hasPayableHours && (input.payableHours == null || input.payableHours === '' || !Number.isFinite(explicitHours) || explicitHours < 0)) {
    throw new TypeError('payableHours must be a finite non-negative number')
  }
  const payableHoursSource = input.payableHoursSource || (
    hasPayableHours ? PAYABLE_HOURS_SOURCE.ACTUAL_HOURS : PAYABLE_HOURS_SOURCE.LEGACY_DUTY_HOURS
  )
  if (![
    PAYABLE_HOURS_SOURCE.ACTUAL_HOURS,
    PAYABLE_HOURS_SOURCE.LEGACY_PAYROLL_HOURS,
    PAYABLE_HOURS_SOURCE.LEGACY_DUTY_HOURS,
  ].includes(payableHoursSource)) {
    throw new TypeError('payableHoursSource is invalid for calculated payroll')
  }
  if ([PAYABLE_HOURS_SOURCE.ACTUAL_HOURS, PAYABLE_HOURS_SOURCE.LEGACY_PAYROLL_HOURS].includes(payableHoursSource) && !hasPayableHours) {
    throw new TypeError(`${payableHoursSource} requires explicit payableHours`)
  }
  if (payableHoursSource === PAYABLE_HOURS_SOURCE.LEGACY_DUTY_HOURS && hasPayableHours) {
    throw new TypeError('LEGACY_DUTY_HOURS cannot use explicit payableHours')
  }
  const hours = hasPayableHours ? explicitHours : dutyHours(normKey, staffCount)
  const participantCount = Number(staffCount)
  const rawStoreRevenue = Number(revenue) || 0
  const baseRate = participantCount <= 1 ? BASE_RATE + OVERTIME_SUBSIDY : BASE_RATE
  const basePay = round2(baseRate * hours)
  const policy = commissionPolicy(normKey, rawStoreRevenue, date, storeName)
  const rate = policy.rate
  const commission = round2(rate * hours)
  const subsidyRate = transferSubsidyRate(normKey, date, storeName)
  const transferSubsidy = round2(subsidyRate * hours)
  const total = round2(basePay + commission + transferSubsidy)
  return {
    hours,
    baseRate,
    basePay,
    commissionRate: rate,
    commission,
    transferSubsidyRate: subsidyRate,
    transferSubsidy,
    total,
    explanation: {
      payableHours: hours,
      payableHoursSource,
      participantCount,
      rawStoreRevenue,
      commissionBasis: rawStoreRevenue,
      calculationDayPolicy: policy.calculationDayPolicy,
      baseRate,
      basePay,
      commissionTarget: policy.target,
      commissionRate: rate,
      commission,
      transferSubsidyRate: subsidyRate,
      transferSubsidy,
      total,
    },
  }
}

/**
 * 从业绩录入对象聚合某月每位员工的薪酬。
 * entries 的键格式为「月份|门店Key|MM-DD」，值为 { inc, ord, staff: string[] }。
 * 返回 Map：name -> { name, workedDays, workedRevenue, orders, hours, basePay, commission, transferSubsidy, salary, stores }
 */
export function monthlyPayrollFromEntries(entries, monthKey, storeNames = {}) {
  const map = new Map()
  let hasAny = false
  for (const [key, v] of Object.entries(entries || {})) {
    const parts = key.split('|')
    if (parts.length !== 3 || parts[0] !== monthKey || parts[1] === 'all') continue
    if (!Array.isArray(v.staff) || v.staff.length === 0) continue
    hasAny = true
    const storeKey = parts[1]
    const day = parts[2]
    const inc = Number(v.inc) || 0
    const ord = Number(v.ord) || 0
    const share = v.staff.length
    const fullDate = String(day).includes('-') ? `${monthKey}-${String(day).slice(3)}` : `${monthKey}-${day}`
    const daily = calcDailyPay({
      storeKey,
      storeName: storeNames[storeKey] || '',
      revenue: inc,
      date: fullDate,
      staffCount: share,
    })
    for (const name of v.staff) {
      const rec = map.get(name) || {
        name,
        workedDays: 0,
        workedRevenue: 0,
        orders: 0,
        hours: 0,
        basePay: 0,
        commission: 0,
        transferSubsidy: 0,
        salary: 0,
        days: new Set(),
        stores: new Set(),
      }
      rec.workedRevenue += inc / share
      rec.orders += ord / share
      rec.hours += daily.hours
      rec.basePay += daily.basePay
      rec.commission += daily.commission
      rec.transferSubsidy += daily.transferSubsidy
      rec.salary += daily.total
      rec.days.add(day)
      rec.stores.add(storeKey)
      map.set(name, rec)
    }
  }
  if (!hasAny) return new Map()
  for (const rec of map.values()) {
    rec.workedDays = rec.days.size
    delete rec.days
    rec.workedRevenue = round2(rec.workedRevenue)
    rec.orders = round2(rec.orders)
    rec.hours = round2(rec.hours)
    rec.basePay = round2(rec.basePay)
    rec.commission = round2(rec.commission)
    rec.transferSubsidy = round2(rec.transferSubsidy)
    rec.salary = round2(rec.salary)
    rec.stores = [...rec.stores]
  }
  return map
}
