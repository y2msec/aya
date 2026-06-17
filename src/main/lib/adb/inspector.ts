// Inspector orchestrator.
//
// Owns the lifecycle of "inspect sessions" — one per (deviceId, optional pkg
// filter). A session:
//   * spins up an EventLog logcat reader scoped to the binary `events` buffer
//     (so we get am_* tags directly, no stringly-typed grep-of-main),
//   * keeps a bounded ring buffer of parsed events,
//   * forwards every event to the renderer via IPC for live UI updates,
//   * remains usable as a pull source (`getInspectorEvents`) for the MCP
//     bridge or any caller that prefers polling.
//
// On-demand operations (componenets, activity stack, network connections,
// shared prefs, snapshots) bypass the session and are answered ad-hoc using
// the parsers in inspector/. They work regardless of whether a session is
// active.

import { app } from 'electron'
import { Client } from '@devicefarmer/adbkit'
import uniqId from 'licia/uniqId'
import each from 'licia/each'
import types from 'licia/types'
import * as window from 'share/main/lib/window'
import { handleEvent } from 'share/main/lib/util'
import log from 'share/common/log'
import { isRooted, shell } from './base'
import {
  IDynamicReceiver,
  IInspectorEvent,
  IInspectorSnapshot,
  INetConnection,
  InspectorEventType,
  IpcConfigureSession,
  IpcGetActivityStack,
  IpcGetAppComponents,
  IpcGetDynamicReceivers,
  IpcGetInspectorEvents,
  IpcGetInspectorSnapshot,
  IpcGetNetworkConnections,
  IpcGetSharedPrefs,
  IpcStartInspector,
  IpcStopInspector,
  SideStream,
} from 'common/types'
import { start as startFsStream } from './inspector/streams/fs'
import { start as startPrefsStream } from './inspector/streams/prefs'
import { start as startSqliteStream } from './inspector/streams/sqlite'
import { start as startDnsStream } from './inspector/streams/dns'
import { start as startClipboardStream } from './inspector/streams/clipboard'
import { start as startPermUsageStream } from './inspector/streams/permUsage'
import { start as startNotifStream } from './inspector/streams/notif'
import type { StreamContext, StreamEvent, StreamStart } from './inspector/streams'
import { eventFromLine, intentEventFromLine } from './inspector/events'
import {
  parsePackageDump,
  parseActivitiesDump,
  parseServicesDump,
  parseBroadcastsDump,
  parsePmListUid,
  parseRegisteredReceivers,
} from './inspector/dumpsys'
import { parseProcNet, parseSs } from './inspector/network'
import { readSharedPrefs } from './inspector/prefs'
import {
  assertValidDeviceId,
  assertValidPackage,
} from './inspector/validate'

const logger = log('inspector')

const RING_CAPACITY = 5000

let client: Client

/**
 * Cross-module event listeners. The inspector calls each registered
 * listener for every event appended to any session's ring buffer. Phase 5
 * uses this to react to `crash`/`anr` events and auto-pull tombstones.
 *
 * Listeners must be fast and non-throwing; `append()` runs them
 * synchronously and they are on the hot path for every logcat row.
 */
export type InspectorEventListener = (
  sessionId: string,
  deviceId: string,
  pkg: string | undefined,
  ev: IInspectorEvent
) => void
const eventListeners = new Set<InspectorEventListener>()

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/**
 * Lookup table of every side stream `configureSession` knows about. The
 * value is the stream module's `start(ctx)` function — the session calls
 * it on `enable()` and stores the returned teardown callback so
 * `disable()` (or full session teardown) cleans up logcat sockets,
 * `inotifywait` subshells, and polling timers.
 */
const STREAM_REGISTRY: Record<SideStream, StreamStart> = {
  fs: startFsStream,
  prefs: startPrefsStream,
  sqlite: startSqliteStream,
  dns: startDnsStream,
  clipboard: startClipboardStream,
  permUsage: startPermUsageStream,
  notif: startNotifStream,
}

class Session {
  readonly id = uniqId('inspector')
  readonly deviceId: string
  readonly pkg: string | undefined
  private reader: any | null = null
  /**
   * Secondary logcat reader scoped to the **main** buffer, filtered to
   * `ActivityTaskManager:I BroadcastQueue:I *:S`. These tags carry the
   * full `Intent {act=... cmp=... cat=[...]}` records that the binary
   * events buffer does not, so we use them to emit `intent_dispatched`
   * events for the Intents tab.
   */
  private intentReader: any | null = null
  private buffer: IInspectorEvent[] = []
  private destroyed = false
  /**
   * Per-side-stream teardown callbacks. Populated by `enable()` and
   * drained by `disable()` / `destroy()`. Keyed by `SideStream` so we
   * can flip individual streams without affecting siblings.
   */
  private readers: Map<SideStream, () => void> = new Map()

