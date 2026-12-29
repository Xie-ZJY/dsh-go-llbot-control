import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { statusView } from '../lib/views.js'
import { binDirOf, cleanup, makeController, makeFixture } from './helpers.js'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('stopped LLBot and the loaded plugin have independent version labels', async t => {
  const fx = await makeFixture()
  const controller = makeController(fx)
  t.after(() => cleanup(controller, fx.root))
  const snapshot = controller.snapshot()
  assert.equal(snapshot.state, 'stopped')
  assert.equal(snapshot.versionText, '9.0.13')
  assert.equal(snapshot.pluginVersionText, `v${manifest.version}`)
  assert.ok(controller.diagnosticsText().includes(`插件版本: v${manifest.version}`))
  assert.ok(controller.diagnosticsText(false).includes('LLBot version: 9.0.13'))
})

test('updating or losing LLBot metadata never changes the displayed plugin version', async t => {
  const fx = await makeFixture()
  const controller = makeController(fx)
  t.after(() => cleanup(controller, fx.root))
  const file = join(binDirOf(fx.root), 'package.json')
  writeFileSync(file, JSON.stringify({ version: '9.2.1' }))
  assert.equal(controller.snapshot().versionText, '9.2.1')
  writeFileSync(file, '{')
  assert.equal(controller.snapshot().versionText, '—')
  assert.equal(controller.snapshot().pluginVersionText, `v${manifest.version}`)
})

test('a pending upgrade is not presented as the active plugin version', () => {
  const model = {
    state: 'stopped', procs: [], now: 0, webui: {}, onebot: {}, logState: {},
    pluginVersion: '1.2.3', installedVersion: '1.2.4',
  }
  assert.equal(statusView(model, true).pluginVersionText, 'v1.2.3')
  assert.match(statusView(model, true).updatedText, /已安装 v1.2.4，重启引擎后生效/)
  assert.match(statusView(model, false).updatedText, /Restart the engine to load v1.2.4/)
  model.installedVersion = '1.2.3'
  assert.match(statusView(model, true).updatedText, /^更新于 /)
})
