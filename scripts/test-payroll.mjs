import {
  calcDailyPay,
  commissionRate,
  isHoliday,
  monthlyPayrollFromEntries,
  HOLIDAYS_2026,
  WORKDAYS_2026,
  HOLIDAYS_2027,
  WORKDAYS_2027,
  STATUTORY_HOLIDAYS,
  MAKEUP_WORKDAYS,
} from '../src/utils/payroll.js'
import { buildIssueSnapshot } from '../src/utils/payrollIssue.js'

const cases = [
  {
    name: '通盈工作日 3500 元 / 1 人 12h → 提成 120',
    got: calcDailyPay({ storeKey: 'tongying', revenue: 3500, date: '2026-08-10', staffCount: 1 }),
    expect: { hours: 12, baseRate: 30, basePay: 360, commissionRate: 10, commission: 120, total: 480 },
  },
  {
    name: '通盈节假日 8500 元 / 2 人 8h → 提成 160',
    got: calcDailyPay({ storeKey: 'tongying', revenue: 8500, date: '2026-08-08', staffCount: 2 }),
    expect: { hours: 8, baseRate: 28, basePay: 224, commissionRate: 20, commission: 160, total: 384 },
  },
  {
    name: '官舍 2026-08-01 后 1 人 11h → 基础薪资 330 + 调货补贴 22',
    got: calcDailyPay({ storeKey: 'guanshe', revenue: 0, date: '2026-08-07', staffCount: 1 }),
    expect: {
      hours: 11,
      baseRate: 30,
      basePay: 330,
      commissionRate: 0,
      commission: 0,
      transferSubsidyRate: 2,
      transferSubsidy: 22,
      total: 352,
    },
  },
  {
    name: '官舍 2026-07-31 已发工资 → 不追溯调货补贴',
    got: calcDailyPay({ storeKey: 'guanshe', revenue: 0, date: '2026-07-31', staffCount: 1 }),
    expect: { basePay: 330, transferSubsidyRate: 0, transferSubsidy: 0, total: 330 },
  },
  {
    name: '官舍 2026-08-01 生效边界 → 当天开始计算补贴',
    got: calcDailyPay({ storeKey: 'guanshe', revenue: 0, date: '2026-08-01', staffCount: 2 }),
    expect: { hours: 8, basePay: 224, transferSubsidyRate: 2, transferSubsidy: 16, total: 240 },
  },
  {
    name: '自动门店 key + 官舍名称 → 仍计算调货补贴',
    got: calcDailyPay({
      storeKey: 'store-guanshe-auto',
      storeName: '北京官舍运营中心店',
      revenue: 0,
      date: '2026-08-01',
      staffCount: 1,
    }),
    expect: { hours: 11, basePay: 330, transferSubsidyRate: 2, transferSubsidy: 22, total: 352 },
  },
  {
    name: '西单 2 人 8h 2000 达标 → 基础时薪 28 + 提成 40',
    got: calcDailyPay({ storeKey: 'xidan', revenue: 2000, date: '2026-08-12', staffCount: 2 }),
    expect: { hours: 8, baseRate: 28, basePay: 224, commissionRate: 5, commission: 40, total: 264 },
  },
  {
    name: '门店管理新身份 + 官舍名称 → 使用新店默认规则，不继承官舍补贴',
    got: calcDailyPay({
      storeKey: 'store-0123456789abcdef0123',
      storeName: '官舍新门店',
      revenue: 0,
      date: '2026-10-18',
      staffCount: 1,
    }),
    expect: { hours: 12, baseRate: 30, basePay: 360, transferSubsidyRate: 0, transferSubsidy: 0, total: 360 },
  },
  {
    name: '新身份改名含通盈 → 不改变既有新店提成规则',
    got: calcDailyPay({
      storeKey: 'store-0123456789abcdef0123',
      storeName: '通盈新门店',
      revenue: 2000,
      date: '2026-10-18',
      staffCount: 2,
    }),
    expect: { hours: 8, baseRate: 28, commissionRate: 5, commission: 40, transferSubsidy: 0, total: 264 },
  },
  {
    name: '朝外 1 人 11.5h 未达标 → 仅基础薪资 345',
    got: calcDailyPay({ storeKey: 'chaowai', revenue: 1500, date: '2026-08-13', staffCount: 1 }),
    expect: { hours: 11.5, baseRate: 30, basePay: 345, commissionRate: 0, commission: 0, total: 345 },
  },
  {
    name: '新增门店 key（store-abc）+ 名称「北京朝外店」→ 仍按朝外 11.5h',
    got: calcDailyPay({
      storeKey: 'store-abc',
      storeName: '北京朝外店',
      revenue: 1500,
      date: '2026-08-13',
      staffCount: 1,
    }),
    expect: { hours: 11.5, baseRate: 30, basePay: 345, commissionRate: 0, commission: 0, total: 345 },
  },
  {
    name: '通盈周末未达标目标 5000 → 无提成',
    got: calcDailyPay({ storeKey: 'tongying', revenue: 4800, date: '2026-08-09', staffCount: 1 }),
    expect: { hours: 12, baseRate: 30, basePay: 360, commissionRate: 0, commission: 0, total: 360 },
  },
  {
    name: '通盈周末 6000 达标 → 10 元/h',
    got: calcDailyPay({ storeKey: 'tongying', revenue: 6000, date: '2026-08-09', staffCount: 1 }),
    expect: { hours: 12, baseRate: 30, basePay: 360, commissionRate: 10, commission: 120, total: 480 },
  },
]

