// local-llbot-control —— LLBot 的手机原生面板
//
// 参考 Xie-ZJY/dsh-go-qq-chain（用户自己的 SnowLuma 起停插件）的结构：
//   主面板（状态 + 起停 + 刷新）、登录二维码面板、通道日志面板，
//   输入框上方一个「LLB」胶囊直接打开主面板（静态 open effect，不走 invoke）。
//
// 和 qq-chain 不同的是：LLB 直接跑在 proot 里（direct 纯协议，不注入 QQ 客户端），
// 所以状态来源是 /proc + 端口探测 + LLB 自己的日志，不需要 chroot 心跳。
//
// dsh-go-bridge 协议限制（超过会累计违规，5 次关掉整个原生 UI）：
//   handlerTimeoutMs 3000     动作处理器必须 3 秒内返回 → 起停一律 pending
//   firstDataWaitMs 1000      data 首次 emit 必须在 1 秒内
//   pendingMaxMs 60000        pending 超时上限
//   pendingLabelChars 16      pending 标签上限
//   effectsPerInvoke 4        一次最多 4 个效果
//   DEFERRED_TYPES            pending 的 result 只能是 insert/copy/toast/patch
//                              （没有 refresh！非要刷新用定时 emit + patch）
//   pending 形状：{ pending: {label?, timeoutMs?}, result } —— result 与 pending 同级
//
// 其它踩过的坑：
//   1. 面板日志不能原样展示：聊天内容、二维码登录 URL、验证链接、token 都要过滤/打码。
//   2. 状态条 / 面板的 data 每 5 秒自刷，别依赖 refresh:true（它只重取视图）。
//   3. 停止要给 manager 发 SIGTERM 让它自己停实例，超时再强杀核心进程，不能 pkill -f。
import { LlbotController } from './controller.js'

export const name = 'local-llbot-control'

const isZh = (locale) => !String(locale ?? '').startsWith('en')

