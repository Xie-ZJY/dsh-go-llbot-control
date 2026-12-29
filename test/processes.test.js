import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { binDirOf, cleanup, makeController, makeFixture } from './helpers.js'

// 用临时目录模拟 /proc；测试不向任何真实进程发送信号。
async function setup(t) {
  const fx = await makeFixture()
  t.after(() => cleanup(null, fx.root))
  const procRoot = join(fx.root, 'proc')
  const bin = binDirOf(fx.root)
  mkdirSync(procRoot)
  writeFileSync(join(procRoot, 'uptime'), '1000 0')
  function add(pid, args, cwd = bin, state = 'S') {
    const dir = join(procRoot, String(pid))
    mkdirSync(dir)
    symlinkSync(cwd, join(dir, 'cwd'))
    writeFileSync(join(dir, 'cmdline'), args.join('\0') + '\0')
    writeFileSync(join(dir, 'stat'), `${pid} (node) ${state} 1 ${'0 '.repeat(17)}${pid}`)
  }
  return { bin, add, controller: makeController(fx, { procRoot }) }
}

test('does not adopt editors, script arguments or another installation', async (t) => {
  const { add, bin, controller } = await setup(t)
  add(11, ['vim', 'llbot.js'])
  add(12, ['node', 'tool.js', join(bin, 'llbot.js')])
  add(13, ['node', '/other/llbot.js'])
  add(14, ['node', '../llbot-core.js'])
  add(15, ['node', '-e', '42', 'llbot.js'])
  add(16, ['node', 'llbot.js'], '/other')
  add(17, ['node', 'llbot.js'], bin, 'Z')
  add(18, ['node', '--require', 'llbot.js', 'app.js'])
  assert.equal(controller.hasProcesses(), false)
})

test('recognizes Node entrypoints, absolute paths and proot working directories', async (t) => {
  const { add, bin, controller } = await setup(t)
  add(21, ['/usr/bin/node', '--no-warnings', './llbot.js'], '/host/rootfs' + bin)
  add(22, [process.execPath, join(bin, 'llbot-manager.js')], '/')
  add(23, ['node', '--require', './preload.js', 'llbot-core.js'])
  controller.refresh()
  assert.deepEqual(controller._procs.map(p => p.type), ['supervisor', 'manager', 'core'])
})

test('a probe finishing after the tree disappears cannot restore ready state', async (t) => {
  const { add, controller } = await setup(t)
  add(31, ['node', 'llbot.js'])
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  controller._portOpen = () => gate
  const pending = controller.probe()
  controller._scanProcesses = () => []
  controller.refresh()
  finish(true)
  await pending
  assert.equal(controller._webui.ready, false)
  assert.equal(controller.isLoggedIn(), false)
})
