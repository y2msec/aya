import Emitter from 'licia/Emitter'
import types from 'licia/types'
import { Client } from '@devicefarmer/adbkit'
import { getDeviceStore, getPidNames, setDeviceStore, shell } from './base'
import uniqId from 'licia/uniqId'
import * as window from 'share/main/lib/window'
import { handleEvent } from 'share/main/lib/util'
import {
  IpcCloseLogcat,
  IpcOpenLogcat,
  IpcPauseLogcat,
  IpcResumeLogcat,
} from 'common/types'

let client: Client

class Logcat extends Emitter {
  private reader: any
  private paused = false
  constructor(reader: any) {
    super()

    this.reader = reader
  }
  async init(deviceId: string) {
    const { reader } = this

    reader.on('entry', async (entry) => {
      if (this.paused) {
        return
      }
      if (entry.pid != 0) {
        let pidNames = getDeviceStore(deviceId, 'pidNames')
        if (!pidNames || !pidNames[entry.pid]) {
          pidNames = await getPidNames(deviceId)
          setDeviceStore(deviceId, 'pidNames', pidNames)
        }
        entry.package = pidNames[entry.pid] || `pid-${entry.pid}`
      }
      this.emit('entry', entry)
    })
  }
  close() {
    this.reader.end()
  }
  pause() {
    this.paused = true
  }
  resume() {
    this.paused = false
  }
}

const logcats: types.PlainObj<Logcat> = {}

const openLogcat: IpcOpenLogcat = async function (deviceId) {
  const device = await client.getDevice(deviceId)
  const reader = await device.openLogcat({
    clear: true,
  })
  const logcat = new Logcat(reader)
  await logcat.init(deviceId)
  const logcatId = uniqId('logcat')
  logcat.on('entry', (entry) => {
    window.sendTo('main', 'logcatEntry', logcatId, entry)
  })
  logcats[logcatId] = logcat

  return logcatId
}

const pauseLogcat: IpcPauseLogcat = async function (logcatId) {
  logcats[logcatId].pause()
}

const resumeLogcat: IpcResumeLogcat = async function (logcatId) {
  logcats[logcatId].resume()
}

const closeLogcat: IpcCloseLogcat = async function (logcatId) {
  logcats[logcatId].close()
  delete logcats[logcatId]
}

// ---------------------------------------------------------------------------
// MCP-facing surface.
//
// Two flavours, picked to match how AI agents actually use logcat:
//
//   1. dumpLogcat() — one-shot blocking dump of the last N lines.
//      Equivalent to `adb logcat -d -t <n> [filterspec]`. This is what
//      almost every agent query wants ("show me the last 500 lines of
//      <package>'s logs"). Cheap, no session lifecycle.
//
//   2. openMcpLogcatSession() / readMcpLogcatEntries() / closeMcpLogcatSession()
//      — long-lived ring-buffered session for "watch what happens when I
//      do X" workflows. Mirrors the existing Logcat panel but pull-based
//      so the agent can poll via getLogcatEntries(sinceId).
// ---------------------------------------------------------------------------

const PRIORITY_LEVELS = ['V', 'D', 'I', 'W', 'E', 'F'] as const
type Priority = (typeof PRIORITY_LEVELS)[number]

interface LogcatDumpOptions {
  /** Max lines to return. Defaults to 200, hard-capped at 5000. */
  lines?: number
  /** Minimum priority level (filters out anything below). */
  priority?: Priority
  /** Logcat tag filter (e.g. "ActivityManager"). */
  tag?: string
  /** Restrict to a specific PID. Use 0 / undefined for all. */
  pid?: number
  /** logcat -v <format>. Defaults to "threadtime". */
  format?: string
  /** If set, only return entries whose resolved process name == pkg. */
  pkg?: string
  /**
   * §4.7 — Optional regex applied to each line AFTER the tag/pid/pkg
   * filters. Useful for "FATAL EXCEPTION", "Process terminated", etc.
   * Case-insensitive; invalid regex raises a typed bad_request error.
   */
  messagePattern?: string
}

const MAX_DUMP_LINES = 5000
const MAX_TAG_LEN = 64

function validatePriority(p: unknown): Priority {
  if (typeof p !== 'string' || !PRIORITY_LEVELS.includes(p as Priority)) {
    return 'V'
  }
  return p as Priority
}

