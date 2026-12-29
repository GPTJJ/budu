// 柚白 Sprint 4 · 批次 2 企业微信 1 对 1 机器人全量单测：
// 1. AI_WECOM_BOT_ENABLED=false 默认关闭静默回 200 success，零 LLM 调用、零主动回复。
// 2. 无效签名 (timingSafeEqual)、超时 timestamp (±300s)、receiveId 不符全部拒绝 403。
// 3. 携带 <ChatId> 群聊报文静默回 200 success 丢弃，零 LLM 调用、零回复。
// 4. 非 dh 白名单发送人静默回 200 success 丢弃，零 LLM 调用、零回复、零信息泄露。
// 5. MsgId 10 分钟 TTL 幂等去重（企微 3 次重试仅执行 1 次）。
// 6. POST /api/v2/wechat/recv 立即返回 200 success，后台异步完成 AI 调用与单人主动回复。
// 7. 非 text 类型（image/voice）返回友好提示，零 LLM 调用。
// 8. 独立持久化会话固定标题「企微 · 柚白 1对1」，不打断 Web 会话，发送「新对话」/「重置对话」重置上下文。
// 9. splitWecomTextChunks 与 sendWecomAppText 超 2000 字节 UTF-8 安全分段，硬拦截非 dh / 群发 / @all。
// 10. 触发 propose_* 写入提案仅发摘要 + textcard 深链（微信端零直写、绝不调用群 webhook）。
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import express from 'express'
import http from 'node:http'
import {
  createWecomRecvRouter,
  decryptWecomMsg,
  isWecomTimestampFresh,
  verifyWecomSignature,
  wecomSign,
} from '../server/wechat-bind.js'
import {
  WECOM_CONVERSATION_TITLE,
  buildProposalWecomCard,
  createMsgIdDeduper,
  createWecomBotHandler,
  parseWecomXml,
} from '../server/ai-wecom-bot.js'
import {
  _resetWechatTokenCaches,
  sendWecomAppText,
  splitWecomTextChunks,
} from '../server/notification-center.js'
import { createAiAssistantRouter } from '../server/ai-assistant.js'
import { normalizeAccountPermissions } from '../shared/accountPermissions.js'

const TOKEN = 'test-wecom-token-001'
const AES_KEY = '485ZsDsNMczLjxyCwWT2P3YIwayesGyq41oFVf2daii'
const CORP_ID = 'ww-test-corp-budu'

function encryptWecomMsg(encodingAESKey, msgText, receiveId = CORP_ID) {
  const aesKey = Buffer.from(`${encodingAESKey}=`, 'base64')
  const iv = aesKey.subarray(0, 16)
  const random = crypto.randomBytes(16)
  const msgBuf = Buffer.from(msgText, 'utf8')
  const msgLen = Buffer.alloc(4)
  msgLen.writeUInt32BE(msgBuf.length, 0)
  const raw = Buffer.concat([random, msgLen, msgBuf, Buffer.from(receiveId, 'utf8')])
  const pad = 32 - (raw.length % 32)
  const padded = Buffer.concat([raw, Buffer.alloc(pad, pad)])
  const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64')
}