  constructor(deviceId: string, pkg?: string) {
    this.deviceId = deviceId
    this.pkg = pkg
  }

  /**
   * Build the per-stream context handed to each module's `start(ctx)`.
   * Streams use this rather than reaching into the inspector module so
   * unit tests can swap in fake shells/clients.
   */
  private streamContext(stream: SideStream): StreamContext {
    return {
      client,
      deviceId: this.deviceId,
      pkg: this.pkg,
      log: (msg: string, ...rest: unknown[]) =>
        logger.info(`[${stream}] ${msg}`, ...rest as any[]),
      emit: (ev: StreamEvent) => this.emitSynthetic(ev),
      shell: (cmd: string) => shell(this.deviceId, cmd),
      isRooted: () => isRooted(this.deviceId),
    }
  }

  /**
   * Append a synthetic event coming from a side stream. The shape is
   * `StreamEvent` (no id/ts), so we fill in the session-wide monotonic
   * id and the wallclock here before routing through the same ring
   * buffer the logcat readers feed.
   */
  private emitSynthetic(ev: StreamEvent) {
    if (this.destroyed) return
    const full: IInspectorEvent = {
      id: this.nextSyntheticId(),
      ts: Date.now(),
      pid: ev.pid ?? -1,
      pkg: ev.pkg,
      type: ev.type,
      ...(ev.component !== undefined ? { component: ev.component } : {}),
      ...(ev.action !== undefined ? { action: ev.action } : {}),
      ...(ev.data !== undefined ? { data: ev.data } : {}),
      ...(ev.raw !== undefined ? { raw: ev.raw } : {}),
    }
    this.append(full)
  }

  /**
   * Public entry point used by sibling modules (proxy, diag) to push an
   * event into this session's ring buffer. Same plumbing as the internal
   * `emitSynthetic` — exposed so the inspector module can route external
   * producers without exporting the `Session` class itself.
   *
   * External producers (proxy, diag) are device-scoped and don't always
   * know which package a given event belongs to — for example mitmproxy
   * sees only host/port. We default `pkg` to the session's pkg so events
   * are still attributable in the UI without forcing every producer to
   * carry that context.
   */
  injectExternal(ev: Partial<StreamEvent> & { type: StreamEvent['type'] }): void {
    const filled: StreamEvent = {
      ...ev,
      pkg: ev.pkg ?? this.pkg ?? '',
    } as StreamEvent
    this.emitSynthetic(filled)
  }

  /**
   * Monotonic id generator for synthetic events. We avoid colliding with
   * the existing logcat-derived ids by starting from a high base and
   * incrementing locally. The renderer treats all ids opaquely (it only
   * uses `id` for `sinceId` cursor semantics) so this is safe.
   */
  private syntheticIdCounter = Number.MAX_SAFE_INTEGER >>> 1
  private nextSyntheticId(): number {
    return ++this.syntheticIdCounter
  }

  /**
   * Enable a side stream. Idempotent: enabling an already-enabled stream
   * is a no-op (we already have a teardown registered for it). Failures
   * inside `start()` leave the stream disabled.
   */
  async enable(stream: SideStream): Promise<void> {
    if (this.destroyed) return
    if (this.readers.has(stream)) return
    const startFn = STREAM_REGISTRY[stream]
    if (!startFn) return
    try {
      const teardown = await Promise.resolve(startFn(this.streamContext(stream)))
      // The session may have been destroyed while we were awaiting the
      // start function (e.g. user toggled rapidly). If so, immediately
      // tear down to avoid orphaned readers.
      if (this.destroyed) {
        try {
          teardown()
        } catch {
          /* ignore */
        }
        return
      }
      this.readers.set(stream, teardown)
      logger.info(`session ${this.id} stream ${stream} enabled`)
    } catch (e) {
      logger.warn(
        `session ${this.id} failed to enable stream ${stream}:`,
        e as Error
      )
    }
  }

