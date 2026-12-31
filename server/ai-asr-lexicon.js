// budu 品牌专用词 + 在职员工姓名动态识别与确定性后处理纠偏模块（零新依赖、零 LLM 延迟、纯内存）。
// 严禁将任何真实员工姓名硬编码进源码或日志；审计仅记录 lexiconHits 与 staffNameHits 计数。

export const ASR_HOTWORD_PROMPT =
  'budu、柚白、官舍店、太古坊、通盈中心店、西单店、朝外店、12样商店、森醒、甜意卡、生巧、散糖、极速盘点、太妃糖、树莓、百香果、英式伯爵茶、泰式奶茶、抹茶、榛子、海盐焦糖、生椰拿铁、茉莉花茶、原粒杏仁、爆酸豆、泰奶麻薯'

// 基于 ICU zh-CN 拼音序的 412 条音节边界表（覆盖 U+4E00..U+9FA5，仅保留 lv/nv/lve/nve 的 v）
const PINYIN_BOUNDARIES_RAW =
  '吖:a 哎:ai 安:an 肮:ang 凹:ao 丷:ba 挀:bai 扳:ban 邦:bang 勹:bao 卑:bei 奔:ben 伻:beng 屄:bi 边:bian 灬:biao 憋:bie 汃:bin 冫:bing 癶:bo 峬:bu 嚓:ca 偲:cai 参:can 仓:cang 撡:cao 冊:ce 嵾:cen 曽:ceng 叉:cha 芆:chai 辿:chan 伥:chang 抄:chao 车:che 抻:chen 阷:cheng 吃:chi 充:chong 抽:chou 出:chu 歘:chua 揣:chuai 巛:chuan 刅:chuang 吹:chui 旾:chun 逴:chuo 呲:ci 匆:cong 凑:cou 粗:cu 汆:cuan 崔:cui 邨:cun 搓:cuo 咑:da 呆:dai 丹:dan 当:dang 刀:dao 嘚:de 扥:den 灯:deng 氐:di 嗲:dia 敁:dian 刁:diao 爹:die 丁:ding 丟:diu 东:dong 吺:dou 厾:du 耑:duan 垖:dui 吨:dun 多:duo 妸:e 诶:ei 奀:en 鞥:eng 儿:er 发:fa 帆:fan 匚:fang 飞:fei 分:fen 丰:feng 覅:fiao 仏:fo 紑:fou 夫:fu 旮:ga 侅:gai 甘:gan 冈:gang 皋:gao 戈:ge 给:gei 根:gen 刯:geng 工:gong 勾:gou 估:gu 瓜:gua 乖:guai 关:guan 光:guang 归:gui 丨:gun 呙:guo 哈:ha 咍:hai 佄:han 夯:hang 茠:hao 诃:he 黒:hei 拫:hen 亨:heng 噷:hm 叿:hong 齁:hou 乎:hu 花:hua 怀:huai 欢:huan 巟:huang 灰:hui 昏:hun 吙:huo 丌:ji 加:jia 戋:jian 江:jiang 艽:jiao 阶:jie 巾:jin 坕:jing 冂:jiong 丩:jiu 凥:ju 姢:juan 噘:jue 军:jun 咔:ka 开:kai 刊:kan 忼:kang 尻:kao 匼:ke 剋:kei 肎:ken 劥:keng 空:kong 抠:kou 扝:ku 夸:kua 蒯:kuai 宽:kuan 匡:kuang 亏:kui 坤:kun 扩:kuo 垃:la 来:lai 兰:lan 啷:lang 捞:lao 仂:le 勒:lei 崚:leng 哩:li 俩:lia 奁:lian 良:liang 撩:liao 毟:lie 拎:lin 伶:ling 溜:liu 囖:lo 龙:long 瞜:lou 噜:lu 驴:lv 娈:luan 掠:lve 抡:lun 啰:luo 妈:ma 埋:mai 嫚:man 牤:mang 猫:mao 嚒:me 呅:mei 椚:men 擝:meng 咪:mi 宀:mian 喵:miao 乜:mie 民:min 名:ming 谬:miu 摸:mo 哞:mou 毪:mu 拏:na 腉:nai 囡:nan 囔:nang 孬:nao 疒:ne 娞:nei 恁:nen 能:neng 嗯:ng 妮:ni 拈:nian 娘:niang 鸟:niao 捏:nie 囜:nin 宁:ning 妞:niu 农:nong 羺:nou 奴:nu 女:nv 奻:nuan 疟:nve 黁:nun 郍:nuo 喔:o 讴:ou 妑:pa 拍:pai 眅:pan 乓:pang 抛:pao 呸:pei 喷:pen 匉:peng 丕:pi 囨:pian 剽:piao 氕:pie 姘:pin 乒:ping 钋:po 剖:pou 仆:pu 七:qi 掐:qia 千:qian 呛:qiang 悄:qiao 苆:qie 亲:qin 靑:qing 卭:qiong 丘:qiu 区:qu 奍:quan 炔:que 夋:qun 呥:ran 穣:rang 娆:rao 惹:re 人:ren 扔:reng 日:ri 戎:rong 厹:rou 邚:ru 挼:rua 堧:ruan 婑:rui 瞤:run 捼:ruo 仨:sa 毢:sai 三:san 桒:sang 掻:sao 閪:se 森:sen 僧:seng 杀:sha 筛:shai 山:shan 伤:shang 弰:shao 奢:she 谁:shei 申:shen 升:sheng 尸:shi 収:shou 书:shu 刷:shua 衰:shuai 闩:shuan 双:shuang 脽:shui 吮:shun 说:shuo 厶:si 忪:song 凁:sou 苏:su 狻:suan 夊:sui 孙:sun 唆:suo 他:ta 囼:tai 坍:tan 汤:tang 夲:tao 忑:te 熥:teng 剔:ti 天:tian 旫:tiao 帖:tie 厅:ting 囲:tong 偷:tou 凸:tu 湍:tuan 推:tui 吞:tun 乇:tuo 屲:wa 歪:wai 弯:wan 尢:wang 危:wei 昷:wen 翁:weng 挝:wo 乌:wu 夕:xi 呷:xia 仙:xian 乡:xiang 灱:xiao 些:xie 心:xin 星:xing 凶:xiong 休:xiu 吁:xu 吅:xuan 削:xue 坃:xun 丫:ya 恹:yan 央:yang 幺:yao 倻:ye 一:yi 囙:yin 应:ying 哟:yo 佣:yong 优:you 込:yu 囦:yuan 曰:yue 晕:yun 帀:za 災:zai 兂:zan 匨:zang 傮:zao 则:ze 贼:zei 怎:zen 増:zeng 扎:zha 夈:zhai 枬:zhan 张:zhang 佋:zhao 蜇:zhe 贞:zhen 凧:zheng 之:zhi 中:zhong 州:zhou 朱:zhu 抓:zhua 跩:zhuai 专:zhuan 妆:zhuang 隹:zhui 宒:zhun 拙:zhuo 乲:zi 宗:zong 邹:zou 租:zu 钻:zuan 厜:zui 尊:zun 嘬:zuo'

