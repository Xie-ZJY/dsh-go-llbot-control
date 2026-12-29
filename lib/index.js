// local-llbot-control —— LLBot 的 dsh-go 手机原生面板
//
// 这里只负责把状态和动作接到 App 的胶囊 / 状态条 / 面板上。
import { LlbotController, clipText } from './controller.js'
import { createFeed } from './feed.js'
import { isZh, statusPanel, statusData, qrPanel, qrData, logPanel, logData } from './panels.js'

export const name = 'local-llbot-control'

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
      'llb-status': zh => statusData(controller.snapshot(zh, false), controller.busy, zh),
      'llb-log': zh => logData(controller.recentLogLines(zh), zh),
      'llb-qr': zh => qrData(controller.qrSnapshot(zh, false), zh),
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

    // ═══════════ 主面板：状态 + 起停 + 入口 ═══════════
    ctx.dshGo.panel('llb-status', {
      view: statusPanel,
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
            return { toast: zh ? '已停止' : 'Stopped' }
          })
        },
        refresh: refresh('llb-status'),
        restart: restart(),
        'open-qr': (scope, event) => {
          const zh = isZh(event.locale)
          const status = controller.snapshot(zh)
          if (['missing', 'stopped'].includes(status.state)) return { toast: zh ? 'LLB 还没启动' : 'LLB is not running' }
          if (status.loggedIn) return { toast: zh ? '已经登录了，不需要二维码' : 'Already logged in' }
          return { open: 'panel:llb-qr' }
        },
        'open-log': () => ({ open: 'panel:llb-log' }),
      },
    })

    // ═══════════ 登录二维码面板 ═══════════
    ctx.dshGo.panel('llb-qr', {
      view: qrPanel,
      data: dataFor('llb-qr'),
      actions: {
        'open-status': () => ({ open: 'panel:llb-status' }),
        refresh: refresh('llb-qr'),
        'save-qr': (scope, event) => {
          const zh = isZh(event.locale)
          try {
            const current = controller.snapshot(zh)
            if (current.state !== 'running' || !current.qrAvailable) {
              return { toast: errorText({ code: 'qr-missing' }, zh) }
            }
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
      view: logPanel,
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
