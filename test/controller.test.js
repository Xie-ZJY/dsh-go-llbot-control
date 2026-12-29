import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  binDirOf, cleanup, makeController, makeFixture, sleep, waitFor,
} from './helpers.js'

test('start → ready → stop cleans the whole process tree and ports', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    assert.equal(c.snapshot(true).state, 'stopped')
    const result = await c.start()
    assert.equal(result.ready, true)
    assert.equal(result.pid, c._procs.find((p) => p.type === 'supervisor').pid)

    await waitFor(async () => {
      await c.probe()
      const s = c.snapshot(true)
      return s.state === 'running' && s.loginText.includes('FakeNick') && s.onebotText.includes('监听中')
    })
    const s = c.snapshot(true)
    assert.deepEqual(c._procs.map((p) => p.type), ['supervisor', 'manager', 'core'])
    assert.equal(s.sourceText, '本插件')
    assert.equal(s.webuiText, `就绪 · ${fx.webuiPort}`)
    assert.equal(s.onebotUrl, `ws://127.0.0.1:${fx.onebotPort}`)
    assert.equal(s.versionText, '9.0.13')
    assert.match(s.procText, /主控/)

    await c.stop()
    c.refresh()
    assert.equal(c._procs.length, 0)
    assert.equal(c.snapshot(true).state, 'stopped')
    assert.equal(JSON.parse((await import('node:fs')).readFileSync(fx.storeFile, 'utf8')).pid, null)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('duplicate start / stop are harmless and report a clear code', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    await c.start()
    const before = c._procs.map((p) => p.pid)
    await assert.rejects(() => c.start(), (error) => error.code === 'already-running')
    assert.deepEqual(c._procs.map((p) => p.pid), before)

    await c.stop()
    await assert.rejects(() => c.stop(), (error) => error.code === 'not-running')
  } finally {
    await cleanup(c, fx.root)
  }
})