const ZH_COLLATOR = new Intl.Collator('zh-CN')
const PINYIN_BOUNDARIES = PINYIN_BOUNDARIES_RAW
  .split(' ')
  .map((pair) => pair.split(':'))
  .sort((a, b) => ZH_COLLATOR.compare(a[0], b[0]))

const POLYPHONIC_SURNAME_OVERRIDES = Object.freeze({
  曾: 'zeng',
  单: 'shan',
  解: 'xie',
  查: 'zha',
  仇: 'qiu',
  区: 'ou',
  翟: 'zhai',
  朴: 'piao',
  乐: 'yue',
  任: 'ren',
  沈: 'shen',
  贾: 'jia',
  盖: 'ge',
  缪: 'miao',
  繁: 'po',
  纪: 'ji',
  柏: 'bai',
  华: 'hua',
  盛: 'sheng',
  席: 'xi',
  肖: 'xiao',
  丁: 'ding',
  齐: 'qi',
  宁: 'ning',
})

const COMMON_POLYPHONES = Object.freeze({
  长: ['chang', 'zhang'],
  乐: ['le', 'yue'],
  重: ['zhong', 'chong'],
  朝: ['zhao', 'chao'],
  茜: ['qian', 'xi'],
  娜: ['na', 'nuo'],
  澄: ['cheng', 'deng'],
  隽: ['jun', 'juan'],
  筠: ['yun', 'jun'],
  蔚: ['wei', 'yu'],
  柏: ['bai', 'bo'],
  曾: ['zeng', 'ceng'],
  单: ['dan', 'shan'],
  解: ['jie', 'xie'],
  思: ['si'],
})

