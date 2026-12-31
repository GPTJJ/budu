import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import {
  ASR_HOTWORD_PROMPT,
  buildAsrHotwordPrompt,
  getChineseCharPinyin,
  postProcessAsrTranscript,
} from '../server/ai-asr-lexicon.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'

const FAKE_KEY = 'sk-test-fake-asr-lexicon-key'

function buildTinyWavBuffer(dataBytes = 512) {
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(16000, 24)
  buf.writeUInt32LE(32000, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

async function withServer(router, userResolver, fn) {
  const app = express()
  app.use((req, _res, next) => {
    const u = userResolver(req)
    if (u) req.user = u
    next()
  })
  app.use('/api/v2', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('ASR 热词 prompt 包含核心品牌/门店/口味词', () => {
  for (const term of ['budu', '柚白', '官舍店', '太古坊', '通盈中心店', '12样商店', '森醒', '甜意卡', '生巧', '散糖', '极速盘点']) {
    assert.ok(ASR_HOTWORD_PROMPT.includes(term), `missing hotword: ${term}`)
  }
})

test('Tier 1 直纠：门店专名、品牌业务词、高频口味/酒饮/礼盒', () => {
  const r1 = postProcessAsrTranscript('查一下太古房、关舍和桐樱昨天天意卡核销')
  assert.equal(r1.text, '查一下太古坊、官舍和通盈昨天甜意卡核销')
  assert.equal(r1.lexiconHits, 4)

  const r2 = postProcessAsrTranscript('十二样商店的12羊商店今天急速盘点一下树梅、百乡果、海岩焦糖、生耶拿铁和伯决茶')
  assert.equal(r2.text, '12样商店的12样商店今天极速盘点一下树莓、百香果、海盐焦糖、生椰拿铁和伯爵茶')
  assert.ok(r2.lexiconHits >= 8)

  const r3 = postProcessAsrTranscript('佛手干威士忌、乌美威士忌、紫酥威士忌、樱华威士忌、太妃堂、末莉花茶、原力杏仁、爆酸兜、泰奶麻鼠、朗母葡萄、12颗礼合和档案管')
  assert.equal(r3.text, '佛手柑威士忌、乌梅威士忌、紫苏威士忌、樱花威士忌、太妃糖、茉莉花茶、原粒杏仁、爆酸豆、泰奶麻薯、朗姆葡萄、12颗礼盒和档案馆')
  assert.equal(r3.lexiconHits, 12)
})

test('Tier 2 上下文锚词纠偏：正例精准命中', () => {
  assert.equal(postProcessAsrTranscript('又白帮我查一下今天的订单').text, '柚白帮我查一下今天的订单')
  assert.equal(postProcessAsrTranscript('你好，右白，统计一下本周营收').text, '你好，柚白，统计一下本周营收')
  assert.equal(postProcessAsrTranscript('布嘟甜品小程序本月营业额多少').text, 'budu甜品小程序本月营业额多少')
  assert.equal(postProcessAsrTranscript('查一下 Budu 和 BUDU 门店的汇总').text, '查一下 budu 和 budu 门店的汇总')
  assert.equal(postProcessAsrTranscript('西丹店和超外店昨天自提盘点').text, '西单店和朝外店昨天自提盘点')
  assert.equal(postProcessAsrTranscript('森星MINI青梅威士忌库存还剩多少').text, '森醒MINI青梅威士忌库存还剩多少')
  assert.equal(postProcessAsrTranscript('92%生桥报损2盒，散堂盘点3箱').text, '92%生巧报损2盒，散糖盘点3箱')
  assert.equal(postProcessAsrTranscript('NO.8真子和NO.7摩茶各加1箱').text, 'NO.8榛子和NO.7抹茶各加1箱')
})

test('Tier 2 防误伤：普通句子与歧义词零误伤', () => {
  const unchanged = [
    '皮肤又白又嫩',
    '又白又胖的小朋友',
    '查看明细单金额是否正确',
    '今天超外向的客人很多',
    '路过一座生桥去看风景',
    '散堂之后回家休息',
    '电影里的森星角色很酷',
    '真子去旅游了',
    '不要不度过这个周末',
    '路边摩茶摊排队很长',
  ]
  for (const sentence of unchanged) {
    const res = postProcessAsrTranscript(sentence)
    assert.equal(res.text, sentence, `should not mutate: ${sentence}`)
    assert.equal(res.lexiconHits, 0, `expected 0 hits for: ${sentence}`)
  }
})

test('Tier 3 硬红线：不改写数字、小数、日期、单号与 SKU 编码', () => {
  const input = '2026-12-31 单号 ORD-20261231-0098 实收 3985.50 元，SKU BUDU-BOX-12，共 30 笔'
  const res = postProcessAsrTranscript(input)
  assert.equal(res.text, input)
  assert.equal(res.lexiconHits, 0)
})

test('/api/v2/ai/transcribe：透传 prompt、执行纠偏、审计仅记 lexiconHits 且支持 400 自动降级', async () => {
  const devUser = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }

  // 1. 正常路径：透传 prompt，纠偏返回文本，审计记录 lexiconHits 且零原文
  {
    const audits = []
    const upstreamPrompts = []
    const rawTranscript = '又白帮我查太古房昨天天意卡核销'
    const router = createAiAssistantRouter({
      env: { AI_ASSISTANT_ENABLED: '1', DEEPSEEK_API_KEY: FAKE_KEY, DEEPSEEK_BASE_URL: 'https://api.deepseek.com' },
      emitAudit: (entry) => audits.push(entry),
      fetchImpl: async (_url, init) => {
        upstreamPrompts.push(init.body?.get?.('prompt') || null)
        return new Response(JSON.stringify({ text: rawTranscript }), { status: 200 })
      },
    })

    await withServer(router, () => devUser, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v2/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: buildTinyWavBuffer(512),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.text, '柚白帮我查太古坊昨天甜意卡核销')
    })

    assert.equal(upstreamPrompts.length, 1)
    assert.equal(upstreamPrompts[0], ASR_HOTWORD_PROMPT)
    const okAudit = audits.find((a) => a.action === 'transcribe' && a.status === 'ok')
    assert.equal(okAudit.lexiconHits, 3)
    assert.equal(okAudit.promptFallback, undefined)
    assert.equal(JSON.stringify(audits).includes(rawTranscript), false)
    assert.equal(JSON.stringify(audits).includes('太古坊'), false)
  }

  // 2. 上游返回 400 时：自动降级为不带 prompt 重试 1 次，并记录 promptFallback: true
  {
    const audits = []
    const seenPrompts = []
    const router = createAiAssistantRouter({
      env: { AI_ASSISTANT_ENABLED: '1', DEEPSEEK_API_KEY: FAKE_KEY, DEEPSEEK_BASE_URL: 'https://api.deepseek.com' },
      emitAudit: (entry) => audits.push(entry),
      fetchImpl: async (_url, init) => {
        const promptVal = init.body?.get?.('prompt') || null
        seenPrompts.push(promptVal)
        if (promptVal) {
          return new Response(JSON.stringify({ error: 'unsupported field prompt' }), { status: 400 })
        }
        return new Response(JSON.stringify({ text: '关舍店急速盘点树梅' }), { status: 200 })
      },
    })

    await withServer(router, () => devUser, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v2/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: buildTinyWavBuffer(512),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.text, '官舍店极速盘点树莓')
    })

    assert.deepEqual(seenPrompts, [ASR_HOTWORD_PROMPT, null])
    const okAudit = audits.find((a) => a.action === 'transcribe' && a.status === 'ok')
    assert.equal(okAudit.promptFallback, true)
    assert.equal(okAudit.lexiconHits, 3)
  }
})

