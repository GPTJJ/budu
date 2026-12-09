import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { _resetMiniprogramTokenAuthority } from '../server/wechat-access-token.js'
import { createOfficialClaimCode, CLAIM_MINIPROGRAM_PAGE } from '../server/sweet-card-wechat-code.js'
import { requestClaimQrCode, shareFailureMessage } from '../src/utils/sweetCardShare.js'
import { wrapText, maskPublicCardNo, validityText } from '../src/utils/sweetCardPoster.js'

const ID = '37aa9513-7bd4-4975-8878-52644da5712a'
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(200)])
const cfg = (appId, mode = 'production') => ({ enabled: true, mode, appId, appSecret: 'unit-only' })
const source = fs.readFileSync(new URL('../server/sweet-card.js', import.meta.url), 'utf8')
const start = source.indexOf("'/sweet-cards/cards/:id/claim-qrcode'")
const block = source.slice(start, source.indexOf('sweetCardRouter.', start + 10))

/** 脚本化 fetch：token 请求返回 token-N；getwxacodeunlimit 依次消费 codeReplies。 */
function scripted(codeReplies) {
  const calls = []
  let tokens = 0
  const fetchImpl = async (url, init) => {
    const target = String(url)
    if (/getwxacodeunlimit/.test(target)) {
      calls.push({ url: target, body: JSON.parse(init.body) })
      const reply = codeReplies.shift()
      return new Response(reply)
    }
    tokens += 1
    return new Response(JSON.stringify({ access_token: `tok-${tokens}`, expires_in: 7200 }))
  }
  return { fetchImpl, calls, tokenCount: () => tokens }
}
async function withEnv(value, fn) {
  const prev = process.env.WECHAT_URLLINK_ENV_VERSION
  if (value === undefined) delete process.env.WECHAT_URLLINK_ENV_VERSION; else process.env.WECHAT_URLLINK_ENV_VERSION = value
  try { return await fn() } finally {
    if (prev === undefined) delete process.env.WECHAT_URLLINK_ENV_VERSION; else process.env.WECHAT_URLLINK_ENV_VERSION = prev
  }
}

test('wechat-code: 默认 production→release+check_path true；非生产→trial+check_path false', async () => {
  await withEnv(undefined, async () => {
    _resetMiniprogramTokenAuthority()
    const a = scripted([PNG])
    await createOfficialClaimCode({ credentialId: ID, config: cfg('qr-a'), fetchImpl: a.fetchImpl })
    assert.equal(a.calls[0].body.env_version, 'release'); assert.equal(a.calls[0].body.check_path, true)
    assert.equal(a.calls[0].body.page, CLAIM_MINIPROGRAM_PAGE)
    _resetMiniprogramTokenAuthority()
    const b = scripted([PNG])
    await createOfficialClaimCode({ credentialId: ID, config: cfg('qr-b', 'test'), fetchImpl: b.fetchImpl })
    assert.equal(b.calls[0].body.env_version, 'trial'); assert.equal(b.calls[0].body.check_path, false)
  })
})

test('wechat-code: WECHAT_URLLINK_ENV_VERSION 覆盖 release/trial/develop，非法值被忽略', async () => {
  for (const [value, env, check] of [['trial', 'trial', false], ['develop', 'develop', false], ['RELEASE', 'release', true], ['bogus', 'release', true]]) {
    await withEnv(value, async () => {
      _resetMiniprogramTokenAuthority()
      const s = scripted([PNG])
      await createOfficialClaimCode({ credentialId: ID, config: cfg(`qr-${value}`), fetchImpl: s.fetchImpl })
      assert.equal(s.calls[0].body.env_version, env, value)
      assert.equal(s.calls[0].body.check_path, check, value)
    })
  }
})

test('wechat-code: token 失效(40001/40014/42001)重新取 token 重试一次后成功', async () => {
  for (const errcode of [40001, 40014, 42001]) {
    await withEnv(undefined, async () => {
      _resetMiniprogramTokenAuthority()
      const s = scripted([JSON.stringify({ errcode, errmsg: 'secret provider payload' }), PNG])
      const out = await createOfficialClaimCode({ credentialId: ID, config: cfg(`qr-retry-${errcode}`), fetchImpl: s.fetchImpl })
      assert.match(out, /^data:image\/png;base64,/)
      assert.equal(s.calls.length, 2)
      assert.equal(s.tokenCount(), 2, '重试前必须作废并重新获取 token')
      assert.notEqual(s.calls[0].url, s.calls[1].url)
    })
  }
})