function clip(s, n = 40) {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

function errText(error, zh) {
  return clip(error?.message ?? (zh ? '操作失败' : 'Failed'), 40)
}

export function apply(ctx) {
  const controller = new LlbotController()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => controller.dispose())
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => controller.dispose())
  }

  ctx.inject(['dshGo'], (ctx) => {
    // ═══════════ 主面板：状态 + 起停 + 入口 ═══════════
    ctx.dshGo.panel('llb-status', {
      view: (scope, caps) => {
        const zh = isZh(caps.locale)
        return {
          type: 'stack',
          children: [
            {
              type: 'keyValue',
              items: [
                [zh ? '进程' : 'Process', { $: 'data.procText' }],
                [zh ? '登录账号' : 'Account', { $: 'data.loginText' }],
                ['WebUI', { $: 'data.webuiText' }],
                ['OneBot', { $: 'data.onebotText' }],
                [zh ? '二维码' : 'QR code', { $: 'data.qrText' }],
              ],
            },
            { type: 'text', text: { $: 'data.advice' }, tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '启动' : 'Start', action: 'start', icon: 'play' },
                { label: zh ? '停止' : 'Stop', action: 'stop', icon: 'stop' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '二维码' : 'QR code', action: 'open-qr', icon: 'qr' },
                { label: zh ? '日志' : 'Logs', action: 'open-log', icon: 'document' },
                { label: zh ? '复制 WebUI' : 'Copy WebUI', action: 'copy-webui', icon: 'copy' },
              ],
            },
            {
              type: 'actions',
              items: [
                { label: zh ? '复制 OneBot' : 'Copy OneBot', action: 'copy-onebot', icon: 'copy' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        let alive = true
        // 首次 emit 必须 1 秒内：同步状态先发，端口探测随后补
        emit(controller.snapshot(zh))
        const tick = async () => {
          if (!alive) return
          try {
            await controller.probe()
            if (alive) emit(controller.snapshot(zh))
          } catch { /* 探测失败不拖垮面板 */ }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 5000)
        return () => { alive = false; clearInterval(timer) }
      },
      actions: {
        start: (scope, event) => {
          const zh = isZh(event.locale)
          controller.refresh()
          if (controller._state === 'orphan') {
            return { toast: zh ? '外部进程在跑，先点停止' : 'Running outside; stop first' }
          }
          if (controller._state !== 'stopped') {
            return { toast: zh ? '已经在跑了' : 'Already running' }
          }
          return {
            pending: { label: zh ? '正在启动' : 'Starting', timeoutMs: 30000 },
            result: async () => {
              try {
                await controller.start()
                const ok = await controller.waitReady(18000)
                return [
                  { toast: ok ? (zh ? '已启动 · WebUI 5099' : 'Started · WebUI 5099') : (zh ? '启动中，看日志' : 'Starting; see logs') },
                  { type: 'patch', id: 'llb-status', data: controller.snapshot(zh) },
                ]
              } catch (e) { return { toast: errText(e, zh) } }
            },
          }
        },
        stop: (scope, event) => {
          const zh = isZh(event.locale)
          controller.refresh()
          if (controller._state === 'stopped') {
            return { toast: zh ? '本来就没开' : 'Already stopped' }
          }
          return {
            pending: { label: zh ? '正在停止' : 'Stopping', timeoutMs: 30000 },
            result: async () => {
              try {
                await controller.stop()
                return [
                  { toast: zh ? '已停干净' : 'Stopped' },
                  { type: 'patch', id: 'llb-status', data: controller.snapshot(zh) },
                ]
              } catch (e) { return { toast: errText(e, zh) } }
            },
          }
        },
        refresh: (scope, event) => {
          const zh = isZh(event.locale)
          return [
            { toast: zh ? '已刷新' : 'Refreshed' },
            { type: 'patch', id: 'llb-status', data: controller.snapshot(zh) },
          ]
        },
        'open-qr': (scope, event) => {
          const zh = isZh(event.locale)
          controller.refresh()
          if (controller._state === 'stopped') return { toast: zh ? 'LLB 还没启动' : 'LLB is not running' }
          if (controller._account.nick) return { toast: zh ? '已经登录了，不需要二维码' : 'Already logged in' }
          if (!controller.qrAvailable()) return { toast: zh ? '还没有二维码，稍等一下' : 'No QR code yet' }
          return { open: 'panel:llb-qr' }
        },
        'open-log': () => ({ open: 'panel:llb-log' }),
        'copy-webui': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: controller._webuiUrl(), toast: zh ? 'WebUI 地址已复制' : 'WebUI URL copied' }
        },
        'copy-onebot': (scope, event) => {
          const zh = isZh(event.locale)
          return { copy: controller._onebotUrl(), toast: zh ? 'OneBot 地址已复制' : 'OneBot URL copied' }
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
            { type: 'text', text: { $: 'data.qrNote' }, tone: 'muted' },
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
      data: (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        emit(controller.qrSnapshot(zh))
        const timer = setInterval(() => {
          try { emit(controller.qrSnapshot(zh)) } catch { /* ignore */ }
        }, 3000)
        return () => clearInterval(timer)
      },
      actions: {
        refresh: (scope, event) => {
          const zh = isZh(event.locale)
          return [
            { toast: zh ? '二维码已刷新' : 'QR refreshed' },
            { type: 'patch', id: 'llb-qr', data: controller.qrSnapshot(zh) },
          ]
        },
        'save-qr': (scope, event) => {
          const zh = isZh(event.locale)
          try {
            controller.saveQr()
            return { toast: zh ? '已存到 Download/DSH-Go' : 'Saved to Download/DSH-Go' }
          } catch (e) { return { toast: errText(e, zh) } }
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
            { type: 'text', text: zh ? '通道日志（最近）' : 'Chain log (recent)', tone: 'muted' },
            { type: 'list', items: { $: 'data.lines' } },
            {
              type: 'actions',
              items: [
                { label: zh ? '重启' : 'Restart', action: 'restart', icon: 'restart' },
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
              ],
            },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = isZh(caps.locale)
        emit({ lines: controller.recentLogLines(zh) })
        const timer = setInterval(() => {
          try { emit({ lines: controller.recentLogLines(zh) }) } catch { /* ignore */ }
        }, 5000)
        return () => clearInterval(timer)
      },
      actions: {
        restart: (scope, event) => {
          const zh = isZh(event.locale)
          return {
            pending: { label: zh ? '正在重启' : 'Restarting', timeoutMs: 60000 },
            result: async () => {
              try {
                await controller.restart()
                await controller.waitReady(18000)
                return [
                  { toast: zh ? '重启完成' : 'Restarted' },
                  { type: 'patch', id: 'llb-log', data: { lines: controller.recentLogLines(zh) } },
                  { type: 'patch', id: 'llb-status', data: controller.snapshot(zh) },
                ]
              } catch (e) { return { toast: errText(e, zh) } }
            },
          }
        },
        refresh: (scope, event) => {
          const zh = isZh(event.locale)
          return [
            { toast: zh ? '已刷新' : 'Refreshed' },
            { type: 'patch', id: 'llb-log', data: { lines: controller.recentLogLines(zh) } },
          ]
        },
      },
    })
  })
}
