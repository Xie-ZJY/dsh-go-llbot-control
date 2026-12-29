// local-llbot-control —— LLBot 的 dsh-go 手机原生面板
//
// 这里只负责把状态和动作接到 App 的胶囊 / 状态条 / 面板上。
import { LlbotController, clipText } from './controller.js'
import { createFeed } from './feed.js'

export const name = 'local-llbot-control'

const isZh = (locale) => !String(locale ?? '').startsWith('en')

const ERROR_TEXT = {
  zh: {
    busy: '操作进行中，请稍候',
    'already-running': '已经在跑了',
    residual: '有残留进程，先点停止',
    'entry-missing': '找不到 LLBot 入口',
    'port-busy': '端口被占用',
    'start-failed': '启动失败，看日志',
    'stop-incomplete': '停止未完成，再点一次停止',
    'not-running': '本来就没开',
    'qr-missing': '还没有二维码',
    'save-failed': '保存二维码失败',
    failed: '操作失败',
  },
  en: {
    busy: 'Busy; try again shortly',
    'already-running': 'Already running',
    residual: 'Stale process; stop first',
    'entry-missing': 'LLBot entry not found',
    'port-busy': 'Port is busy',
    'start-failed': 'Start failed; see logs',
    'stop-incomplete': 'Stop incomplete; tap Stop again',
    'not-running': 'Already stopped',
    'qr-missing': 'No QR code yet',
    'save-failed': 'Could not save the QR code',
    failed: 'Operation failed',
  },
}

function errorText(error, zh) {
  const table = zh ? ERROR_TEXT.zh : ERROR_TEXT.en
  const code = error?.code
  if (code === 'start-failed' && error?.detail) {
    return clipText(`${table['start-failed']}: ${error.detail}`, 40)
  }
  return clipText(table[code] ?? table.failed, 40)
}