  /**
   * Disable a side stream. Idempotent.
   */
  disable(stream: SideStream): void {
    const teardown = this.readers.get(stream)
    if (!teardown) return
    try {
      teardown()
    } catch (e) {
      logger.warn(
        `session ${this.id} teardown for stream ${stream} threw:`,
        e as Error
      )
    }
    this.readers.delete(stream)
    logger.info(`session ${this.id} stream ${stream} disabled`)
  }

  enabledStreams(): SideStream[] {
    return Array.from(this.readers.keys())
  }

  async start() {
    const device = await client.getDevice(this.deviceId)
    // openLogcat exposes the device's logcat as a streaming Reader. The
    // adbkit library defaults to the main buffer; we want the binary
    // `events` buffer for am_* tags. The library passes `-B` for binary
    // form normally, but here we want `-b events -v threadtime` so the
    // text-form parser in events.ts can read it.
    //
    // adbkit lets us pass extra flags via `since` / `clear` only; the
    // simplest reliable way is to spawn a raw shell ourselves.
    const socket = await device.shell(
      'logcat -b events -v threadtime -T 1'
    )
    socket.setEncoding?.('utf8')

    // The stream is the session's only data source; if it ends or errors we
    // cannot recover, so tear down the session and remove it from the
    // registry. Otherwise abandoned sessions accumulate forever in
    // `sessions[]` and keep references to dead device handles.
    const cleanup = (reason: string, e?: Error) => {
      if (e) logger.warn(`session ${this.id} stream ${reason}:`, e)
      else logger.info(`session ${this.id} stream ${reason}`)
      this.destroy()
      delete sessions[this.id]
    }

    let pending = ''
    socket.on('data', (chunk: any) => {
      if (this.destroyed) return
      pending += chunk.toString()
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        const ev = eventFromLine(line)
        if (!ev) continue
        if (this.pkg && ev.pkg && ev.pkg !== this.pkg) continue
        this.append(ev)
      }
    })
    socket.on('end', () => cleanup('ended'))
    socket.on('error', (e: Error) => cleanup('error', e))
    this.reader = socket

    // Secondary reader: main buffer, intent dispatch tags only.
    //
    // We use `*:S` to silence every other tag — that keeps the parsing
    // budget low. The filter spec is constructed as a single quoted
    // argument; `device.shell` runs it through `sh -c`, so the spaces
    // separate filter tokens (not arguments).
    //
    // Failure here is non-fatal: if the device refuses (older Android
    // SELinux clamp on logcat), we still get the events buffer.
    try {
      const intentSock = await device.shell(
        "logcat -b main -v threadtime -T 1 'ActivityTaskManager:I' 'BroadcastQueue:I' '*:S'"
      )
      intentSock.setEncoding?.('utf8')
      let intentPending = ''
      intentSock.on('data', (chunk: any) => {
        if (this.destroyed) return
        intentPending += chunk.toString()
        const lines = intentPending.split('\n')
        intentPending = lines.pop() ?? ''
        for (const line of lines) {
          const ev = intentEventFromLine(line)
          if (!ev) continue
          // Apply the session's package filter to the *target* package.
          // For implicit intents the target pkg is empty — we still emit
          // those so the Intents tab can show what the app sent out, but
          // only if the *sender* matched (we don't have caller pkg here,
          // so we accept all unfiltered intents).
          if (this.pkg && ev.pkg && ev.pkg !== this.pkg) continue
          this.append(ev)
        }
      })
      const intentCleanup = (reason: string, e?: Error) => {
        if (e) {
          logger.warn(`session ${this.id} intent stream ${reason}:`, e)
        } else {
          logger.info(`session ${this.id} intent stream ${reason}`)
        }
        try {
          intentSock.end?.()
        } catch {
          /* ignore */
        }
        this.intentReader = null
      }
      intentSock.on('end', () => intentCleanup('ended'))
      intentSock.on('error', (e: Error) => intentCleanup('error', e))
      this.intentReader = intentSock
    } catch (e) {
      logger.warn(
        `session ${this.id} could not start intent reader (non-fatal):`,
        e as Error
      )
    }