test('零依赖汉字拼音查询：常用姓氏、lv/nv 与多音姓氏', () => {
  assert.equal(getChineseCharPinyin('张'), 'zhang')
  assert.equal(getChineseCharPinyin('章'), 'zhang')
  assert.equal(getChineseCharPinyin('李'), 'li')
  assert.equal(getChineseCharPinyin('理'), 'li')
  assert.equal(getChineseCharPinyin('陈'), 'chen')
  assert.equal(getChineseCharPinyin('程'), 'cheng')
  assert.equal(getChineseCharPinyin('吕'), 'lv')
  assert.equal(getChineseCharPinyin('律'), 'lv')
  assert.equal(getChineseCharPinyin('陆'), 'lu')
  assert.equal(getChineseCharPinyin('女'), 'nv')
  assert.equal(getChineseCharPinyin('努'), 'nu')
  assert.equal(getChineseCharPinyin('曾', true), 'zeng')
  assert.equal(getChineseCharPinyin('曾', false), 'ceng')
})

test('buildAsrHotwordPrompt：仅内存中合并去重 2-4 字虚构姓名并遵守 maxChars 上限', () => {
  const merged = buildAsrHotwordPrompt(['张三', '李四', '张三', 'a', '123', '王小明', '超长五个字姓名'])
  assert.ok(merged.startsWith(ASR_HOTWORD_PROMPT))
  assert.ok(merged.includes('张三'))
  assert.ok(merged.includes('李四'))
  assert.ok(merged.includes('王小明'))
  assert.equal(merged.includes('超长五个字姓名'), false)
  assert.equal(merged.includes('123'), false)
  assert.equal(merged.split('张三').length - 1, 1)

  const capped = buildAsrHotwordPrompt(['张三', '李四', '王小明'], { maxChars: ASR_HOTWORD_PROMPT.length + 4 })
  assert.ok(capped.length <= ASR_HOTWORD_PROMPT.length + 4)
})

