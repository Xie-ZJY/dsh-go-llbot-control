// 测试用的假 core：监听 WebUI / OneBot 端口、写日志和会话文件、按 marker 决定是否忽略 SIGTERM。
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const cwd = process.cwd()
const mode = existsSync(join(cwd, 'mode-qr')) ? 'qr' : 'normal'
const webuiPort = Number(process.env.LLBOT_WEBUI_PORT)
const stubborn = () => existsSync(join(cwd, 'stubborn-core'))
const parentArg = process.argv.find((arg) => arg.startsWith('--parent-pid='))
const parent = parentArg ? Number(parentArg.split('=')[1]) : NaN

// 与真实 LLBot 生成的二维码文件同尺寸量级即可。
const QrPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      // 控制器探端口时会立刻销毁连接；假的 HTTP 服务也要像真服务器一样接住 RST。
      socket.on('error', () => {})
      socket.end('ok')
    })
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(server)
    })
  })
}

const servers = []
servers.push(await listen(webuiPort))

let onebotPort = null
if (mode === 'normal') {
  try {
    const plugins = JSON.parse(readFileSync(join(cwd, 'data', 'instances', 'default', 'plugins.json'), 'utf8'))
    for (const entry of plugins.entries ?? []) {
      if (!entry.name?.includes('onebot') || entry.disabled) continue
      const ws = (entry.config?.connect ?? []).find((conn) => conn.type === 'ws' && conn.enable)
      if (ws) onebotPort = Number(ws.port)
    }
    if (onebotPort) servers.push(await listen(onebotPort))
  } catch {
    /* 单测里 OneBot 端口可选 */
  }
}

const logsDir = join(cwd, 'data', 'logs')
mkdirSync(logsDir, { recursive: true })
const logFile = join(logsDir, `llbot-fake-${process.pid}.log`)
const log = (line) => writeFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { flag: 'a' })

log(`[I] fake core starting webui=${webuiPort} onebot=${onebotPort ?? 'none'} mode=${mode}`)
if (mode === 'normal') {
  const sessionDir = join(cwd, 'data', 'plugin-data', '@luckylillia-dev+plugin-nt-protocol')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'qq-session-123456.json'), JSON.stringify({ uin: '123456', nick: 'FakeNick' }))
  log('[I] [NTQQ 协议] qq-protocol Login successful! UID: u_fake, nick: "FakeNick"')
  log('[I] [NTQQ 协议] qq-protocol [QQ Server] Online registered!')
} else {
  const dir = join(cwd, 'data', 'instances', 'default', 'plugin-data', '@luckylillia-dev+plugin-nt-protocol', 'shared', 'temp')
  mkdirSync(dir, { recursive: true })
  const qr = join(dir, 'login-qrcode.png')
  writeFileSync(qr, Buffer.from(QrPngBase64, 'base64'))
  log(`[I] [NTQQ 协议] qq-protocol 二维码文件已保存: ${qr}`)
}

let stopping = false
function shutdown() {
  if (stubborn() || stopping) return
  stopping = true
  for (const server of servers) {
    try {
      server.close()
    } catch {
      /* ignore */
    }
  }
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

if (Number.isInteger(parent) && parent > 0) {
  const timer = setInterval(() => {
    if (stubborn()) return
    try {
      process.kill(parent, 0)
    } catch (error) {
      if (error?.code === 'ESRCH') {
        clearInterval(timer)
        shutdown()
      }
    }
  }, 100)
  timer.unref()
}
