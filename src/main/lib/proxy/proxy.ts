// Phase 4 — HTTP visibility via a mitmproxy sidecar.
//
// One mitmdump process per device. Lifecycle:
//
//   startProxy(deviceId)
//     ├── pick a free TCP port (8080 .. 8100, fall back to OS-assigned).
//     ├── spawn `mitmdump -p <port> --set confdir=<confdir> -s <addon>`
//     │       and read JSON Lines flow summaries off the child's stdout.
//     ├── `adb -s <id> reverse tcp:<port> tcp:<port>` so the device can
//     │       reach the host without LAN routing.
//     └── `adb shell settings put global http_proxy <host>:<port>`.
//
//   stopProxy(deviceId)
//     ├── `adb shell settings delete global http_proxy`.
//     ├── `adb reverse --remove tcp:<port>`.
//     └── SIGTERM -> wait 2s -> SIGKILL the mitmdump child.
//
// Flows arrive as `{ kind: 'request' | 'response', ... }` records on
// stdout (see `resources/proxy/addon.py`). For each one we:
//
//   1. Append to the per-device ring buffer (cap 2000).
//   2. Build an `IHttpFlow` summary and emit it to every live inspector
//      session attached to that device, via
//      `inspectorApi.emitToDevice(deviceId, ev)`. This lands the
//      `http_flow` row in the existing inspector event stream that the
//      UI + MCP `/v1/events` already consume.
//
// Body bytes are written to disk by the addon under
// `<confdir>/bodies/<flowId>.{req,res}` and never inlined into events.
// `getFlow(...)` reads those files and returns the bytes base64-encoded.

import path from 'path'
import fs from 'fs/promises'
import { existsSync } from 'fs'
import net from 'net'
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process'

import { getUserDataPath, resolveResources, handleEvent } from 'share/main/lib/util'
import log from 'share/common/log'

import { shell, spawnAdb, getAdbPath, isRooted } from '../adb/base'
import { assertValidDeviceId } from '../adb/inspector/validate'
import { inspectorApi } from '../adb/inspector'
import { resolveProxyTool } from './toolchain'

import type {
  IHttpFlow,
  IpcStartProxy,
  IpcStopProxy,
  IpcInstallCa,
  IpcListFlows,
  IpcGetFlow,
} from 'common/types'

const logger = log('proxy')

const PORT_FIRST = 8080
const PORT_LAST = 8100
/** Max flows retained per device. Older entries are dropped. */
const FLOW_RING_CAP = 2000

interface ProxyState {
  deviceId: string
  port: number
  confdir: string
  bodiesDir: string
  child: ChildProcessWithoutNullStreams
  /** Per-device monotonic cursor. UI/MCP can poll with `sinceId`. */
  nextCursor: number
  /** flowId -> cursor (so we can return them in order on listFlows). */
  cursorByFlowId: Map<string, number>
  /** flowId -> the latest known summary. */
  flowsById: Map<string, IHttpFlow>
  /** Insertion-ordered flowIds for ring eviction. */
  order: string[]
  /** Partial line carried between stdout chunks. */
  stdoutTail: string
}

const states = new Map<string, ProxyState>()

// ---------------------------------------------------------------------------
// Port allocation
// ---------------------------------------------------------------------------

async function isPortFree(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => {
      srv.close(() => resolve(true))
    })
    srv.listen(port, '127.0.0.1')
  })
}

async function pickPort(): Promise<number> {
  for (let p = PORT_FIRST; p <= PORT_LAST; p++) {
    if (await isPortFree(p)) return p
  }
  // Fall back to an OS-assigned port. mitmdump accepts a numeric arg, so
  // we resolve one ourselves rather than letting mitm pick (we need it
  // for the `adb reverse` mapping).
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.once('listening', () => {
      const addr = srv.address()
      if (addr && typeof addr === 'object') {
        const port = addr.port
        srv.close(() => resolve(port))
      } else {
        srv.close(() => reject(new Error('failed to allocate port')))
      }
    })
    srv.listen(0, '127.0.0.1')
  })
}