test('动态在职员工姓名同音/近音纠偏：纯假名正例命中与混合品牌词', () => {
  const staff = ['张三', '李四', '王小明', '陈晓宇', '林思琪', '吕文博', '曾庆华']

  const t1 = postProcessAsrTranscript('章三明天上早班', { staffNames: staff })
  assert.equal(t1.text, '张三明天上早班')
  assert.equal(t1.staffNameHits, 1)

  const t2 = postProcessAsrTranscript('发给理四的工资提成', { staffNames: staff })
  assert.equal(t2.text, '发给李四的工资提成')
  assert.equal(t2.staffNameHits, 1)

  const t3 = postProcessAsrTranscript('给王晓明排个通班', { staffNames: staff })
  assert.equal(t3.text, '给王小明排个通班')
  assert.equal(t3.staffNameHits, 1)

  const t4 = postProcessAsrTranscript('陈小雨今天考勤如何', { staffNames: staff })
  assert.equal(t4.text, '陈晓宇今天考勤如何')
  assert.equal(t4.staffNameHits, 1)

  const t5 = postProcessAsrTranscript('程晓宇本月大单奖多少', { staffNames: staff })
  assert.equal(t5.text, '陈晓宇本月大单奖多少')
  assert.equal(t5.staffNameHits, 1)

  const t6 = postProcessAsrTranscript('凌思琪今天请假了吗', { staffNames: staff })
  assert.equal(t6.text, '林思琪今天请假了吗')
  assert.equal(t6.staffNameHits, 1)

  const t7 = postProcessAsrTranscript('层庆华本月工资和律文博今天值班', { staffNames: staff })
  assert.equal(t7.text, '曾庆华本月工资和吕文博今天值班')
  assert.equal(t7.staffNameHits, 2)

  // 品牌词 + 员工名同句混合纠偏
  const t8 = postProcessAsrTranscript('又白帮我查关舍店王晓明本月提成', { staffNames: staff })
  assert.equal(t8.text, '柚白帮我查官舍店王小明本月提成')
  assert.equal(t8.lexiconHits, 2)
  assert.equal(t8.staffNameHits, 1)
})

test('动态在职员工姓名防误伤：无锚词、高频词、品牌/门店词冲突、歧义与数字/单号', () => {
  const staff = ['张三', '李四', '官宇', '太古', '王小明', '汪晓明']

  // 2 字同音但无排班/考勤等锚词 -> 零误伤
  const n1 = postProcessAsrTranscript('读一下这本书的章三章节', { staffNames: staff })
  assert.equal(n1.text, '读一下这本书的章三章节')
  assert.equal(n1.staffNameHits, 0)

  // 固定高频词与业务词 -> 零误伤
  for (const s of ['查一下历史订单记录', '查一下理事会通知', '本月营收和工资明细']) {
    const res = postProcessAsrTranscript(s, { staffNames: staff })
    assert.equal(res.text, s, `should not mutate: ${s}`)
    assert.equal(res.staffNameHits, 0)
  }

  // 品牌/门店保护：即使虚构员工名与门店字重叠，绝不改写门店专名
  const n2 = postProcessAsrTranscript('官舍店今天排班和太古坊今天请假', { staffNames: staff })
  assert.equal(n2.text, '官舍店今天排班和太古坊今天请假')
  assert.equal(n2.staffNameHits, 0)

  // 多名同音/近音员工并存 -> 歧义跳过不瞎猜
  const n3 = postProcessAsrTranscript('给王晓明排早班', { staffNames: staff })
  assert.equal(n3.text, '给王晓明排早班')
  assert.equal(n3.staffNameHits, 0)

  // Tier 3：数字、日期、单号、SKU 绝不改写
  const n4 = postProcessAsrTranscript('2026-12-31 单号 ORD-9981 工资 3985.50 元，BUDU-BOX-12', { staffNames: staff })
  assert.equal(n4.text, '2026-12-31 单号 ORD-9981 工资 3985.50 元，BUDU-BOX-12')
  assert.equal(n4.staffNameHits, 0)
})