// Logcat tags are arbitrary strings, but they appear inline in our shell
// command. Reject anything weird so a hostile MCP caller can't escape.
function validateTag(t: unknown): string | undefined {
  if (typeof t !== 'string' || !t) return undefined
  if (t.length > MAX_TAG_LEN) return undefined
  if (!/^[A-Za-z0-9_.\-:/+#@]+$/.test(t)) return undefined
  return t
}

async function dumpLogcat(
  deviceId: string,
  opts: LogcatDumpOptions = {}
): Promise<{ lines: string[]; raw: string }> {
  const lines = Math.max(
    1,
    Math.min(MAX_DUMP_LINES, Math.floor(opts.lines ?? 200))
  )
  const priority = validatePriority(opts.priority)
  const tag = validateTag(opts.tag)
  const fmt = validateTag(opts.format) || 'threadtime'

  // logcat filterspec: "<tag>:<priority>" or "*:<priority>" for global.
  const filter = tag ? `${tag}:${priority}` : `*:${priority}`
  const pidArg =
    typeof opts.pid === 'number' && opts.pid > 0 ? ` --pid=${opts.pid}` : ''

  const cmd = `logcat -d -t ${lines} -v ${fmt}${pidArg} ${filter}`
  const raw = await shell(deviceId, cmd)
  let outLines = raw.split('\n')

  if (opts.pkg) {
    // The threadtime format puts pid in column 3. Resolve pid->package using
    // the same map the streaming reader uses, so package filtering works
    // even though logcat itself doesn't know about packages.
    const pidNames = await getPidNames(deviceId)
    outLines = outLines.filter((l) => {
      const m = l.match(/^\S+\s+\S+\s+(\d+)\s+/)
      if (!m) return false
      return pidNames[m[1]] === opts.pkg
    })
  }

  if (opts.messagePattern) {
    const re = compileMessagePattern(opts.messagePattern)
    outLines = outLines.filter((l) => re.test(l))
  }

  return { lines: outLines, raw }
}

// §4.7 — shared regex compiler for the messagePattern filter. Centralised so
// the typed bad_request kind stays consistent across dump and entries.
function compileMessagePattern(p: string): RegExp {
  if (p.length > 1024) {
    throw Object.assign(new Error('messagePattern too long'), {
      kind: 'bad_request',
    })
  }
  try {
    return new RegExp(p, 'i')
  } catch (e: any) {
    throw Object.assign(new Error(`invalid messagePattern: ${e.message || e}`), {
      kind: 'bad_request',
    })
  }
}

interface BufferedEntry {
  /** Monotonic id within this session. */
  id: number
  /** Wallclock ms. */
  ts: number
  pid: number
  tid: number
  priority: string
  tag: string
  message: string
  pkg?: string
}

const MCP_BUFFER_MAX = 5000

class McpLogcatSession {
  id = uniqId('mcp_logcat')
  deviceId: string
  private buffer: BufferedEntry[] = []
  private nextId = 1
  private logcat: Logcat | null = null
  private closed = false

  constructor(deviceId: string) {
    this.deviceId = deviceId
  }
  async start() {
    const device = await client.getDevice(this.deviceId)
    const reader = await device.openLogcat({ clear: false })
    this.logcat = new Logcat(reader)
    await this.logcat.init(this.deviceId)
    this.logcat.on('entry', (entry: any) => {
      if (this.closed) return
      const id = this.nextId++
      this.buffer.push({
        id,
        ts: typeof entry.date?.getTime === 'function'
          ? entry.date.getTime()
          : Date.now(),
        pid: entry.pid,
        tid: entry.tid,
        priority: entry.priority,
        tag: entry.tag,
        message: entry.message,
        pkg: entry.package,
      })
      if (this.buffer.length > MCP_BUFFER_MAX) {
        // Drop oldest. Agents detect the gap via sinceId vs first id.
        this.buffer.splice(0, this.buffer.length - MCP_BUFFER_MAX)
      }
    })
  }
  read(
    sinceId: number,
    limit = 1000,
    filter?: { priority?: string; tag?: string; pkg?: string; messagePattern?: string }
  ) {
    const lim = Math.max(1, Math.min(MCP_BUFFER_MAX, limit))
    let out = this.buffer.filter((e) => e.id > sinceId)
    if (filter?.priority) {
      const minIdx = PRIORITY_LEVELS.indexOf(filter.priority as Priority)
      if (minIdx >= 0) {
        out = out.filter((e) => PRIORITY_LEVELS.indexOf(e.priority as Priority) >= minIdx)
      }
    }
    if (filter?.tag) out = out.filter((e) => e.tag === filter.tag)
    if (filter?.pkg) out = out.filter((e) => e.pkg === filter.pkg)
    if (filter?.messagePattern) {
      const re = compileMessagePattern(filter.messagePattern)
      out = out.filter((e) => re.test(e.message))
    }
    return out.slice(0, lim)
  }
  pause() { this.logcat?.pause() }
  resume() { this.logcat?.resume() }
  close() {
    if (this.closed) return
    this.closed = true
    try { this.logcat?.close() } catch { /* ignore */ }
  }
}

const mcpSessions: Record<string, McpLogcatSession> = {}

async function openMcpLogcatSession(deviceId: string): Promise<{ sessionId: string }> {
  const s = new McpLogcatSession(deviceId)
  await s.start()
  mcpSessions[s.id] = s
  return { sessionId: s.id }
}

function ensureSession(sessionId: string): McpLogcatSession {
  const s = mcpSessions[sessionId]
  if (!s) {
    const e: any = new Error(`logcat session not found: ${sessionId}`)
    e.status = 404
    throw e
  }
  return s
}

function readMcpLogcatEntries(
  sessionId: string,
  sinceId = 0,
  limit = 1000,
  filter?: { priority?: string; tag?: string; pkg?: string }
) {
  return ensureSession(sessionId).read(sinceId, limit, filter)
}

function pauseMcpLogcatSession(sessionId: string) {
  ensureSession(sessionId).pause()
  return { ok: true }
}

function resumeMcpLogcatSession(sessionId: string) {
  ensureSession(sessionId).resume()
  return { ok: true }
}

function closeMcpLogcatSession(sessionId: string) {
  const s = mcpSessions[sessionId]
  if (s) {
    s.close()
    delete mcpSessions[sessionId]
  }
  return { ok: true }
}

function listMcpLogcatSessions() {
  return Object.values(mcpSessions).map((s) => ({
    sessionId: s.id,
    deviceId: s.deviceId,
  }))
}

export const logcatApi = {
  dumpLogcat,
  openMcpLogcatSession,
  readMcpLogcatEntries,
  pauseMcpLogcatSession,
  resumeMcpLogcatSession,
  closeMcpLogcatSession,
  listMcpLogcatSessions,
}

export function init(c: Client) {
  client = c

  handleEvent('openLogcat', openLogcat)
  handleEvent('closeLogcat', closeLogcat)
  handleEvent('pauseLogcat', pauseLogcat)
  handleEvent('resumeLogcat', resumeLogcat)
}
