import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RuntimeInfo } from '../lib/runtime-info.js'
import { binDirOf, cleanup, makeFixture } from './helpers.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { isDisplayable, redactLine } from '../lib/controller.js'
import { parseLine } from '../lib/logparse.js'

test('parseLine recognizes login, online, QR and verification events', () => {
  const login = parseLine('2026-12-14 22:34:59 [I] [NTQQ 协议] qq-protocol Login successful! UID: u_abc, nick: "小鲸鱼"')
  assert.equal(login.type, 'login-success')
  assert.equal(login.payload.uid, 'u_abc')
  assert.equal(login.payload.nick, '小鲸鱼')

  const mobile = parseLine('[I] [MobileLogin] Login successful! UIN=123456 UID=u_x nick="FakeNick"')
  assert.equal(mobile.type, 'login-success')
  assert.equal(mobile.payload.uin, '123456')
  assert.equal(mobile.payload.nick, 'FakeNick')

  assert.equal(parseLine('[I] [NTQQ 协议] qq-protocol [QQ Server] Online registered!').type, 'online')
  assert.equal(parseLine('[I] qq-protocol 二维码文件已保存: /tmp/qr.png').type, 'qr-saved')
  assert.equal(parseLine('[I] qq-protocol [MobileLogin] 需要滑块验证 (140022008)').payload.kind, 'slider')
  assert.equal(parseLine('[I] qq-protocol [MobileLogin] 需要新设备验证 (140022010): https://x').payload.kind, 'device')
  assert.equal(parseLine('[W] qq-protocol [Sign] auth_token 未配置: ...').payload.kind, 'token-missing')
  assert.equal(parseLine('[I] fake core starting'), null)
})

test('display filter drops chat content, QR links and multiline JSON continuations', () => {
  assert.equal(isDisplayable('[I] core [收-私] 老大(123)：你好'), false)
  assert.equal(isDisplayable('[I] onebot11-adapter 收到正向 Websocket 消息 {'), false)
  assert.equal(isDisplayable("  action: 'send_private_msg',"), false)
  assert.equal(isDisplayable('  params: { user_id: 123, message: [ { type: text } ] },'), false)
  assert.equal(isDisplayable("  echo: 'dsh-onebot:1:abc'"), false)
  assert.equal(isDisplayable('[I] onebot11-adapter receive ws header token abcdef'), false)
  assert.equal(isDisplayable('[I] qq-protocol 或浏览器打开二维码网址: https://api.2dcode.biz/...'), false)
  assert.equal(isDisplayable('[I] qq-protocol 需要新设备验证 (140022010): https://accounts.qq.com/safe/...'), false)
  assert.equal(isDisplayable('[I] onebot11-adapter OneBot V11 WebSocket server started 127.0.0.1:3001'), true)
  assert.equal(isDisplayable('[I] qq-protocol Login successful! UID: u_x, nick: "小鲸鱼"'), true)
})

test('redaction removes tokens, bearer values and query secrets', () => {
  const line = 'token=abcd1234 access_token: efgh5678 Authorization: Bearer ijkl.9012 url=https://x?token=mnop3456'
  const out = redactLine(line)
  for (const secret of ['abcd1234', 'efgh5678', 'ijkl.9012', 'mnop3456']) {
    assert.ok(!out.includes(secret), `${secret} should be redacted: ${out}`)
  }
  const signToken = redactLine('[I] direct [SignToken] acquired "DIDVYKulaZ/I" ttl=86400s')
  assert.ok(!signToken.includes('DIDVYKulaZ/I'))
  assert.match(signToken, /acquired "•••"/)
})

test('quoted JSON keys and short tokens are redacted', () => {
  assert.equal(redactLine('{"token":"abc","api_key":"secret123"}'), '{"token":"•••","api_key":"•••"}')
})

test('login nickname survives a UTF-8 character split between two scans', async t => {
  const fx = await makeFixture()
  t.after(() => cleanup(null, fx.root))
  const bin = binDirOf(fx.root)
  const dir = join(bin, 'data', 'logs')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'llbot-test.log')
  const message = Buffer.from('[I] [MobileLogin] Login successful! UIN=123456 UID=u_x nick="小鲸鱼"\n')
  const split = message.indexOf('鲸') + 1
  writeFileSync(file, message.subarray(0, split))
  const info = new RuntimeInfo(bin, join(bin, 'control.log'), {})
  info.update()
  assert.equal(info.state.login, false)
  appendFileSync(file, message.subarray(split))
  info.update()
  assert.equal(info.state.nick, '小鲸鱼')
  info.reset()
  assert.equal(info.state.nick, null)
})