function buildEncryptedXml({ msgXml, receiveId = CORP_ID, token = TOKEN, timestamp, nonce = 'nonce01' }) {
  const encrypt = encryptWecomMsg(AES_KEY, msgXml, receiveId)
  const sig = wecomSign(token, String(timestamp), nonce, encrypt)
  const outerXml = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><Encrypt><![CDATA[${encrypt}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>`
  return { outerXml, sig, encrypt }
}

function buildTextMsgXml({ from = 'dh', content = '昨天营收多少', msgId = 'm-1', msgType = 'text', chatId = '' }) {
  return [
    '<xml>',
    `<ToUserName><![CDATA[${CORP_ID}]]></ToUserName>`,
    `<FromUserName><![CDATA[${from}]]></FromUserName>`,
    `<CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>`,
    `<MsgType><![CDATA[${msgType}]]></MsgType>`,
    `<Content><![CDATA[${content}]]></Content>`,
    `<MsgId>${msgId}</MsgId>`,
    ...(chatId ? [`<ChatId><![CDATA[${chatId}]]></ChatId>`] : []),
    '<AgentID>1000002</AgentID>',
    '</xml>',
  ].join('')
}

function makeDevUser() {
  return {
    id: 'u-dev-dh',
    username: 'budu',
    displayName: 'budu',
    role: 'developer',
    status: 'active',
    storeKeys: ['tongying'],
    bindingComplete: true,
    permissions: normalizeAccountPermissions({ aiAssistant: true }, 'developer', false),
  }
}

async function startRecvServer(router) {
  const app = express()
  app.use('/api/v2/wechat/recv', router)
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function withEnv(patch, fn) {
  const prev = {}
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = String(v)
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('安全校验：timingSafeEqual 验签、timestamp ±300s 窗口、receiveId 强校验与 XML 解析防 XXE', () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const nowSec = Math.floor(now / 1000)

  assert.equal(isWecomTimestampFresh(nowSec, now, 300), true)
  assert.equal(isWecomTimestampFresh(nowSec - 299, now, 300), true)
  assert.equal(isWecomTimestampFresh(nowSec - 301, now, 300), false)
  assert.equal(isWecomTimestampFresh(nowSec + 305, now, 300), false)
  assert.equal(isWecomTimestampFresh('bad-ts', now, 300), false)

  const enc = encryptWecomMsg(AES_KEY, '<xml><MsgType>text</MsgType></xml>', CORP_ID)
  const validSig = wecomSign(TOKEN, String(nowSec), 'n1', enc)
  assert.equal(verifyWecomSignature(TOKEN, String(nowSec), 'n1', enc, validSig), true)
  assert.equal(verifyWecomSignature(TOKEN, String(nowSec), 'n1', enc, `${validSig}0`), false)
  assert.equal(verifyWecomSignature(TOKEN, String(nowSec), 'n1', enc, 'a'.repeat(validSig.length)), false)

  assert.equal(decryptWecomMsg(AES_KEY, enc, { expectedReceiveId: CORP_ID }), '<xml><MsgType>text</MsgType></xml>')
  assert.throws(() => decryptWecomMsg(AES_KEY, enc, { expectedReceiveId: 'ww-other-corp' }), /receiveId mismatch/)

  const parsed = parseWecomXml('<!DOCTYPE foo [<!ENTITY xxe "bad">]><xml><Content>&xxe;</Content></xml>')
  assert.deepEqual(parsed, {})
})

test('开关关闭 / 签名篡改 / 超时 timestamp / receiveId 不符 / 群聊 ChatId / 非 dh 全部拦截', async () => {
  const now = Date.parse('2026-12-29T08:00:00Z')
  const nowSec = Math.floor(now / 1000)
  let aiCalls = 0
  const sentTexts = []
  const audits = []

  const botDisabled = createWecomBotHandler({
    env: { AI_WECOM_BOT_ENABLED: 'false' },
    getBinding: () => ({ username: 'budu', userId: 'dh' }),
    runAiChatTurn: async () => { aiCalls += 1; return { reply: 'nope' } },
    sendText: async (m) => { sentTexts.push(m) },
    emitAudit: (e) => audits.push(e),
    nowMs: () => now,
  })
  const disabledRes = botDisabled.handleIncomingDecryptedXml(buildTextMsgXml({ from: 'dh', msgId: 'd-1' }))
  assert.equal(disabledRes.accepted, false)
  assert.equal(disabledRes.reason, 'bot_disabled')
  assert.equal(aiCalls, 0)
  assert.equal(sentTexts.length, 0)

  const botEnabled = createWecomBotHandler({
    env: { AI_WECOM_BOT_ENABLED: 'true' },
    getBinding: () => ({ username: 'budu', userId: 'dh' }),
    getUserByUsername: async () => makeDevUser(),
    runAiChatTurn: async () => { aiCalls += 1; return { reply: 'ok' } },
    sendText: async (m) => { sentTexts.push(m) },
    emitAudit: (e) => audits.push(e),
    nowMs: () => now,
  })
  const router = createWecomRecvRouter({
    getRecvConfig: () => ({ token: TOKEN, aesKey: AES_KEY }),
    getCorpId: () => CORP_ID,
    botHandler: botEnabled,
    nowMs: () => now,
  })
  const srv = await startRecvServer(router)
  try {
    // 1) 无效签名 -> 403
    const badSigPkg = buildEncryptedXml({ msgXml: buildTextMsgXml({ from: 'dh', msgId: 'm-bad-sig' }), timestamp: nowSec })
    const rBadSig = await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=deadbeef&timestamp=${nowSec}&nonce=nonce01`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: badSigPkg.outerXml,
    })
    assert.equal(rBadSig.status, 403)

    // 2) 超时 timestamp -> 403
    const oldTs = nowSec - 600
    const oldPkg = buildEncryptedXml({ msgXml: buildTextMsgXml({ from: 'dh', msgId: 'm-old-ts' }), timestamp: oldTs })
    const rOld = await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=${oldPkg.sig}&timestamp=${oldTs}&nonce=nonce01`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: oldPkg.outerXml,
    })
    assert.equal(rOld.status, 403)

    // 3) receiveId 不符 -> 403
    const badCorpPkg = buildEncryptedXml({ msgXml: buildTextMsgXml({ from: 'dh', msgId: 'm-bad-corp' }), receiveId: 'ww-evil-corp', timestamp: nowSec })
    const rBadCorp = await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=${badCorpPkg.sig}&timestamp=${nowSec}&nonce=nonce01`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: badCorpPkg.outerXml,
    })
    assert.equal(rBadCorp.status, 403)

    // 4) 群聊 ChatId -> 200 success 静默丢弃
    const grpPkg = buildEncryptedXml({ msgXml: buildTextMsgXml({ from: 'dh', chatId: 'wr-group-001', msgId: 'm-grp' }), timestamp: nowSec })
    const rGrp = await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=${grpPkg.sig}&timestamp=${nowSec}&nonce=nonce01`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: grpPkg.outerXml,
    })
    assert.equal(rGrp.status, 200)
    assert.equal(await rGrp.text(), 'success')

    // 5) 非 dh -> 200 success 静默丢弃
    const otherPkg = buildEncryptedXml({ msgXml: buildTextMsgXml({ from: 'someone_else', msgId: 'm-other' }), timestamp: nowSec })
    const rOther = await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=${otherPkg.sig}&timestamp=${nowSec}&nonce=nonce01`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: otherPkg.outerXml,
    })
    assert.equal(rOther.status, 200)
    assert.equal(await rOther.text(), 'success')

    assert.equal(aiCalls, 0)
    assert.equal(sentTexts.length, 0)
    assert.ok(audits.some((a) => a.reason === 'group_chat_forbidden'))
    assert.ok(audits.some((a) => a.reason === 'sender_not_allowed'))
  } finally {
    await srv.close()
  }
})