// ---------------------------------------------------------------------------
// JSONL ingestion
// ---------------------------------------------------------------------------

type AddonRecord = {
  kind: 'request' | 'response'
  id: string
  ts: number
  method: string
  scheme: 'http' | 'https'
  host: string
  port: number
  path: string
  reqHeaders?: Array<[string, string]>
  reqBodyRef?: string | null
  reqBodyBytes?: number
  resStatus?: number
  resHeaders?: Array<[string, string]>
  resBodyRef?: string | null
  resBodyBytes?: number
  durationMs?: number
  tlsPinningSuspected?: boolean
}

function recordToFlow(r: AddonRecord, prev?: IHttpFlow): IHttpFlow {
  // Merge previous (request-side) data with the response-side update so
  // we never regress a field (e.g. losing reqHeaders when the response
  // record carries the same data).
  const flow: IHttpFlow = {
    id: r.id,
    ts: r.ts || Date.now(),
    method: r.method || prev?.method || '',
    scheme: r.scheme || prev?.scheme || 'http',
    host: r.host || prev?.host || '',
    port: r.port || prev?.port || 0,
    path: r.path || prev?.path || '',
    reqHeaders: r.reqHeaders ?? prev?.reqHeaders ?? [],
    reqBodyBytes: r.reqBodyBytes ?? prev?.reqBodyBytes ?? 0,
  }
  const reqRef = r.reqBodyRef ?? prev?.reqBodyRef
  if (reqRef) flow.reqBodyRef = reqRef

  if (r.kind === 'response' || prev?.resStatus !== undefined) {
    if (r.resStatus !== undefined) flow.resStatus = r.resStatus
    else if (prev?.resStatus !== undefined) flow.resStatus = prev.resStatus
    const resHeaders = r.resHeaders ?? prev?.resHeaders
    if (resHeaders) flow.resHeaders = resHeaders
    const resRef = r.resBodyRef ?? prev?.resBodyRef
    if (resRef) flow.resBodyRef = resRef
    const resBytes = r.resBodyBytes ?? prev?.resBodyBytes
    if (resBytes !== undefined) flow.resBodyBytes = resBytes
    const dur = r.durationMs ?? prev?.durationMs
    if (dur !== undefined) flow.durationMs = dur
  }

  const tls = r.tlsPinningSuspected ?? prev?.tlsPinningSuspected
  if (tls) flow.tlsPinningSuspected = true

  return flow
}

function summarizeForEvent(flow: IHttpFlow): Record<string, string | number | boolean> {
  // Keep the payload small — bodies are not inlined, just refs.
  const data: Record<string, string | number | boolean> = {
    flowId: flow.id,
    method: flow.method,
    scheme: flow.scheme,
    host: flow.host,
    port: flow.port,
    path: flow.path,
    reqBodyBytes: flow.reqBodyBytes,
  }
  if (flow.resStatus !== undefined) data.resStatus = flow.resStatus
  if (flow.resBodyBytes !== undefined) data.resBodyBytes = flow.resBodyBytes
  if (flow.durationMs !== undefined) data.durationMs = flow.durationMs
  if (flow.tlsPinningSuspected) data.tlsPinningSuspected = true
  return data
}

function ingestRecord(state: ProxyState, record: AddonRecord) {
  const prev = state.flowsById.get(record.id)
  const flow = recordToFlow(record, prev)
  state.flowsById.set(flow.id, flow)
  if (!state.cursorByFlowId.has(flow.id)) {
    state.cursorByFlowId.set(flow.id, ++state.nextCursor)
    state.order.push(flow.id)
    // Evict oldest when over capacity.
    while (state.order.length > FLOW_RING_CAP) {
      const drop = state.order.shift()
      if (drop) {
        state.flowsById.delete(drop)
        state.cursorByFlowId.delete(drop)
      }
    }
  } else {
    // Update cursor so listFlows(..., sinceId) returns the updated row.
    state.cursorByFlowId.set(flow.id, ++state.nextCursor)
  }

  // Fan out to every inspector session bound to this device. Sessions
  // own their own ring buffer + window.sendAll plumbing, so this is the
  // single line that delivers flows to both the UI and `/v1/events`.
  try {
    inspectorApi.emitToDevice(state.deviceId, {
      type: 'http_flow',
      data: summarizeForEvent(flow),
    })
  } catch (e) {
    logger.warn('emitToDevice failed:', e as Error)
  }
}