    logger.info(`session ${this.id} started for ${this.deviceId} pkg=${this.pkg ?? '*'}`)
  }

  private append(ev: IInspectorEvent) {
    this.buffer.push(ev)
    if (this.buffer.length > RING_CAPACITY) {
      this.buffer.splice(0, this.buffer.length - RING_CAPACITY)
    }
    // Push to UI. We don't await — the renderer side handles back-pressure.
    window.sendAll('inspectorEvent', this.id, ev)
    // Notify any cross-module listeners (e.g. Phase 5 crashdump module
    // reacts to `crash` / `anr`). Listener errors must not corrupt the
    // session's append path, so we swallow them.
    for (const listener of eventListeners) {
      try {
        listener(this.id, this.deviceId, this.pkg, ev)
      } catch (e) {
        logger.warn(`event listener threw: ${(e as Error).message}`)
      }
    }
  }

  events(sinceId = 0, types?: InspectorEventType[]): IInspectorEvent[] {
    let list = this.buffer
    if (sinceId > 0) {
      // Binary search would help; in practice the buffer is small.
      list = list.filter((e) => e.id > sinceId)
    }
    if (types && types.length) {
      const set = new Set(types)
      list = list.filter((e) => set.has(e.type))
    }
    return list
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    try {
      this.reader?.end?.()
    } catch {
      // ignore
    }
    this.reader = null
    try {
      this.intentReader?.end?.()
    } catch {
      // ignore
    }
    this.intentReader = null
    // Drain every side stream teardown. We swallow individual failures
    // because the session is going away anyway and one bad teardown
    // mustn't block the others.
    for (const [stream, teardown] of this.readers) {
      try {
        teardown()
      } catch (e) {
        logger.warn(
          `session ${this.id} destroy: stream ${stream} teardown threw:`,
          e as Error
        )
      }
    }
    this.readers.clear()
    logger.info(`session ${this.id} destroyed`)
  }
}

const sessions: types.PlainObj<Session> = {}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const shellApi = {
  shell,
  isRooted,
}

const uidMapCache = new Map<string, { ts: number; map: Map<number, string> }>()

async function getUidMap(deviceId: string): Promise<Map<number, string>> {
  const cached = uidMapCache.get(deviceId)
  if (cached && Date.now() - cached.ts < 60_000) return cached.map
  const out = await shell(deviceId, 'pm list packages -U')
  const map = parsePmListUid(out)
  uidMapCache.set(deviceId, { ts: Date.now(), map })
  return map
}

// ---------------------------------------------------------------------------
// On-demand collectors
// ---------------------------------------------------------------------------

const getAppComponents: IpcGetAppComponents = async function (deviceId, pkg) {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  const out = await shell(deviceId, `dumpsys package ${pkg}`)
  const components = parsePackageDump(out, pkg)
  // Best-effort enrichment: query dynamic receivers in the same call so the
  // Components UI tab shows runtime registrations alongside static manifest
  // components. If the device blocks `dumpsys activity broadcasts` (selinux
  // restrictions on production builds), we degrade to an empty list rather
  // than failing the whole components call.
  try {
    components.dynamicReceivers = await getDynamicReceivers(deviceId, pkg)
  } catch (e) {
    logger.warn(
      `getDynamicReceivers failed for ${pkg} on ${deviceId} — leaving empty:`,
      e as Error
    )
    components.dynamicReceivers = []
  }
  return components
}

const getDynamicReceivers: IpcGetDynamicReceivers = async function (
  deviceId,
  pkg
) {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  const out = await shell(deviceId, 'dumpsys activity broadcasts')
  return parseRegisteredReceivers(out, pkg) as IDynamicReceiver[]
}

const getActivityStack: IpcGetActivityStack = async function (deviceId) {
  assertValidDeviceId(deviceId)
  // `dumpsys activity activities` is verbose but the only stable source.
  const out = await shell(deviceId, 'dumpsys activity activities')
  return parseActivitiesDump(out)
}

// Note: the per-source `getRunningServices` / `getRecentBroadcasts`
// helpers were removed in Phase 2 — `getInspectorSnapshot` now batches all
// four `dumpsys` calls into one adbkit shell session and parses each from
// the batched output, eliminating the helper round-trips.

