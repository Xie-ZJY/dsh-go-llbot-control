import assert from 'node:assert/strict'
import test from 'node:test'
import { LlbotController } from '../lib/controller.js'
import { apply } from '../lib/index.js'
import { cleanup, makeFixture } from './helpers.js'

test('manual panel refresh waits for the probe and returns the updated patch', async t => {
  const fx = await makeFixture()
  t.after(() => cleanup(null, fx.root))
  t.mock.method(LlbotController.prototype, '_loadStore', () => ({ root: fx.root }))
  t.mock.method(LlbotController.prototype, '_scanProcesses', () => [])
  const { promise, resolve } = Promise.withResolvers()
  t.mock.method(LlbotController.prototype, 'probe', async function () {
    await promise
    this._webui.port = 5123
  })
  const panels = new Map()
  const dshGo = { panel: (id, panel) => panels.set(id, panel), strip() {} }
  apply({ inject: (_, fn) => fn({ dshGo }), effect: fn => t.after(fn()) })
  const actions = panels.get('llb-status').actions
  const pending = actions.refresh({}, { locale: 'en-US' })
  resolve()
  const [toast, patch] = await pending
  assert.equal(toast.toast, 'Refreshed')
  assert.equal(patch.id, 'llb-status')
  assert.equal(patch.data.webuiUrl, 'http://127.0.0.1:5123')
  assert.equal(patch.data.stateText, 'Stopped')
  assert.equal(actions['open-qr']({}, { locale: 'zh-CN' }).toast, 'LLB 还没启动')
})
