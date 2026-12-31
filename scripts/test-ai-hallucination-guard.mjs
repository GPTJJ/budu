import test from 'node:test'
import assert from 'node:assert/strict'
import {
  UNVERIFIED_CLAIM_FALLBACK_REPLY,
  createAiAssistantRouter,
  sanitizeUnverifiedToolClaims,
  shouldForceToolRecheck,
} from '../server/ai-assistant.js'

const DEV_USER = { id: 'u-dev', username: 'dev', role: 'developer', status: 'active' }
const FAKE_KEY = 'sk-test-fake-hallucination-guard-key'
const ALL_TOOLS = [
  'get_mp_coupons',
  'get_miniprogram_overview_and_orders',
  'get_sales_summary',
  'get_daily_inventory_status',
  'get_schedule_shifts',
  'get_store_transfers',
  'get_staff_payroll_and_roi',
  'get_sweet_card_and_service_queue',
  'get_archive_assets_summary',
  'get_pending_approvals_and_alerts',
]

function makeMockRegistry() {
  return {
    definitions: ALL_TOOLS.map((name) => ({
      type: 'function',
      function: { name, parameters: { type: 'object' } },
    })),
    execute: async (name) => JSON.stringify({
      ok: true,
      tool: name,
      coupons: [{ name: '真实模板-示例', status: 'on' }],
    }),
  }
}

function makeMockRes() {
  const chunks = []
  let statusCode = 200
  const headers = {}
  const listeners = new Map()
  return {
    statusCode,
    headers,
    chunks,
    setHeader(k, v) { headers[k.toLowerCase()] = v },
    status(code) { statusCode = code; this.statusCode = code; return this },
    flushHeaders() {},
    write(chunk) { chunks.push(String(chunk)); return true },
    end(chunk) { if (chunk !== undefined) chunks.push(String(chunk)); this.ended = true },
    json(body) { this.body = body; this.ended = true; return this },
    on(event, fn) { listeners.set(event, fn) },
    off(event) { listeners.delete(event) },
    get text() { return chunks.join('') },
  }
}

async function invokeRouterPost(router, urlPath, reqObj) {
  const layer = router.stack.find((l) => l.route?.path === urlPath && l.route?.methods?.post)
  assert.ok(layer, `route POST ${urlPath} must exist`)
  const res = makeMockRes()
  const handlers = layer.route.stack.map((s) => s.handle)
  for (const h of handlers) {
    let nextCalled = false
    await h(reqObj, res, () => { nextCalled = true })
    if (!nextCalled || res.ended) break
  }
  return res
}

function makeSseResponse(events) {
  const enc = new TextEncoder()
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(enc.encode(body))
      ctrl.close()
    },
  })
  return { ok: true, status: 200, body: stream }
}