const holidayCases = [
  ['2026-01-01', true, '元旦放假'],
  ['2026-01-04', false, '元旦调休上班'],
  ['2026-02-15', true, '春节放假'],
  ['2026-02-14', false, '春节调休上班'],
  ['2026-04-04', true, '清明放假'],
  ['2026-05-01', true, '劳动节放假'],
  ['2026-05-09', false, '劳动节调休上班'],
  ['2026-06-19', true, '端午放假'],
  ['2026-09-25', true, '中秋放假'],
  ['2026-09-20', false, '中秋调休上班'],
  ['2026-10-01', true, '国庆放假'],
  ['2026-10-10', false, '国庆调休上班'],
  ['2026-08-08', true, '周六'],
  ['2026-08-10', false, '周一工作日'],
]

let failed = 0
for (const c of cases) {
  const ok = Object.entries(c.expect).every(([k, v]) => Math.abs(c.got[k] - v) < 1e-9)
  if (!ok) {
    failed += 1
    console.log('FAIL:', c.name, JSON.stringify(c.got), 'expect', JSON.stringify(c.expect))
  } else {
    console.log('OK:', c.name)
  }
}
for (const [date, expect, label] of holidayCases) {
  const got = isHoliday(date)
  if (got !== expect) {
    failed += 1
    console.log('FAIL holiday:', date, label, 'got', got)
  } else {
    console.log('OK holiday:', date, label)
  }
}

/** 按月聚合测试：模拟 8 月录入（含工作日/周末/多店同日） */
const entries = {
  '2026-08|tongying|10': { inc: 3500, ord: 80, staff: ['叶芷辰'] },
  '2026-08|tongying|08': { inc: 8500, ord: 150, staff: ['叶芷辰', '李飞燕'] },
  '2026-08|guanshe|07': { inc: 0, ord: 0, staff: ['隋晓'] },
  '2026-08|xidan|10': { inc: 1200, ord: 30, staff: ['叶芷辰'] },
  '2026-08|store-abc|13': { inc: 1500, ord: 40, staff: ['左可翠'] },
}
const monthPay = monthlyPayrollFromEntries(entries, '2026-08', { 'store-abc': '北京朝外店' })
const monthCases = [
  {
    name: '叶芷辰 8 月：通盈 480 + 通盈 384 + 西单 360（同日两店只算 1 个出勤日）',
    got: monthPay.get('叶芷辰'),
    expect: { salary: 1224, basePay: 944, commission: 280, hours: 32, workedDays: 2, workedRevenue: 8950 },
  },
  {
    name: '李飞燕 8 月：通盈 2 人日 384',
    got: monthPay.get('李飞燕'),
    expect: { salary: 384, basePay: 224, commission: 160, hours: 8, workedDays: 1, workedRevenue: 4250 },
  },
  {
    name: '隋晓 8 月：官舍 1 人基础工资 330 + 调货补贴 22',
    got: monthPay.get('隋晓'),
    expect: {
      salary: 352,
      basePay: 330,
      commission: 0,
      transferSubsidy: 22,
      hours: 11,
      workedDays: 1,
      workedRevenue: 0,
    },
  },
  {
    name: '左可翠 8 月：朝外 1 人 11.5h 未达标 345',
    got: monthPay.get('左可翠'),
    expect: { salary: 345, basePay: 345, commission: 0, hours: 11.5, workedDays: 1, workedRevenue: 1500 },
  },
]
for (const c of monthCases) {
  const ok = c.got && Object.entries(c.expect).every(([k, v]) => Math.abs(c.got[k] - v) < 1e-6)
  if (!ok) {
    failed += 1
    console.log('FAIL:', c.name, JSON.stringify(c.got), 'expect', JSON.stringify(c.expect))
  } else {
    console.log('OK:', c.name)
  }
}