export function apply(ctx) {
  const controller = new LlbotController()
  const feed = createFeed(() => controller.probe())
  const dispose = () => {
    feed.dispose()
    controller.dispose()
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else ctx.on?.('dispose', dispose)

  ctx.inject(['dshGo'], (ctx) => {
    const render = {
      'llb-status': zh => controller.snapshot(zh, false),
      'llb-log': zh => ({ lines: controller.recentLogLines(zh) }),
      'llb-qr': zh => controller.qrSnapshot(zh, false),
      'llb-strip': zh => controller.stripState(zh, false),
    }
    const dataFor = (id, interval) => (scope, emit, caps) => {
      const zh = isZh(caps.locale)
      return feed.subscribe(() => render[id](zh), emit, interval)
    }
    const patchFor = (id, zh) => ({ type: 'patch', id, data: render[id](zh) })
    const refresh = id => async (scope, event) => {
      const zh = isZh(event.locale)
      try {
        await controller.probe()
        return [{ toast: zh ? '已刷新' : 'Refreshed' }, patchFor(id, zh)]
      } catch (error) {
        return { toast: errorText(error, zh) }
      }
    }

    const pendingEffect = (zh, label, timeoutMs, run, panelIds = ['llb-status']) => ({
      pending: { label, timeoutMs },
      result: async () => {
        let toast
        try {
          const outcome = await run()
          toast = outcome?.toast || (zh ? '完成' : 'Done')
        } catch (error) {
          toast = errorText(error, zh)
        }
        return [{ toast }, ...panelIds.map((id) => patchFor(id, zh))]
      },
    })

    const restart = panelIds => (scope, event) => {
      const zh = isZh(event.locale)
      if (controller.busy) return { toast: (zh ? ERROR_TEXT.zh : ERROR_TEXT.en).busy }
      return pendingEffect(zh, zh ? '正在重启' : 'Restarting', 55_000, async () => {
        const result = await controller.restart()
        return {
          toast: result.ready
            ? (zh ? '重启完成' : 'Restarted')
            : (zh ? '正在重启，稍后看日志' : 'Restarting; see logs'),
        }
      }, panelIds)
    }

    const statusView = (scope, caps) => {
      const zh = isZh(caps.locale)
      return {
        type: 'stack',
        children: [
          {
            type: 'metric',
            label: zh ? '状态' : 'State',
            value: { $: 'data.stateText' },
            tone: { $: 'data.stateTone' },
            caption: { $: 'data.stateCaption' },
          },
          {
            type: 'keyValue',
            items: [
              [zh ? '进程' : 'Process', { $: 'data.procText' }],
              [zh ? '来源' : 'Source', { $: 'data.sourceText' }],
              [zh ? '登录' : 'Login', { $: 'data.loginText' }],
              ['WebUI', { $: 'data.webuiText' }],
              ['OneBot', { $: 'data.onebotText' }],
              [zh ? '二维码' : 'QR', { $: 'data.qrText' }],
              [zh ? '版本' : 'Version', { $: 'data.versionText' }],
            ],
          },
          { type: 'callout', text: { $: 'data.advice' }, tone: { $: 'data.adviceTone' } },
          {
            type: 'actions',
            items: [
              { label: zh ? '启动' : 'Start', action: 'start', icon: 'play' },
              { label: zh ? '停止' : 'Stop', action: 'stop', icon: 'stop' },
              { label: zh ? '重启' : 'Restart', action: 'restart', icon: 'restart' },
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
            ],
          },
          {
            type: 'actions',
            items: [
              { label: zh ? '二维码' : 'QR', action: 'open-qr', icon: 'qr' },
              { label: zh ? '日志' : 'Logs', action: 'open-log', icon: 'document' },
              { label: zh ? '复制 WebUI' : 'Copy WebUI', action: 'copy-webui', icon: 'copy' },
              { label: zh ? '复制 OneBot' : 'Copy OneBot', action: 'copy-onebot', icon: 'copy' },
            ],
          },
          { type: 'text', text: { $: 'data.updatedText' }, tone: 'muted' },
        ],
      }
    }

    // ═══════════ 主面板：状态 + 起停 + 入口 ═══════════
    ctx.dshGo.panel('llb-status', {
      view: statusView,
      data: dataFor('llb-status'),
      actions: {
        start: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? ERROR_TEXT.zh : ERROR_TEXT.en).busy }
          const blocker = controller.startBlocker()
          if (blocker) return { toast: errorText({ code: blocker }, zh) }
          return pendingEffect(zh, zh ? '正在启动' : 'Starting', 30_000, async () => {
            const result = await controller.start()
            return {
              toast: result.ready
                ? (zh ? `已启动 · WebUI ${controller.webuiPort}` : `Started · WebUI ${controller.webuiPort}`)
                : (zh ? '启动中，稍后看日志' : 'Starting; see logs'),
            }
          })
        },
        stop: (scope, event) => {
          const zh = isZh(event.locale)
          if (controller.busy) return { toast: (zh ? ERROR_TEXT.zh : ERROR_TEXT.en).busy }
          if (controller.stopBlocker() === 'not-running') {
            return { toast: zh ? ERROR_TEXT.zh['not-running'] : ERROR_TEXT.en['not-running'] }
          }
          return pendingEffect(zh, zh ? '正在停止' : 'Stopping', 45_000, async () => {
            await controller.stop()
            return { toast: zh ? '已停干净' : 'Stopped' }
          })
        },
        refresh: refresh('llb-status'),
        restart: restart(),
        'open-qr': (scope, event) => {
          const zh = isZh(event.locale)
          const status = controller.snapshot(zh)
          if (['missing', 'stopped'].includes(status.state)) return { toast: zh ? 'LLB 还没启动' : 'LLB is not running' }
          if (status.loggedIn) return { toast: zh ? '已经登录了，不需要二维码' : 'Already logged in' }
          if (!status.qrAvailable) return { toast: zh ? '还没有二维码，稍等一下' : 'No QR code yet' }
          return { open: 'panel:llb-qr' }
        },
        'open-log': () => ({ open: 'panel:llb-log' }),
        'copy-webui': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: controller.webuiUrl(), toast: zh ? 'WebUI 地址已复制' : 'WebUI URL copied' }
        },
        'copy-onebot': (scope, event) => {
          const zh = isZh(event.locale)
          const url = controller.onebotUrl()
          if (!url) return { toast: zh ? 'OneBot 还没有配置' : 'OneBot is not configured' }
          return { copy: url, toast: zh ? 'OneBot 地址已复制' : 'OneBot URL copied' }
        },
      },
    })

    // ═══════════ 登录二维码面板 ═══════════
    ctx.dshGo.panel('llb-qr', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            {
              type: 'text',
              text: zh
                ? '兜底用：二维码过期会自动刷新。扫完要在手机 QQ 上确认新设备。'
                : 'Fallback: the QR refreshes when expired; confirm the new device on mobile QQ.',
              tone: 'muted',
            },
            { type: 'image', src: { $: 'data.qrData' }, aspect: 1 },
            { type: 'callout', text: { $: 'data.qrNote' }, tone: { $: 'data.qrTone' } },
            { type: 'text', text: { $: 'data.qrAt' }, tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '刷新二维码' : 'Refresh QR', action: 'refresh', icon: 'refresh' },
                { label: zh ? '存到 Download' : 'Save to Download', action: 'save-qr', icon: 'download' },
              ],
            },
          ],
        }
      },
      data: dataFor('llb-qr'),
      actions: {
        refresh: refresh('llb-qr'),
        'save-qr': (scope, event) => {
          const zh = isZh(event.locale)
          try {
            controller.saveQr()
            return { toast: zh ? '已存到 Download/DSH-Go' : 'Saved to Download/DSH-Go' }
          } catch (error) {
            return { toast: errorText(error, zh) }
          }
        },
      },
    })

    // ═══════════ 日志面板 ═══════════
    ctx.dshGo.panel('llb-log', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            {
              type: 'text',
              text: zh ? '最近日志 · 聊天内容、二维码链接与令牌已隐藏' : 'Recent logs · chat, QR links and tokens hidden',
              tone: 'muted',
            },
            { type: 'list', items: { $: 'data.lines' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '重启' : 'Restart', action: 'restart', icon: 'restart' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
                { label: zh ? '复制诊断' : 'Copy diagnostics', action: 'copy-diag', icon: 'copy' },
              ],
            },
          ],
        }
      },
      data: dataFor('llb-log'),
      actions: {
        restart: restart(['llb-log', 'llb-status']),
        refresh: refresh('llb-log'),
        'copy-diag': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: controller.diagnosticsText(zh), toast: zh ? '诊断信息已复制' : 'Diagnostics copied' }
        },
      },
    })

    // ═══════════ 输入框上方状态条 ═══════════
    ctx.dshGo.strip('llb-strip', dataFor('llb-strip', 4000))
  })
}