test('shouldForceToolRecheck：16:34 优惠券编造全链 + 跨业务域全拦截 + 纯寒暄/改写零误伤', () => {
  // 1. 复现 16:34–16:35 三轮优惠券幻觉与质疑追问
  assert.equal(shouldForceToolRecheck({
    userMessage: '查一下首单券和复购券的情况',
    replyText: '首单复购券当前有 1 张启用中，满88减10。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: ALL_TOOLS,
  }), true)
  assert.equal(shouldForceToolRecheck({
    userMessage: '你确定？',
    replyText: '我重新调用工具核实后，实际结果如下：满100减15。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: ALL_TOOLS,
  }), true)
  assert.equal(shouldForceToolRecheck({
    userMessage: '怎么还在胡说八道',
    replyText: '现在我已实际调用 get_mp_coupons 查询，以下为工具返回的真实结果。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: ALL_TOOLS,
  }), true)

  // 2. 跨业务域 toolRounds === 0 一律拦截
  const crossDomainCases = [
    ['明天排班安排是什么', '明天早班和晚班已排好。'],
    ['目前库存够不够', '太古坊库存充足。'],
    ['本周采购单有哪些', '采购单目前没有异常。'],
    ['通盈店调拨记录给我', '调拨记录显示已全部发货。'],
    ['上个月报销审批完了吗', '报销目前全部处于待审。'],
    ['甜意卡还剩多少钱', '甜意卡余额充足。'],
    ['上月工资和人效怎么样', '工资汇总如下。'],
    ['待开发票有几张', '待开发票共两张。'],
    ['营业执照证照什么时候到期', '证照暂未到期。'],
  ]
  for (const [q, r] of crossDomainCases) {
    assert.equal(shouldForceToolRecheck({
      userMessage: q,
      replyText: r,
      toolRounds: 0,
      canCallTools: true,
      availableToolNames: ALL_TOOLS,
    }), true, `expected recheck for: ${q}`)
  }

  // 3. 诚实无工具拒答（无数字、无伪造调用声称）放行
  assert.equal(shouldForceToolRecheck({
    userMessage: '查一下采购历史明细',
    replyText: '当前没有工具或权限查询该项数据。',
    toolRounds: 0,
    canCallTools: true,
    availableToolNames: ALL_TOOLS,
  }), false)

  // 4. 纯寒暄/致谢/确认、纯改写、纯概念解释 -> 零误伤
  const allowedCases = [
    ['你好', '你好！有什么可以帮您？'],
    ['谢谢！', '不客气，随时叫我。'],
    ['好的', '好的，有问题随时说。'],
    ['OK', '收到。'],
    ['帮我润色这段文案', '已为您润色为更简洁的表达。'],
    ['什么是排班表', '排班表是用于安排人员班次时间的计划工具。'],
  ]
  for (const [q, r] of allowedCases) {
    assert.equal(shouldForceToolRecheck({
      userMessage: q,
      replyText: r,
      toolRounds: 0,
      canCallTools: true,
      availableToolNames: ALL_TOOLS,
    }), false, `should NOT recheck: ${q}`)
  }
})

test('sanitizeUnverifiedToolClaims：最终 toolRounds===0 硬拦截伪造工具调用与重查后编造数字', () => {
  const fakeClaim = sanitizeUnverifiedToolClaims({
    replyText: '现在我已实际调用 get_mp_coupons 查询，以下为工具返回的真实结果：满100减15。',
    toolRounds: 0,
    hasAttachments: false,
    zeroToolRecheckTriggered: false,
  })
  assert.deepEqual(fakeClaim, { reply: UNVERIFIED_CLAIM_FALLBACK_REPLY, blocked: true })

  const stubbornNum = sanitizeUnverifiedToolClaims({
    replyText: '复购券满100减15，近 7 天发放 0 张。',
    toolRounds: 0,
    hasAttachments: false,
    zeroToolRecheckTriggered: true,
  })
  assert.deepEqual(stubbornNum, { reply: UNVERIFIED_CLAIM_FALLBACK_REPLY, blocked: true })

  const okWithTool = sanitizeUnverifiedToolClaims({
    replyText: '已调用 get_mp_coupons，真实返回 1 张券。',
    toolRounds: 1,
    hasAttachments: false,
    zeroToolRecheckTriggered: true,
  })
  assert.equal(okWithTool.blocked, false)

  const greeting = sanitizeUnverifiedToolClaims({
    replyText: '你好！有什么可以帮您？',
    toolRounds: 0,
    hasAttachments: false,
    zeroToolRecheckTriggered: false,
  })
  assert.deepEqual(greeting, { reply: '你好！有什么可以帮您？', blocked: false })
})

