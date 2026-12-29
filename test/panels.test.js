import assert from 'node:assert/strict'
import test from 'node:test'
import { statusPanel, qrPanel, qrData, logPanel, logData } from '../lib/panels.js'
import { QR_PLACEHOLDER } from '../lib/views.js'

const actions = items => items.map(item => item.action)

const caps = { locale: 'zh-CN', components: ['collapsible', 'tabs', 'badge'] }

test('control panel keeps a single status and visible details without themed cards', () => {
  const { children } = statusPanel({}, caps)
  assert.deepEqual(children.map(n => n.type), ['metric', 'actions', 'keyValue', 'callout', 'actions', 'keyValue', 'text'])
  assert.deepEqual(children[2].items.map(([, value]) => value.$), [
    'data.loginText', 'data.webuiText', 'data.onebotText',
  ])
  assert.deepEqual(children[5].items.map(([, value]) => value.$), [
    'data.procText', 'data.sourceText', 'data.versionText', 'data.pluginVersionText',
  ])
  assert.deepEqual(children[5].items.slice(-2).map(([label]) => label), ['LLBot 版本', '插件版本'])
})

test('control buttons stay in the same order in both languages', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    const { children } = statusPanel({}, { ...caps, locale })
    assert.deepEqual(actions(children[1].items), ['start', 'stop', 'restart', 'refresh'])
    assert.deepEqual(actions(children[4].items), ['open-qr', 'open-log'])
  }
})

test('no panel forces a custom accent, card or typography', () => {
  for (const render of [statusPanel, qrPanel, logPanel]) {
    assert.doesNotMatch(JSON.stringify(render({}, caps)), /"(?:style|accent|collapsible|copy-webui|copy-onebot)"/)
  }
})

test('QR page removes the image and save action after login or expiry', () => {
  const render = src => qrData({ qrData: src, qrNote: 'note', qrTone: 'info', qrAt: 'now' }, false)
  const ready = render('data:image/png;base64,AA==')
  assert.equal(ready.qrBody[0].type, 'image')
  assert.ok(actions(ready.qrActions).includes('save-qr'))
  for (const src of [null, QR_PLACEHOLDER]) {
    assert.deepEqual(render(src).qrBody.map(node => node.type), ['callout'])
    assert.deepEqual(actions(render(src).qrActions), ['refresh', 'open-status'])
  }
})

test('log alert tab is newest first and does not mutate the source', () => {
  const raw = ['[I] ready', '[W] retry', '启动失败', '[I] listening'].map(title => ({ title }))
  const data = logData(raw, true)
  assert.equal(raw[0].title, '[I] ready')
  assert.equal(data.lines[0].title, '[I] listening')
  assert.deepEqual(data.alerts.map(row => row.tone), ['bad', 'warn'])
  assert.match(logData([{ empty: true }], true).summary, /最近 0 条/)
  assert.equal(logData([], false).alerts[0].title, 'No recent alerts')
})

test('log filtering uses native tabs when available and falls back to a simple list', () => {
  const modern = logPanel({}, caps)
  const legacy = logPanel({}, { ...caps, components: [] })
  assert.ok(modern.children.some(node => node.type === 'tabs'))
  assert.equal(legacy.v, undefined)
  assert.ok(legacy.children.some(node => node.type === 'list'))
})
