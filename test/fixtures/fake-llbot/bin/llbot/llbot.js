// 测试用的假 LLBot supervisor：进程树和真实 LLBot 9 一样是
// llbot.js → llbot-manager.js → llbot-core.js，并保留可注入的“ stubborn ”行为。
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cwd = process.cwd()
if (existsSync(join(cwd, 'fail-start'))) {
  console.error('fake-llbot: deliberate start failure')
  process.exit(3)
}

const child = spawn(
  process.execPath,
  [join(here, 'llbot-manager.js'), ...process.argv.slice(2), `--parent-pid=${process.pid}`],
  { stdio: 'inherit', detached: true, env: process.env },
)
const stubborn = () => existsSync(join(cwd, 'stubborn-supervisor'))
const forward = (signal) => {
  if (stubborn()) return
  try {
    child.kill(signal)
  } catch {
    /* ignore */
  }
}
process.on('SIGTERM', () => forward('SIGTERM'))
process.on('SIGINT', () => forward('SIGINT'))
child.on('exit', (code) => process.exit(code ?? 0))
child.on('error', () => process.exit(1))
