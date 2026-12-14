// LLBot 进程控制器。
//
// 目标只有一件事：**启动、停止都可靠**。为此：
//   - 状态来自 /proc + 端口探测，不靠上一次点按留下的内存状态；
//   - LLBot 的进程树是 supervisor(llbot.js) → manager(llbot-manager.js) → core(llbot-core.js)，
//     三者按命令行里的脚本名 + 工作目录识别，能认出插件启动的，也能认出外部启动的；
//   - 停止时先给 supervisor 发 SIGTERM，让它自己走管理器关实例、关 WebUI；
//     超时后才对仍然存在的进程逐个 SIGKILL，不用 pkill -f，也不依赖进程组；
//   - 引擎重启不影响 LLBot：子进程 detached、stdio 落到文件，插件重新加载后靠 /proc 对账；
//   - 日志只用于识别登录 / 二维码 / 验证提示，且过滤聊天内容与令牌。
import { spawn } from 'node:child_process'
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, readlinkSync,
  renameSync, statSync, writeFileSync, writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { connect } from 'node:net'
import { parseLine } from './logparse.js'

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

export const QR_PLACEHOLDER =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='

const DEFAULT_ROOT = '/root/workspace/llbot'
const DEFAULT_WEBUI_PORT = 5099
const START_ARGS = Object.freeze([
  '--ntqq-mode=direct',
  '--plugin',
  '@luckylillia-dev/plugin-onebot11',
])
const SCRIPT_TYPES = new Map([
  ['llbot.js', 'supervisor'],
  ['llbot-manager.js', 'manager'],
  ['llbot-core.js', 'core'],
])
const LOG_ROTATE_BYTES = 2 * 1024 * 1024
const LOG_READ_TAIL = 64 * 1024
const QR_MAX_AGE_MS = 3 * 60 * 1000

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function validPort(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null
}

/** 探端口用纯 Node net.connect：引擎里 PATH 残缺，调 nc 不可靠。 */
function portOpen(port, host = '127.0.0.1', timeout = 800) {
  return new Promise((resolvePromise) => {
    let settled = false
    const sock = connect({ port, host })
    const done = (ok) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolvePromise(ok)
    }
    sock.setTimeout(timeout)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function listDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function readProcStat(procRoot, pid) {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    const close = raw.lastIndexOf(')')
    if (close < 0) return null
    const rest = raw.slice(close + 2).trim().split(/\s+/)
    const startTicks = Number(rest[19])
    if (!Number.isFinite(startTicks)) return null
    return {
      state: rest[0],
      ppid: Number(rest[1]),
      pgrp: Number(rest[2]),
      session: Number(rest[3]),
      startTicks,
    }
  } catch {
    return null
  }
}

function readCmdlineTokens(procRoot, pid) {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean)
  } catch {
    return []
  }
}

function readCwd(procRoot, pid) {
  try {
    return readlinkSync(join(procRoot, String(pid), 'cwd'))
  } catch {
    return ''
  }
}

function readEnviron(procRoot, pid) {
  const out = {}
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'environ'), 'utf8')
    for (const pair of raw.split('\0')) {
      const i = pair.indexOf('=')
      if (i > 0) out[pair.slice(0, i)] = pair.slice(i + 1)
    }
  } catch {
    /* 外部进程可能读不到环境，退回配置文件 */
  }
  return out
}

function normalizePath(path) {
  return String(path ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}

/** proot 里 /proc/<pid>/cwd 是宿主路径，结尾仍然是 .../bin/llbot，不能直接和虚拟路径比较。 */
function cwdMatches(cwd, binDir) {
  if (!cwd) return false
  const c = normalizePath(cwd)
  const b = normalizePath(binDir)
  return c === b || c.endsWith(b.startsWith('/') ? b : `/${b}`)
}

function scriptTypeOf(tokens, cwd, binDir) {
  const cwdOk = cwdMatches(cwd, binDir)
  for (const token of tokens.slice(1)) {
    const name = basename(token)
    const type = SCRIPT_TYPES.get(name)
    if (!type) continue
    if (!token.includes('/')) {
      if (cwdOk) return type
      continue
    }
    if (cwdOk) return type
    const expected = normalizePath(join(binDir, name))
    const actual = normalizePath(token)
    if (actual === expected || actual.endsWith(expected)) return type
  }
  return null
}

function connectHost(host) {
  const h = String(host ?? '').trim()
  if (!h || h === '0.0.0.0' || h === '::' || h === '[::]' || h === 'localhost') return '127.0.0.1'
  return h.replace(/^\[|\]$/g, '')
}

function parseArgPort(tokens, name) {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith(`${name}=`)) {
      const port = validPort(token.slice(name.length + 1))
      if (port) return port
    }
    if (token === name) {
      const port = validPort(tokens[i + 1])
      if (port) return port
    }
  }
  return null
}

function pickRoot(opts, storeRoot) {
  if (opts.root) return resolve(opts.root)
  const candidates = [storeRoot, process.env.LLBOT_DIR, DEFAULT_ROOT, join(process.cwd(), 'llbot'), join(homedir(), 'llbot')]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      if (existsSync(join(candidate, 'bin', 'llbot', 'llbot.js'))) return resolve(candidate)
    } catch {
      /* skip */
    }
  }
  return resolve(candidates.find(Boolean) || DEFAULT_ROOT)
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
}