test('/api/v2/ai/transcribe 动态员工姓名：5 分钟 TTL 缓存、DB 失败降级与审计零原文', async () => {
  const devUser = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }

  // 1. 5 分钟 TTL 缓存 + 审计仅记录 staffNameHits（零姓名、零原文）
  {
    let clock = 1_700_000_000_000
    let loaderCalls = 0
    const audits = []
    const seenPrompts = []
    const router = createAiAssistantRouter({
      env: { AI_ASSISTANT_ENABLED: '1', DEEPSEEK_API_KEY: FAKE_KEY, DEEPSEEK_BASE_URL: 'https://api.deepseek.com' },
      nowMs: () => clock,
      emitAudit: (entry) => audits.push(entry),
      loadActiveStaffNames: async () => {
        loaderCalls += 1
        return ['王小明', '林思琪']
      },
      fetchImpl: async (_url, init) => {
        seenPrompts.push(init.body?.get?.('prompt') || '')
        return new Response(JSON.stringify({ text: '给王晓明排明天早班' }), { status: 200 })
      },
    })

    await withServer(router, () => devUser, async (baseUrl) => {
      // 第 1 次加载
      const r1 = await fetch(`${baseUrl}/api/v2/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: buildTinyWavBuffer(512),
      })
      assert.equal(r1.status, 200)
      assert.equal((await r1.json()).text, '给王小明排明天早班')

      // 2 分钟内第 2 次命中缓存
      clock += 2 * 60 * 1000
      const r2 = await fetch(`${baseUrl}/api/v2/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: buildTinyWavBuffer(512),
      })
      assert.equal(r2.status, 200)
      assert.equal(loaderCalls, 1)

      // 超过 5 分钟 TTL 后刷新
      clock += 4 * 60 * 1000
      const r3 = await fetch(`${baseUrl}/api/v2/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: buildTinyWavBuffer(512),
      })
      assert.equal(r3.status, 200)
      assert.equal(loaderCalls, 2)
    })

    assert.ok(seenPrompts[0].includes('王小明'))
    assert.ok(seenPrompts[0].includes('林思琪'))
    const okAudit = audits.find((a) => a.action === 'transcribe' && a.status === 'ok')
    assert.equal(okAudit.staffNameHits, 1)
    const auditRaw = JSON.stringify(audits)
    assert.equal(auditRaw.includes('王小明'), false)
    assert.equal(auditRaw.includes('王晓明'), false)
    assert.equal(auditRaw.includes('林思琪'), false)
  }

  // 2. DB 失败时静默降级为空数组，绝不阻塞或打挂语音转写
  {
    const audits = []
    const router = createAiAssistantRouter({
      env: { AI_ASSISTANT_ENABLED: '1', DEEPSEEK_API_KEY: FAKE_KEY, DEEPSEEK_BASE_URL: 'https://api.deepseek.com' },
      emitAudit: (entry) => audits.push(entry),
      loadActiveStaffNames: async () => {
        throw new Error('DB_CONNECTION_LOST')
      },
      fetchImpl: async () => new Response(JSON.stringify({ text: '关舍店王晓明早班' }), { status: 200 }),
    })

    await withServer(router, () => devUser, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v2/ai/transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: buildTinyWavBuffer(512),
      })
      assert.equal(res.status, 200)
      const body = await res.json()
      assert.equal(body.text, '官舍店王晓明早班') // 品牌词照常纠偏，不报错
    })

    const okAudit = audits.find((a) => a.action === 'transcribe' && a.status === 'ok')
    assert.equal(okAudit.lexiconHits, 1)
    assert.equal(okAudit.staffNameHits, 0)
  }
})