/** Gate 29E：展示姓名不得成为工资资格；历史吉祥物名称按普通员工计算。 */
const mascotNameEntries = {
  '2026-08|tongying|17': { inc: 2500, ord: 10, staff: ['卡皮巴拉', '叶芷辰'] },
  '2026-08|guanshe|18': { inc: 2500, ord: 10, staff: ['卡皮巴拉'] },
}
const mascotNameMap = monthlyPayrollFromEntries(mascotNameEntries, '2026-08', { tongying: '北京通盈中心店' })
const capybara = mascotNameMap.get('卡皮巴拉')
const normal = mascotNameMap.get('叶芷辰')
if (
  !capybara ||
  capybara.salary !== 671 ||
  capybara.basePay !== 554 ||
  capybara.commission !== 95 ||
  capybara.transferSubsidy !== 22 ||
  capybara.hours !== 19
) {
  failed += 1
  console.log('FAIL 展示姓名卡皮巴拉应按普通工资公式计算:', JSON.stringify(capybara))
} else {
  console.log('OK 展示姓名卡皮巴拉按普通工资公式计算')
}
if (!normal || normal.salary !== 264) {
  failed += 1
  console.log('FAIL 同班次普通员工工资计算错误:', JSON.stringify(normal))
} else {
  console.log('OK 同班次普通员工工资正常')
}

console.log('提成时薪示例：通盈 3500 →', commissionRate('tongying', 3500, '2026-08-10'), '元/h；通盈 8500 节假日 →', commissionRate('tongying', 8500, '2026-08-08'), '元/h')

/** 2027 年国务院官方放假与调休上班日历断言及集合完整性校验 */
const sizeChecks = [
  ['HOLIDAYS_2026.size === 33', HOLIDAYS_2026.size === 33, `got ${HOLIDAYS_2026.size}`],
  ['WORKDAYS_2026.size === 6', WORKDAYS_2026.size === 6, `got ${WORKDAYS_2026.size}`],
  ['HOLIDAYS_2027.size === 29', HOLIDAYS_2027.size === 29, `got ${HOLIDAYS_2027.size}`],
  ['WORKDAYS_2027.size === 5', WORKDAYS_2027.size === 5, `got ${WORKDAYS_2027.size}`],
]
const calendarOverlap = [...STATUTORY_HOLIDAYS].filter((d) => MAKEUP_WORKDAYS.has(d))
sizeChecks.push(['STATUTORY_HOLIDAYS 与 MAKEUP_WORKDAYS 无重叠', calendarOverlap.length === 0, JSON.stringify(calendarOverlap)])
for (const [label, cond, extra] of sizeChecks) {
  if (!cond) {
    failed += 1
    console.log('FAIL calendar:', label, extra)
  } else {
    console.log('OK calendar:', label)
  }
}