const CJK_SINGLE_CHAR_RE = /^[\u4e00-\u9fa5]$/
const VALID_STAFF_NAME_RE = /^[\u4e00-\u9fa5]{2,4}$/
const MAX_STAFF_NAMES = 60

/** 获取单个常用汉字的无声调拼音（零依赖 ICU zh-CN 二分查表）。 */
export function getChineseCharPinyin(ch, isSurname = false) {
  if (!CJK_SINGLE_CHAR_RE.test(String(ch || ''))) return ''
  if (isSurname && POLYPHONIC_SURNAME_OVERRIDES[ch]) {
    return POLYPHONIC_SURNAME_OVERRIDES[ch]
  }
  let lo = 0
  let hi = PINYIN_BOUNDARIES.length - 1
  let ans = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (ZH_COLLATOR.compare(PINYIN_BOUNDARIES[mid][0], ch) <= 0) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return PINYIN_BOUNDARIES[ans]?.[1] || ''
}

function getCharPinyinCandidates(ch, isSurname = false) {
  const set = new Set()
  const primary = getChineseCharPinyin(ch, isSurname)
  if (primary) set.add(primary)
  if (isSurname) {
    const base = getChineseCharPinyin(ch, false)
    if (base) set.add(base)
  }
  const extra = COMMON_POLYPHONES[ch]
  if (extra) {
    for (const py of extra) set.add(py)
  }
  return set
}

function toFuzzyPinyin(py) {
  return String(py || '')
    .replace(/^zh/, 'z')
    .replace(/^ch/, 'c')
    .replace(/^sh/, 's')
    .replace(/ang$/, 'an')
    .replace(/eng$/, 'en')
    .replace(/ing$/, 'in')
}

function setsIntersect(a, b) {
  for (const item of a) {
    if (b.has(item)) return true
  }
  return false
}

/** 规范化在职员工姓名列表（仅保留 2–4 字中文姓名，去重限流，绝不落盘）。 */
export function normalizeActiveStaffNames(staffNames = []) {
  if (!Array.isArray(staffNames)) return []
  const seen = new Set()
  const result = []
  for (const raw of staffNames) {
    const name = String(raw ?? '').trim()
    if (!VALID_STAFF_NAME_RE.test(name) || seen.has(name)) continue
    seen.add(name)
    result.push(name)
    if (result.length >= MAX_STAFF_NAMES) break
  }
  return result
}

/** 在内存中合并基础品牌热词与当前在职员工姓名（控制总长度不超 maxChars）。 */
export function buildAsrHotwordPrompt(staffNames = [], { maxChars = 220 } = {}) {
  let prompt = ASR_HOTWORD_PROMPT
  const validNames = normalizeActiveStaffNames(staffNames)
  for (const name of validNames) {
    if (prompt.includes(name)) continue
    const next = `${prompt}、${name}`
    if (next.length > maxChars) break
    prompt = next
  }
  return prompt
}

