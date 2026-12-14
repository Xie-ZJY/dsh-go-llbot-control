// 测试用的假 manager：启动 core、写 state/manager.json，支持优雅停止与 marker 注入。
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cwd = process.cwd()
const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--parent-pid='))
const parentArg = process.argv.slice(2).find((arg) => arg.startsWith('--parent-pid='))
const parent = parentArg ? Number(parentArg.split('=')[1]) : NaN

const child = spawn(
  process.execPath,
  [join(here, 'llbot-core.js'), ...args, '--instance', 'default', `--parent-pid=${process.pid}`],
  { stdio: 'inherit', env: { ...process.env, LLBOT_MANAGED: '1' } },
)

mkdirSync(join(cwd, 'data', 'state'), { recursive: true })
writeFileSync(join(cwd, 'data', 'state', 'manager.json'), JSON.stringify({ pid: process.pid, host: 'localhost', since: Date.now() }))

let stopping = false
const stubborn = () => existsSync(join(cwd, 'stubborn-manager'))
const killChild = (signal) => {
  try {
    child.kill(signal)
  } catch {
    /* ignore */
  }
}

async function shutdown(code = 0) {
  if (stopping) {
    killChild('SIGKILL')
    process.exit(code)
  }
  stopping = true
  if (stubborn()) return
  if (child.exitCode == null) killChild('SIGTERM')
  const timer = setTimeout(() => killChild('SIGKILL'), 400)
  await new Promise((resolve) => {
    if (child.exitCode != null) resolve()
    else child.once('exit', resolve)
  })
  clearTimeout(timer)
  process.exit(code)
}

process.on('SIGTERM', () => void shutdown(0))
process.on('SIGINT', () => void shutdown(0))
child.on('exit', () => {
  if (!stopping) process.exit(0)
})

if (Number.isInteger(parent) && parent > 0) {
  const timer = setInterval(() => {
    if (stubborn()) return
    try {
      process.kill(parent, 0)
    } catch (error) {
      if (error?.code === 'ESRCH') {
        clearInterval(timer)
        void shutdown(0)
      }
    }
  }, 100)
  timer.unref()
}
