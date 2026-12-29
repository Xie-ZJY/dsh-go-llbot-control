// 渲染只依赖传入的快照；这里不读文件、不探端口，也不触发进程扫描。

export const QR_PLACEHOLDER =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='

export function formatDuration(ms, zh = true) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return zh ? `${s} 秒` : `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return zh ? `${m} 分 ${s % 60} 秒` : `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return zh ? `${h} 小时 ${m % 60} 分` : `${h}h ${m % 60}m`
}

function processText(procs, zh) {
  if (!procs.length) return zh ? '未运行' : 'not running'
  const roleLabels = zh
    ? { supervisor: '主控', manager: '管理', core: '实例' }
    : { supervisor: 'supervisor', manager: 'manager', core: 'core' }
  const parts = []
  for (const type of ['supervisor', 'manager', 'core']) {
    const pids = procs.filter((p) => p.type === type).map((p) => p.pid)
    if (pids.length) parts.push(`${roleLabels[type]} ${pids.join('、')}`)
  }
  return parts.join(' · ')
}

function errorAdvice(error, zh) {
  const detail = error.detail || ''
  switch (error.code) {
    case 'entry-missing':
      return zh ? `找不到 LLBot 入口：${detail}` : `LLBot entry not found: ${detail}`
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

function adviceFor({ state, root, error, logState, qrAvailable, procs, webui, onebot }, zh) {
  let advice
  let adviceTone
  if (error) {
    advice = errorAdvice(error, zh)
    adviceTone = 'bad'
  } else if (state === 'missing') {
    advice = zh
      ? `找不到 LLBot 目录：${root}。检查安装路径或 LLBOT_DIR。`
      : `LLBot directory not found: ${root}. Check the install path or LLBOT_DIR.`
    adviceTone = 'bad'
  } else if (state === 'starting') {
    advice = zh ? '正在启动 LLBot，稍等几秒…' : 'Starting LLBot; give it a few seconds…'
    adviceTone = 'info'
  } else if (state === 'stopping') {
    advice = zh ? '正在关闭 LLBot 和相关服务…' : 'Stopping LLBot gracefully…'
    adviceTone = 'info'
  } else if (state === 'residual') {
    advice = zh
      ? '主控已退出，点「停止」清理残留进程后再启动。'
      : 'Stale LLBot process without a supervisor. Tap Stop to clean it up first.'
    adviceTone = 'warn'
  } else if (state === 'stopped') {
    advice = zh
      ? '点「启动」运行 LLBot。首次登录需要用手机 QQ 扫码。'
      : 'Tap Start to launch LLBot; use the QR page for first login.'
    adviceTone = 'info'
  } else if (!webui.ready) {
    advice = zh ? 'WebUI 尚未就绪，请查看运行日志。' : 'Process is up but WebUI is not ready; check the logs.'
    adviceTone = 'warn'
  } else if (logState.notice) {
    advice = logState.notice
    adviceTone = 'warn'
  } else if (onebot.ready) {
    advice = zh ? 'QQ 消息通道已就绪。' : 'All good; the QQ message channel is ready.'
    adviceTone = 'good'
  } else if (logState.login) {
    advice = zh ? 'QQ 已登录，等待 OneBot 服务启动…' : 'QQ is logged in; waiting for OneBot…'
    adviceTone = 'info'
  } else if (qrAvailable) {
    advice = zh
      ? '点「扫码登录」，用手机 QQ 扫码并确认新设备。'
      : 'Waiting for scan: open the QR page, scan with mobile QQ and confirm the new device.'
    adviceTone = 'warn'
  } else if (!procs.some((p) => p.type === 'manager') && !procs.some((p) => p.type === 'core')) {
    advice = zh ? '只有主控在跑，实例还没起来，请查看日志。' : 'Only the supervisor is running; check the logs.'
    adviceTone = 'warn'
  } else {
    advice = zh ? '进程已启动，等待 QQ 登录…' : 'Process started; waiting for QQ login…'
    adviceTone = 'info'
  }
  return { advice, adviceTone }
}

const states = {
  missing: ['找不到 LLBot', 'LLBot missing', 'bad'],
  stopped: ['已停止', 'Stopped', 'info'],
  starting: ['启动中', 'Starting', 'warn'],
  stopping: ['停止中', 'Stopping', 'warn'],
  residual: ['残留进程', 'Stale process', 'warn'],
  running: ['运行中', 'Running', 'good'],
}

function versionLabel(value) {
  return typeof value === 'string' && value.trim() ? `v${value.trim().replace(/^v/i, '')}` : '—'
}

export function statusView(model, zh) {
  const { state, phase, owned, startedAt, now, procs, webui, onebot, logState, accountText, loggedIn, qrAvailable } = model
  const has = procs.length > 0
  const [zhText, enText, stateTone] = states[state]
  const stateText = zh ? zhText : enText
  const sourceText = has ? (owned ? (zh ? '本插件' : 'plugin') : (zh ? '外部启动' : 'external')) : '—'

  const webuiReady = has && webui.ready
  const onebotReady = has && onebot.ready

  let loginText
  if (!has) loginText = zh ? '未运行' : 'not running'
  else if (state === 'starting' && phase === 'starting') loginText = zh ? '启动中' : 'starting'
  else if (state === 'stopping') loginText = zh ? '停止中' : 'stopping'
  else if (state === 'residual') loginText = zh ? '残留进程，先停止' : 'stale process; stop first'
  else if (onebotReady) loginText = `${zh ? '已登录' : 'logged in'}${accountText ? ` · ${accountText}` : ''}`
  else if (logState.login) {
    loginText = `${zh ? '登录成功' : 'logged in'}${accountText ? ` · ${accountText}` : ''}`
    if (onebot.configured) loginText += zh ? ' · OneBot 未起' : ' · OneBot down'
  } else if (qrAvailable) loginText = zh ? '待扫码' : 'waiting for scan'
  else loginText = zh ? '登录中' : 'logging in'

  const webuiText = state === 'missing'
    ? '—'
    : `${webuiReady ? (zh ? '就绪' : 'up') : (zh ? '未起' : 'down')} · ${webui.port}`
  const onebotText = !onebot.configured
    ? (zh ? '未配置' : 'not configured')
    : (state === 'missing' ? '—' : `${onebotReady ? (zh ? '监听中' : 'listening') : (zh ? '未起' : 'down')} · ${onebot.port}`)
  const qrText = state === 'missing'
    ? '—'
    : loggedIn
      ? (zh ? '不需要（已登录）' : 'not needed (logged in)')
      : qrAvailable
        ? (zh ? '等待扫码' : 'waiting for scan')
        : (zh ? '未生成' : 'none')

  let stateCaption
  if (state === 'missing') stateCaption = zh ? '找不到入口文件' : 'entry not found'
  else if (!has) stateCaption = zh ? '没有进程' : 'no process'
  else {
    const uptime = startedAt ? Math.max(0, now - startedAt) : null
    stateCaption = uptime != null ? `${zh ? '已运行' : 'up'} ${formatDuration(uptime, zh)}` : ''
  }

  const time = new Date(now).toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour12: false })
  const pluginVersionText = versionLabel(model.pluginVersion)
  const installed = versionLabel(model.installedVersion)
  const needsReload = installed !== '—' && installed !== pluginVersionText
  const updatedText = needsReload
    ? (zh ? `已安装 ${installed}，重启引擎后生效` : `Restart the engine to load ${installed}`)
    : (zh ? `更新于 ${time}` : `Updated ${time}`)
  return {
    state,
    stateText,
    stateTone,
    stateCaption,
    procText: processText(procs, zh),
    sourceText,
    loginText,
    loggedIn,
    qrAvailable,
    webuiText,
    onebotText,
    qrText,
    versionText: typeof model.version === 'string' && model.version.trim() ? model.version.trim() : '—',
    pluginVersionText,
    ...adviceFor(model, zh),
    updatedText,
    webuiUrl: model.webuiUrl,
    onebotUrl: model.onebotUrl,
  }
}