test('wechat-code: 重试仍失败只重试一次并抛脱敏 503；非 token 错误不重试', async () => {
  await withEnv(undefined, async () => {
    _resetMiniprogramTokenAuthority()
    const s = scripted([JSON.stringify({ errcode: 40001 }), JSON.stringify({ errcode: 40001, errmsg: 'secret provider payload' })])
    await assert.rejects(createOfficialClaimCode({ credentialId: ID, config: cfg('qr-fail'), fetchImpl: s.fetchImpl }),
      (e) => e.status === 503 && !/secret|tok-/.test(e.message))
    assert.equal(s.calls.length, 2)
    _resetMiniprogramTokenAuthority()
    const t = scripted([JSON.stringify({ errcode: 45009 })])
    await assert.rejects(createOfficialClaimCode({ credentialId: ID, config: cfg('qr-45009'), fetchImpl: t.fetchImpl }), (e) => e.status === 503)
    assert.equal(t.calls.length, 1)
  })
})

test('claim-qrcode 路由：权限/开关/状态拦截与响应字段（源码守卫）', () => {
  assert.ok(start > 0, '缺少 claim-qrcode 路由')
  assert.match(block, /requireDb\(\); requireControlledClaimPresentation\(req\); requireAdmin\(req, SWEET_CARD_CAPABILITIES\.ISSUE\); assertSweetCardEnabled\(\)/)
  assert.match(block, /claimTokens: \{ where: \{ revokedAt: null, consumedAt: null, expiresAt: \{ gt: now \} \}, orderBy: \{ createdAt: 'desc' \}, take: 1 \}/)
  assert.match(block, /httpError\('甜意卡不存在', 404\)/)
  assert.match(block, /if \(card\.claim\) throw httpError\([^)]*409\)/)
  assert.match(block, /if \(card\.binding\) throw httpError\([^)]*409\)/)
  assert.match(block, /CLAIM_CREDENTIAL_REQUIRED/)
  assert.match(block, /createOfficialClaimCode\(\{ credentialId: claimToken\.id \}\)/)
  assert.match(block, /res\.set\('Cache-Control', 'no-store'\)/)
  for (const field of ['qrDataUrl', 'claimTokenId', 'credentialId: claimSceneReference', 'expiresAt', 'envVersion', 'auditState', 'CLAIM_RELEASE_PAGE_PENDING', 'noticeDetail']) assert.ok(block.includes(field), field)
})

test('claim-qrcode 路由：卡状态与有效期 409 拦截，且先于凭证校验', () => {
  assert.match(block, /!\['CREATED', 'ACTIVE'\]\.includes\(card\.status\)/)
  assert.match(block, /card\.expiresAt && card\.expiresAt <= now/)
  assert.match(block, /httpError\('当前卡状态不可转发', 409\)/)
  assert.ok(block.indexOf("'CREATED', 'ACTIVE'") < block.indexOf('const claimToken = '))
  assert.ok(block.indexOf("'CREATED', 'ACTIVE'") < block.indexOf('createOfficialClaimCode('))
})

test('wechat-code: 非 token 错误码透传 wechatErrcode，且不泄露 errmsg/token', async () => {
  for (const errcode of [45009, 41030]) {
    await withEnv(undefined, async () => {
      _resetMiniprogramTokenAuthority()
      const s = scripted([JSON.stringify({ errcode, errmsg: 'secret provider payload' })])
      await assert.rejects(createOfficialClaimCode({ credentialId: ID, config: cfg(`qr-code-${errcode}`), fetchImpl: s.fetchImpl }), (e) => {
        assert.equal(e.status, 503); assert.equal(e.wechatErrcode, errcode)
        assert.ok(!/secret|tok-/.test(e.message)); assert.ok(!JSON.stringify({ ...e }).match(/secret|tok-/))
        return true
      })
      assert.equal(s.calls.length, 1)
    })
  }
  // 非 JSON 失败不带 wechatErrcode
  await withEnv(undefined, async () => {
    _resetMiniprogramTokenAuthority()
    const s = scripted(['not json at all'])
    await assert.rejects(createOfficialClaimCode({ credentialId: ID, config: cfg('qr-nonjson'), fetchImpl: s.fetchImpl }), (e) => e.status === 503 && e.wechatErrcode === undefined)
  })
})