const holiday2027Cases = [
  // 元旦（3 天）
  ['2027-01-01', true, '2027 元旦放假'],
  ['2027-01-02', true, '2027 元旦放假'],
  ['2027-01-03', true, '2027 元旦放假'],
  // 春节（9 天）
  ['2027-02-05', true, '2027 春节放假'],
  ['2027-02-06', true, '2027 春节放假'],
  ['2027-02-07', true, '2027 春节放假'],
  ['2027-02-08', true, '2027 春节放假'],
  ['2027-02-09', true, '2027 春节放假'],
  ['2027-02-10', true, '2027 春节放假'],
  ['2027-02-11', true, '2027 春节放假'],
  ['2027-02-12', true, '2027 春节放假'],
  ['2027-02-13', true, '2027 春节放假'],
  // 清明（3 天）
  ['2027-04-03', true, '2027 清明放假'],
  ['2027-04-04', true, '2027 清明放假'],
  ['2027-04-05', true, '2027 清明放假'],
  // 劳动节（5 天）
  ['2027-05-01', true, '2027 劳动节放假'],
  ['2027-05-02', true, '2027 劳动节放假'],
  ['2027-05-03', true, '2027 劳动节放假'],
  ['2027-05-04', true, '2027 劳动节放假'],
  ['2027-05-05', true, '2027 劳动节放假'],
  // 端午（1 天）
  ['2027-06-09', true, '2027 端午放假'],
  // 中秋（1 天）
  ['2027-09-15', true, '2027 中秋放假'],
  // 国庆（7 天）
  ['2027-10-01', true, '2027 国庆放假'],
  ['2027-10-02', true, '2027 国庆放假'],
  ['2027-10-03', true, '2027 国庆放假'],
  ['2027-10-04', true, '2027 国庆放假'],
  ['2027-10-05', true, '2027 国庆放假'],
  ['2027-10-06', true, '2027 国庆放假'],
  ['2027-10-07', true, '2027 国庆放假'],
  // 调休上班（5 天）
  ['2027-01-31', false, '2027 春节前周日补班'],
  ['2027-02-14', false, '2027 春节后周日补班'],
  ['2027-05-08', false, '2027 劳动节后周六补班'],
  ['2027-09-26', false, '2027 国庆前周日补班'],
  ['2027-10-09', false, '2027 国庆后周六补班'],
]
for (const [date, expect, label] of holiday2027Cases) {
  const got = isHoliday(date)
  if (got !== expect) {
    failed += 1
    console.log('FAIL holiday 2027:', date, label, 'got', got)
  } else {
    console.log('OK holiday 2027:', date, label)
  }
}

const commission2027Cases = [
  {
    name: '通盈 2027-01-01（周五元旦）4800 元按节假日目标 5000 → 提成时薪 0',
    got: commissionRate('tongying', 4800, '2027-01-01'),
    expect: 0,
  },
  {
    name: '通盈 2027-01-31（周日调休上班）3500 元按工作日目标 2000 → 提成时薪 10',
    got: commissionRate('tongying', 3500, '2027-01-31'),
    expect: 10,
  },
]
for (const c of commission2027Cases) {
  if (c.got !== c.expect) {
    failed += 1
    console.log('FAIL:', c.name, 'got', c.got, 'expect', c.expect)
  } else {
    console.log('OK:', c.name)
  }
}

const issueSnap = buildIssueSnapshot({
  employeeId: 'emp-calendar-test',
  dailyExplanations: [
    { date: '2027-01-01', storeKey: 'tongying' },
    { date: '2027-01-31', storeKey: 'tongying' },
    { date: '2027-01-09', storeKey: 'tongying' },
    { date: '2027-01-04', storeKey: 'tongying' },
    { date: '2026-10-01', storeKey: 'tongying' },
    { date: '2026-10-10', storeKey: 'tongying' },
  ],
})
const markByDate = new Map(issueSnap.days.map((d) => [d.date, d.mark]))
const markCases = [
  ['2027-01-01', 'holiday'],
  ['2027-01-31', 'makeup'],
  ['2027-01-09', 'weekend'],
  ['2027-01-04', null],
  ['2026-10-01', 'holiday'],
  ['2026-10-10', 'makeup'],
]
for (const [date, expectMark] of markCases) {
  const gotMark = markByDate.get(date)
  if (gotMark !== expectMark) {
    failed += 1
    console.log('FAIL buildIssueSnapshot mark:', date, 'got', gotMark, 'expect', expectMark)
  } else {
    console.log('OK buildIssueSnapshot mark:', date, expectMark)
  }
}

if (failed) {
  console.log('PAYROLL TEST FAILED:', failed)
  process.exitCode = 1
} else {
  console.log('PAYROLL TEST OK')
}