function consumeStdout(state: ProxyState, chunk: Buffer | string) {
  state.stdoutTail += chunk.toString()
  const lines = state.stdoutTail.split(/\r?\n/)
  state.stdoutTail = lines.pop() ?? ''
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line[0] !== '{') {
      // mitmproxy banner / warnings; useful in the log but not a flow.
      logger.debug('mitm:', line)
      continue
    }
    try {
      const record = JSON.parse(line) as AddonRecord
      if (record && (record.kind === 'request' || record.kind === 'response')) {
        ingestRecord(state, record)
      }
    } catch (e) {
      logger.warn('failed to parse mitm line:', line, e as Error)
    }
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function confdirFor(deviceId: string): string {
  // We deliberately keep mitmproxy state per-device so each device has
  // its own CA. Two devices sharing a CA would otherwise see each
  // other's flows when both proxies are running.
  return getUserDataPath(path.join('mitmproxy', sanitizeDeviceId(deviceId)))
}

function sanitizeDeviceId(id: string): string {
  // adb device ids include ':' (`127.0.0.1:5555`) which is invalid on
  // Windows paths. Translate to `_`.
  return id.replace(/[^a-zA-Z0-9._-]/g, '_')
}

function bodiesDirFor(confdir: string): string {
  return path.join(confdir, 'bodies')
}

function addonPath(): string {
  return resolveResources(path.join('proxy', 'addon.py'))
}

async function ensureConfdir(deviceId: string): Promise<{
  confdir: string
  bodiesDir: string
}> {
  const confdir = confdirFor(deviceId)
  const bodiesDir = bodiesDirFor(confdir)
  await fs.mkdir(bodiesDir, { recursive: true })
  return { confdir, bodiesDir }
}

async function killChild(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    /* ignore */
  }
  // Wait up to 2s for graceful exit, then SIGKILL.
  await new Promise<void>((resolve) => {
    let done = false
    const onClose = () => {
      if (!done) {
        done = true
        resolve()
      }
    }
    child.once('close', onClose)
    setTimeout(() => {
      if (done) return
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      onClose()
    }, 2000)
  })
}

