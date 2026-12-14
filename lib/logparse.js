// 从 LLBot 的日志行里识别登录、二维码、验证这几类状态。
//
// 只解析和“人能不能用 QQ 通道”有关的事件；WebUI / OneBot 是否真的在监听
// 由 controller 直接探端口决定，不靠日志猜。
//
// 真实日志格式（LLBot 9.0.13）：
//   2026-12-14 22:34:59 [I] [NTQQ 协议] qq-protocol Login successful! UID: u_..., nick: "小鲸鱼"
//   2026-12-14 23:54:23 [I] [NTQQ 协议] qq-protocol [QQ Server] Online registered!
//   2026-12-14 22:33:07 [I] [NTQQ 协议] qq-protocol 二维码文件已保存: /path/login-qrcode.png
//   2026-12-14 22:05:58 [I] [NTQQ 协议] qq-protocol [MobileLogin] 需要滑块验证 ...
//   2026-12-14 22:06:27 [I] [NTQQ 协议] qq-protocol [MobileLogin] 需要新设备验证 ...
export function parseLine(line) {
  const text = String(line).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  let m

  if (text.includes('Webui 服务器已启动')) {
    m = text.match(/Webui 服务器已启动\s+([\d.]+):(\d+)/)
    if (m) return { type: 'webui-listening', payload: { host: m[1], port: Number(m[2]) } }
    return null
  }
  if (text.includes('所有实例共用这个 WebUI 地址')) {
    m = text.match(/WebUI 地址[:：]\s*https?:\/\/([^:\/\s]+):(\d+)/)
    if (m) return { type: 'webui-listening', payload: { host: m[1], port: Number(m[2]) } }
    return null
  }

  if (/webui-server\s+实例 WebUI 已就绪/.test(text)) return { type: 'instance-ready' }
  if (/实例\s+\S+\s+已就绪/.test(text)) return { type: 'instance-ready' }

  if (text.includes('Login successful!')) {
    // 两种格式：
    //   Login successful! UID: u_xxx, nick: "小鲸鱼"
    //   [MobileLogin] Login successful! UIN=123 UID=u_xxx nick="小鲸鱼"
    const uid =
      /UID[:\s=]+([^\s,]+)/.exec(text)?.[1] ?? null
    const uin =
      /UIN[=:\s]+(\d{5,})/.exec(text)?.[1] ?? null
    const nick =
      /nick\s*[:=]\s*"([^"]*)"/.exec(text)?.[1] ??
      /nick\s*[:=]\s*([^,\s"]+)/.exec(text)?.[1] ??
      null
    return { type: 'login-success', payload: { uid, uin, nick } }
  }

  if (text.includes('Online registered!')) return { type: 'online' }

  if (text.includes('二维码文件已保存')) {
    const p = /二维码文件已保存[:：]\s*(.+?)\s*$/.exec(text)?.[1]
    return p ? { type: 'qr-saved', payload: { path: p } } : null
  }

  if (/正在停止所有实例|实例\s+\S+\s+已停止/.test(text)) return { type: 'stopping' }

  if (text.includes('需要滑块验证')) return { type: 'verify', payload: { kind: 'slider' } }
  if (text.includes('需要新设备验证')) return { type: 'verify', payload: { kind: 'device' } }
  if (text.includes('auth_token 未配置')) return { type: 'verify', payload: { kind: 'token-missing' } }
  if (text.includes('auth_token 无效') || text.includes('auth_token 已撤销') || text.includes('Unauthorized')) {
    return { type: 'verify', payload: { kind: 'token-invalid' } }
  }
  if (text.includes('auth_token 校验失败')) return { type: 'verify', payload: { kind: 'token-retry' } }
  if (/登录初始化失败|Login failed|登录失败/.test(text)) return { type: 'login-failed' }

  if (text.includes('OneBot V11 WebSocket server started')) {
    m = text.match(/OneBot V11 WebSocket server started\s+([\d.]+):(\d+)/)
    return { type: 'onebot-ws', payload: { host: m?.[1] ?? '127.0.0.1', port: m ? Number(m[2]) : 3001 } }
  }
  if (text.includes('OneBot V11 HTTP server started')) {
    m = text.match(/OneBot V11 HTTP server started\s+([\d.]+):(\d+)/)
    return { type: 'onebot-http', payload: { host: m?.[1] ?? '127.0.0.1', port: m ? Number(m[2]) : null } }
  }

  m = /UIN:\s*(\d{5,})/.exec(text)
  if (m) return { type: 'uin', payload: { uin: m[1] } }

  return null
}