const TIER1_DIRECT_RULES = Object.freeze([
  // 门店专名（日常无其他语义）
  { re: /(?:太古房|泰古坊|泰古房|太谷坊|太谷房|太鼓坊|台古坊|太古方)/g, to: '太古坊' },
  { re: /(?:关舍|观舍|馆舍|官社|关社|管舍)/g, to: '官舍' },
  { re: /(?:桐樱|通营|痛赢|通赢|彤盈|同盈|铜盈)/g, to: '通盈' },
  // 品牌与业务专名
  { re: /(?:十二样商店|12\s*羊商店|十二羊商店|12\s+样商店)/g, to: '12样商店' },
  { re: /(?:天意卡|甜艺卡|添意卡|甜易卡|甜益卡|甜亿卡|填意卡)/g, to: '甜意卡' },
  { re: /(?:急速盘点|极速盘店|极速判点|集速盘点|急速盘店)/g, to: '极速盘点' },
  { re: /档案管/g, to: '档案馆' },
  // 高频口味 / 商品 / 酒饮
  { re: /(?:树梅|数梅|竖梅)/g, to: '树莓' },
  { re: /(?:百乡果|白香果|摆香果)/g, to: '百香果' },
  { re: /(?:海岩焦糖|海盐交糖|海盐胶糖)/g, to: '海盐焦糖' },
  { re: /(?:生耶拿铁|生叶拿铁|圣椰拿铁)/g, to: '生椰拿铁' },
  { re: /(?:伯决茶|博爵茶|伯嚼茶)/g, to: '伯爵茶' },
  { re: /(?:太妃堂|太飞糖|泰妃糖)/g, to: '太妃糖' },
  { re: /(?:末莉花茶|莫莉花茶)/g, to: '茉莉花茶' },
  { re: /(?:原力杏仁|原利杏仁)/g, to: '原粒杏仁' },
  { re: /(?:爆酸兜|报酸豆)/g, to: '爆酸豆' },
  { re: /(?:泰奶麻鼠|泰奶麻书)/g, to: '泰奶麻薯' },
  { re: /(?:朗母葡萄|郎姆葡萄)/g, to: '朗姆葡萄' },
  { re: /佛手干威士忌/g, to: '佛手柑威士忌' },
  { re: /乌美威士忌/g, to: '乌梅威士忌' },
  { re: /紫酥威士忌/g, to: '紫苏威士忌' },
  { re: /樱华威士忌/g, to: '樱花威士忌' },
  { re: /(8|12|24)颗礼合/g, to: '$1颗礼盒' },
])

const SENTENCE_START_PREFIX_RE = /^(?:(?:嗨|嘿|你好|哈喽|请问|喂)[，,、\s]*)?$/

const TIER2_CONTEXT_RULES = Object.freeze([
  {
    re: /(?:布嘟|补度|步度|不度|布度|卜度|补嘟|捕度)/g,
    to: 'budu',
    sentenceAnchorRe: /(?:店|门店|甜品|小程序|档案馆|甜意卡|OS|糖|礼盒|补货|盘点|营收|营业额|调拨|商城|订单)/i,
  },
  {
    // 独立英文大小写归一化（绝不触碰 BUDU-BOX-12 / ord_budu 等 SKU 或内部 ID）
    re: /(?<![A-Za-z0-9_-])(?:Budu|BUDU)(?![A-Za-z0-9_-])/g,
    to: 'budu',
    alwaysAllow: true,
  },
  {
    re: /(?:又白|右白|幼白|友白|优白|游白|釉白|佑白|邮白)/g,
    to: '柚白',
    allowSentenceStart: true,
    nearbyAnchorRe: /(?:帮我|帮|查|看|统计|算|生成|导出|盘点|报损|调拨|问一下|告诉我|今天|昨天|本月|上周|小程序|营收|订单)/,
    windowChars: 10,
    rejectSuffixRe: /^又/,
  },
  {
    re: /(?:西丹|吸单|细单|溪单)/g,
    to: '西单',
    nearbyAnchorRe: /(?:店|门店|自提|盘点|库存|营收|营业额|调拨|排班|值班|报损|订单|快递)/,
    windowChars: 8,
    rejectPrefixRe: /明$/,
  },
  {
    re: /(?:超外|潮外|找外)/g,
    to: '朝外',
    nearbyAnchorRe: /(?:店|门店|自提|盘点|库存|营收|营业额|调拨|排班|值班|报损|订单)/,
    windowChars: 8,
    rejectSuffixRe: /^向/,
  },
  {
    re: /(?:森星|森兴|僧醒|森林醒)/g,
    to: '森醒',
    sentenceAnchorRe: /(?:威士忌|金酒|白兰地|MINI|酒|礼盒|青梅|樱花|紫苏|乌梅|佛手柑|盘点|库存|小程序|订单)/i,
  },
  {
    re: /(?:生桥|升巧|声巧|省巧)/g,
    to: '生巧',
    sentenceAnchorRe: /(?:92%|榛子|柚子|茉莉|抹茶|巧克力|盘点|库存|报损|盒|颗|箱|试吃|保存|礼盒)/,
  },
  {
    re: /(?:散堂|三糖|伞糖)/g,
    to: '散糖',
    sentenceAnchorRe: /(?:盘点|库存|赠品|袋|颗|箱|太妃|补货|报损|调拨|礼盒|分类)/,
  },
  {
    re: /(?:真子|针子|珍子|镇子|甄子)/g,
    to: '榛子',
    sentenceAnchorRe: /(?:生巧|巧|冰淇淋|太妃|糖|盘点|库存|箱|颗|盒|NO\.?\s*8|8号|八号|试吃|口味)/i,
  },
  {
    re: /(?:摩茶|末茶|莫茶)/g,
    to: '抹茶',
    sentenceAnchorRe: /(?:生巧|巧|冰淇淋|太妃|糖|盘点|库存|箱|颗|盒|NO\.?\s*7|7号|七号|试吃|口味)/i,
  },
])

