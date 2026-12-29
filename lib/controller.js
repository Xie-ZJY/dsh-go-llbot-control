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
import { once } from 'node:events'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { connectHost, endpointUrl, onebotConfig, portOpen, validPort, webuiConfig } from './endpoints.js'
import { readProcStat, scanProcesses, signalProcess } from './processes.js'
import { RuntimeInfo } from './runtime-info.js'
import { opError, readJson } from './shared.js'
import { qrView, statusView, stripView } from './views.js'

export { redactLine, isDisplayable } from './runtime-info.js'
export { opError } from './shared.js'
export { QR_PLACEHOLDER, formatDuration } from './views.js'

// 加载时的版本和覆盖安装后的磁盘版本可能不同，不能把后者当作已生效版本。
const pluginManifest = new URL('../package.json', import.meta.url)
const loadedVersion = readJson(pluginManifest)?.version

const DEFAULT_ROOT = '/root/workspace/llbot'
const DEFAULT_WEBUI_PORT = 5099
const START_ARGS = Object.freeze([
  '--ntqq-mode=direct',
  '--plugin',
  '@luckylillia-dev/plugin-onebot11',
])
const LOG_ROTATE_BYTES = 2 * 1024 * 1024

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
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

export function clipText(text, max = 40) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export class LlbotController {
  constructor(opts = {}) {
    this._procRoot = opts.procRoot ?? '/proc'
    this._storeFile = opts.storeFile ?? join(dshHome(), 'llbot-control.json')
    this._store = this._loadStore()
    this.root = pickRoot(opts, this._store.root)
    this.binDir = join(this.root, 'bin', 'llbot')
    this._entry = join(this.binDir, 'llbot.js')
    this._logFile = opts.logFile ?? join(this.binDir, 'data', 'llbot-control.log')
    this._info = new RuntimeInfo(this.binDir, this._logFile, opts)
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
    this._clockTicksPerSec = opts.clockTicksPerSec ?? 100

    this._procs = []
    this._busy = false
    this._phase = null
    this._error = null
    this._generation = 0
    this._portOpen = opts.portOpen ?? portOpen
    this._probePromise = null
    this._webui = { ready: false, host: '127.0.0.1', port: this._defaultWebuiPort }
    this._onebot = { ready: false, configured: false, host: '127.0.0.1', port: null, kind: null }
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
        startTicks: raw.startTicks != null && Number.isFinite(Number(raw.startTicks)) ? Number(raw.startTicks) : null,
        startedAt: raw.startedAt != null && Number.isFinite(Number(raw.startedAt)) ? Number(raw.startedAt) : null,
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

  _scanProcesses() {
    return scanProcesses(this._procRoot, this.binDir, this._clockTicksPerSec)
  }

  _owns(sup) {
    return Boolean(sup && this._store.pid === sup.pid &&
      (this._store.startTicks == null || this._store.startTicks === sup.startTicks))
  }

  _validateStore(procs) {
    if (this._store.pid == null && this._store.startTicks == null) return
    if (this._phase === 'starting') return
    const sup = procs.find((p) => p.type === 'supervisor')
    if (!this._owns(sup)) this._clearRunRecord()
  }

  _resetRuntime(since = null) {
    this._generation++
    this._probePromise = null
    this._info.reset(since)
    this._webui.ready = false
    this._onebot.ready = false
    this._webui.host = '127.0.0.1'
    this._webui.port = this._defaultWebuiPort
  }

  refresh() {
    const previous = this._procs
    const procs = this._scanProcesses()
    this._procs = procs
    this._validateStore(procs)

    const old = previous.find(p => p.type === 'supervisor')
    const current = procs.find(p => p.type === 'supervisor')
    if (previous.length && !procs.length) {
      if (!this._phase && !this._error) this._setError('exited', this._info.displayLines(1)[0])
      this._resetRuntime()
    } else if (current && previous.length &&
      (old?.pid !== current.pid || old?.startTicks !== current.startTicks)) {
      // 外部重启可能发生在两次轮询之间，不能沿用上一实例的登录和端口状态。
      this._resetRuntime(current.startMs)
    }
    if (!previous.length && procs.length && this._error?.code === 'exited') this._clearError()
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

  qrAvailable() {
    this.refresh()
    return Boolean(this._info.currentQrPath())
  }

  qrDataUrl() {
    return this._info.qrDataUrl()
  }

  saveQr() {
    return this._info.saveQr()
  }

  _accountInfo() {
    if (!this._isLoggedIn()) return null
    const nick = this._info.state.nick || this._info.session?.nick || null
    const uin = this._info.state.uin || this._info.session?.uin || null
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
    return Boolean(this._info.state.login || this._onebot.ready)
  }

  isLoggedIn() {
    this.refresh()
    return this._isLoggedIn()
  }

  probe() {
    if (this._probePromise) return this._probePromise
    this.refresh()
    const generation = this._generation
    const task = this._probe(generation).finally(() => {
      if (this._probePromise === task) this._probePromise = null
    })
    this._probePromise = task
    return task
  }

  async _probe(generation) {
    const running = this._procs.length > 0
    const webui = webuiConfig(this._procs, this._procRoot, this.binDir, this._defaultWebuiPort)
    const onebot = onebotConfig(this.binDir)
    const check = target => running && target
      ? this._portOpen(target.port, connectHost(target.host), this._portTimeoutMs)
      : false
    const [webReady, botReady] = await Promise.all([check(webui), check(onebot)])
    if (generation !== this._generation || this._disposed) return this
    this._webui = { ...webui, ready: webReady }
    this._onebot = { ...onebot, configured: Boolean(onebot), ready: botReady }
    if (running) this._info.update()
    return this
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
    const ports = new Set([this._defaultWebuiPort])
    const onebot = onebotConfig(this.binDir)
    if (onebot) ports.add(onebot.port)
    const checks = [...ports].map(async port => {
      const open = await this._portOpen(port, '127.0.0.1', this._portTimeoutMs)
      return open ? port : null
    })
    const busy = (await Promise.all(checks)).find(Boolean)
    if (busy) throw opError('port-busy', String(busy))
  }

  start() {
    return this._run(() => this._startInternal())
  }

  stop() {
    return this._run(() => this._stopInternal())
  }

  restart() {
    return this._run(async () => {
      await this._stopInternal({ allowStopped: true })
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

  async _spawnSupervisor() {
    mkdirSync(dirname(this._logFile), { recursive: true })
    const fd = openSync(this._logFile, 'a')
    try {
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
      const proc = spawn(this._nodePath, [this._entry, ...this._startArgs], {
        cwd: this.binDir,
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      })
      await once(proc, 'spawn')
      proc.unref()
      return proc.pid
    } finally {
      closeSync(fd)
    }
  }

  async _startInternal() {
    const blocker = this.startBlocker()
    if (blocker) {
      const detail = blocker === 'entry-missing' ? this._entry : undefined
      if (detail) this._setError(blocker, detail)
      throw opError(blocker, detail)
    }
    try {
      await this._preflightPorts()
      this._clearError()
      this._phase = 'starting'
      this._resetRuntime(this._now() - 1000)
      this._rotateLog()
      const pid = await this._spawnSupervisor()
      const startedAt = this._now()
      const startTicks = readProcStat(this._procRoot, pid)?.startTicks ?? null
      this._store = { configVersion: 2, root: this.root, pid, startTicks, startedAt }
      this._saveStore()
      return await this._waitForSupervisor(pid, startTicks)
    } catch (error) {
      const err = ['start-failed', 'port-busy'].includes(error?.code)
        ? error : opError('start-failed', error?.message ?? String(error))
      this._setError(err.code, err.detail)
      if (this._phase === 'starting') {
        this._clearRunRecord()
        this._resetRuntime()
      }
      throw err
    }
  }

  async _waitForSupervisor(pid, startTicks) {
    const deadline = this._now() + this._startWaitMs
    while (true) {
      await this.probe()
      const supervisor = this._procs.find(p => p.type === 'supervisor' && p.pid === pid)
      if (!supervisor || (startTicks != null && supervisor.startTicks !== startTicks)) {
        throw opError('start-failed', this._info.displayLines(1)[0])
      }
      if (this._webui.ready || this._now() >= deadline) return { ready: this._webui.ready, pid }
      await sleep(this._pollMs)
    }
  }

  async _waitForExit(timeout, interval) {
    const deadline = this._now() + timeout
    while (this._procs.length) {
      const remaining = deadline - this._now()
      if (remaining <= 0) break
      await sleep(Math.min(interval, remaining))
      this.refresh()
    }
  }

  async _stopInternal({ allowStopped = false } = {}) {
    if (this.stopBlocker()) {
      if (allowStopped) return
      throw opError('not-running')
    }
    this._phase = 'stopping'
    try {
      const first = ['supervisor', 'manager', 'core'].find(type => this._procs.some(p => p.type === type))
      for (const proc of this._procs) {
        if (proc.type === first) signalProcess(this._procRoot, this.binDir, proc, 'SIGTERM')
      }
      await this._waitForExit(this._stopGraceMs, this._pollMs)
      for (const proc of this._procs) {
        signalProcess(this._procRoot, this.binDir, proc, 'SIGKILL')
      }
      await this._waitForExit(this._killWaitMs, 100)
      if (this._procs.length) {
        const pids = this._procs.map((p) => p.pid).join(',')
        this._setError('stop-incomplete', pids)
        throw opError('stop-incomplete', pids)
      }
      this._clearRunRecord()
      this._clearError()
      return { stopped: true }
    } finally {
      this._phase = null
    }
  }

  // ───────────────────────────── 展示数据 ─────────────────────────────

  webuiUrl() {
    return endpointUrl('http', this._webui)
  }

  onebotUrl() {
    if (!this._onebot.configured || !this._onebot.port) return null
    const scheme = this._onebot.kind === 'http' ? 'http' : 'ws'
    return endpointUrl(scheme, this._onebot)
  }

  recentLogLines(zh = true, max = 16) {
    const lines = this._info.displayLines(max)
    if (!lines.length) return [{ title: zh ? '（暂无日志）' : '(no logs yet)', tone: 'muted', empty: true }]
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
      `${zh ? 'LLBot 版本' : 'LLBot version'}: ${s.versionText}`,
      `${zh ? '插件版本' : 'Plugin version'}: ${s.pluginVersionText}`,
      `${zh ? '建议' : 'Advice'}: ${s.advice}`,
    ].join('\n')
    const logs = this._info.displayLines(40).join('\n')
    return clipText(`${header}\n---\n${logs || (zh ? '（暂无日志）' : '(no logs yet)')}`, 8000)
  }

  _viewState() {
    const has = this._procs.length > 0
    const loggedIn = has && this._isLoggedIn()
    return {
      state: this._computeState(),
      webui: this._webui,
      logState: this._info.state,
      loggedIn,
      qrAvailable: has && !loggedIn && Boolean(this._info.currentQrPath()),
    }
  }

  snapshot(zh = true, refresh = true) {
    if (refresh) this.refresh()
    const sup = this._procs.find(p => p.type === 'supervisor')
    const owned = this._owns(sup)
    return statusView({
      ...this._viewState(),
      phase: this._phase,
      root: this.root,
      procs: this._procs,
      owned,
      startedAt: sup?.startMs ?? (owned ? this._store.startedAt : null),
      now: this._now(),
      accountText: this._accountText(zh),
      onebot: this._onebot,
      version: readJson(join(this.binDir, 'package.json'))?.version,
      pluginVersion: loadedVersion,
      installedVersion: readJson(pluginManifest)?.version,
      error: this._error,
      webuiUrl: this.webuiUrl(),
      onebotUrl: this.onebotUrl(),
    }, zh)
  }

  stripState(zh = true, refresh = true) {
    if (refresh) this.refresh()
    return stripView(this._viewState(), zh)
  }

  qrSnapshot(zh = true, refresh = true) {
    if (refresh) this.refresh()
    const state = this._computeState()
    const loggedIn = this._isLoggedIn()
    return qrView({
      state, loggedIn,
      account: this._accountText(zh),
      data: state === 'running' && !loggedIn ? this.qrDataUrl() : null,
      now: this._now(),
    }, zh)
  }

  dispose() {
    // 没有任何常驻定时器，也不杀 LLBot：引擎退出 / 插件重载后它继续在后台跑，
    // 下次加载会用 /proc 和 ~/.dsh/llbot-control.json 重新对账。
    this._disposed = true
  }
}