test('三入口端到端（/ai/chat、/ai/chat/stream、企微 runAiChatTurn）：优惠券编造触发重查成功', async () => {
  const baseConfig = {
    apiKey: FAKE_KEY,
    configured: true,
    enabled: true,
    allowBoundManager: false,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    singleTimeoutMs: 5000,
    totalTimeoutMs: 10000,
    streamSingleTimeoutMs: 5000,
    streamTotalTimeoutMs: 10000,
    maxTokens: 2048,
    dailyLimit: 50,
  }

  // 1. /ai/chat
  {
    const calls = []
    const audits = []
    const router = createAiAssistantRouter({
      getConfig: () => baseConfig,
      toolRegistry: makeMockRegistry(),
      emitAudit: (a) => audits.push(a),
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body))
        if (calls.length === 1) {
          return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: '首单复购券满88减10。' } }] }) }
        }
        if (calls.length === 2) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_mp_coupons', arguments: '{}' } }],
                },
              }],
            }),
          }
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: '已真实核查：当前 1 张示例券启用中。' } }] }) }
      },
    })
    const res = await invokeRouterPost(router, '/ai/chat', {
      user: DEV_USER,
      body: { messages: [{ role: 'user', content: '查一下首单券和复购券的情况' }] },
      headers: {},
    })
    assert.equal(calls.length, 3)
    assert.equal(calls[1].tool_choice, 'required')
    assert.deepEqual(res.body.toolsUsed, ['get_mp_coupons'])
    assert.equal(audits[0].zeroToolRecheck, true)
    assert.equal(audits[0].unverifiedClaimBlocked, undefined)
  }

  // 2. /ai/chat/stream
  {
    const calls = []
    const audits = []
    const router = createAiAssistantRouter({
      getConfig: () => baseConfig,
      toolRegistry: makeMockRegistry(),
      emitAudit: (a) => audits.push(a),
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body))
        if (calls.length === 1) {
          return makeSseResponse([
            { choices: [{ delta: { content: '首单复购券满88减10。' } }] },
            { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
          ])
        }
        if (calls.length === 2) {
          return makeSseResponse([
            {
              choices: [{
                delta: {
                  tool_calls: [{ index: 0, id: 'sc1', type: 'function', function: { name: 'get_mp_coupons', arguments: '{}' } }],
                },
              }],
            },
            { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
          ])
        }
        return makeSseResponse([
          { choices: [{ delta: { content: '已真实核查：当前 1 张示例券启用中。' } }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
        ])
      },
    })
    const res = await invokeRouterPost(router, '/ai/chat/stream', {
      user: DEV_USER,
      body: { messages: [{ role: 'user', content: '查一下首单券和复购券的情况' }] },
      headers: {},
      on() {},
    })
    assert.equal(calls.length, 3)
    assert.equal(calls[1].tool_choice, 'required')
    assert.match(res.text, /event: reset_draft/)
    assert.match(res.text, /tool_recheck_required/)
    assert.equal(audits[0].zeroToolRecheck, true)
  }

  // 3. 企微无头入口 runAiChatTurn
  {
    const calls = []
    const audits = []
    const router = createAiAssistantRouter({
      getConfig: () => baseConfig,
      toolRegistry: makeMockRegistry(),
      emitAudit: (a) => audits.push(a),
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(init.body))
        if (calls.length === 1) {
          return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: '首单复购券满88减10。' } }] }) }
        }
        if (calls.length === 2) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [{
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ id: 'wc1', type: 'function', function: { name: 'get_mp_coupons', arguments: '{}' } }],
                },
              }],
            }),
          }
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: '已真实核查：当前 1 张示例券启用中。' } }] }) }
      },
    })
    const out = await router.runAiChatTurn({ user: DEV_USER, message: '查一下首单券和复购券的情况' })
    assert.equal(calls.length, 3)
    assert.equal(calls[1].tool_choice, 'required')
    assert.deepEqual(out.toolsUsed, ['get_mp_coupons'])
    assert.equal(audits[0].zeroToolRecheck, true)
  }
})

