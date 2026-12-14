// 从 LLBot 的标准输出行里识别就绪 / 登录 / 停止标记。
// 行格式与真实日志对齐，例如：
//   22:33:03 [manager] Webui 服务器已启动 127.0.0.1:5099
//   2026-12-14 22:33:04 [I] webui-server 实例 WebUI 已就绪（内部端口 ...）
//   2026-12-14 22:34:59 [I] [NTQQ 协议] qq-protocol Login successful! UID: u_..., nick: "小鲸鱼"
//   2026-12-14 22:34:59 [I] [OneBot 11] onebot11-adapter OneBot V11 WebSocket server started 127.0.0.1:3001
//   2026-12-14 22:33:07 [I] [NTQQ 协议] qq-protocol 二维码文件已保存: /path/login-qrcode.png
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
    const uid = /UID:\s*([^\s,]+)/.exec(text)?.[1] ?? null
    const nick = /nick:\s*"([^"]*)"/.exec(text)?.[1] ?? null
    return { type: 'login-success', payload: { uid, nick } }
  }

  if (text.includes('OneBot V11 WebSocket server started')) {
    m = text.match(/OneBot V11 WebSocket server started\s+([\d.]+):(\d+)/)
    return { type: 'onebot-ws', payload: { host: m?.[1] ?? '127.0.0.1', port: m ? Number(m[2]) : 3001 } }
  }
  if (text.includes('OneBot V11 HTTP server started')) {
    m = text.match(/OneBot V11 HTTP server started\s+([\d.]+):(\d+)/)
    return { type: 'onebot-http', payload: { host: m?.[1] ?? '127.0.0.1', port: m ? Number(m[2]) : null } }
  }

  if (text.includes('二维码文件已保存')) {
    const p = /二维码文件已保存[:：]\s*(.+?)\s*$/.exec(text)?.[1]
    return p ? { type: 'qr-saved', payload: { path: p } } : null
  }

  if (/正在停止所有实例|实例\s+\S+\s+已停止/.test(text)) return { type: 'stopping' }

  if (text.includes('需要滑块验证')) return { type: 'verify', payload: { kind: 'slider' } }
  if (text.includes('需要新设备验证')) return { type: 'verify', payload: { kind: 'device' } }
  if (text.includes('auth_token 未配置')) return { type: 'verify', payload: { kind: 'token' } }
  if (text.includes('auth_token 校验') && /失败|invalid|error/i.test(text)) return { type: 'verify', payload: { kind: 'token' } }

  m = /UIN:\s*(\d{5,})/.exec(text)
  if (m) return { type: 'uin', payload: { uin: m[1] } }

  return null
}
