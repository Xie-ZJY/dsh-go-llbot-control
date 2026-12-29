import { connect } from 'node:net'
import { join } from 'node:path'
import { listDir, readJson } from './shared.js'
import { webuiOptions } from './processes.js'

export function validPort(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null
}

/** 探端口用纯 Node net.connect：引擎里 PATH 残缺，调 nc 不可靠。 */
export function portOpen(port, host = '127.0.0.1', timeout = 800) {
  return new Promise((resolvePromise) => {
    let settled = false
    const sock = connect({ port, host })
    const done = (ok) => {
      if (settled) return
      settled = true
      sock.destroy()
      resolvePromise(ok)
    }
    sock.setTimeout(timeout)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

export function connectHost(host) {
  const h = String(host ?? '').trim()
  if (!h || h === '0.0.0.0' || h === '::' || h === '[::]' || h === 'localhost') return '127.0.0.1'
  return h.replace(/^\[|\]$/g, '')
}

function parseArgPort(tokens, name) {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith(`${name}=`)) {
      const port = validPort(token.slice(name.length + 1))
      if (port) return port
    }
    if (token === name) {
      const port = validPort(tokens[i + 1])
      if (port) return port
    }
  }
  return null
}

export function endpointUrl(scheme, { host, port }) {
  const address = connectHost(host)
  return `${scheme}://${address.includes(':') ? `[${address}]` : address}:${port}`
}

export function webuiConfig(procs, procRoot, binDir, defaultPort) {
  let port = null
  let host = null
  if (procs.length) {
    for (const type of ['supervisor', 'manager']) {
      const proc = procs.find((p) => p.type === type)
      if (!proc) continue
      const env = webuiOptions(procRoot, proc.pid)
      if (!port) port = validPort(env.port)
      if (!host && env.host) host = env.host
      if (!port) port = parseArgPort(env.tokens, '--webui-port')
      if (port && host) break
    }
    if (!port || !host) {
      const manager = readJson(join(binDir, 'data', 'manager.json'))
      if (!port) port = validPort(manager?.gateway?.port)
      if (!host && typeof manager?.gateway?.host === 'string' && manager.gateway.host) host = manager.gateway.host
    }
  }
  return { port: port || defaultPort, host: host || '127.0.0.1' }
}

export function onebotConfig(binDir) {
  const dataDir = join(binDir, 'data')
  const manager = readJson(join(dataDir, 'manager.json'))
  const names = []
  if (typeof manager?.defaultInstance === 'string') names.push(manager.defaultInstance)
  for (const entry of listDir(join(dataDir, 'instances'))) {
    if (entry.isDirectory() && !names.includes(entry.name)) names.push(entry.name)
  }
  let fallbackHttp = null
  for (const name of names) {
    const plugins = readJson(join(dataDir, 'instances', name, 'plugins.json'))
    if (!Array.isArray(plugins?.entries)) continue
    for (const entry of plugins.entries) {
      if (entry?.disabled || typeof entry?.name !== 'string' || !entry.name.includes('onebot')) continue
      const connections = entry.config?.connect
      if (!Array.isArray(connections)) continue
      for (const conn of connections) {
        if (!conn?.enable || !['ws', 'http'].includes(conn.type)) continue
        const port = validPort(conn.port)
        if (!port) continue
        const item = { kind: conn.type, host: conn.host || '127.0.0.1', port }
        if (conn.type === 'ws') return item
        if (!fallbackHttp) fallbackHttp = item
      }
    }
  }
  return fallbackHttp
}
