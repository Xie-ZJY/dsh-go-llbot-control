import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LlbotController } from '../lib/controller.js'

const fixtureDir = fileURLToPath(new URL('./fixtures/fake-llbot', import.meta.url))
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

export async function makeFixture() {
  const [webuiPort, onebotPort] = await Promise.all([freePort(), freePort()])
  const root = mkdtempSync(join(tmpdir(), 'llb-test-'))
  cpSync(fixtureDir, root, { recursive: true })
  const instanceDir = join(root, 'bin', 'llbot', 'data', 'instances', 'default')
  mkdirSync(instanceDir, { recursive: true })
  writeFileSync(
    join(instanceDir, 'plugins.json'),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'onebot',
          name: '@luckylillia-dev/plugin-onebot11',
          config: {
            connect: [
              { type: 'ws', enable: true, host: '127.0.0.1', port: onebotPort, token: 'secret_test_token' },
            ],
          },
        },
      ],
    }),
  )
  return { root, webuiPort, onebotPort, storeFile: join(root, 'store.json') }
}

export function makeController(fx, overrides = {}) {
  return new LlbotController({
    root: fx.root,
    webuiPort: fx.webuiPort,
    storeFile: fx.storeFile,
    pollMs: 30,
    portTimeoutMs: 250,
    startWaitMs: 6000,
    stopGraceMs: 1000,
    killWaitMs: 1500,
    startupGraceMs: 10_000,
    ...overrides,
  })
}

export async function waitFor(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(40)
  }
  throw lastError || new Error('waitFor timed out')
}

export async function cleanup(controller, root) {
  try {
    controller?.refresh()
    for (const proc of controller?._procs ?? []) {
      try {
        process.kill(proc.pid, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
  } catch {
    /* ignore */
  }
  await sleep(80)
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

export function binDirOf(root) {
  return join(root, 'bin', 'llbot')
}

export function rootOf(fileUrl) {
  return dirname(fileURLToPath(fileUrl))
}