test('分享弹窗：browser-ready 隐藏顶部预览小卡；海报尺寸不重叠', () => {
  const sheet = fs.readFileSync(new URL('../src/components/sweet-card/mobile/SweetCardShareSheet.jsx', import.meta.url), 'utf8')
  assert.match(sheet, /\{stage !== 'browser-ready' && <div className="rounded-2xl bg-\[linear-gradient/)
  const poster = fs.readFileSync(new URL('../src/utils/sweetCardPoster.js', import.meta.url), 'utf8')
  assert.match(poster, /const qrSize = 460/); assert.match(poster, /panelY \+ 36, qrSize/); assert.match(poster, /panelY \+ panelH - 40\)/)
})

test('claim-qrcode 路由：复用凭证，绝不签发/作废', () => {
  for (const forbidden of ['issueSweetCardClaimCredential', 'revokeSweetCardClaimCredential', 'sweetCardClaimToken.create', 'sweetCardClaimToken.update', 'generateClaimPresentation']) {
    assert.ok(!block.includes(forbidden), `不得调用 ${forbidden}`)
  }
})

test('claim-qrcode 审计：外键取 SweetCardCredential，token id 仅入 metadata，失败非阻塞', () => {
  assert.match(block, /sweetCardCredential\.findFirst/)
  assert.match(block, /sweet_card\.claim_qrcode_created/)
  assert.match(block, /credentialId:\s*linkedCredential\?\.id\s*\|\|\s*null/)
  assert.match(block, /claimTokenId:\s*claimToken\.id/)
  assert.doesNotMatch(block, /credentialId:\s*claimToken\.id,?\s*\}\s*,/)
  assert.match(block, /try \{[\s\S]*audit\([\s\S]*\} catch \(error\) \{[\s\S]*auditState = 'PENDING'/)
  assert.ok(block.indexOf('createOfficialClaimCode') < block.indexOf("claim_qrcode_created"))
})

async function withApi(payload, status, fn) {
  const prev = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify(payload), { status }) }
  try { return await fn(calls) } finally { globalThis.fetch = prev }
}
const GOOD = 'data:image/png;base64,iVBORw0KGgo='

test('requestClaimQrCode：合法 png/jpeg data URL 通过，请求路径与方法正确', async () => {
  await withApi({ ok: true, qrDataUrl: GOOD, claimTokenId: ID, notice: 'CLAIM_RELEASE_PAGE_PENDING' }, 200, async (calls) => {
    const out = await requestClaimQrCode('a/b')
    assert.equal(out.qrDataUrl, GOOD); assert.equal(out.notice, 'CLAIM_RELEASE_PAGE_PENDING')
    assert.equal(calls[0].url, '/api/v2/sweet-cards/cards/a%2Fb/claim-qrcode'); assert.equal(calls[0].init.method, 'POST')
  })
  await withApi({ qrDataUrl: 'data:image/jpeg;base64,/9j/4AAQ' }, 200, async () => { assert.ok((await requestClaimQrCode('x')).qrDataUrl) })
})

test('requestClaimQrCode：非法响应一律抛错', async () => {
  for (const bad of ['', 'https://evil.example/a.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PGI+', 'data:image/png;base64,', 'data:image/png;base64,@@@', 'javascript:alert(1)']) {
    await withApi({ qrDataUrl: bad }, 200, async () => {
      await assert.rejects(requestClaimQrCode('x'), (e) => e.code === 'CLAIM_QRCODE_INVALID', bad)
    })
  }
  await withApi({}, 200, async () => { await assert.rejects(requestClaimQrCode('x')) })
  await withApi({ error: 'x' }, 503, async () => { await assert.rejects(requestClaimQrCode('x')) })
})

test('shareFailureMessage：小程序码失败友好提示', () => {
  assert.match(shareFailureMessage({ code: 'CLAIM_QRCODE_INVALID' }), /小程序码/)
  assert.match(shareFailureMessage(new Error('微信小程序码生成失败，请稍后重试；原领取凭证未变更')), /小程序码生成失败/)
})

test('海报工具：换行不溢出并截断、卡号脱敏、有效期文案', () => {
  const measure = (t) => Array.from(t).length * 10
  const lines = wrapText(measure, '甜'.repeat(200), 200, 3)
  assert.equal(lines.length, 3); assert.ok(lines.every((l) => measure(l) <= 200)); assert.ok(lines[2].endsWith('…'))
  assert.deepEqual(wrapText(measure, 'abc', 200, 3), ['abc'])
  assert.equal(maskPublicCardNo('SC12345678'), '****5678')
  assert.equal(validityText('LONG_TERM'), '长期有效')
  assert.match(validityText('ONE_YEAR', '2027-12-09T00:00:00Z'), /^有效期至 20\d\d-\d\d-\d\d$/)
})