test('MsgId 幂等去重 + 立即回 200 success 后异步执行 + 非 text 提示 + 独立会话与「新对话」重置', async () => {
  let now = Date.parse('2026-12-29T08:00:00Z')
  const nowSec = Math.floor(now / 1000)
  const deduper = createMsgIdDeduper({ ttlMs: 10 * 60 * 1000, maxEntries: 5, nowMs: () => now })
  assert.equal(deduper.claim('dup-1'), true)
  assert.equal(deduper.claim('dup-1'), false)
  now += 10 * 60 * 1000 + 1
  assert.equal(deduper.claim('dup-1'), true)

  const seenCalls = []
  const sentTexts = []
  let resolveSlowAi
  const slowAiGate = new Promise((resolve) => { resolveSlowAi = resolve })
  let convSeq = 0

  const bot = createWecomBotHandler({
    env: { AI_WECOM_BOT_ENABLED: 'true' },
    getBinding: () => ({ username: 'budu', userId: 'dh' }),
    getUserByUsername: async () => makeDevUser(),
    runAiChatTurn: async ({ message, conversationId, conversationTitle }) => {
      seenCalls.push({ message, conversationId, conversationTitle })
      if (seenCalls.length === 1) await slowAiGate
      const cid = conversationId || `conv-wecom-${++convSeq}`
      return { ok: true, reply: `回复:${message}`, routeTier: 'default', actionProposals: [], conversationId: cid }
    },
    sendText: async (m) => { sentTexts.push(m) },
    emitAudit: () => {},
    nowMs: () => now,
  })
  const router = createWecomRecvRouter({
    getRecvConfig: () => ({ token: TOKEN, aesKey: AES_KEY }),
    getCorpId: () => CORP_ID,
    botHandler: bot,
    nowMs: () => now,
  })
  const srv = await startRecvServer(router)
  try {
    // 立即返回 200 success（不等 slowAiGate 释放）
    const freshTsSec = Math.floor(now / 1000)
    const pkg1 = buildEncryptedXml({ msgXml: buildTextMsgXml({ from: 'dh', content: '第一句', msgId: 'id-1' }), timestamp: freshTsSec })
    const t0 = Date.now()
    const r1 = await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=${pkg1.sig}&timestamp=${freshTsSec}&nonce=nonce01`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: pkg1.outerXml,
    })
    assert.equal(r1.status, 200)
    assert.equal(await r1.text(), 'success')
    assert.ok(Date.now() - t0 < 500, 'HTTP callback must ack immediately without waiting for AI')
    assert.equal(sentTexts.length, 0)

    // 相同 MsgId 重试 2 次 -> 被去重
    for (let i = 0; i < 2; i += 1) {
      await fetch(`${srv.baseUrl}/api/v2/wechat/recv/?msg_signature=${pkg1.sig}&timestamp=${freshTsSec}&nonce=nonce01`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml' },
        body: pkg1.outerXml,
      })
    }

    resolveSlowAi()
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(seenCalls.length, 1)
    assert.equal(seenCalls[0].conversationTitle, WECOM_CONVERSATION_TITLE)
    assert.equal(sentTexts[0].touser, 'dh')
    assert.equal(sentTexts[0].content, '回复:第一句')

    // 续聊复用同一企微独立会话
    const r2 = bot.handleIncomingDecryptedXml(buildTextMsgXml({ from: 'dh', content: '第二句', msgId: 'id-2' }))
    await r2.taskPromise
    assert.equal(seenCalls[1].conversationId, 'conv-wecom-1')

    // 发送「新对话」重置上下文
    const rReset = bot.handleIncomingDecryptedXml(buildTextMsgXml({ from: 'dh', content: '新对话', msgId: 'id-reset' }))
    await rReset.taskPromise
    assert.ok(sentTexts.at(-1).content.includes('已为你开启新的企微对话'))

    const r3 = bot.handleIncomingDecryptedXml(buildTextMsgXml({ from: 'dh', content: '新会话首句', msgId: 'id-3' }))
    await r3.taskPromise
    assert.equal(seenCalls[2].conversationId, '')

    // 非 text 消息友好提示
    const rImg = bot.handleIncomingDecryptedXml(buildTextMsgXml({ from: 'dh', msgType: 'image', content: '', msgId: 'id-img' }))
    await rImg.taskPromise
    assert.ok(sentTexts.at(-1).content.includes('暂仅支持文本提问'))
    assert.equal(seenCalls.length, 3)
  } finally {
    await srv.close()
  }
})

test('splitWecomTextChunks 与 sendWecomAppText：超 2000 字节 UTF-8 安全分段、强锁仅 dh、零调用群 webhook', async () => {
  const longText = Array.from({ length: 80 }, (_, i) => `第 ${i + 1} 行：通盈中心店昨日营收核对明细数据正常`).join('\n')
  assert.ok(Buffer.byteLength(longText, 'utf8') > 4000)
  const chunks = splitWecomTextChunks(longText, 1900)
  assert.ok(chunks.length >= 3)
  for (const ch of chunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= 1900)
    assert.equal(ch.includes('\uFFFD'), false)
  }
  assert.equal(chunks.join('\n'), longText)

  _resetWechatTokenCaches()
  const fetchUrls = []
  const sentBodies = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    fetchUrls.push(u)
    if (u.includes('gettoken')) {
      return new Response(JSON.stringify({ errcode: 0, access_token: 'tok-mock-1' }), { status: 200 })
    }
    sentBodies.push(JSON.parse(init.body))
    return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 })
  }
  try {
    await withEnv({
      CUSTOMER_REQUEST_WECOM_RECIPIENT_USERNAME: 'budu',
      CUSTOMER_REQUEST_WECOM_RECIPIENT_USER_ID: 'dh',
      WECHAT_WORK_WEBHOOK_URL: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=should-never-hit',
    }, async () => {
      const cfg = { channel: 'wecom', corpId: CORP_ID, agentId: '1000002', secret: 'sec-mock' }
      const denyOther = await sendWecomAppText({ touser: 'other_user', content: 'hi', cfg, fetchImpl: globalThis.fetch })
      assert.equal(denyOther.ok, false)
      assert.equal(denyOther.errcode, 'RECIPIENT_FORBIDDEN')

      const denyGroup = await sendWecomAppText({ touser: 'dh|other', content: 'hi', cfg, fetchImpl: globalThis.fetch })
      assert.equal(denyGroup.ok, false)
      assert.equal(denyGroup.errcode, 'RECIPIENT_MULTI_FORBIDDEN')

      const denyAll = await sendWecomAppText({ touser: '@all', content: 'hi', cfg, fetchImpl: globalThis.fetch })
      assert.equal(denyAll.ok, false)
      assert.equal(denyAll.errcode, 'RECIPIENT_MULTI_FORBIDDEN')

      const okRes = await sendWecomAppText({ touser: 'dh', content: longText, cfg, fetchImpl: globalThis.fetch })
      assert.equal(okRes.ok, true)
      assert.equal(okRes.sentCount, chunks.length)
      assert.equal(sentBodies.length, chunks.length)
      for (const b of sentBodies) {
        assert.equal(b.touser, 'dh')
        assert.equal(b.msgtype, 'text')
      }
      assert.equal(fetchUrls.some((u) => u.includes('webhook/send') || u.includes('appchat/send')), false)
    })
  } finally {
    globalThis.fetch = origFetch
    _resetWechatTokenCaches()
  }
})

test('提案触发时仅发 textcard 深链引导回 budu 确认（零直写）且 runAiChatTurn 完整复用', async () => {
  const sentTexts = []
  const sentCards = []
  const bot = createWecomBotHandler({
    env: { AI_WECOM_BOT_ENABLED: 'true' },
    getBinding: () => ({ username: 'budu', userId: 'dh' }),
    getUserByUsername: async () => makeDevUser(),
    getPublicBaseUrl: () => 'https://buducandy.cn',
    runAiChatTurn: async () => ({
      ok: true,
      reply: '仅已生成报销草稿待确认卡，尚未写入数据库。',
      routeTier: 'strong',
      conversationId: 'conv-w-1',
      actionProposals: [{
        id: 'act-1',
        actionType: 'reimbursement_draft',
        status: 'PENDING',
        storeName: '费用报销',
        businessDate: '2026-12-29',
        preview: { title: '费用报销草稿确认' },
      }],
    }),
    sendText: async (m) => { sentTexts.push(m) },
    sendTextcard: async (c) => { sentCards.push(c) },
    emitAudit: () => {},
  })

  const res = bot.handleIncomingDecryptedXml(buildTextMsgXml({ from: 'dh', content: '帮我报销草稿', msgId: 'id-prop-1' }))
  await res.taskPromise
  assert.equal(sentTexts.length, 1)
  assert.equal(sentCards.length, 1)
  assert.equal(sentCards[0].touser, 'dh')
  assert.equal(sentCards[0].url, 'https://buducandy.cn/?ai=1&nav=approval')
  assert.ok(sentCards[0].description.includes('尚未写入数据库'))

  const card = buildProposalWecomCard([{ actionType: 'daily_inventory_count', storeName: '北京通盈中心店', businessDate: '2026-12-29' }], 'https://buducandy.cn')
  assert.equal(card.url, 'https://buducandy.cn/?ai=1')

  // 直接验证 ai-assistant.js 导出的无头 runAiChatTurn 能独立工作并复用双模型路由
  const audits = []
  const aiRouter = createAiAssistantRouter({
    getConfig: () => ({
      enabled: true,
      configured: true,
      allowBoundManager: true,
      apiKey: 'sk-test-headless-never-log-0001',
      baseUrl: 'https://mock',
      model: 'deepseek-chat',
      visionModel: 'deepseek-flash',
      routingEnabled: false,
      dailyLimit: 30,
      singleTimeoutMs: 5000,
      totalTimeoutMs: 10000,
      streamSingleTimeoutMs: 5000,
      streamTotalTimeoutMs: 10000,
    }),
    emitAudit: (e) => audits.push(e),
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '无头执行成功。' } }],
      usage: { prompt_tokens: 5, completion_tokens: 4 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  })
  const headless = await aiRouter.runAiChatTurn({ user: makeDevUser(), message: '你好', conversationTitle: WECOM_CONVERSATION_TITLE })
  assert.equal(headless.ok, true)
  assert.equal(headless.reply, '无头执行成功。')
  assert.equal(audits.length, 1)
  assert.equal(audits[0].routeTier, 'default')
})