export function stripView({ state, webui, loggedIn, qrAvailable, logState }, zh) {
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
  } else if (!webui.ready) {
    text = zh ? 'LLB 未就绪' : 'LLB not ready'
    tone = 'warn'
  } else if (loggedIn) {
    text = zh ? 'LLB 运行中·已登录' : 'LLB running·online'
    tone = 'good'
  } else if (qrAvailable) {
    text = zh ? 'LLB 待扫码' : 'LLB waiting scan'
    tone = 'warn'
  } else if (logState.notice) {
    text = zh ? 'LLB 需要处理' : 'LLB needs attention'
    tone = 'warn'
  } else {
    text = zh ? 'LLB 运行中' : 'LLB running'
    tone = 'good'
  }
  return { text, tone, icon: 'robot' }
}

export function qrView({ state, loggedIn, account, data, now }, zh) {
  const time = new Date(now).toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour12: false })
  const at = zh ? `更新于 ${time}` : `Updated ${time}`
  if (state === 'missing') {
    return { qrData: QR_PLACEHOLDER, qrNote: zh ? '找不到 LLBot 目录。' : 'LLBot directory not found.', qrTone: 'bad', qrAt: at }
  }
  if (state === 'stopped' || state === 'starting' || state === 'stopping' || state === 'residual') {
    const note =
      state === 'starting'
        ? (zh ? '正在启动 LLBot，请稍候。' : 'LLB is starting; the QR will appear shortly.')
        : state === 'stopping'
          ? (zh ? 'LLB 正在停止。' : 'LLB is stopping.')
          : state === 'residual'
            ? (zh ? '发现残留进程，先到主面板点「停止」。' : 'Stale processes found; stop them from the main panel first.')
            : (zh ? '请先回到控制面板启动 LLBot。' : 'LLB is not running. Start it first.')
    return { qrData: QR_PLACEHOLDER, qrNote: note, qrTone: 'info', qrAt: at }
  }
  if (loggedIn) {
    return {
      qrData: QR_PLACEHOLDER,
      qrNote: zh
        ? `已登录${account ? `：${account}` : ''}，不需要再扫码。`
        : `Logged in${account ? ` as ${account}` : ''}; no QR needed.`,
      qrTone: 'good',
      qrAt: at,
    }
  }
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
      ? '正在等待二维码。生成后会自动显示，不用反复刷新。'
      : 'No QR yet; waiting for login or refreshing an expired code.',
    qrTone: 'info',
    qrAt: at,
  }
}
