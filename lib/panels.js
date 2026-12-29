import { QR_PLACEHOLDER } from './views.js'

const field = key => ({ $: `data.${key}` })
const actions = key => ({ type: 'actions', items: field(key) })
const button = (action, icon, label) => ({ action, icon, label })
const refresh = zh => button('refresh', 'refresh', zh ? '刷新' : 'Refresh')
const supports = (caps, name) => caps.components?.includes(name) === true
export const isZh = locale => !String(locale ?? '').startsWith('en')
const caption = text => ({ type: 'text', text, tone: 'muted' })

// 采用客户端默认的字号、间距和配色。刷新只更新数据，不移动按钮。
export function statusPanel(scope, caps) {
  const zh = isZh(caps.locale)
  return {
    type: 'stack',
    children: [
      {
        type: 'metric', label: zh ? 'LLBot 运行状态' : 'LLBot status', value: field('stateText'),
        tone: field('stateTone'), caption: field('stateCaption'),
      },
      { type: 'actions', items: [
        button('start', 'play', zh ? '启动' : 'Start'),
        button('stop', 'stop', zh ? '停止' : 'Stop'),
        button('restart', 'restart', zh ? '重启' : 'Restart'),
        refresh(zh),
      ] },
      {
        type: 'keyValue',
        items: [
          [zh ? 'QQ 登录' : 'QQ login', field('loginText')],
          ['WebUI', field('webuiText')],
          ['OneBot', field('onebotText')],
        ],
      },
      { type: 'callout', text: field('advice'), tone: field('adviceTone') },
      { type: 'actions', items: [
        button('open-qr', 'qr', zh ? '扫码登录' : 'Login QR'),
        button('open-log', 'document', zh ? '运行日志' : 'Logs'),
      ] },
      {
        type: 'keyValue',
        items: [
          [zh ? '进程' : 'Processes', field('procText')],
          [zh ? '启动来源' : 'Started by', field('sourceText')],
          [zh ? 'LLBot 版本' : 'LLBot version', field('versionText')],
          [zh ? '插件版本' : 'Plugin version', field('pluginVersionText')],
        ],
      },
      caption(field('updatedText')),
    ],
  }
}

export function qrPanel() {
  return {
    type: 'stack',
    children: [
      { type: 'stack', children: field('qrBody') },
      actions('qrActions'),
      caption(field('qrAt')),
    ],
  }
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
  const tabs = supports(caps, 'tabs')
  const all = { type: 'list', items: field('lines') }
  return {
    type: 'stack',
    ...(tabs ? { v: 2 } : {}),
    children: [
      caption(field('summary')),
      { type: 'actions', items: [
        refresh(zh),
        button('copy-diag', 'copy', zh ? '复制诊断' : 'Copy diagnostics'),
        button('restart', 'restart', zh ? '重启' : 'Restart'),
      ] },
      tabs ? { type: 'tabs', items: [
        { label: zh ? '全部' : 'All', children: [all] },
        { label: zh ? '错误和警告' : 'Errors & warnings', children: [{ type: 'list', items: field('alerts') }] },
      ] } : all,
      caption(zh ? '最新在前 · 聊天内容已过滤，令牌已打码' : 'Newest first · Chats filtered, tokens masked'),
    ],
  }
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
