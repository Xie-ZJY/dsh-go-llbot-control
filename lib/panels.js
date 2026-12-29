import { QR_PLACEHOLDER } from './views.js'

const field = key => ({ $: `data.${key}` })
const actions = key => ({ type: 'actions', items: field(key) })
const button = (action, icon, label) => ({ action, icon, label })
const refresh = zh => button('refresh', 'refresh', zh ? '刷新' : 'Refresh')
const supports = (caps, name) => caps.components?.includes(name) === true
export const isZh = locale => !String(locale ?? '').startsWith('en')

// 清单协议不变；组件协商不通过时只发 v1 字段。
function layout(modern, accent) {
  const style = value => modern ? { style: value } : {}
  return {
    root: children => ({ type: 'stack', ...(modern ? { v: 2, accent } : {}), children }),
    card: (kind, children) => ({ type: 'stack', ...style({ card: kind, padding: 'M', gap: 'S' }), children }),
    caption: text => ({ type: 'text', text, tone: 'muted', ...style({ size: 'caption' }) }),
    heading: text => ({ type: 'text', text, ...style({ size: 'body', weight: 'semibold' }) }),
    style,
  }
}

export function statusPanel(scope, caps) {
  const zh = isZh(caps.locale)
  const modern = supports(caps, 'collapsible')
  const { root, card, heading, caption, style } = layout(modern, 'teal')
  const details = {
    type: 'keyValue', items: [
      [zh ? '启动来源' : 'Started by', field('sourceText')],
      [zh ? '进程号' : 'Processes', field('procText')],
      [zh ? 'LLBot 版本' : 'LLBot version', field('versionText')],
    ],
  }
  const label = zh ? '运行详情' : 'Runtime details'
  return root([
    card('tinted', [
      {
        type: 'row', ...style({ columns: 'equal', gap: 'M' }), children: [
          { type: 'metric', label: 'LLBot', value: field('stateText'), tone: field('stateTone'), caption: field('stateCaption') },
          { type: 'metric', label: 'QQ', value: field('qqStatus'), tone: field('qqTone'), caption: field('qqCaption') },
        ],
      },
      actions('controls'),
    ]),
    { type: 'callout', text: field('advice'), tone: field('adviceTone') },
    actions('shortcuts'),
    card('outlined', [
      heading(zh ? '服务状态' : 'Services'),
      { type: 'keyValue', items: field('services') },
    ]),
    modern
      ? { type: 'collapsible', label, expanded: false, children: [details] }
      : { type: 'stack', children: [heading(label), details] },
    caption(field('updatedText')),
  ])
}

function processButtons(state, busy, zh) {
  const update = refresh(zh)
  if (busy || state === 'missing' || state === 'stopping') return [update]
  if (state === 'stopped') return [button('start', 'play', zh ? '启动' : 'Start'), update]
  const stop = button('stop', 'stop', zh ? '停止' : 'Stop')
  if (state === 'residual') return [stop, update]
  if (state === 'starting') return [update, stop]
  return [update, button('restart', 'restart', zh ? '重启' : 'Restart'), stop]
}

export function statusData(snapshot, busy, zh) {
  const { state, loggedIn, qrAvailable, webuiReady, onebotReady } = snapshot
  const running = state === 'running'
  const shortcuts = [button('open-log', 'terminal', zh ? '运行日志' : 'Logs')]
  if (running && !loggedIn) {
    shortcuts.unshift(button('open-qr', 'qr', zh ? '扫码登录' : 'Sign in via QR'))
  }
  const online = running && loggedIn
  const waiting = running && !loggedIn && qrAvailable
  const qqStatus = online ? (zh ? '已登录' : 'Online')
    : waiting ? (zh ? '待扫码' : 'Scan QR')
    : running ? (zh ? '登录中' : 'Signing in')
    : (zh ? '未连接' : 'Offline')
  const serviceTone = ready => ready ? 'good' : running ? 'warn' : 'muted'
  return {
    ...snapshot, qqStatus,
    qqTone: online ? 'good' : running ? 'warn' : 'info',
    qqCaption: online ? (snapshot.accountText || (zh ? '已连接' : 'Connected'))
      : waiting ? (zh ? '请用手机 QQ 扫码' : 'Use mobile QQ')
      : running ? (zh ? '等待登录结果' : 'Please wait') : '—',
    controls: processButtons(state, busy, zh),
    shortcuts,
    services: [
      { label: 'WebUI', value: snapshot.webuiText, tone: serviceTone(webuiReady) },
      { label: 'OneBot', value: snapshot.onebotText, tone: snapshot.onebotUrl ? serviceTone(onebotReady) : 'muted' },
    ],
  }
}