const PROTECTED_LEXICON_RE =
  /(?:budu|柚白|北京官舍店|官舍店|官舍|太古坊|北京通盈中心店|通盈中心店|通盈|北京西单店|西单店|西单|北京朝外店|朝外店|朝外|12样商店|森醒|甜意卡|生巧|散糖|极速盘点|档案馆|太妃糖|英式伯爵茶|伯爵茶|泰式奶茶|海盐焦糖|生椰拿铁|茉莉花茶|原粒杏仁|爆酸豆|泰奶麻薯|朗姆葡萄|树莓|柠檬|百香果|橙子|抹茶|榛子|香草|巧克力|威士忌|冰淇淋|礼盒)/gi

const PROTECTED_COMPOUND_RE = /(?:历史记录|历史订单|历史数据|理事会)/g

const STAFF_CONTEXT_ANCHOR_RE =
  /(?:排班|值班|早班|晚班|通班|中班|班次|考勤|出勤|打卡|工时|工资|薪酬|薪资|人效|请假|调休|年假|病假|事假|提成|大单奖|补贴|发给|转给|交给|找一下|问一下|联系|员工|店员|同事|店长|上了|上几|休了|休息|调店|调到|入职|离职|报销|审批|人名|姓名)/g

const PERSON_SLOT_ADJACENT_RE =
  /(?:排班|值班|早班|晚班|通班|考勤|工资|薪酬|请假|提成|大单奖|补贴|发给|转给|交给|员工|店员|给|找|问|查|帮|的|和|与|、)/

