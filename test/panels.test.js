import assert from 'node:assert/strict'
import test from 'node:test'
import { statusPanel, statusData, qrPanel, qrData, logPanel, logData } from '../lib/panels.js'
import { QR_PLACEHOLDER } from '../lib/views.js'

const actions = items => items.map(item => item.action)
const status = (state, extra = {}, busy = false) => statusData({ state, ...extra }, busy, true)

test('only offers lifecycle actions valid for the current state', () => {
  assert.deepEqual(actions(status('stopped').controls), ['start', 'refresh'])
  assert.deepEqual(actions(status('running').controls), ['refresh', 'restart', 'stop'])
  assert.deepEqual(actions(status('residual').controls), ['stop', 'refresh'])
  assert.deepEqual(actions(status('starting').controls), ['refresh', 'stop'])
  for (const state of ['missing', 'stopping']) assert.deepEqual(actions(status(state).controls), ['refresh'])
  assert.deepEqual(actions(status('running', {}, true).controls), ['refresh'])
})

test('offers QR login before generation and hides it when online', () => {
  const waiting = status('running', { qrAvailable: false })
  assert.ok(actions(waiting.shortcuts).includes('open-qr'))
  const online = status('running', { loggedIn: true, accountText: 'Demo' })
  assert.equal(online.qqCaption, 'Demo')
  assert.ok(!actions(online.shortcuts).includes('open-qr'))
  assert.equal(online.qqTone, 'good')
})

test('service rows are read-only and show ports without address actions', () => {
  const up = status('running', {
    webuiText: '就绪 · 5099', webuiReady: true, onebotText: '未配置',
  })
  assert.deepEqual(up.services, [
    { label: 'WebUI', value: '就绪 · 5099', tone: 'good' },
    { label: 'OneBot', value: '未配置', tone: 'muted' },
  ])
  assert.ok(!JSON.stringify(up).includes('copy-'))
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

test('panels negotiate enhanced components and keep v1 layouts available', () => {
  for (const locale of ['zh-CN', 'en-US']) {
    for (const [render, component] of [[statusPanel, 'collapsible'], [logPanel, 'tabs'], [qrPanel, 'badge']]) {
      const modern = render({}, { locale, components: [component] })
      const legacy = render({}, { locale, components: [] })
      assert.equal(modern.v, 2)
      assert.equal(legacy.v, undefined)
      assert.doesNotMatch(JSON.stringify(legacy), /"(?:tabs|collapsible|style|accent)"/)
      if (component !== 'badge') assert.ok(modern.children.some(node => node.type === component))
    }
  }
})