const getNetworkConnections: IpcGetNetworkConnections = async function (
  deviceId,
  pkg
) {
  assertValidDeviceId(deviceId)
  if (pkg !== undefined) assertValidPackage(pkg)
  // Read /proc/net in a single shell hop to amortize round-trips.
  const out = await shell(deviceId, [
    'cat /proc/net/tcp 2>/dev/null',
    'cat /proc/net/tcp6 2>/dev/null',
    'cat /proc/net/udp 2>/dev/null',
    'cat /proc/net/udp6 2>/dev/null',
  ])

  let conns: INetConnection[] = []
  if (Array.isArray(out)) {
    conns = conns.concat(parseProcNet(out[0] || '', { proto: 'tcp' }))
    conns = conns.concat(parseProcNet(out[1] || '', { proto: 'tcp6' }))
    conns = conns.concat(parseProcNet(out[2] || '', { proto: 'udp' }))
    conns = conns.concat(parseProcNet(out[3] || '', { proto: 'udp6' }))
  }

  // Fallback: try `ss` if /proc/net was empty (Android 10+ SELinux clamp).
  if (!conns.length) {
    try {
      const ssOut = await shell(deviceId, 'ss -tunap 2>/dev/null')
      conns = parseSs(ssOut)
    } catch {
      // ignore — empty result is the answer
    }
  }

  // Attribute UIDs to packages.
  const uidMap = await getUidMap(deviceId)
  for (const c of conns) {
    const p = uidMap.get(c.uid)
    if (p) c.pkg = p
  }

  if (pkg) {
    conns = conns.filter((c) => c.pkg === pkg)
  }
  return conns
}

const getSharedPrefs: IpcGetSharedPrefs = function (deviceId, pkg) {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  return readSharedPrefs(shellApi, deviceId, pkg)
}

const getInspectorSnapshot: IpcGetInspectorSnapshot = async function (
  deviceId,
  pkg
) {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  // §2.2 efficiency — collapse the five independent dumpsys/shell calls
  // into TWO adbkit shell sessions:
  //   1. The four `dumpsys` calls in one batched session with `aya_separator`.
  //      `shell(deviceId, [...])` returns a string[] split on the separator,
  //      which `shell()` already implements. One adbkit transport, four
  //      `dumpsys` outputs.
  //   2. The /proc/net read inside `getNetworkConnections` stays as-is
  //      because it's already batched and falls back to `ss`.
  //
  // This cuts the per-snapshot round-trip count from 5+ to 2 and matches
  // the existing `getNetworkConnections` batching pattern (`base.ts`
  // already supports the array form).
  const dumpsysOutputs = await shell(deviceId, [
    `dumpsys package ${pkg}`,
    'dumpsys activity activities',
    `dumpsys activity services ${pkg}`,
    'dumpsys activity broadcasts',
  ])

  // Parsers operate purely on strings — same code paths as the per-call
  // helpers below, just fed from the batched output.
  const components = parsePackageDump(dumpsysOutputs[0] ?? '', pkg)
  try {
    components.dynamicReceivers = parseRegisteredReceivers(
      dumpsysOutputs[3] ?? '',
      pkg
    ) as IDynamicReceiver[]
  } catch {
    components.dynamicReceivers = []
  }
  const stack = parseActivitiesDump(dumpsysOutputs[1] ?? '')
  const runningServices = parseServicesDump(dumpsysOutputs[2] ?? '')
  const recentBroadcasts = parseBroadcastsDump(
    dumpsysOutputs[3] ?? '',
    pkg,
    Date.now()
  )

  // Network still goes through its own batched /proc/net read.
  const network = await getNetworkConnections(deviceId, pkg)

  return {
    components,
    stack: stack.filter((s) => s.pkg === pkg),
    network,
    runningServices,
    recentBroadcasts,
    capturedAt: Date.now(),
  } satisfies IInspectorSnapshot
}

// ---------------------------------------------------------------------------
// Session-bound operations
// ---------------------------------------------------------------------------

const startInspector: IpcStartInspector = async function (deviceId, pkg) {
  assertValidDeviceId(deviceId)
  if (pkg !== undefined) assertValidPackage(pkg)
  const session = new Session(deviceId, pkg)
  try {
    await session.start()
  } catch (e) {
    // Make sure a half-started session never lingers in the registry.
    session.destroy()
    throw e
  }
  sessions[session.id] = session
  return session.id
}

const stopInspector: IpcStopInspector = async function (sessionId) {
  const s = sessions[sessionId]
  if (!s) return
  s.destroy()
  delete sessions[sessionId]
}

const getInspectorEvents: IpcGetInspectorEvents = async function (
  sessionId,
  sinceId,
  types
) {
  const s = sessions[sessionId]
  if (!s) return []
  return s.events(sinceId, types)
}

const VALID_STREAMS: Readonly<Set<SideStream>> = new Set<SideStream>([
  'fs',
  'prefs',
  'sqlite',
  'dns',
  'clipboard',
  'permUsage',
  'notif',
])