test('two concurrent starts serialize: one runs, one gets busy', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    const results = await Promise.allSettled([c.start(), c.start()])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.code, 'busy')
    assert.equal(c._procs.filter((p) => p.type === 'supervisor').length, 1)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('restart replaces the process tree', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    await c.start()
    const oldSupervisor = c._procs.find((p) => p.type === 'supervisor').pid
    const result = await c.restart()
    assert.equal(result.ready, true)
    const newSupervisor = c._procs.find((p) => p.type === 'supervisor').pid
    assert.notEqual(newSupervisor, oldSupervisor)
    assert.equal(c._procs.length, 3)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('detects an externally started LLBot and can still stop it', async () => {
  const fx = await makeFixture()
  const storeFile = join(fx.root, 'external-store.json')
  const c = makeController(fx, { storeFile })
  try {
    const proc = spawn(
      process.execPath,
      [join(binDirOf(fx.root), 'llbot.js'), '--ntqq-mode=direct'],
      {
        cwd: binDirOf(fx.root),
        env: { ...process.env, LLBOT_WEBUI_HOST: '127.0.0.1', LLBOT_WEBUI_PORT: String(fx.webuiPort) },
        detached: true,
        stdio: 'ignore',
      },
    )
    proc.unref()
    await waitFor(async () => {
      await c.probe()
      return c._procs.length >= 3 && c._webui.ready
    })
    const s = c.snapshot(true)
    assert.equal(s.state, 'running')
    assert.equal(s.sourceText, '外部启动')
    await c.stop()
    c.refresh()
    assert.equal(c._procs.length, 0)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('residual manager + core (supervisor killed) is detected and cleaned', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    writeFileSync(join(binDirOf(fx.root), 'stubborn-manager'), '1')
    await c.start()
    const supervisor = c._procs.find((p) => p.type === 'supervisor')
    process.kill(supervisor.pid, 'SIGKILL')
    await waitFor(() => {
      c.refresh()
      return c._procs.length > 0 && !c._procs.some((p) => p.type === 'supervisor')
    })
    assert.equal(c.snapshot(true).state, 'residual')
    await assert.rejects(() => c.start(), (error) => error.code === 'residual')
    await c.stop()
    c.refresh()
    assert.equal(c._procs.length, 0)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('a supervisor that ignores SIGTERM is SIGKILLed after the grace period', async () => {
  const fx = await makeFixture()
  const c = makeController(fx, { stopGraceMs: 300 })
  try {
    writeFileSync(join(binDirOf(fx.root), 'stubborn-supervisor'), '1')
    await c.start()
    const startedAt = Date.now()
    await c.stop()
    assert.ok(Date.now() - startedAt >= 250, 'stop must wait for the grace period before SIGKILL')
    c.refresh()
    assert.equal(c._procs.length, 0)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('a core that ignores SIGTERM is still stopped via the manager', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    writeFileSync(join(binDirOf(fx.root), 'stubborn-core'), '1')
    await c.start()
    await c.stop()
    c.refresh()
    assert.equal(c._procs.length, 0)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('start failure leaves no process record and exposes the error', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    writeFileSync(join(binDirOf(fx.root), 'fail-start'), '1')
    await assert.rejects(() => c.start(), (error) => error.code === 'start-failed')
    c.refresh()
    assert.equal(c._procs.length, 0)
    const s = c.snapshot(true)
    assert.equal(s.state, 'stopped')
    assert.match(s.advice, /启动失败/)
    assert.equal(JSON.parse((await import('node:fs')).readFileSync(fx.storeFile, 'utf8')).pid, null)
  } finally {
    await cleanup(c, fx.root)
  }
})

test('a busy WebUI port blocks start, with a port-busy code', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  const server = createServer()
  try {
    await new Promise((resolve) => server.listen(fx.webuiPort, '127.0.0.1', resolve))
    await assert.rejects(() => c.start(), (error) => error.code === 'port-busy' && error.detail === String(fx.webuiPort))
    assert.equal(c._procs.length, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await cleanup(c, fx.root)
  }
})

test('engine reload: a new controller adopts a still-running process from the store', async () => {
  const fx = await makeFixture()
  const first = makeController(fx)
  let second
  try {
    await first.start()
    first.dispose()
    second = makeController(fx)
    await second.probe()
    const s = second.snapshot(true)
    assert.equal(s.state, 'running')
    assert.equal(s.sourceText, '本插件')
    await second.stop()
    second.refresh()
    assert.equal(second._procs.length, 0)
  } finally {
    await cleanup(second ?? first, fx.root)
  }
})

test('QR mode reports waiting-for-scan and exposes the QR image', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    writeFileSync(join(binDirOf(fx.root), 'mode-qr'), '1')
    await c.start()
    await waitFor(async () => {
      await c.probe()
      return c.qrAvailable()
    })
    const s = c.snapshot(true)
    assert.equal(s.state, 'running')
    assert.match(s.loginText, /待扫码/)
    assert.match(s.advice, /扫码/)
    const data = c.qrDataUrl()
    assert.ok(data?.startsWith('data:image/png;base64,'))
    assert.match(c.qrSnapshot(true).qrNote, /扫一扫/)
    assert.equal(c.stripState(true).tone, 'warn')
  } finally {
    await cleanup(c, fx.root)
  }
})

test('diagnostics never include the OneBot token and stay within the copy limit', async () => {
  const fx = await makeFixture()
  const c = makeController(fx)
  try {
    await c.start()
    await c.probe()
    const text = c.diagnosticsText(true)
    assert.ok(text.length <= 8000)
    assert.ok(!text.includes('secret_test_token'))
  } finally {
    await cleanup(c, fx.root)
  }
})

test('missing Node executable releases the lock and permits a retry', async t => {
  const fx = await makeFixture()
  const c = makeController(fx, { nodePath: join(fx.root, 'missing-node') })
  t.after(() => cleanup(c, fx.root))
  await assert.rejects(c.start(), { code: 'start-failed' })
  assert.equal(c.busy, false)
  assert.equal(c.hasProcesses(), false)
  assert.equal(c.startBlocker(), null)
  c._nodePath = process.execPath
  assert.equal((await c.restart()).ready, true)
  await c.stop()
})

test('a surviving manager must not masquerade as a successful start', async t => {
  const fx = await makeFixture()
  const c = makeController(fx)
  t.after(() => cleanup(null, fx.root))
  c._scanProcesses = () => [{ type: 'manager', pid: 102, startTicks: 2 }]
  c._portOpen = async () => true
  await assert.rejects(c._waitForSupervisor(101, 1), { code: 'start-failed' })
})