export function redactLine(line) {
  return String(line)
    .replace(/(\b(?:access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|secret|api[_-]?key)\b\s*[:=]\s*['"]?)([^\s,;'"&]{4,})/gi, '$1•••')
    .replace(/\b(Bearer)\s+[A-Za-z0-9_\-.=]+/gi, '$1 •••')
    .replace(/([?&](?:access_token|auth_token|token|key|sig)=)[^&\s]+/gi, '$1•••')
    .replace(/(\bheader token\s+)(\S+)/gi, '$1•••')
    .replace(/(\[SignToken\]\s+acquired\s+")[^"]+(")/gi, '$1•••$2')
}

export function isDisplayable(line) {
  // 不把聊天内容、二维码登录 URL、验证链接画到面板里；多行 JSON 的续行也要一起挡掉。
  const noise = [
    /[▄▀█]/,
    /二维码网址|captcha\.luckylillia\.com|accounts\.qq\.com\/safe|txz\.qq\.com/,
    /收到正向 Websocket 消息|收到正向 WebSocket 消息/,
    /事件上报|WebSocket 事件上报/,
    /有一个 Websocket 连接断开|有一个 WebSocket 连接断开|ws connect \//,
    /receive ws header token|header token/i,
    /\[收-[私群友]/,
    /\bparams:\s*\{/,
    /\bmessage:\s*\[/,
    /\baction:\s*['"]/,
    /^\s*(?:params|echo|post_type|message_type|sub_type|raw_message)\s*:/,
    /\bdata:\s*\{\s*text:/,
    /^\s*[{}[\],;]+\s*$/,
    /^\s*UIN:\s*\d+\s*$/,
    /\[dsh-go\] start LLBot/,
  ]
  if (noise.some((re) => re.test(line))) return false
  // LLBot 启动时会打印 LuckyLillia 的 ASCII 标志；整行符号太多，没有诊断价值。
  if (line.length >= 20) {
    const readable = line.match(/[A-Za-z0-9\u4e00-\u9fff]/g)?.length ?? 0
    if (readable / line.length < 0.45) return false
  }
  return true
}

function trimLine(line, max = 200) {
  const s = redactLine(stripAnsi(line)).trimEnd()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function clipText(text, max = 40) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export function formatDuration(ms, zh = true) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return zh ? `${s} 秒` : `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return zh ? `${m} 分 ${s % 60} 秒` : `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return zh ? `${h} 小时 ${m % 60} 分` : `${h}h ${m % 60}m`
}

export function opError(code, detail) {
  const error = new Error(detail || code)
  error.code = code
  if (detail) error.detail = String(detail)
  return error
}

function blankLoginState() {
  return { login: false, uid: null, uin: null, nick: null, qrPath: null, qrAt: 0, notice: null, onlineAt: 0 }
}

const VERIFY_TEXT = {
  slider: '需要滑块验证，请在 LLBot WebUI 里完成',
  device: '需要新设备验证，请在手机 QQ 上确认',
  'token-missing': '未配置 Auth Token，请在 LLBot WebUI 里填写',
  'token-invalid': 'Auth Token 无效，请重新获取后在 WebUI 填写',
  'token-retry': 'Auth Token 校验失败，LLBot 会自动重试',
}

export class LlbotController {
  constructor(opts = {}) {
    this._opts = opts
    this._procRoot = opts.procRoot ?? '/proc'
    this._storeFile = opts.storeFile ?? join(dshHome(), 'llbot-control.json')
    this._store = this._loadStore()
    this.root = pickRoot(opts, this._store.root)
    this.binDir = join(this.root, 'bin', 'llbot')
    this._entry = join(this.binDir, 'llbot.js')
    this._logFile = opts.logFile ?? join(this.binDir, 'data', 'llbot-control.log')
    this._downloadDir = opts.downloadDir ?? '/sdcard/Download/DSH-Go'
    this._nodePath = opts.nodePath ?? process.execPath
    this._baseEnv = opts.env ?? process.env
    this._defaultWebuiPort =
      validPort(opts.webuiPort) ?? validPort(process.env.LLBOT_WEBUI_PORT) ?? DEFAULT_WEBUI_PORT
    this._startArgs = opts.startArgs ?? START_ARGS
    this._pollMs = opts.pollMs ?? 200
    this._portTimeoutMs = opts.portTimeoutMs ?? 800
    this._startWaitMs = opts.startWaitMs ?? 18_000
    this._stopGraceMs = opts.stopGraceMs ?? 30_000
    this._killWaitMs = opts.killWaitMs ?? 3000
    this._startupGraceMs = opts.startupGraceMs ?? 30_000
    this._qrMaxAgeMs = opts.qrMaxAgeMs ?? QR_MAX_AGE_MS
    this._clockTicksPerSec = opts.clockTicksPerSec ?? 100

    this._procs = []
    this._busy = false
    this._phase = null
    this._error = null
    this._lastExit = null
    this._probePromise = null
    this._watcher = { file: null, offset: 0, partial: '' }
    this._watchSince = null
    this._logState = blankLoginState()
    this._session = null
    this._sessionCache = { path: null, mtimeMs: 0, value: null }
    this._version = null
    this._versionCache = { file: null, mtimeMs: 0 }
    this._webui = { ready: false, host: '127.0.0.1', port: this._defaultWebuiPort }
    this._onebot = { ready: false, configured: false, host: '127.0.0.1', port: null, kind: null }
    this._qrCache = { path: null, mtimeMs: 0, data: null }
    this._disposed = false
    this.refresh()
  }

  // ───────────────────────────── 小工具 ─────────────────────────────

  _loadStore() {
    try {
      const raw = JSON.parse(readFileSync(this._storeFile, 'utf8'))
      return {
        configVersion: 2,
        root: typeof raw.root === 'string' ? raw.root : '',
        pid: Number.isInteger(Number(raw.pid)) && Number(raw.pid) > 0 ? Number(raw.pid) : null,
        startTicks: Number.isFinite(Number(raw.startTicks)) ? Number(raw.startTicks) : null,
        startedAt: Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : null,
      }
    } catch {
      return { configVersion: 2, root: '', pid: null, startTicks: null, startedAt: null }
    }
  }

  _saveStore() {
    try {
      mkdirSync(dirname(this._storeFile), { recursive: true })
      const tmp = join(dirname(this._storeFile), `.llbot-control.${process.pid}.${Date.now()}.tmp`)
      const data = {
        configVersion: 2,
        root: this.root,
        pid: this._store.pid ?? null,
        startTicks: this._store.startTicks ?? null,
        startedAt: this._store.startedAt ?? null,
      }
      writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
      renameSync(tmp, this._storeFile)
    } catch {
      /* 存储失败不拖垮面板 */
    }
  }

  _clearRunRecord() {
    this._store.pid = null
    this._store.startTicks = null
    this._store.startedAt = null
    this._saveStore()
  }

  _setError(code, detail = '') {
    this._error = { code, detail: String(detail || '').slice(0, 180), at: Date.now() }
  }

  _clearError() {
    this._error = null
  }

  _now() {
    return Date.now()
  }

  _startMs(startTicks) {
    try {
      const uptime = Number(readFileSync(this._procRoot === '/proc' ? '/proc/uptime' : join(this._procRoot, 'uptime'), 'utf8').split(/\s+/)[0])
      if (!Number.isFinite(uptime)) return null
      const seconds = startTicks / this._clockTicksPerSec
      const age = Math.max(0, uptime - seconds)
      return Date.now() - age * 1000
    } catch {
      return null
    }
  }

  // ───────────────────────────── 进程发现 ─────────────────────────────

  _scanProcesses() {
    const out = []
    for (const entry of listDir(this._procRoot)) {
      if (!/^\d+$/.test(entry.name)) continue
      const pid = Number(entry.name)
      const stat = readProcStat(this._procRoot, pid)
      // 僵尸进程不算活着：它们已经退出，只是还没被回收。
      if (!stat || stat.state === 'Z' || stat.state === 'X' || stat.state === 'x') continue
      const tokens = readCmdlineTokens(this._procRoot, pid)
      if (!tokens.length) continue
      const cwd = readCwd(this._procRoot, pid)
      const type = scriptTypeOf(tokens, cwd, this.binDir)
      if (!type) continue
      out.push({ pid, ppid: stat.ppid, type, startTicks: stat.startTicks, startMs: this._startMs(stat.startTicks), cwd })
    }
    out.sort((a, b) => a.startTicks - b.startTicks || a.pid - b.pid)
    return out
  }

  _validateStore(procs) {
    if (this._store.pid == null && this._store.startTicks == null) return
    if (this._phase === 'starting') return
    const sup = procs.find((p) => p.type === 'supervisor')
    const samePid = sup && Number(this._store.pid) === sup.pid
    const sameStart = samePid && (this._store.startTicks == null || Number(this._store.startTicks) === sup.startTicks)
    if (!sameStart) this._clearRunRecord()
  }

  _resetLogin() {
    this._logState = blankLoginState()
  }

  _resetRuntime() {
    this._logState = blankLoginState()
    this._watcher = { file: null, offset: 0, partial: '' }
    this._watchSince = null
    this._webui.ready = false
    this._onebot.ready = false
    this._webui.host = '127.0.0.1'
    this._webui.port = this._defaultWebuiPort
    this._qrCache = { path: null, mtimeMs: 0, data: null }
  }

  refresh() {
    const previous = this._procs
    const procs = this._scanProcesses()
    this._procs = procs
    this._validateStore(procs)
    const had = previous.length > 0
    const has = procs.length > 0

    if (had && !has) {
      if (this._phase !== 'stopping' && this._phase !== 'starting') {
        this._lastExit = { at: this._now() }
        if (!this._error) {
          const detail = this._readDisplayLines(1)[0] || ''
          this._setError('exited', detail)
        }
      }
      this._resetRuntime()
    } else if (!had && has) {
      if (this._error?.code === 'exited') this._clearError()
      this._lastExit = null
    }

    if (!has && !this._phase) {
      if (this._store.pid != null || this._store.startTicks != null) this._clearRunRecord()
    }
    return this
  }

  _computeState() {
    const has = this._procs.length > 0
    if (!has) return existsSync(this._entry) ? 'stopped' : 'missing'
    if (this._phase === 'stopping') return 'stopping'
    if (this._phase === 'starting') return 'starting'
    const sup = this._procs.find((p) => p.type === 'supervisor')
    if (!sup) return 'residual'
    if (!this._webui.ready) {
      const age = sup.startMs ? this._now() - sup.startMs : Infinity
      if (age >= 0 && age < this._startupGraceMs) return 'starting'
    }
    return 'running'
  }

  // ───────────────────────────── 端口 / OneBot 配置 ─────────────────────────────

  _detectWebuiConfig(running) {
    let port = null
    let host = null
    if (running) {
      for (const type of ['supervisor', 'manager']) {
        const proc = this._procs.find((p) => p.type === type)
        if (!proc) continue
        const env = readEnviron(this._procRoot, proc.pid)
        if (!port) port = validPort(env.LLBOT_WEBUI_PORT)
        if (!host && env.LLBOT_WEBUI_HOST) host = env.LLBOT_WEBUI_HOST
        if (!port) port = parseArgPort(readCmdlineTokens(this._procRoot, proc.pid), '--webui-port')
        if (port && host) break
      }
      if (!port || !host) {
        const manager = readJson(join(this.binDir, 'data', 'manager.json'))
        if (!port) port = validPort(manager?.gateway?.port)
        if (!host && typeof manager?.gateway?.host === 'string' && manager.gateway.host) host = manager.gateway.host
      }
    }
    return { port: port || this._defaultWebuiPort, host: host || '127.0.0.1' }
  }

  _readOnebotConfig() {
    const dataDir = join(this.binDir, 'data')
    const manager = readJson(join(dataDir, 'manager.json'))
    const names = []
    if (typeof manager?.defaultInstance === 'string') names.push(manager.defaultInstance)
    for (const entry of listDir(join(dataDir, 'instances'))) {
      if (entry.isDirectory() && !names.includes(entry.name)) names.push(entry.name)
    }
    let fallbackHttp = null
    for (const name of names) {
      const plugins = readJson(join(dataDir, 'instances', name, 'plugins.json'))
      if (!Array.isArray(plugins?.entries)) continue
      for (const entry of plugins.entries) {
        if (entry?.disabled || typeof entry?.name !== 'string' || !entry.name.includes('onebot')) continue
        const connections = entry.config?.connect
        if (!Array.isArray(connections)) continue
        for (const conn of connections) {
          if (!conn?.enable || !['ws', 'http'].includes(conn.type)) continue
          const port = validPort(conn.port)
          if (!port) continue
          const item = { kind: conn.type, host: conn.host || '127.0.0.1', port }
          if (conn.type === 'ws') return item
          if (!fallbackHttp) fallbackHttp = item
        }
      }
    }
    return fallbackHttp
  }

  // ───────────────────────────── 日志 ─────────────────────────────

  _latestLlmLog() {
    let best = null
    for (const entry of listDir(join(this.binDir, 'data', 'logs'))) {
      if (!entry.isFile() || !/^llbot-.*\.log$/.test(entry.name)) continue
      const path = join(this.binDir, 'data', 'logs', entry.name)
      try {
        const st = statSync(path)
        if (!best || st.mtimeMs > best.mtimeMs) best = { path, mtimeMs: st.mtimeMs, size: st.size }
      } catch {
        /* skip */
      }
    }
    return best
  }

  _readTail(file, maxBytes = LOG_READ_TAIL) {
    try {
      const st = statSync(file)
      if (!st.isFile() || st.size === 0) return []
      const start = Math.max(0, st.size - maxBytes)
      const len = st.size - start
      const buf = Buffer.alloc(len)
      const fd = openSync(file, 'r')
      try {
        readSync(fd, buf, 0, len, start)
      } finally {
        closeSync(fd)
      }
      const lines = buf.toString('utf8').split(/\r?\n/)
      if (start > 0) lines.shift()
      return lines
    } catch {
      return []
    }
  }

  _readDisplayLines(max = 20) {
    const llm = this._latestLlmLog()
    let control = null
    try {
      control = statSync(this._logFile)
    } catch {
      /* 还没有控制台日志 */
    }
    let file = null
    if (control && control.isFile() && control.size > 0 && (!llm || control.mtimeMs >= llm.mtimeMs - 1500)) file = this._logFile
    else if (llm) file = llm.path
    else if (control && control.isFile()) file = this._logFile
    if (!file) return []
    const lines = []
    for (const raw of this._readTail(file, 96 * 1024)) {
      const clean = trimLine(raw)
      if (clean && isDisplayable(clean)) lines.push(clean)
    }
    return lines.slice(-max)
  }

  _scanLog() {
    const latest = this._latestLlmLog()
    if (!latest) return
    if (this._watchSince && latest.mtimeMs < this._watchSince - 2000) return

    const changed = this._watcher.file !== latest.path
    if (changed) {
      if (this._watcher.file) this._resetLogin()
      this._watcher.file = latest.path
      this._watcher.offset = Math.max(0, latest.size - LOG_READ_TAIL)
      this._watcher.partial = ''
    }
    if (latest.size < this._watcher.offset) {
      this._watcher.offset = 0
      this._watcher.partial = ''
      this._resetLogin()
    }
    if (latest.size <= this._watcher.offset) return

    const len = Math.min(latest.size - this._watcher.offset, 1024 * 1024)
    const buf = Buffer.alloc(len)
    try {
      const fd = openSync(latest.path, 'r')
      try {
        readSync(fd, buf, 0, len, this._watcher.offset)
      } finally {
        closeSync(fd)
      }
    } catch {
      return
    }
    this._watcher.offset += len
    const text = this._watcher.partial + buf.toString('utf8')
    const lines = text.split(/\r?\n/)
    this._watcher.partial = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const event = parseLine(line)
      if (event) this._applyLogEvent(event)
    }
    if (this._watcher.partial.length > 8192) this._watcher.partial = this._watcher.partial.slice(-8192)
  }

  _applyLogEvent(event) {
    switch (event.type) {
      case 'login-success': {
        const p = event.payload
        this._logState.login = true
        this._logState.onlineAt = this._now()
        this._logState.notice = null
        this._logState.qrPath = null
        this._logState.qrAt = 0
        if (p.nick) this._logState.nick = p.nick
        if (p.uid) this._logState.uid = p.uid
        if (p.uin) this._logState.uin = p.uin
        break
      }
      case 'online': {
        this._logState.login = true
        this._logState.onlineAt = this._now()
        this._logState.notice = null
        this._logState.qrPath = null
        break
      }
      case 'qr-saved': {
        this._logState.login = false
        this._logState.uid = null
        this._logState.uin = null
        this._logState.nick = null
        this._logState.onlineAt = 0
        this._logState.notice = null
        this._logState.qrPath = event.payload.path || null
        this._logState.qrAt = this._now()
        break
      }
      case 'verify': {
        this._logState.notice = VERIFY_TEXT[event.payload.kind] || '请到 LLBot WebUI 里完成验证'
        this._logState.qrPath = null
        break
      }
      case 'login-failed': {
        this._logState.login = false
        this._logState.notice = '登录失败，请查看日志'
        break
      }
      default:
        break
    }
  }

  _readSession() {
    const dataDir = join(this.binDir, 'data')
    const roots = [join(dataDir, 'plugin-data')]
    for (const inst of listDir(join(dataDir, 'instances'))) {
      if (inst.isDirectory()) roots.push(join(dataDir, 'instances', inst.name, 'plugin-data'))
    }
    let best = null
    for (const root of roots) {
      for (const plugin of listDir(root)) {
        if (!plugin.isDirectory()) continue
        const dir = join(root, plugin.name)
        for (const file of listDir(dir)) {
          if (!file.isFile() || !/^qq-session-\d+\.json$/.test(file.name)) continue
          const path = join(dir, file.name)
          try {
            const mtimeMs = statSync(path).mtimeMs
            if (!best || mtimeMs > best.mtimeMs) best = { path, mtimeMs }
          } catch {
            /* skip */
          }
        }
      }
    }
    if (!best) {
      this._session = null
      return
    }
    if (this._sessionCache.path !== best.path || this._sessionCache.mtimeMs !== best.mtimeMs) {
      const j = readJson(best.path)
      const uin = j?.uin ? String(j.uin) : null
      const nick = j?.nick ? String(j.nick) : null
      this._sessionCache = {
        path: best.path,
        mtimeMs: best.mtimeMs,
        value: uin || nick ? { uin, nick, at: best.mtimeMs } : null,
      }
    }
    this._session = this._sessionCache.value
  }

  _syncVersion() {
    const file = join(this.binDir, 'package.json')
    try {
      const mtimeMs = statSync(file).mtimeMs
      if (this._versionCache.file !== file || this._versionCache.mtimeMs !== mtimeMs) {
        const j = readJson(file)
        this._version = typeof j?.version === 'string' ? j.version : null
        this._versionCache = { file, mtimeMs }
      }
    } catch {
      this._version = null
    }
  }

  // ───────────────────────────── 二维码 / 账号 ─────────────────────────────

  _discoverQrFiles() {
    const dirs = new Set()
    const dataDir = join(this.binDir, 'data')
    for (const inst of listDir(join(dataDir, 'instances'))) {
      if (!inst.isDirectory()) continue
      for (const plugin of listDir(join(dataDir, 'instances', inst.name, 'plugin-data'))) {
        if (!plugin.isDirectory()) continue
        const base = join(dataDir, 'instances', inst.name, 'plugin-data', plugin.name)
        dirs.add(join(base, 'shared', 'temp'))
        dirs.add(join(base, 'temp'))
      }
    }
    for (const plugin of listDir(join(dataDir, 'plugin-data'))) {
      if (!plugin.isDirectory()) continue
      const base = join(dataDir, 'plugin-data', plugin.name)
      dirs.add(join(base, 'shared', 'temp'))
      dirs.add(join(base, 'temp'))
    }
    dirs.add(join(dataDir, 'temp'))
    const found = []
    for (const dir of dirs) {
      for (const file of listDir(dir)) {
        if (!file.isFile() || !/\.(?:png|jpe?g)$/i.test(file.name) || !/qr/i.test(file.name)) continue
        const path = join(dir, file.name)
        try {
          found.push({ path, mtimeMs: statSync(path).mtimeMs })
        } catch {
          /* skip */
        }
      }
    }
    return found
  }

  _currentQrPath() {
    const candidates = []
    if (this._logState.qrPath) candidates.push(this._logState.qrPath)
    for (const entry of this._discoverQrFiles()) candidates.push(entry.path)
    let best = null
    for (const path of new Set(candidates)) {
      try {
        const st = statSync(path)
        if (!st.isFile()) continue
        if (this._now() - st.mtimeMs > this._qrMaxAgeMs) continue
        if (!best || st.mtimeMs > best.mtimeMs) best = { path, mtimeMs: st.mtimeMs }
      } catch {
        /* skip */
      }
    }
    return best?.path ?? null
  }

  qrAvailable() {
    this.refresh()
    return Boolean(this._currentQrPath())
  }

  qrDataUrl() {
    const path = this._currentQrPath()
    if (!path) return null
    try {
      const st = statSync(path)
      const mtimeMs = Math.floor(st.mtimeMs)
      if (st.size > 64 * 1024) return null
      if (this._qrCache.path !== path || this._qrCache.mtimeMs !== mtimeMs || !this._qrCache.data) {
        const bytes = readFileSync(path)
        this._qrCache = { path, mtimeMs, data: `data:image/png;base64,${bytes.toString('base64')}` }
      }
      return this._qrCache.data
    } catch {
      return null
    }
  }

  saveQr() {
    const path = this._currentQrPath()
    if (!path) throw opError('qr-missing')
    try {
      mkdirSync(this._downloadDir, { recursive: true })
      const dest = join(this._downloadDir, 'llbot-login-qrcode.png')
      copyFileSync(path, dest)
      return dest
    } catch (error) {
      throw opError('save-failed', error?.message ?? String(error))
    }
  }

  _accountInfo() {
    if (!this._isLoggedIn()) return null
    const nick = this._logState.nick || this._session?.nick || null
    const uin = this._logState.uin || this._session?.uin || null
    if (!nick && !uin) return null
    return { nick, uin }
  }

  _accountText(zh) {
    const account = this._accountInfo()
    if (!account) return ''
    if (account.nick && account.uin) return `${account.nick}（${account.uin}）`
    return account.nick || account.uin || ''
  }

  _isLoggedIn() {
    return Boolean(this._logState.login || this._onebot.ready)
  }

  isLoggedIn() {
    this.refresh()
    return this._isLoggedIn()
  }

  // ───────────────────────────── 探测 ─────────────────────────────

  async probe() {
    if (this._probePromise) return this._probePromise
    this._probePromise = (async () => {
      this.refresh()
      const running = this._procs.length > 0
      const webui = this._detectWebuiConfig(running)
      this._webui.host = webui.host
      this._webui.port = webui.port

      const onebot = this._readOnebotConfig()
      this._onebot.configured = Boolean(onebot)
      this._onebot.kind = onebot?.kind ?? null
      this._onebot.port = onebot?.port ?? null
      this._onebot.host = onebot?.host ?? '127.0.0.1'

      if (running) {
        const checks = [portOpen(this._webui.port, connectHost(this._webui.host), this._portTimeoutMs)]
        if (onebot) checks.push(portOpen(onebot.port, connectHost(onebot.host), this._portTimeoutMs))
        const results = await Promise.all(checks)
        this._webui.ready = Boolean(results[0])
        this._onebot.ready = Boolean(onebot && results[1])
        this._scanLog()
        this._readSession()
        this._syncVersion()
      } else {
        this._webui.ready = false
        this._onebot.ready = false
      }
      return this
    })().finally(() => {
      this._probePromise = null
    })
    return this._probePromise
  }

  // ───────────────────────────── 启动 / 停止 ─────────────────────────────

  get busy() {
    return this._busy
  }

  get webuiPort() {
    return this._webui.port || this._defaultWebuiPort
  }

  hasProcesses() {
    this.refresh()
    return this._procs.length > 0
  }

  startBlocker() {
    this.refresh()
    if (this._procs.length) return this._procs.some((p) => p.type === 'supervisor') ? 'already-running' : 'residual'
    if (!existsSync(this._entry)) return 'entry-missing'
    return null
  }

  stopBlocker() {
    this.refresh()
    return this._procs.length ? null : 'not-running'
  }

  _rotateLog() {
    try {
      const st = statSync(this._logFile)
      if (st.isFile() && st.size > LOG_ROTATE_BYTES) renameSync(this._logFile, `${this._logFile}.1`)
    } catch {
      /* 没有旧日志或不能改名，继续追加即可 */
    }
  }

  async _preflightPorts() {
    const onebot = this._readOnebotConfig()
    const checks = [{ port: this._defaultWebuiPort, label: 'WebUI' }]
    if (onebot && onebot.port !== this._defaultWebuiPort) checks.push({ port: onebot.port, label: 'OneBot' })
    const results = await Promise.all(checks.map((c) => portOpen(c.port, '127.0.0.1', this._portTimeoutMs)))
    for (let i = 0; i < checks.length; i++) {
      if (results[i]) {
        const error = opError('port-busy', String(checks[i].port))
        this._setError('port-busy', String(checks[i].port))
        throw error
      }
    }
  }

  _kill(proc, signal) {
    const stat = readProcStat(this._procRoot, proc.pid)
    if (!stat || stat.startTicks !== proc.startTicks || stat.state === 'Z') return false
    try {
      process.kill(proc.pid, signal)
      return true
    } catch (error) {
      return error?.code === 'ESRCH' ? false : false
    }
  }

  start() {
    return this._run(() => this._startInternal())
  }

  stop() {
    return this._run(() => this._stopInternal())
  }

  restart() {
    return this._run(async () => {
      this.refresh()
      if (this._procs.length) {
        try {
          await this._stopInternal()
        } catch (error) {
          if (error?.code !== 'not-running') throw error
        }
      }
      return this._startInternal()
    })
  }

  async _run(fn) {
    if (this._busy) throw opError('busy')
    this._busy = true
    try {
      return await fn()
    } finally {
      this._busy = false
      this._phase = null
    }
  }

  async _startInternal() {
    this.refresh()
    if (this._procs.length) {
      throw opError(this._procs.some((p) => p.type === 'supervisor') ? 'already-running' : 'residual')
    }
    if (!existsSync(this._entry)) {
      const error = opError('entry-missing', this._entry)
      this._setError('entry-missing', this._entry)
      throw error
    }
    try {
      await this._preflightPorts()
    } catch (error) {
      throw error
    }
    this._clearError()
    this._lastExit = null
    this._phase = 'starting'
    this._resetLogin()
    this._watchSince = this._now() - 1000
    this._watcher = { file: null, offset: 0, partial: '' }
    this._rotateLog()

    let fd = null
    let proc = null
    let spawnError = null
    try {
      mkdirSync(dirname(this._logFile), { recursive: true })
      fd = openSync(this._logFile, 'a')
      try {
        writeSync(fd, `\n[${new Date().toISOString()}] [dsh-go] start LLBot\n`)
      } catch {
        /* 标记写不进去不影响启动 */
      }
      const env = {
        ...this._baseEnv,
        LLBOT_WEBUI_HOST: '127.0.0.1',
        LLBOT_WEBUI_PORT: String(this._defaultWebuiPort),
      }
      proc = spawn(this._nodePath, [this._entry, ...this._startArgs], {
        cwd: this.binDir,
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      })
      proc.once('error', (error) => {
        spawnError = error
      })
      proc.unref()
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
      fd = null
      await sleep(80)
      if (spawnError || !proc.pid) throw opError('start-failed', spawnError?.message || '无法创建进程')

      const startedAt = this._now()
      const stat = readProcStat(this._procRoot, proc.pid)
      this._store.root = this.root
      this._store.pid = proc.pid
      this._store.startTicks = stat?.startTicks ?? null
      this._store.startedAt = startedAt
      this._saveStore()
      this._watchSince = startedAt - 1000

      const deadline = this._now() + this._startWaitMs
      while (this._now() < deadline) {
        this.refresh()
        if (!this._procs.length) {
          const detail = this._readDisplayLines(1)[0] || ''
          throw opError('start-failed', detail)
        }
        await this.probe()
        if (this._procs.length && this._webui.ready) {
          this._clearError()
          return { ready: true, pid: proc.pid }
        }
        await sleep(this._pollMs)
      }
      if (this._procs.length) return { ready: false, pid: proc.pid }
      const detail = this._readDisplayLines(1)[0] || ''
      throw opError('start-failed', detail)
    } catch (error) {
      let err = error
      if (!err || !['start-failed', 'entry-missing', 'port-busy', 'already-running', 'residual'].includes(err.code)) {
        err = opError('start-failed', err?.message ?? String(err))
      }
      if (['start-failed', 'entry-missing', 'port-busy'].includes(err.code)) {
        if (err.code === 'entry-missing') this._setError('entry-missing', err.detail || this._entry)
        else if (err.code === 'port-busy') this._setError('port-busy', err.detail || '')
        else this._setError('start-failed', err.detail || '')
      }
      if (!this._procs.length) {
        this._clearRunRecord()
        this._resetRuntime()
      }
      throw err
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      if (this._phase === 'starting') this._phase = null
    }
  }

  async _stopInternal() {
    this.refresh()
    if (!this._procs.length) {
      this._clearRunRecord()
      this._resetRuntime()
      throw opError('not-running')
    }
    this._phase = 'stopping'
    const procs = this._procs
    let targets = procs.filter((p) => p.type === 'supervisor')
    if (!targets.length) targets = procs.filter((p) => p.type === 'manager')
    if (!targets.length) targets = procs.filter((p) => p.type === 'core')
    for (const proc of targets) this._kill(proc, 'SIGTERM')

    try {
      const deadline = this._now() + this._stopGraceMs
      while (this._now() < deadline) {
        await sleep(this._pollMs)
        this.refresh()
        if (!this._procs.length) break
      }
      if (this._procs.length) {
        for (const proc of this._procs) this._kill(proc, 'SIGKILL')
        const killDeadline = this._now() + this._killWaitMs
        while (this._now() < killDeadline) {
          await sleep(100)
          this.refresh()
          if (!this._procs.length) break
        }
      }
      if (this._procs.length) {
        const pids = this._procs.map((p) => p.pid).join(',')
        this._setError('stop-incomplete', pids)
        throw opError('stop-incomplete', pids)
      }
      this._clearRunRecord()
      this._clearError()
      this._lastExit = null
      this._resetRuntime()
      return { stopped: true }
    } finally {
      if (this._phase === 'stopping') this._phase = null
    }
  }

  // ───────────────────────────── 展示数据 ─────────────────────────────

  webuiUrl() {
    return `http://${connectHost(this._webui.host)}:${this.webuiPort}`
  }

  onebotUrl() {
    if (!this._onebot.configured || !this._onebot.port) return null
    const scheme = this._onebot.kind === 'http' ? 'http' : 'ws'
    return `${scheme}://${connectHost(this._onebot.host)}:${this._onebot.port}`
  }

  recentLogLines(zh = true, max = 16) {
    const lines = this._readDisplayLines(max)
    if (!lines.length) return [{ title: zh ? '（暂无日志）' : '(no logs yet)', tone: 'muted' }]
    return lines.map((line) => ({ title: clipText(line, 120), tone: 'muted' }))
  }

  diagnosticsText(zh = true) {
    const s = this.snapshot(zh)
    const header = [
      zh ? 'LLBot 诊断' : 'LLBot diagnostics',
      `${zh ? '状态' : 'State'}: ${s.stateText}`,
      `${zh ? '进程' : 'Process'}: ${s.procText}`,
      `${zh ? '来源' : 'Source'}: ${s.sourceText}`,
      `${zh ? '登录' : 'Login'}: ${s.loginText}`,
      `WebUI: ${s.webuiText}`,
      `OneBot: ${s.onebotText}`,
      `${zh ? '版本' : 'Version'}: ${s.versionText}`,
      `${zh ? '建议' : 'Advice'}: ${s.advice}`,
    ].join('\n')
    const logs = this._readDisplayLines(40).join('\n')
    return clipText(`${header}\n---\n${logs || (zh ? '（暂无日志）' : '(no logs yet)')}`, 8000)
  }

  snapshot(zh = true) {
    this.refresh()
    const procs = this._procs
    const has = procs.length > 0
    const state = this._computeState()
    const sup = procs.find((p) => p.type === 'supervisor')
    const roleLabels = zh
      ? { supervisor: '主控', manager: '管理', core: '实例' }
      : { supervisor: 'supervisor', manager: 'manager', core: 'core' }
    let procText
    if (!has) procText = zh ? '未运行' : 'not running'
    else {
      const parts = []
      for (const type of ['supervisor', 'manager', 'core']) {
        const pids = procs.filter((p) => p.type === type).map((p) => p.pid)
        if (pids.length) parts.push(`${roleLabels[type]} ${pids.join('、')}`)
      }
      procText = parts.join(' · ')
    }

    const owned = Boolean(
      sup && Number(this._store.pid) === sup.pid &&
      (this._store.startTicks == null || Number(this._store.startTicks) === sup.startTicks),
    )
    const sourceText = has ? (owned ? (zh ? '本插件' : 'plugin') : (zh ? '外部启动' : 'external')) : '—'

    const webuiReady = has && this._webui.ready
    const onebotReady = has && this._onebot.ready
    const accountText = this._accountText(zh)
    const loggedIn = has && this._isLoggedIn()
    const qrAvailable = has && Boolean(this._currentQrPath())

    let loginText
    if (!has) loginText = zh ? '未运行' : 'not running'
    else if (state === 'starting' && this._phase === 'starting') loginText = zh ? '启动中' : 'starting'
    else if (state === 'stopping') loginText = zh ? '停止中' : 'stopping'
    else if (state === 'residual') loginText = zh ? '残留进程，先停止' : 'stale process; stop first'
    else if (onebotReady) loginText = `${zh ? '已登录' : 'logged in'}${accountText ? ` · ${accountText}` : ''}`
    else if (this._logState.login) {
      loginText = `${zh ? '登录成功' : 'logged in'}${accountText ? ` · ${accountText}` : ''}`
      if (this._onebot.configured) loginText += zh ? ' · OneBot 未起' : ' · OneBot down'
    } else if (qrAvailable) loginText = zh ? '待扫码' : 'waiting for scan'
    else loginText = zh ? '登录中' : 'logging in'

    const webuiText = state === 'missing'
      ? '—'
      : `${webuiReady ? (zh ? '就绪' : 'up') : (zh ? '未起' : 'down')} · ${this.webuiPort}`
    const onebotText = !this._onebot.configured
      ? (zh ? '未配置' : 'not configured')
      : (state === 'missing' ? '—' : `${onebotReady ? (zh ? '监听中' : 'listening') : (zh ? '未起' : 'down')} · ${this._onebot.port}`)
    const qrText = state === 'missing'
      ? '—'
      : loggedIn
        ? (zh ? '不需要（已登录）' : 'not needed (logged in)')
        : qrAvailable
          ? (zh ? '等待扫码' : 'waiting for scan')
          : (zh ? '未生成' : 'none')

    let stateText
    let stateTone
    if (state === 'missing') {
      stateText = zh ? '找不到 LLBot' : 'LLBot missing'
      stateTone = 'bad'
    } else if (state === 'stopped') {
      stateText = zh ? '已停止' : 'Stopped'
      stateTone = 'info'
    } else if (state === 'starting') {
      stateText = zh ? '启动中' : 'Starting'
      stateTone = 'warn'
    } else if (state === 'stopping') {
      stateText = zh ? '停止中' : 'Stopping'
      stateTone = 'warn'
    } else if (state === 'residual') {
      stateText = zh ? '残留进程' : 'Stale process'
      stateTone = 'warn'
    } else {
      stateText = zh ? '运行中' : 'Running'
      stateTone = 'good'
    }

    let stateCaption
    if (state === 'missing') stateCaption = zh ? '找不到入口文件' : 'entry not found'
    else if (!has) stateCaption = zh ? '没有进程' : 'no process'
    else {
      const start =
        sup?.startMs != null && Number.isFinite(sup.startMs)
          ? sup.startMs
          : (owned ? this._store.startedAt : null)
      const uptime = start ? Math.max(0, this._now() - start) : null
      stateCaption = uptime != null ? `${zh ? '已运行' : 'up'} ${formatDuration(uptime, zh)}` : ''
    }

    let advice
    let adviceTone
    if (this._error) {
      advice = this._errorAdvice(this._error, zh)
      adviceTone = 'bad'
    } else if (state === 'missing') {
      advice = zh
        ? `找不到 LLBot 目录：${this.root}。检查安装路径或 LLBOT_DIR。`
        : `LLBot directory not found: ${this.root}. Check the install path or LLBOT_DIR.`
      adviceTone = 'bad'
    } else if (state === 'starting') {
      advice = zh ? '正在启动 LLBot，稍等几秒…' : 'Starting LLBot; give it a few seconds…'
      adviceTone = 'info'
    } else if (state === 'stopping') {
      advice = zh ? '正在优雅停止 LLBot…' : 'Stopping LLBot gracefully…'
      adviceTone = 'info'
    } else if (state === 'residual') {
      advice = zh
        ? '发现残留进程（没有主控），点「停止」清理后再启动。'
        : 'Stale LLBot process without a supervisor. Tap Stop to clean it up first.'
      adviceTone = 'warn'
    } else if (state === 'stopped') {
      advice = zh
        ? '点「启动」拉起 LLBot；首次登录用二维码页扫码。'
        : 'Tap Start to launch LLBot; use the QR page for first login.'
      adviceTone = 'info'
    } else if (!webuiReady) {
      advice = zh ? '进程在跑，但 WebUI 端口还没就绪，请查看日志。' : 'Process is up but WebUI is not ready; check the logs.'
      adviceTone = 'warn'
    } else if (this._logState.notice) {
      advice = this._logState.notice
      adviceTone = 'warn'
    } else if (onebotReady) {
      advice = zh ? '一切正常，QQ 消息通道已就绪。' : 'All good; the QQ message channel is ready.'
      adviceTone = 'good'
    } else if (this._logState.login) {
      advice = zh ? 'QQ 已登录，等待 OneBot 服务启动…' : 'QQ is logged in; waiting for OneBot…'
      adviceTone = 'info'
    } else if (qrAvailable) {
      advice = zh
        ? '等待扫码：打开二维码页，用手机 QQ 扫码并确认新设备。'
        : 'Waiting for scan: open the QR page, scan with mobile QQ and confirm the new device.'
      adviceTone = 'warn'
    } else if (!procs.some((p) => p.type === 'manager') && !procs.some((p) => p.type === 'core')) {
      advice = zh ? '只有主控在跑，实例还没起来，请查看日志。' : 'Only the supervisor is running; check the logs.'
      adviceTone = 'warn'
    } else {
      advice = zh ? '进程已启动，等待 QQ 登录…' : 'Process started; waiting for QQ login…'
      adviceTone = 'info'
    }

    const time = new Date().toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour12: false })
    return {
      state,
      stateText,
      stateTone,
      stateCaption,
      procText,
      sourceText,
      loginText,
      webuiText,
      onebotText,
      qrText,
      versionText: this._version || '—',
      advice,
      adviceTone,
      updatedText: zh ? `更新于 ${time}` : `Updated ${time}`,
      webuiUrl: this.webuiUrl(),
      onebotUrl: this.onebotUrl(),
    }
  }

  _errorAdvice(error, zh) {
    const detail = error.detail || ''
    switch (error.code) {
      case 'entry-missing':
        return zh ? `找不到 LLBot 入口：${detail || this._entry}` : `LLBot entry not found: ${detail || this._entry}`
      case 'port-busy':
        return zh ? `端口 ${detail} 被占用，先停掉占用它的程序。` : `Port ${detail} is busy; stop whatever is using it first.`
      case 'start-failed':
        return zh ? `启动失败${detail ? `：${detail}` : '，点日志查看'}` : `Start failed${detail ? `: ${detail}` : '; check the logs'}`
      case 'exited':
        return zh ? `LLBot 进程已退出${detail ? `：${detail}` : ''}` : `LLBot exited${detail ? `: ${detail}` : ''}`
      case 'stop-incomplete':
        return zh ? `停止未完成，仍有进程：${detail}` : `Stop incomplete; processes remain: ${detail}`
      default:
        return zh ? '操作失败，请查看日志。' : 'Operation failed; check the logs.'
    }
  }

  stripState(zh = true) {
    this.refresh()
    const state = this._computeState()
    let text
    let tone
    if (state === 'missing') {
      text = zh ? 'LLB 目录缺失' : 'LLB missing'
      tone = 'bad'
    } else if (state === 'stopped') {
      text = zh ? 'LLB 已停止' : 'LLB stopped'
      tone = 'muted'
    } else if (state === 'starting') {
      text = zh ? 'LLB 启动中' : 'LLB starting'
      tone = 'warn'
    } else if (state === 'stopping') {
      text = zh ? 'LLB 停止中' : 'LLB stopping'
      tone = 'warn'
    } else if (state === 'residual') {
      text = zh ? 'LLB 残留进程' : 'LLB stale process'
      tone = 'warn'
    } else if (!this._webui.ready) {
      text = zh ? 'LLB 未就绪' : 'LLB not ready'
      tone = 'warn'
    } else if (this._isLoggedIn()) {
      text = zh ? 'LLB 运行中·已登录' : 'LLB running·online'
      tone = 'good'
    } else if (this._currentQrPath()) {
      text = zh ? 'LLB 待扫码' : 'LLB waiting scan'
      tone = 'warn'
    } else if (this._logState.notice) {
      text = zh ? 'LLB 需要处理' : 'LLB needs attention'
      tone = 'warn'
    } else {
      text = zh ? 'LLB 运行中' : 'LLB running'
      tone = 'good'
    }
    return { text, tone, icon: 'robot' }
  }

  qrSnapshot(zh = true) {
    this.refresh()
    const state = this._computeState()
    const time = new Date().toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour12: false })
    const at = zh ? `更新于 ${time}` : `Updated ${time}`
    if (state === 'missing') {
      return { qrData: QR_PLACEHOLDER, qrNote: zh ? '找不到 LLBot 目录。' : 'LLBot directory not found.', qrTone: 'bad', qrAt: at }
    }
    if (state === 'stopped' || state === 'starting' || state === 'stopping' || state === 'residual') {
      const note =
        state === 'starting'
          ? (zh ? 'LLB 正在启动，稍等就会出现登录二维码。' : 'LLB is starting; the QR will appear shortly.')
          : state === 'stopping'
            ? (zh ? 'LLB 正在停止。' : 'LLB is stopping.')
            : state === 'residual'
              ? (zh ? '发现残留进程，先到主面板点「停止」。' : 'Stale processes found; stop them from the main panel first.')
              : (zh ? 'LLB 没有在运行，先点「启动」。' : 'LLB is not running. Start it first.')
      return { qrData: QR_PLACEHOLDER, qrNote: note, qrTone: 'info', qrAt: at }
    }
    if (this._isLoggedIn()) {
      const account = this._accountText(zh)
      return {
        qrData: QR_PLACEHOLDER,
        qrNote: zh
          ? `已登录${account ? `：${account}` : ''}，不需要再扫码。`
          : `Logged in${account ? ` as ${account}` : ''}; no QR needed.`,
        qrTone: 'good',
        qrAt: at,
      }
    }
    const data = this.qrDataUrl()
    if (data) {
      return {
        qrData: data,
        qrNote: zh
          ? '用手机 QQ 扫一扫；过期会自动刷新，扫完要在手机 QQ 上确认新设备。'
          : 'Scan with mobile QQ. It refreshes when expired; confirm the new device on the phone.',
        qrTone: 'warn',
        qrAt: at,
      }
    }
    return {
      qrData: QR_PLACEHOLDER,
      qrNote: zh
        ? '还没有二维码：等待扫码登录，或二维码已过期正在刷新。'
        : 'No QR yet; waiting for login or refreshing an expired code.',
      qrTone: 'info',
      qrAt: at,
    }
  }

  dispose() {
    // 没有任何常驻定时器，也不杀 LLBot：引擎退出 / 插件重载后它继续在后台跑，
    // 下次加载会用 /proc 和 ~/.dsh/llbot-control.json 重新对账。
    this._disposed = true
  }
}