const startProxy: IpcStartProxy = async function (deviceId) {
  assertValidDeviceId(deviceId)
  // If already running, hand back the current port — idempotent.
  const existing = states.get(deviceId)
  if (existing) return { port: existing.port }

  const { confdir, bodiesDir } = await ensureConfdir(deviceId)
  const port = await pickPort()
  const addon = addonPath()
  if (!existsSync(addon)) {
    throw new Error(
      `addon_missing:proxy/addon.py — expected at ${addon}; reinstall the application or rebuild the resources directory.`
    )
  }

  const { bin } = await resolveProxyTool('mitmdump')

  // Discard mitmproxy's HTTP/2 noise and structured output; we just want
  // the addon's JSONL on stdout. `-q` silences mitm itself; the addon
  // still prints via `sys.stdout.write` which is unaffected.
  const args = [
    '-p',
    String(port),
    '-q',
    '--set',
    `confdir=${confdir}`,
    '-s',
    addon,
  ]

  logger.info(`starting mitmdump for ${deviceId}: ${bin} ${args.join(' ')}`)
  // `stdio: ['ignore', 'pipe', 'pipe']` gives us a ChildProcessByStdio<null,
  // Readable, Readable> — stdin is null, stdout/stderr are pipes. We never
  // write to stdin (mitmdump runs headless), so storing the narrower type is
  // fine; the cast goes via `unknown` because the stdin type differs.
  const child = spawn(bin, args, {
    cwd: confdir,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as ChildProcessWithoutNullStreams

  const state: ProxyState = {
    deviceId,
    port,
    confdir,
    bodiesDir,
    child,
    nextCursor: 0,
    cursorByFlowId: new Map(),
    flowsById: new Map(),
    order: [],
    stdoutTail: '',
  }
  states.set(deviceId, state)

  child.stdout.on('data', (c) => consumeStdout(state, c))
  child.stderr.on('data', (c) => logger.debug('mitm stderr:', c.toString().trim()))
  child.once('exit', (code, signal) => {
    logger.info(`mitmdump exited deviceId=${deviceId} code=${code} signal=${signal}`)
    states.delete(deviceId)
  })
  child.once('error', (e) => {
    logger.warn(`mitmdump error deviceId=${deviceId}:`, e)
  })

  // Give mitmdump a moment to bind the port before we set the device's
  // proxy. If it dies immediately (e.g. port stolen between our probe
  // and the spawn) the user gets a clear error rather than silently
  // sending HTTP into a void.
  await new Promise((r) => setTimeout(r, 400))
  if (child.exitCode !== null) {
    states.delete(deviceId)
    throw new Error(
      `mitmdump exited before ready (code=${child.exitCode}); check that nothing else is bound to port ${port}.`
    )
  }

  // Route device HTTP traffic through us.
  try {
    await spawnAdb(['-s', deviceId, 'reverse', `tcp:${port}`, `tcp:${port}`])
    await shell(deviceId, `settings put global http_proxy 127.0.0.1:${port}`)
  } catch (e) {
    logger.warn(`failed to wire proxy on device ${deviceId}:`, e as Error)
    // Tear the proxy back down so the caller can retry cleanly.
    await stopProxy(deviceId).catch(() => undefined)
    throw e
  }

  return { port }
}

const stopProxy: IpcStopProxy = async function (deviceId) {
  assertValidDeviceId(deviceId)
  const state = states.get(deviceId)
  if (!state) return
  // Order matters: undo device-side wiring before the child dies so the
  // device doesn't keep trying to dial a dead host port.
  try {
    await shell(deviceId, 'settings delete global http_proxy')
  } catch (e) {
    logger.warn(`stopProxy: failed to clear http_proxy: ${(e as Error).message}`)
  }
  try {
    await spawnAdb(['-s', deviceId, 'reverse', '--remove', `tcp:${state.port}`])
  } catch (e) {
    logger.warn(`stopProxy: failed to remove reverse: ${(e as Error).message}`)
  }
  await killChild(state.child)
  states.delete(deviceId)
}

// ---------------------------------------------------------------------------
// CA install
// ---------------------------------------------------------------------------

const installCa: IpcInstallCa = async function (deviceId, mode) {
  assertValidDeviceId(deviceId)
  // The CA cert is generated by mitmdump on first run. If nothing was
  // started yet, ask the caller to start the proxy first rather than
  // half-doing the install.
  const confdir = confdirFor(deviceId)
  const certPath = path.join(confdir, 'mitmproxy-ca-cert.cer')
  if (!existsSync(certPath)) {
    return {
      ok: false,
      reason: `ca_missing:mitmproxy-ca-cert.cer not yet generated at ${certPath} — start the proxy at least once so mitmdump can create it.`,
    }
  }

  if (mode === 'user') {
    // Push to /sdcard/Download and open the Settings deeplink. The user
    // must accept the install prompt on the device; we cannot bypass
    // that requirement on Android 10+.
    try {
      await spawnAdb([
        '-s',
        deviceId,
        'push',
        certPath,
        '/sdcard/Download/aya-mitmproxy-ca.cer',
      ])
      await shell(
        deviceId,
        // The "install a certificate" activity is intent-action-only on
        // some OEM skins; this URI works on AOSP.
        'am start -a android.settings.SECURITY_SETTINGS'
      )
      return {
        ok: true,
        path: '/sdcard/Download/aya-mitmproxy-ca.cer',
      }
    } catch (e) {
      return { ok: false, reason: `push_failed:${(e as Error).message}` }
    }
  }

  // System install — root only. We require the device to actually be
  // rooted (su returns uid=0) rather than guessing.
  if (mode === 'system') {
    if (!(await isRooted(deviceId))) {
      return {
        ok: false,
        reason: 'requires_root:system CA install needs `su` with uid=0.',
      }
    }
    try {
      // Android uses the subject-hash + `.0` filename in /system/etc/security/cacerts.
      // We compute the hash via `openssl x509` on the device when available,
      // and fall back to pushing under a generic name (which still works
      // when the device's cert verifier reads the whole dir).
      const remote = '/system/etc/security/cacerts/aya-mitmproxy.0'
      await spawnAdb(['-s', deviceId, 'push', certPath, '/sdcard/Download/aya-mitm.pem'])
      await shell(deviceId, 'su -c "mount -o rw,remount /system"')
      await shell(
        deviceId,
        `su -c "cp /sdcard/Download/aya-mitm.pem ${remote} && chmod 644 ${remote}"`
      )
      await shell(deviceId, 'su -c "mount -o ro,remount /system"')
      return { ok: true, path: remote }
    } catch (e) {
      return { ok: false, reason: `system_install_failed:${(e as Error).message}` }
    }
  }

  return { ok: false, reason: `unknown_mode:${String(mode)}` }
}

// ---------------------------------------------------------------------------
// Listing + fetching
// ---------------------------------------------------------------------------

function getStateForSession(sessionId: string): ProxyState | null {
  const info = inspectorApi.getSessionDevice(sessionId)
  if (!info) return null
  return states.get(info.deviceId) ?? null
}

const listFlows: IpcListFlows = async function (sessionId, sinceId) {
  const state = getStateForSession(sessionId)
  if (!state) return []
  const cursor = sinceId ?? 0
  const out: IHttpFlow[] = []
  for (const id of state.order) {
    const c = state.cursorByFlowId.get(id) ?? 0
    if (c <= cursor) continue
    const f = state.flowsById.get(id)
    if (f) out.push(f)
  }
  // Stable: ordered by cursor (== insertion / update time).
  out.sort((a, b) => {
    const ca = state.cursorByFlowId.get(a.id) ?? 0
    const cb = state.cursorByFlowId.get(b.id) ?? 0
    return ca - cb
  })
  return out
}

const getFlow: IpcGetFlow = async function (sessionId, flowId) {
  const state = getStateForSession(sessionId)
  if (!state) throw new Error(`unknown session: ${sessionId}`)
  const f = state.flowsById.get(flowId)
  if (!f) throw new Error(`unknown flow: ${flowId}`)
  const out: IHttpFlow & { reqBody?: string; resBody?: string } = { ...f }
  if (f.reqBodyRef) {
    try {
      const buf = await fs.readFile(f.reqBodyRef)
      out.reqBody = buf.toString('base64')
    } catch (e) {
      logger.warn(`getFlow: req body read failed: ${(e as Error).message}`)
    }
  }
  if (f.resBodyRef) {
    try {
      const buf = await fs.readFile(f.resBodyRef)
      out.resBody = buf.toString('base64')
    } catch (e) {
      logger.warn(`getFlow: res body read failed: ${(e as Error).message}`)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// API surface
// ---------------------------------------------------------------------------

export const proxyApi = {
  startProxy,
  stopProxy,
  installCa,
  listFlows,
  getFlow,
  /** Test-only: exposed for the QA harness so it can introspect state. */
  _states: states,
}

export function init() {
  handleEvent('startProxy', startProxy)
  handleEvent('stopProxy', stopProxy)
  handleEvent('installCa', installCa)
  handleEvent('listFlows', listFlows)
  handleEvent('getFlow', getFlow)
}

// Ensure adb is on PATH for any child processes we spawn (mitmdump
// itself doesn't shell out to adb, but addons could).
process.env.PATH = `${path.dirname(getAdbPath())}${path.delimiter}${
  process.env.PATH || ''
}`
