import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { parseLine } from './logparse.js'
import { listDir, opError, readJson } from './shared.js'

const LOG_READ_TAIL = 64 * 1024
const QR_MAX_AGE_MS = 3 * 60 * 1000

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '')
}

export function redactLine(line) {
  return String(line)
    .replace(/(\b(?:access[_-]?token|auth[_-]?token|refresh[_-]?token|token|password|passwd|secret|api[_-]?key)\b['"]?\s*[:=]\s*['"]?)([^\s,;'"&]+)/gi, '$1•••')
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

// 所有会话、日志偏移和二维码缓存都属于同一次运行。
export class RuntimeInfo {
  constructor(binDir, logFile, options) {
    this.binDir = binDir
    this._logFile = logFile
    this._downloadDir = options.downloadDir ?? '/sdcard/Download/DSH-Go'
    this._qrMaxAgeMs = options.qrMaxAgeMs ?? QR_MAX_AGE_MS
    this.reset()
  }

  reset(since = null) {
    this._watcher = { file: null, offset: 0, partial: '' }
    this._watchSince = since
    this.state = blankLoginState()
    this.session = null
    this._sessionCache = { path: null, mtimeMs: 0, value: null }
    this.version = null
    this._versionCache = { file: null, mtimeMs: 0 }
    this._qrCache = { path: null, mtimeMs: 0, data: null }
    this._decoder = new StringDecoder()
  }

  update() {
    this._scanLog()
    this._readSession()
    this._syncVersion()
  }

  _resetLogin() {
    this.state = blankLoginState()
  }

  _latestBotLog() {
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

  displayLines(max = 20) {
    const botLog = this._latestBotLog()
    let control = null
    try {
      control = statSync(this._logFile)
    } catch {
      /* 还没有控制台日志 */
    }
    let file = null
    if (control && control.isFile() && control.size > 0 && (!botLog || control.mtimeMs >= botLog.mtimeMs - 1500)) file = this._logFile
    else if (botLog) file = botLog.path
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
    const latest = this._latestBotLog()
    if (!latest) return
    if (this._watchSince && latest.mtimeMs < this._watchSince - 2000) return

    const changed = this._watcher.file !== latest.path
    if (changed) {
      if (this._watcher.file) this._resetLogin()
      this._watcher.file = latest.path
      this._watcher.offset = Math.max(0, latest.size - LOG_READ_TAIL)
      this._watcher.partial = ''
      this._decoder = new StringDecoder()
    }
    if (latest.size < this._watcher.offset) {
      this._watcher.offset = 0
      this._watcher.partial = ''
      this._decoder = new StringDecoder()
      this._resetLogin()
    }
    if (latest.size <= this._watcher.offset) return

    const len = Math.min(latest.size - this._watcher.offset, 1024 * 1024)
    const buf = Buffer.alloc(len)
    let count
    try {
      const fd = openSync(latest.path, 'r')
      try {
        count = readSync(fd, buf, 0, len, this._watcher.offset)
      } finally {
        closeSync(fd)
      }
    } catch {
      return
    }
    this._watcher.offset += count
    const text = this._watcher.partial + this._decoder.write(buf.subarray(0, count))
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
        this.state.login = true
        this.state.onlineAt = Date.now()
        this.state.notice = null
        this.state.qrPath = null
        this.state.qrAt = 0
        if (p.nick) this.state.nick = p.nick
        if (p.uid) this.state.uid = p.uid
        if (p.uin) this.state.uin = p.uin
        break
      }
      case 'online': {
        this.state.login = true
        this.state.onlineAt = Date.now()
        this.state.notice = null
        this.state.qrPath = null
        break
      }
      case 'qr-saved': {
        this.state.login = false
        this.state.uid = null
        this.state.uin = null
        this.state.nick = null
        this.state.onlineAt = 0
        this.state.notice = null
        this.state.qrPath = event.payload.path || null
        this.state.qrAt = Date.now()
        break
      }
      case 'verify': {
        this.state.notice = VERIFY_TEXT[event.payload.kind] || '请到 LLBot WebUI 里完成验证'
        this.state.qrPath = null
        break
      }
      case 'login-failed': {
        this.state.login = false
        this.state.notice = '登录失败，请查看日志'
        break
      }
      default:
        break
    }
  }

  *_pluginDirs() {
    const dataDir = join(this.binDir, 'data')
    const roots = [join(dataDir, 'plugin-data')]
    for (const inst of listDir(join(dataDir, 'instances'))) {
      if (inst.isDirectory()) roots.push(join(dataDir, 'instances', inst.name, 'plugin-data'))
    }
    for (const root of roots) {
      for (const entry of listDir(root)) {
        if (entry.isDirectory()) yield join(root, entry.name)
      }
    }
  }

  _readSession() {
    let best = null
    for (const dir of this._pluginDirs()) {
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
    if (!best) {
      this.session = null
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
    this.session = this._sessionCache.value
  }

  _syncVersion() {
    const file = join(this.binDir, 'package.json')
    try {
      const mtimeMs = statSync(file).mtimeMs
      if (this._versionCache.file !== file || this._versionCache.mtimeMs !== mtimeMs) {
        const j = readJson(file)
        this.version = typeof j?.version === 'string' ? j.version : null
        this._versionCache = { file, mtimeMs }
      }
    } catch {
      this.version = null
    }
  }

  *_qrCandidates() {
    if (this.state.qrPath) yield this.state.qrPath
    const dirs = [join(this.binDir, 'data', 'temp')]
    for (const base of this._pluginDirs()) {
      dirs.push(join(base, 'shared', 'temp'), join(base, 'temp'))
    }
    for (const dir of dirs) {
      for (const file of listDir(dir)) {
        if (file.isFile() && /qr.*\.(png|jpe?g)$/i.test(file.name)) yield join(dir, file.name)
      }
    }
  }

  currentQrPath() {
    const now = Date.now()
    let best = null
    for (const path of new Set(this._qrCandidates())) {
      try {
        const st = statSync(path)
        if (!st.isFile()) continue
        if (now - st.mtimeMs > this._qrMaxAgeMs) continue
        if (!best || st.mtimeMs > best.mtimeMs) best = { path, mtimeMs: st.mtimeMs }
      } catch {
        /* skip */
      }
    }
    return best?.path ?? null
  }

  qrDataUrl() {
    const path = this.currentQrPath()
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
    const path = this.currentQrPath()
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
}
