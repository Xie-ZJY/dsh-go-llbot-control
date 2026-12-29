import { readFileSync, readlinkSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { listDir } from './shared.js'

const SCRIPT_TYPES = new Map([
  ['llbot.js', 'supervisor'],
  ['llbot-manager.js', 'manager'],
  ['llbot-core.js', 'core'],
])

export function readProcStat(procRoot, pid) {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    const close = raw.lastIndexOf(')')
    if (close < 0) return null
    const rest = raw.slice(close + 2).trim().split(/\s+/)
    const startTicks = Number(rest[19])
    if (!Number.isFinite(startTicks)) return null
    return {
      state: rest[0],
      ppid: Number(rest[1]),
      pgrp: Number(rest[2]),
      session: Number(rest[3]),
      startTicks,
    }
  } catch {
    return null
  }
}

function readCmdlineTokens(procRoot, pid) {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean)
  } catch {
    return []
  }
}

function readCwd(procRoot, pid) {
  try {
    return readlinkSync(join(procRoot, String(pid), 'cwd'))
  } catch {
    return ''
  }
}

// 只解析 Node 入口，不把编辑器、预加载模块或脚本的参数当作控制目标。
const takesValue = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C', '--env-file'])
function nodeEntry(tokens) {
  if (!['node', 'nodejs', basename(process.execPath)].includes(basename(tokens[0]))) return null
  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i]
    if (arg === '--') return tokens[i + 1]
    if (!arg.startsWith('-')) return arg
    if (takesValue.has(arg)) {
      i++
      continue
    }
    if (!/^--(?:no-warnings|trace-warnings|enable-source-maps|experimental-modules|preserve-symlinks(?:-main)?|inspect(?:-brk)?)$/.test(arg) &&
        !/^--(?!eval=|print=)[\w-]+=/.test(arg)) return null
  }
  return null
}

function identify(procRoot, pid, binDir) {
  const tokens = readCmdlineTokens(procRoot, pid)
  if (!tokens.length) return null
  const entry = nodeEntry(tokens)
  if (!entry) return null
  const name = basename(entry)
  const type = SCRIPT_TYPES.get(name)
  if (!type) return null
  const cwd = readCwd(procRoot, pid)
  const expected = join(binDir, name)
  if (isAbsolute(entry)) {
    if (resolve(entry) !== expected) return null
  } else {
    // proot 可能在虚拟工作目录之前加上宿主的 rootfs 前缀。
    if (!cwd.endsWith(binDir) || resolve(binDir, entry) !== expected) return null
  }
  const stat = readProcStat(procRoot, pid)
  if (!stat || ['Z', 'X', 'x'].includes(stat.state)) return null
  return { pid, ppid: stat.ppid, type, startTicks: stat.startTicks, cwd }
}

function bootTime(procRoot) {
  try {
    const uptime = parseFloat(readFileSync(join(procRoot, 'uptime'), 'utf8'))
    return Number.isFinite(uptime) ? Date.now() - uptime * 1000 : null
  } catch {
    return null
  }
}

export function scanProcesses(procRoot, binDir, ticksPerSec) {
  const procs = []
  for (const entry of listDir(procRoot)) {
    if (!/^\d+$/.test(entry.name)) continue
    const proc = identify(procRoot, Number(entry.name), binDir)
    if (proc) procs.push(proc)
  }
  const boot = procs.length ? bootTime(procRoot) : null
  for (const proc of procs) {
    proc.startMs = boot == null ? null : boot + proc.startTicks * 1000 / ticksPerSec
  }
  return procs.sort((a, b) => a.startTicks - b.startTicks || a.pid - b.pid)
}

export function signalProcess(procRoot, binDir, proc, signal) {
  // 信号发送前重验入口和启动时钟，防止 PID 已复用或进程已 exec。
  const current = identify(procRoot, proc.pid, binDir)
  if (!current || current.type !== proc.type || current.startTicks !== proc.startTicks) return false
  try {
    return process.kill(proc.pid, signal)
  } catch {
    return false // 最终以重新扫描的结果为准
  }
}

export function webuiOptions(procRoot, pid) {
  const options = { tokens: readCmdlineTokens(procRoot, pid) }
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'environ'), 'utf8')
    for (const pair of raw.split('\0')) {
      if (pair.startsWith('LLBOT_WEBUI_HOST=')) options.host = pair.slice('LLBOT_WEBUI_HOST='.length)
      if (pair.startsWith('LLBOT_WEBUI_PORT=')) options.port = pair.slice('LLBOT_WEBUI_PORT='.length)
    }
  } catch {
    // 外部进程的环境可能不可读，仍可依据参数和 manager.json。
  }
  return options
}
