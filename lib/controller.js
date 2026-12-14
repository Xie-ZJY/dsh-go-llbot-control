import { spawn } from 'node:child_process'
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, readlinkSync,
  renameSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { connect } from 'node:net'
import { parseLine } from './logparse.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 探端口用纯 Node net.connect：引擎里 PATH 残缺，调 nc 不可靠。 */
function portOpen(port, host = '127.0.0.1', timeout = 1200) {
  return new Promise((resolvePromise) => {
    const sock = connect({ port, host })
    const done = (ok) => {
      sock.destroy()
      resolvePromise(ok)
    }
    sock.setTimeout(timeout)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

export const QR_PLACEHOLDER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='

const DEFAULT_ROOT = '/root/workspace/llbot'
const LOG_LIMIT = 200
const LOG_SHOW = 16

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function readCmdline(pid) {
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ') } catch { return '' }
}

function readCwd(pid) {
  try { return readlinkSync(`/proc/${pid}/cwd`) } catch { return '' }
}

function looksLikeManager(pid, binDir) {
  if (!pidAlive(pid)) return false
  const cmd = readCmdline(pid)
  if (!cmd || !cmd.includes('llbot.js')) return false
  const cwd = readCwd(pid)
  if (!cwd) return true
  return cwd.endsWith(binDir) || cwd.endsWith(binDir.replace(/^\/+/, ''))
}

function findCorePids(binDir) {
  const out = []
  let entries = []
  try { entries = readdirSync('/proc') } catch { return out }
  const coreEntry = join(binDir, 'llbot-core.js')
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    if (readCmdline(pid).includes(coreEntry)) out.push(pid)
  }
  return out
}

function pickRoot(storeRoot) {
  const cands = []
  if (storeRoot) cands.push(storeRoot)
  if (process.env.LLBOT_DIR) cands.push(process.env.LLBOT_DIR)
  cands.push(DEFAULT_ROOT, join(process.cwd(), 'llbot'), join(homedir(), 'llbot'))
  for (const c of cands) {
    if (!c) continue
    try {
      const r = resolve(c)
      if (existsSync(join(r, 'bin', 'llbot', 'llbot.js'))) return r
    } catch { /* skip */ }
  }
  return storeRoot ? resolve(storeRoot) : DEFAULT_ROOT
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
}

function redact(line) {
  return line
    .replace(/(\b(?:access_token|auth_token|token)\b\s*[:=]?\s*['"]?)([A-Za-z0-9_\-.=]{4,})/gi, '$1•••')
    .replace(/(Bearer\s+)[A-Za-z0-9_\-.]+/gi, '$1•••')
}

function displayable(line) {
  // 不把聊天内容、二维码登录 URL、验证链接这类东西画到面板里
  if (/[▄▀█]/.test(line)) return false
  if (/二维码网址|captcha\.luckylillia\.com|accounts\.qq\.com\/safe/.test(line)) return false
  if (/收到正向 Websocket 消息|事件上报|有一个 Websocket 连接断开|ws connect \//.test(line)) return false
  if (/receive ws header token|header token/i.test(line)) return false
  return true
}

function trimLine(line, max = 180) {
  const s = redact(stripAnsi(line)).trimEnd()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分 ${s % 60} 秒`
  const h = Math.floor(m / 60)
  return `${h} 小时 ${m % 60} 分`
}

export class LlbotController {
  constructor(opts = {}) {
    this._storeFile = opts.storeFile ?? join(dshHome(), 'llbot-control.json')
    this._store = this._loadStore()
    this.root = pickRoot(this._store.root)
    this.binDir = join(this.root, 'bin', 'llbot')
    this.webuiPort = 5099
    this._logFile = join(this.binDir, 'data', 'llbot-control.log')
    this._logOffset = 0
    this._logBuf = ''
    this._logTimer = null
    this._proc = null
    this._pid = this._store.pid ?? null
    this._startedAt = this._store.startedAt ?? null
    this._state = 'stopped'
    this._owned = false
    this._busy = false
    this._stopRequested = false
    this._startTimer = null
    this._lastError = null
    this._lastExit = { code: null, at: null }
    this._logs = []
    this._webui = { ready: false, host: '127.0.0.1', port: null }
    this._onebot = { ready: false, host: '127.0.0.1', port: null }
    this._account = { uid: null, nick: null, uin: null }
    this._qrPath = null
    this._qrCache = { path: null, mtimeMs: 0, data: null }
    this._notice = null
    this._lastLineBudget = 0
    this.reconcile()
  }

  _loadStore() {
    try {
      const raw = JSON.parse(readFileSync(this._storeFile, 'utf8'))
      return { configVersion: 1, root: raw.root || '', pid: raw.pid ?? null, startedAt: raw.startedAt ?? null }
    } catch {
      return { configVersion: 1, root: '', pid: null, startedAt: null }
    }
  }

  _saveStore() {
    try {
      mkdirSync(dirname(this._storeFile), { recursive: true })
      const tmp = join(dirname(this._storeFile), `.llbot-control.${Date.now()}.tmp`)
      writeFileSync(tmp, JSON.stringify({ root: this.root, pid: this._store.pid, startedAt: this._store.startedAt }, null, 2), 'utf8')
      renameSync(tmp, this._storeFile)
    } catch { /* 存储失败不拖垮面板 */ }
  }

  _clearRunRecord() {
    this._store.pid = null
    this._store.startedAt = null
    this._saveStore()
  }

  _readManagerPid() {
    try {
      const file = join(this.binDir, 'data', 'state', 'manager.json')
      const j = JSON.parse(readFileSync(file, 'utf8'))
      const pid = Number(j.pid)
      if (Number.isInteger(pid) && pid > 0) return pid
    } catch { /* ignore */ }
    return null
  }

  reconcile() {
    const savedPid = Number(this._store.pid)
    if (Number.isInteger(savedPid) && looksLikeManager(savedPid, this.binDir)) {
      this._pid = savedPid
      this._state = 'running'
      this._owned = false
      return
    }
    const mp = this._readManagerPid()
    if (mp && looksLikeManager(mp, this.binDir)) {
      this._pid = mp
      this._store.pid = mp
      this._store.startedAt = this._store.startedAt ?? null
      this._state = 'running'
      this._owned = false
      this._saveStore()
      return
    }
    this._pid = null
    this._state = 'stopped'
    this._clearRunRecord()
  }

  refresh() {
    if ((this._state === 'running' || this._state === 'orphan') && !this._proc && this._pid && !pidAlive(this._pid)) {
      this._pid = null
      this._state = 'stopped'
      this._resetProgress()
      this._clearRunRecord()
    }
    if (this._state === 'stopped' && !this._pid) {
      // 外部新起的 LLB 也认出来，避免面板一直显示已停止
      const mp = this._readManagerPid()
      if (mp && looksLikeManager(mp, this.binDir)) {
        this._pid = mp
        this._state = 'running'
        this._owned = false
      }
    }
  }

  _resetProgress() {
    this._webui = { ready: false, host: '127.0.0.1', port: null }
    this._onebot = { ready: false, host: '127.0.0.1', port: null }
    this._account = { uid: null, nick: null, uin: null }
    this._qrPath = null
    this._qrCache = { path: null, mtimeMs: 0, data: null }
    this._notice = null
  }

  _pushLog(raw) {
    const line = trimLine(raw)
    if (!line) return
    if (!displayable(line)) return
    this._logs.push(line)
    if (this._logs.length > LOG_LIMIT) this._logs.shift()
  }

  _handleLine(raw) {
    const clean = stripAnsi(raw)
    this._pushLog(clean)
    const evt = parseLine(clean)
    if (!evt) return
    switch (evt.type) {
      case 'webui-listening':
        this._webui = { ready: true, host: evt.payload.host, port: evt.payload.port }
        if (this._state === 'starting') this._setRunning()
        break
      case 'instance-ready':
        if (this._state === 'starting') this._setRunning()
        break
      case 'login-success':
        this._account = {
          uid: evt.payload.uid ?? null,
          nick: evt.payload.nick ?? null,
          uin: this._account.uin,
        }
        this._notice = null
        this._qrPath = null
        break
      case 'uin':
        this._account.uin = evt.payload.uin
        break
      case 'onebot-ws':
        this._onebot = { ready: true, host: evt.payload.host, port: evt.payload.port }
        break
      case 'onebot-http':
        if (evt.payload.port) this._onebot = { ready: true, host: evt.payload.host, port: evt.payload.port }
        break
      case 'qr-saved':
        this._qrPath = evt.payload.path
        this._qrCache = { path: null, mtimeMs: 0, data: null }
        this._account = { uid: null, nick: null, uin: this._account.uin }
        break
      case 'verify':
        if (evt.payload.kind === 'slider') this._notice = '需要滑块验证，请在 WebUI 里完成验证'
        else if (evt.payload.kind === 'device') this._notice = '需要新设备验证，请在手机 QQ 上确认'
        else this._notice = '未配置 Auth Token，请在 WebUI 里填入'
        break
      default:
        break
    }
  }

  _setRunning() {
    if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null }
    this._state = 'running'
  }

  _armStartTimer() {
    if (this._startTimer) clearTimeout(this._startTimer)
    this._startTimer = setTimeout(() => {
      if (this._state === 'starting') this._state = 'running'
    }, 25000)
    this._startTimer.unref?.()
  }

  /** 引擎退出后 LLB 还要继续跑：stdout/stderr 落到文件，插件用自己的 tail 读状态，
   *  这样父进程（引擎）死了也不会 EPIPE。 */
  _startLogTailer() {
    this._stopLogTailer()
    this._logTimer = setInterval(() => {
      try { this._readNewLog() } catch { /* ignore */ }
    }, 500)
    this._logTimer.unref?.()
  }

  _stopLogTailer() {
    if (this._logTimer) {
      clearInterval(this._logTimer)
      this._logTimer = null
    }
  }

  _readNewLog() {
    if (!this._logFile || !existsSync(this._logFile)) return
    const size = statSync(this._logFile).size
    if (size <= this._logOffset) return
    const len = Math.min(size - this._logOffset, 1024 * 1024)
    const buf = Buffer.alloc(len)
    const fd = openSync(this._logFile, 'r')
    try { readSync(fd, buf, 0, len, this._logOffset) } finally { closeSync(fd) }
    this._logOffset += len
    this._logBuf += buf.toString('utf8')
    const parts = this._logBuf.split(/\r?\n/)
    this._logBuf = parts.pop() ?? ''
    for (const line of parts) {
      if (line) this._handleLine(line)
    }
    if (this._logBuf.length > 8192) this._logBuf = this._logBuf.slice(-8192)
  }

  _bindProc(proc) {
    proc.once('error', (err) => {
      if (this._proc !== proc) return
      if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null }
      this._stopLogTailer()
      this._lastError = `启动失败：${err?.message ?? err}`
      this._proc = null
      this._pid = null
      this._owned = false
      this._clearRunRecord()
      this._resetProgress()
      this._state = 'stopped'
    })
    proc.once('exit', (code, signal) => {
      if (this._proc !== proc) return
      try { this._readNewLog() } catch { /* ignore */ }
      this._stopLogTailer()
      if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null }
      const intentional = this._stopRequested
      this._lastExit = { code: intentional ? null : (code ?? null), at: Date.now() }
      if (!intentional && code && code !== 0) this._lastError = `LLB 异常退出（code ${code}）`
      this._proc = null
      this._pid = null
      this._owned = false
      this._clearRunRecord()
      this._resetProgress()
      this._state = 'stopped'
    })
  }

  async _withLock(fn) {
    if (this._busy) {
      const e = new Error('操作进行中，请稍候')
      e.status = 409
      throw e
    }
    this._busy = true
    try { return await fn() } finally { this._busy = false }
  }

  start() { return this._withLock(() => this._startInternal()) }

  async _startInternal() {
    this.refresh()
    if (this._state === 'orphan') throw new Error('LLB 正在外部运行，先点「停止」再启动')
    if (this._state !== 'stopped') throw new Error('LLB 已在运行或启动中')
    const entry = join(this.binDir, 'llbot.js')
    if (!existsSync(entry)) throw new Error(`找不到 ${entry}`)
    this._logs = []
    this._lastError = null
    this._lastExit = { code: null, at: null }
    this._notice = null
    this._resetProgress()
    this._stopRequested = false
    this._owned = true
    this._state = 'starting'
    const startedAt = Date.now()
    this._startedAt = startedAt
    this._logOffset = 0
    this._logBuf = ''

    const env = {
      ...process.env,
      LLBOT_WEBUI_HOST: '127.0.0.1',
      LLBOT_WEBUI_PORT: String(this.webuiPort),
    }
    let proc
    let logFd = null
    try {
      try { mkdirSync(dirname(this._logFile), { recursive: true }) } catch { /* ignore */ }
      logFd = openSync(this._logFile, 'w')
      proc = spawn(process.execPath, [
        'llbot.js',
        '--ntqq-mode=direct',
        '--ntqq-sign-cdn=china',
        '--plugin', '@luckylillia-dev/plugin-onebot11',
      ], {
        cwd: this.binDir,
        env,
        stdio: ['ignore', logFd, logFd],
        detached: true,
      })
    } catch (err) {
      this._owned = false
      this._state = 'stopped'
      this._lastError = `启动失败：${err?.message ?? err}`
      throw new Error(this._lastError)
    } finally {
      if (logFd !== null) {
        try { closeSync(logFd) } catch { /* ignore */ }
      }
    }
    this._proc = proc
    this._pid = proc.pid
    this._store.pid = proc.pid
    this._store.startedAt = startedAt
    this._saveStore()
    this._bindProc(proc)
    this._startLogTailer()
    this._armStartTimer()
    return this.snapshot(true)
  }

  stop() { return this._withLock(() => this._stopInternal()) }

  async _stopInternal() {
    this.refresh()
    if (this._state === 'stopped' || this._state === 'stopping') throw new Error('LLB 没有在运行')
    const pid = this._pid || this._store.pid
    this._stopRequested = true
    this._state = 'stopping'
    try {
      const managerAlive = pid && pidAlive(pid) && looksLikeManager(pid, this.binDir)
      if (managerAlive) {
        try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
      }
      const deadline = Date.now() + 12000
      while (Date.now() < deadline) {
        const mgr = pid && pidAlive(pid) && looksLikeManager(pid, this.binDir)
        const cores = findCorePids(this.binDir).filter(pidAlive)
        if (!mgr && cores.length === 0) break
        await sleep(250)
      }
      const mgrLeft = pid && pidAlive(pid) && looksLikeManager(pid, this.binDir)
      const coresLeft = findCorePids(this.binDir).filter(pidAlive)
      if (mgrLeft || coresLeft.length) {
        if (pid) {
          try { process.kill(-pid, 'SIGKILL') } catch { /* ignore */ }
          try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
        }
        for (const cp of coresLeft) { try { process.kill(cp, 'SIGKILL') } catch { /* ignore */ } }
        await sleep(300)
      }
    } finally {
      this._stopLogTailer()
      try { this._readNewLog() } catch { /* ignore */ }
      this._proc = null
      this._pid = null
      this._owned = false
      if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null }
      this._resetProgress()
      this._clearRunRecord()
      this._lastError = null
      this._lastExit = { code: null, at: Date.now() }
      this._state = 'stopped'
      this._stopRequested = false
    }
    return this.snapshot(true)
  }

  restart() {
    return this._withLock(async () => {
      if (this._state === 'stopped') return await this._startInternal()
      await this._stopInternal()
      return await this._startInternal()
    })
  }

  /** 端口是硬证据：WebUI 5099、OneBot 正向 WS 3001 都开才算就绪。 */
  async probe() {
    const onebotPort = this._onebot.port ?? 3001
    const [webui, onebot] = await Promise.all([
      portOpen(this.webuiPort),
      portOpen(onebotPort),
    ])
    this._webui.ready = webui
    if (webui) this._webui.port = this._webui.port ?? this.webuiPort
    this._onebot.ready = onebot
    if (onebot) this._onebot.port = this._onebot.port ?? 3001
    if (!this._account.nick) {
      const a = this._sessionAccount()
      if (a) this._account = { ...this._account, ...a }
    }
  }

  async waitReady(maxMs = 20000) {
    const deadline = Date.now() + maxMs
    while (Date.now() < deadline) {
      this.refresh()
      if (this._state === 'running' && this._webui.ready) return true
      if (this._state === 'stopped') return false
      await sleep(300)
    }
    return this._webui.ready
  }

  /** 登录态持久化文件：引擎重启 / 外部启动时也不至于显示「未登录」。 */
  _sessionAccount() {
    try {
      const dir = join(this.binDir, 'data', 'plugin-data', '@luckylillia-dev+plugin-nt-protocol')
      if (!existsSync(dir)) return null
      const files = readdirSync(dir).filter((f) => /^qq-session-\d+\.json$/.test(f))
      if (!files.length) return null
      let best = null
      let mtime = -1
      for (const f of files) {
        const p = join(dir, f)
        try {
          const mt = statSync(p).mtimeMs
          if (mt > mtime) { mtime = mt; best = p }
        } catch { /* skip */ }
      }
      if (!best) return null
      const j = JSON.parse(readFileSync(best, 'utf8'))
      const uin = j.uin ? String(j.uin) : null
      const nick = j.nick ? String(j.nick) : null
      if (!uin && !nick) return null
      return { uin, nick }
    } catch { return null }
  }

  /** 面板没捕获到 stdout（外部启动 / 引擎重启）时，从 LLB 自己的日志文件兜底。 */
  _diskLogs(max = 16) {
    try {
      const dir = join(this.binDir, 'data', 'logs')
      const files = readdirSync(dir).filter((f) => /^llbot-.*\.log$/.test(f))
      if (!files.length) return []
      let best = null
      let mtime = -1
      for (const f of files) {
        const p = join(dir, f)
        try {
          const mt = statSync(p).mtimeMs
          if (mt > mtime) { mtime = mt; best = p }
        } catch { /* skip */ }
      }
      if (!best) return []
      const raw = readFileSync(best, 'utf8')
      const out = []
      for (const line of raw.split(/\r?\n/)) {
        const l = trimLine(line)
        if (l && displayable(l)) out.push(l)
      }
      return out.slice(-max)
    } catch { return [] }
  }

  recentLogLines(zh = true, max = 14) {
    const source = this._logs.length ? this._logs : this._diskLogs(max)
    const lines = source.slice(-max).map((l) => {
      const title = trimLine(l, 78)
      return { title, tone: 'muted' }
    })
    return lines.length ? lines : [{ title: zh ? '（暂无日志）' : '(no logs yet)', tone: 'muted' }]
  }

  _currentQrPath() {
    const candidates = [this._qrPath]
    candidates.push(join(this.binDir, 'data', 'instances', 'default', 'plugin-data',
      '@luckylillia-dev+plugin-nt-protocol', 'shared', 'temp', 'login-qrcode.png'))
    for (const p of candidates) {
      if (!p || !existsSync(p)) continue
      try {
        const st = statSync(p)
        if (Date.now() - st.mtimeMs < 3 * 60_000) return p
      } catch { /* ignore */ }
    }
    return null
  }

  qrAvailable() {
    return Boolean(this._currentQrPath())
  }

  qrDataUrl() {
    const p = this._currentQrPath()
    if (!p) return null
    try {
      const st = statSync(p)
      const mtimeMs = Math.floor(st.mtimeMs)
      if (this._qrCache.path !== p || this._qrCache.mtimeMs !== mtimeMs || !this._qrCache.data) {
        if (st.size > 48 * 1024) return null
        const b = readFileSync(p)
        this._qrCache = { path: p, mtimeMs, data: `data:image/png;base64,${b.toString('base64')}` }
      }
      return this._qrCache.data
    } catch { return null }
  }

  saveQr() {
    const p = this._currentQrPath()
    if (!p) throw new Error('还没有可保存的二维码（先启动并等它生成）')
    const dir = '/sdcard/Download/DSH-Go'
    try { mkdirSync(dir, { recursive: true }) } catch { /* 目录已存在 */ }
    const dest = join(dir, 'llbot-login-qrcode.png')
    copyFileSync(p, dest)
    return dest
  }

  _webuiUrl() {
    const port = this._webui.port ?? this.webuiPort
    return `http://${this._webui.host || '127.0.0.1'}:${port}`
  }

  _onebotUrl() {
    const port = this._onebot.port ?? 3001
    return `ws://${this._onebot.host || '127.0.0.1'}:${port}`
  }

  stripState(zh = true) {
    const s = this._state
    if (s === 'stopped') return { text: zh ? 'LLB 已停止' : 'LLB stopped', tone: 'muted' }
    if (s === 'starting') return { text: zh ? 'LLB 启动中' : 'LLB starting', tone: 'warn' }
    if (s === 'stopping') return { text: zh ? 'LLB 停止中' : 'LLB stopping', tone: 'warn' }
    if (s === 'orphan') return { text: zh ? 'LLB 外部运行中' : 'LLB running outside', tone: 'warn' }
    if (this._account.nick) return { text: zh ? 'LLB 运行中 · 已登录' : 'LLB running · online', tone: 'good' }
    if (this.qrAvailable()) return { text: zh ? 'LLB 运行中 · 待扫码' : 'LLB running · scan QR', tone: 'warn' }
    return { text: zh ? 'LLB 运行中' : 'LLB running', tone: 'good' }
  }

  qrSnapshot(zh = true) {
    this.refresh()
    const at = zh
      ? `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`
      : `Updated ${new Date().toLocaleTimeString()}`
    if (this._state === 'stopped' || this._state === 'starting' || this._state === 'stopping') {
      const note = this._state === 'starting'
        ? (zh ? 'LLB 正在启动，稍等就会出现登录二维码。' : 'LLB is starting; the QR will appear shortly.')
        : (zh ? 'LLB 没有在运行，先点「启动」。' : 'LLB is not running. Start it first.')
      return { qrData: QR_PLACEHOLDER, qrNote: note, qrTone: 'info', qrAt: at }
    }
    if (this._account.nick) {
      return {
        qrData: QR_PLACEHOLDER,
        qrNote: zh ? `已登录：${this._account.nick}，不需要再扫码。` : `Logged in as ${this._account.nick}; no QR needed.`,
        qrTone: 'good',
        qrAt: at,
      }
    }
    const data = this.qrDataUrl()
    if (data) {
      return {
        qrData: data,
        qrNote: zh ? '用手机 QQ 扫一扫。过期会自动刷新，也可点「刷新」；扫完要在手机 QQ 上确认新设备。' : 'Scan with mobile QQ. It refreshes when expired; confirm on the phone.',
        qrTone: 'warn',
        qrAt: at,
      }
    }
    return {
      qrData: QR_PLACEHOLDER,
      qrNote: zh ? '还没有二维码：等待扫码登录，或二维码已过期正在刷新。' : 'No QR yet; waiting for login or refreshing an expired code.',
      qrTone: 'info',
      qrAt: at,
    }
  }

  snapshot(zh = true) {
    this.refresh()
    const s = this._state
    const running = s === 'running' || s === 'orphan'
    const webuiUp = running && this._webui.ready
    const onebotUp = running && this._onebot.ready

    if (!this._account.nick) {
      const a = this._sessionAccount()
      if (a) this._account = { ...this._account, ...a }
    }
    const hasAccount = Boolean(this._account.nick || this._account.uin)
    const accountText = hasAccount
      ? `${this._account.nick || '—'}${this._account.uin ? `（${this._account.uin}）` : ''}`
      : ''

    let procText
    if (s === 'stopped') procText = zh ? '未运行' : 'not running'
    else if (s === 'orphan') procText = zh ? `外部进程 · pid ${this._pid ?? '—'}` : `external · pid ${this._pid ?? '—'}`
    else procText = `pid ${this._pid ?? '—'}`

    let loginText
    if (s === 'stopped') loginText = zh ? '未运行' : 'not running'
    else if (s === 'starting') loginText = zh ? '启动中' : 'starting'
    else if (s === 'stopping') loginText = zh ? '停止中' : 'stopping'
    else if (accountText) loginText = accountText
    else if (onebotUp) loginText = zh ? '已登录' : 'logged in'
    else if (this.qrAvailable()) loginText = zh ? '待扫码' : 'waiting for scan'
    else loginText = zh ? '未登录' : 'not logged in'

    const webuiText = webuiUp
      ? (zh ? `就绪 · ${this._webui.port ?? this.webuiPort}` : `up · ${this._webui.port ?? this.webuiPort}`)
      : (zh ? '未起' : 'down')
    const onebotText = onebotUp
      ? (zh ? `监听中 · ${this._onebot.port ?? 3001}` : `listening · ${this._onebot.port ?? 3001}`)
      : (zh ? '未起' : 'down')
    const qrText = hasAccount
      ? (zh ? '不需要（已登录）' : 'not needed (logged in)')
      : (this.qrAvailable() ? (zh ? '等待扫码' : 'waiting for scan') : (zh ? '未生成' : 'none'))

    let advice
    if (this._lastError) advice = this._lastError
    else if (s === 'orphan') {
      advice = zh
        ? '这是外部启动的 LLB，插件看不到它的标准输出；可以先停止再用插件启动。'
        : 'This LLB was started outside the plugin; stop it then start it here.'
    } else if (s === 'starting') advice = zh ? '正在启动 LLB，等待日志…' : 'Starting LLB, waiting for logs…'
    else if (s === 'stopping') advice = zh ? '正在优雅停止 LLB…' : 'Stopping LLB gracefully…'
    else if (s === 'stopped') {
      advice = zh
        ? '点「启动」拉起 LLB（约 3 秒）。首次登录请在「登录二维码」页扫码。'
        : 'Tap Start to launch LLB (~3s). For first login, scan on the QR page.'
    } else if (s === 'running') {
      if (hasAccount) {
        advice = onebotUp
          ? (zh ? '一切正常，可以收发 QQ 消息了。' : 'All good, QQ messages flow.')
          : (zh ? 'QQ 已登录，等 OneBot 监听起来…' : 'Logged in; waiting for OneBot…')
      } else if (this._notice) advice = this._notice
      else if (webuiUp && this.qrAvailable()) {
        advice = zh ? '等待扫码：打开「登录二维码」面板，用手机 QQ 扫码确认。' : 'Waiting for QR scan.'
      } else if (webuiUp) {
        advice = zh ? '实例已启动，等待 QQ 登录…' : 'Instance started, waiting for QQ login…'
      } else {
        advice = zh ? '实例已启动，等待 WebUI 就绪…' : 'Instance started, waiting for WebUI…'
      }
    }

    return {
      stateText: {
        stopped: zh ? '已停止' : 'Stopped',
        starting: zh ? '启动中' : 'Starting',
        running: zh ? '运行中' : 'Running',
        stopping: zh ? '停止中' : 'Stopping',
        orphan: zh ? '残留进程' : 'Orphan process',
      }[s] ?? s,
      stateTone: s === 'running' ? 'good' : (s === 'stopped' ? 'muted' : 'warn'),
      stateCaption: this._pid ? `pid ${this._pid}` : (zh ? '没有进程' : 'no process'),
      procText,
      loginText,
      webuiText,
      onebotText,
      qrText,
      advice,
    }
  }

  dispose() {
    if (this._startTimer) { clearTimeout(this._startTimer); this._startTimer = null }
    // 不杀 LLB：引擎退出 / 插件重载后它继续在后台跑，下次加载用 pid 对账接管。
    // stdout 已重定向到文件，不存在父进程退出后写断管（EPIPE）的问题。
    this._stopLogTailer()
  }
}
