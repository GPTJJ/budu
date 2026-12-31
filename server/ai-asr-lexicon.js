// budu 品牌专用词 ASR 双层识别与确定性后处理纠偏模块（零 LLM 延迟、纯规则）。
// 审计日志仅记录 lexiconHits 命中次数，严禁记录转写原文、音频或任何 PII。

export const ASR_HOTWORD_PROMPT =
  'budu、柚白、官舍店、太古坊、通盈中心店、西单店、朝外店、12样商店、森醒、甜意卡、生巧、散糖、极速盘点、太妃糖、树莓、百香果、英式伯爵茶、泰式奶茶、抹茶、榛子、海盐焦糖、生椰拿铁、茉莉花茶、原粒杏仁、爆酸豆、泰奶麻薯'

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

/**
 * 对 ASR 转写文本执行零延迟确定性品牌词纠偏。
 * Tier 3 红线：绝不改写独立数字、小数、日期、单号、SKU 编码或人名。
 */
export function postProcessAsrTranscript(rawText) {
  const input = String(rawText ?? '').trim()
  if (!input) {
    return { text: '', lexiconHits: 0 }
  }

  let text = input
  let lexiconHits = 0

  for (const rule of TIER1_DIRECT_RULES) {
    text = text.replace(rule.re, (match, ...args) => {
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

  return { text, lexiconHits }
}