const COMMON_WORD_STOPSET = new Set([
  '今天', '明天', '昨天', '本月', '上月', '本周', '上周', '最近', '一下', '一共', '全部', '合计',
  '汇总', '统计', '营收', '订单', '自提', '快递', '邮寄', '门店', '商品', '库存', '盘点', '报损',
  '调拨', '审批', '排班', '值班', '早班', '晚班', '通班', '考勤', '工资', '薪酬', '请假', '提成',
  '奖金', '补贴', '员工', '店长', '经理', '财务', '收银', '核对', '确认', '取消', '退款', '发货',
  '收货', '多少', '怎么', '什么', '可以', '没有', '不是', '就是', '这里', '那里', '大家', '自己',
  '时间', '地方', '工作', '问题', '情况', '意思', '理由', '原因', '方式', '开始', '结束', '完成',
  '成功', '失败', '正常', '异常', '历史', '理事', '记录', '详情', '列表', '明细', '报表', '文件',
  '表格', '营业', '销售', '实收', '优惠', '折扣', '赠品', '运费', '包邮', '现金', '微信', '支付',
  '支付宝', '银行', '账号', '密码', '权限', '系统', '助手', '语音', '转写', '录音', '客户', '顾客',
  '会员', '朋友', '同学', '老师', '老板', '同事', '个人', '人员', '人数', '人效', '成本', '利润',
  '收入', '支出', '费用', '报销', '发票', '税号', '证照', '合同', '质检', '品牌', '中心', '商店',
  '工厂', '仓库', '在途', '缺货', '预警', '提醒', '通知', '消息', '发给', '帮我', '查下', '看看',
  '告诉', '一起', '一个', '两个', '三个', '四个', '五个', '东西', '文章', '明白', '开心', '方面',
  '其实', '比较', '非常', '特别', '一般', '一直', '一定', '应该', '需要', '必须', '能够', '可能',
  '好像', '觉得', '认为', '知道', '清楚', '准确', '正确', '错误', '麻烦', '谢谢', '您好', '你好',
  '好的', '没问题', '有没有', '怎么样', '为什么', '多少钱', '历史记录', '理事会', '历史订单',
])

function markProtectedIndices(text, re, mask) {
  const regex = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
  let m
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex += 1
      continue
    }
    for (let i = m.index; i < m.index + m[0].length; i += 1) {
      mask[i] = 1
    }
  }
}

function correctDynamicStaffNames(inputText, staffNames) {
  const validNames = normalizeActiveStaffNames(staffNames)
  if (validNames.length === 0 || !inputText) {
    return { text: inputText, staffNameHits: 0 }
  }

  const nameSet = new Set(validNames)
  const profilesByLength = new Map()
  for (const name of validNames) {
    const chars = [...name]
    const exactSets = chars.map((ch, idx) => getCharPinyinCandidates(ch, idx === 0))
    const fuzzySets = exactSets.map((set) => {
      const fz = new Set()
      for (const py of set) fz.add(toFuzzyPinyin(py))
      return fz
    })
    if (!profilesByLength.has(chars.length)) profilesByLength.set(chars.length, [])
    profilesByLength.get(chars.length).push({ name, chars, exactSets, fuzzySets })
  }

  const protectedMask = new Uint8Array(inputText.length)
  markProtectedIndices(inputText, PROTECTED_LEXICON_RE, protectedMask)
  markProtectedIndices(inputText, PROTECTED_COMPOUND_RE, protectedMask)
  markProtectedIndices(inputText, STAFF_CONTEXT_ANCHOR_RE, protectedMask)

  const hasSentenceAnchor = new RegExp(STAFF_CONTEXT_ANCHOR_RE.source).test(inputText)
  let staffNameHits = 0
  let out = ''
  let lastIndex = 0
  const runRe = /[\u4e00-\u9fa5]+/g
  let runMatch

  while ((runMatch = runRe.exec(inputText)) !== null) {
    const runStart = runMatch.index
    const runText = runMatch[0]
    out += inputText.slice(lastIndex, runStart)

    let pos = 0
    while (pos < runText.length) {
      let replaced = false
      const maxLen = Math.min(4, runText.length - pos)

      for (let len = maxLen; len >= 2; len -= 1) {
        const profiles = profilesByLength.get(len)
        if (!profiles) continue

        let isProtected = false
        for (let k = runStart + pos; k < runStart + pos + len; k += 1) {
          if (protectedMask[k]) {
            isProtected = true
            break
          }
        }
        if (isProtected) continue

        const cand = runText.slice(pos, pos + len)
        if (nameSet.has(cand)) {
          out += cand
          pos += len
          replaced = true
          break
        }

        const candChars = [...cand]
        const candExactSets = candChars.map((ch, idx) => getCharPinyinCandidates(ch, idx === 0))
        const candFuzzySets = candExactSets.map((set) => {
          const fz = new Set()
          for (const py of set) fz.add(toFuzzyPinyin(py))
          return fz
        })

        const exactMatches = []
        const nearMatches = []
        for (const p of profiles) {
          let allExact = true
          let allFuzzy = true
          let hasExactAnchor = false
          for (let i = 0; i < len; i += 1) {
            const exactHit = candChars[i] === p.chars[i] || setsIntersect(candExactSets[i], p.exactSets[i])
            if (exactHit) {
              hasExactAnchor = true
            } else {
              allExact = false
            }
            if (!setsIntersect(candFuzzySets[i], p.fuzzySets[i])) {
              allFuzzy = false
              break
            }
          }
          if (allExact) exactMatches.push(p.name)
          else if (allFuzzy && hasExactAnchor) nearMatches.push(p.name)
        }

        const isExact = exactMatches.length > 0
        const candidates = isExact ? exactMatches : nearMatches
        // 若出现多名同音/近音在职员工，保守跳过不瞎猜
        if (candidates.length !== 1) continue

        const isCommonWord = COMMON_WORD_STOPSET.has(cand)
        if ((len === 2 || !isExact || isCommonWord) && !hasSentenceAnchor) {
          continue
        }
        if (isCommonWord) {
          if (!isExact) continue
          const beforeNear = inputText.slice(Math.max(0, runStart + pos - 4), runStart + pos)
          const afterNear = inputText.slice(runStart + pos + len, Math.min(inputText.length, runStart + pos + len + 4))
          if (!PERSON_SLOT_ADJACENT_RE.test(beforeNear) && !PERSON_SLOT_ADJACENT_RE.test(afterNear)) {
            continue
          }
        }

        out += candidates[0]
        staffNameHits += 1
        pos += len
        replaced = true
        break
      }

      if (!replaced) {
        out += runText[pos]
        pos += 1
      }
    }

    lastIndex = runStart + runText.length
  }

  out += inputText.slice(lastIndex)
  return { text: out, staffNameHits }
}