export function qrPanel(scope, caps) {
  const { root, card, caption } = layout(supports(caps, 'badge'), 'teal')
  return root([
    card('surface', [{ type: 'stack', children: field('qrBody') }]),
    actions('qrActions'),
    caption(field('qrAt')),
  ])
}

export function qrData({ qrData: src, qrNote, qrTone, qrAt }, zh) {
  const qrBody = []
  const qrActions = [refresh(zh)]
  if (src && src !== QR_PLACEHOLDER) {
    qrBody.push({ type: 'image', src, aspect: 1, alt: zh ? 'QQ 登录二维码' : 'QQ login QR code' })
    qrActions.push(button('save-qr', 'download', zh ? '保存二维码' : 'Save QR'))
  } else {
    qrActions.push(button('open-status', 'panel', zh ? '控制面板' : 'Controls'))
  }
  qrBody.push({ type: 'callout', text: qrNote, tone: qrTone })
  return { qrBody, qrActions, qrAt }
}

export function logPanel(scope, caps) {
  const zh = isZh(caps.locale)
  const modern = supports(caps, 'tabs')
  const { root, card, caption, heading } = layout(modern, 'indigo')
  const all = { type: 'list', items: field('lines') }
  return root([
    card('tinted', [
      heading(field('summary')),
      caption(zh ? '最新在前 · 已过滤聊天内容并隐藏令牌' : 'Newest first · Chats filtered, tokens masked'),
      { type: 'actions', items: [refresh(zh), button('copy-diag', 'copy', zh ? '复制诊断' : 'Copy diagnostics')] },
    ]),
    modern ? { type: 'tabs', items: [
      { label: zh ? '全部' : 'All', children: [all] },
      { label: zh ? '错误和警告' : 'Errors & warnings', children: [{ type: 'list', items: field('alerts') }] },
    ] } : all,
    { type: 'actions', items: [button('restart', 'restart', zh ? '重启 LLBot' : 'Restart LLBot')] },
  ])
}

// 只处理控制器已经脱敏的文本，不再次读取原始日志。
export function logData(rows, zh) {
  const lines = rows.filter(row => !row.empty).reverse().map(({ title }) => {
    if (/\[(E|ERR|ERROR|FATAL)\]|\b(error|fatal|failed|exception)\b|错误|失败|异常/i.test(title)) {
      return { title, icon: 'error', tone: 'bad' }
    }
    if (/\[(W|WARN|WARNING)\]|\b(warn|warning|timeout)\b|警告|超时/i.test(title)) {
      return { title, icon: 'warning', tone: 'warn' }
    }
    return { title, tone: 'muted' }
  })
  const alerts = lines.filter(row => row.tone !== 'muted')
  const summary = zh
    ? `最近 ${lines.length} 条 · 错误和警告 ${alerts.length} 条`
    : `${lines.length} recent · ${alerts.length} alerts`
  return {
    summary,
    lines: lines.length ? lines : [{ title: zh ? '暂无日志' : 'No logs yet', tone: 'muted' }],
    alerts: alerts.length ? alerts : [{ title: zh ? '最近没有错误或警告' : 'No recent alerts', tone: 'muted' }],
  }
}