/**
 * Toggle side streams on an existing session. Unknown streams in either
 * array are ignored (we never want to crash a session because a stale
 * MCP client sent an old stream name). The return value is the set of
 * streams currently enabled after this call, suitable for the renderer
 * to reconcile its toggle UI without re-querying.
 */
const configureSession: IpcConfigureSession = async function (
  sessionId,
  enable,
  disable
) {
  const s = sessions[sessionId]
  if (!s) {
    throw new Error(`unknown session: ${sessionId}`)
  }
  // Disable first so toggling the same stream off-and-back-on within a
  // single call results in a fresh reader rather than a no-op.
  for (const name of disable ?? []) {
    if (!VALID_STREAMS.has(name)) continue
    s.disable(name)
  }
  for (const name of enable ?? []) {
    if (!VALID_STREAMS.has(name)) continue
    await s.enable(name)
  }
  return { enabled: s.enabledStreams() }
}

// ---------------------------------------------------------------------------
// Public API for the MCP HTTP bridge — exposed so the bridge does not have to
// duplicate request plumbing.
// ---------------------------------------------------------------------------

export const inspectorApi = {
  startInspector,
  stopInspector,
  getInspectorEvents,
  getInspectorSnapshot,
  getAppComponents,
  getDynamicReceivers,
  getActivityStack,
  getNetworkConnections,
  getSharedPrefs,
  configureSession,
  listSessions(): Array<{ id: string; deviceId: string; pkg?: string }> {
    return Object.values(sessions).map((s) => ({
      id: s.id,
      deviceId: s.deviceId,
      pkg: s.pkg,
    }))
  },
  /**
   * Look up a session by id without exposing the underlying `Session`
   * instance. Returns the device + package the session is attached to,
   * which is what external modules (proxy, diag) need before they can
   * fan a request back across all sessions on that device.
   */
  getSessionDevice(sessionId: string): { deviceId: string; pkg?: string } | null {
    const s = sessions[sessionId]
    if (!s) return null
    return { deviceId: s.deviceId, pkg: s.pkg }
  },
  /**
   * Inject a synthetic event into every live session bound to `deviceId`.
   * Used by external producers (e.g. the mitmproxy sidecar in Phase 4
   * emitting `http_flow`, the crash-dump auto-capture in Phase 5
   * emitting `crash_dump_saved`) so their data lands in the same ring
   * buffer the renderer + MCP clients already poll. The synthetic id is
   * generated per-session so each session sees a unique cursor value;
   * the wallclock `ts` is filled by the session if not provided.
   *
   * Returns the number of sessions that received the event.
   */
  emitToDevice(
    deviceId: string,
    ev: Partial<StreamEvent> & { type: StreamEvent['type'] }
  ): number {
    let count = 0
    for (const s of Object.values(sessions)) {
      if (s.deviceId !== deviceId) continue
      s.injectExternal(ev)
      count++
    }
    return count
  },
  /**
   * Subscribe to every event the inspector appends. Returns an
   * unsubscribe handle. Used by sibling modules (e.g. diag/crashdump)
   * that need to react to crashes without owning a session.
   */
  addEventListener(listener: InspectorEventListener): () => void {
    eventListeners.add(listener)
    return () => {
      eventListeners.delete(listener)
    }
  },
  // MCP clients need a way to discover the deviceId before they can call any
  // of the other endpoints. We deliberately keep this cheap — just the id and
  // adbkit `type` (`device` | `emulator` | `offline`). Callers who want the
  // marketing name / Android version use the existing IPC `getDevices`.
  async listDevices(): Promise<Array<{ id: string; type: string }>> {
    if (!client) return []
    const devs = await client.listDevices()
    return devs
      .filter((d) => d.type === 'device' || d.type === 'emulator')
      .map((d) => ({ id: d.id, type: d.type }))
  },
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

export function init(c: Client) {
  client = c

  handleEvent('startInspector', startInspector)
  handleEvent('stopInspector', stopInspector)
  handleEvent('getInspectorEvents', getInspectorEvents)
  handleEvent('getInspectorSnapshot', getInspectorSnapshot)
  handleEvent('getAppComponents', getAppComponents)
  handleEvent('getDynamicReceivers', getDynamicReceivers)
  handleEvent('getActivityStack', getActivityStack)
  handleEvent('getNetworkConnections', getNetworkConnections)
  handleEvent('getSharedPrefs', getSharedPrefs)
  handleEvent('configureSession', configureSession)

  app.on('will-quit', () => {
    each(sessions, (s) => s.destroy())
  })
}