/**
 * 对 ASR 转写文本执行零延迟确定性品牌词与动态在职员工姓名纠偏。
 * Tier 3 红线：绝不改写独立数字、小数、日期、单号、SKU 编码。
 */
export function postProcessAsrTranscript(rawText, { staffNames = [] } = {}) {
  const input = String(rawText ?? '').trim()
  if (!input) {
    return { text: '', lexiconHits: 0, staffNameHits: 0 }
  }

  let text = input
  let lexiconHits = 0

  for (const rule of TIER1_DIRECT_RULES) {
    text = text.replace(rule.re, (match) => {
      const replaced = match.replace(new RegExp(rule.re.source), rule.to)
      if (replaced !== match) lexiconHits += 1
      return replaced
    })
  }

  for (const rule of TIER2_CONTEXT_RULES) {
    const sourceText = text
    text = sourceText.replace(rule.re, (match, offset) => {
      if (rule.rejectPrefixRe) {
        const before = sourceText.slice(0, offset)
        if (rule.rejectPrefixRe.test(before)) return match
      }
      if (rule.rejectSuffixRe) {
        const after = sourceText.slice(offset + match.length)
        if (rule.rejectSuffixRe.test(after)) return match
      }

      let allowed = Boolean(rule.alwaysAllow)
      if (!allowed && rule.allowSentenceStart) {
        const prefix = sourceText.slice(0, offset)
        if (SENTENCE_START_PREFIX_RE.test(prefix)) allowed = true
      }
      if (!allowed && rule.nearbyAnchorRe) {
        const win = rule.windowChars ?? 10
        const around = sourceText.slice(Math.max(0, offset - win), offset + match.length + win)
        if (rule.nearbyAnchorRe.test(around)) allowed = true
      }
      if (!allowed && rule.sentenceAnchorRe) {
        if (rule.sentenceAnchorRe.test(sourceText)) allowed = true
      }

      if (!allowed || match === rule.to) return match
      lexiconHits += 1
      return rule.to
    })
  }

  const staffRes = correctDynamicStaffNames(text, staffNames)
  return {
    text: staffRes.text,
    lexiconHits,
    staffNameHits: staffRes.staffNameHits,
  }
}