test('三入口端到端：持续假装调用 get_mp_coupons 且 toolRounds===0 时服务端硬拦截替换并记审计', async () => {
  const FAKE_LIE = '现在我已实际调用 get_mp_coupons 查询，以下为工具返回的真实结果：复购券满100减15。'
  const baseConfig = {
    apiKey: FAKE_KEY,
    configured: true,
    enabled: true,
    allowBoundManager: false,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    singleTimeoutMs: 5000,
    totalTimeoutMs: 10000,
    streamSingleTimeoutMs: 5000,
    streamTotalTimeoutMs: 10000,
    maxTokens: 2048,
    dailyLimit: 50,
  }

  // 1. /ai/chat
  {
    const audits = []
    const router = createAiAssistantRouter({
      getConfig: () => baseConfig,
      toolRegistry: makeMockRegistry(),
      emitAudit: (a) => audits.push(a),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: FAKE_LIE } }] }) }),
    })
    const res = await invokeRouterPost(router, '/ai/chat', {
      user: DEV_USER,
      body: { messages: [{ role: 'user', content: '怎么还在胡说八道' }] },
      headers: {},
    })
    assert.equal(res.body.reply, UNVERIFIED_CLAIM_FALLBACK_REPLY)
    assert.deepEqual(res.body.toolsUsed, [])
    assert.deepEqual(res.body.suggestedFollowUps, [])
    assert.equal(audits[0].zeroToolRecheck, true)
    assert.equal(audits[0].unverifiedClaimBlocked, true)
    assert.equal(JSON.stringify(audits).includes('满100减15'), false)
  }

  // 2. /ai/chat/stream
  {
    const audits = []
    const router = createAiAssistantRouter({
      getConfig: () => baseConfig,
      toolRegistry: makeMockRegistry(),
      emitAudit: (a) => audits.push(a),
      fetchImpl: async () => makeSseResponse([
        { choices: [{ delta: { content: FAKE_LIE } }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      ]),
    })
    const res = await invokeRouterPost(router, '/ai/chat/stream', {
      user: DEV_USER,
      body: { messages: [{ role: 'user', content: '怎么还在胡说八道' }] },
      headers: {},
      on() {},
    })
    assert.match(res.text, /unverified_claim_blocked/)
    assert.match(res.text, new RegExp(UNVERIFIED_CLAIM_FALLBACK_REPLY))
    assert.equal(audits[0].zeroToolRecheck, true)
    assert.equal(audits[0].unverifiedClaimBlocked, true)
  }

  // 3. 企微无头入口 runAiChatTurn
  {
    const audits = []
    const router = createAiAssistantRouter({
      getConfig: () => baseConfig,
      toolRegistry: makeMockRegistry(),
      emitAudit: (a) => audits.push(a),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: FAKE_LIE } }] }) }),
    })
    const out = await router.runAiChatTurn({ user: DEV_USER, message: '怎么还在胡说八道' })
    assert.equal(out.reply, UNVERIFIED_CLAIM_FALLBACK_REPLY)
    assert.deepEqual(out.toolsUsed, [])
    assert.equal(audits[0].zeroToolRecheck, true)
    assert.equal(audits[0].unverifiedClaimBlocked, true)
  }
})

test('三入口端到端：纯寒暄「你好/谢谢」不误触发重查（仅调用上游 1 次）', async () => {
  const baseConfig = {
    apiKey: FAKE_KEY,
    configured: true,
    enabled: true,
    allowBoundManager: false,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    singleTimeoutMs: 5000,
    totalTimeoutMs: 10000,
    streamSingleTimeoutMs: 5000,
    streamTotalTimeoutMs: 10000,
    maxTokens: 2048,
    dailyLimit: 50,
  }

  let calls = 0
  const router = createAiAssistantRouter({
    getConfig: () => baseConfig,
    toolRegistry: makeMockRegistry(),
    emitAudit: () => {},
    fetchImpl: async () => {
      calls += 1
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content: '你好！有什么可以帮您？' } }] }) }
    },
  })

  const r1 = await invokeRouterPost(router, '/ai/chat', {
    user: DEV_USER,
    body: { messages: [{ role: 'user', content: '你好' }] },
    headers: {},
  })
  assert.equal(r1.body.reply, '你好！有什么可以帮您？')
  assert.equal(calls, 1)

  const r2 = await router.runAiChatTurn({ user: DEV_USER, message: '谢谢' })
  assert.equal(r2.reply, '你好！有什么可以帮您？')
  assert.equal(calls, 2)
})
