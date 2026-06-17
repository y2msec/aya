// Parses Android EventLog entries emitted by ActivityManagerService.
//
// We obtain these by streaming `logcat -b events -v threadtime`, which
// produces lines like:
//
//   11-26 10:14:23.501  1234  1280 I am_resume_activity:
//     [0,123456789,42,com.example/.MainActivity]
//   11-26 10:14:23.502  1234  1280 I am_proc_start:
//     [0,4567,10123,com.example,activity,com.example/.MainActivity]
//   11-26 10:14:23.700  1234  1300 I am_broadcast:
//     [0,1099511,com.example,android.intent.action.BOOT_COMPLETED,...]
//
// The bracketed payload is a comma-separated tuple whose schema is defined per
// tag in frameworks/base/services/core/java/com/android/server/am/EventLogTags.logtags.
// The schemas are stable across modern Android releases for the tags we care
// about. We intentionally extract only the fields we use, and degrade
// gracefully when a tag's payload shape changes.

import { IInspectorEvent, IIntentDispatch, InspectorEventType } from 'common/types'

const LINE_RE =
  /^(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{1,2}:\d{1,2}\.\d{3})\s+(\d+)\s+(\d+)\s+[VDIWEF]\s+([a-z_]+)\s*:\s*(.*)$/

/**
 * Permissive logcat line regex — accepts mixed-case tag names like
 * `ActivityTaskManager` or `BroadcastQueue` that the events-buffer regex
 * (`LINE_RE`) deliberately excludes. Used by `intentEventFromLine` for the
 * main buffer reader.
 */
const MAIN_LINE_RE =
  /^(\d{1,2}-\d{1,2}\s+\d{1,2}:\d{1,2}:\d{1,2}\.\d{3})\s+(\d+)\s+(\d+)\s+[VDIWEF]\s+([\w$]+)\s*:\s*(.*)$/

/**
 * Parse the comma-separated payload of an EventLog entry. Handles quoted
 * strings, bracketed sub-arrays, and escaped commas. Returns the top-level
 * fields as raw strings — callers re-interpret per-tag.
 */
function parsePayload(payload: string): string[] {
  let s = payload.trim()
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1)
  }
  const out: string[] = []
  let depth = 0
  let buf = ''
  let inQuote = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inQuote) {
      if (c === '"' && s[i - 1] !== '\\') inQuote = false
      buf += c
    } else if (c === '"') {
      inQuote = true
      buf += c
    } else if (c === '[' || c === '(' || c === '{') {
      depth++
      buf += c
    } else if (c === ']' || c === ')' || c === '}') {
      depth--
      buf += c
    } else if (c === ',' && depth === 0) {
      out.push(buf.trim())
      buf = ''
    } else {
      buf += c
    }
  }
  if (buf.length) out.push(buf.trim())
  return out
}

function unq(s: string | undefined): string {
  if (!s) return ''
  let out = s.trim()
  if (out.startsWith('"') && out.endsWith('"')) out = out.slice(1, -1)
  // EventLog payloads sometimes wrap component identifiers in {curly braces},
  // e.g. "{com.example/.MainActivity}". Strip them so downstream code doesn't
  // need to know.
  if (out.startsWith('{') && out.endsWith('}')) out = out.slice(1, -1)
  return out
}

function logTimestampToMs(ts: string): number {
  // logcat omits the year — assume current.
  const [date, time] = ts.split(/\s+/)
  const [mon, day] = date.split('-').map((n) => parseInt(n, 10))
  const [h, m, rest] = time.split(':')
  const [sec, ms] = rest.split('.')
  const d = new Date()
  d.setMonth(mon - 1, day)
  d.setHours(parseInt(h, 10), parseInt(m, 10), parseInt(sec, 10), parseInt(ms, 10))
  return d.getTime()
}

interface ParsedLine {
  ts: number
  pid: number
  tid: number
  tag: string
  payload: string
}

export function parseLogcatLine(line: string): ParsedLine | null {
  const m = LINE_RE.exec(line)
  if (!m) return null
  return {
    ts: logTimestampToMs(m[1]),
    pid: parseInt(m[2], 10),
    tid: parseInt(m[3], 10),
    tag: m[4],
    payload: m[5],
  }
}

// EventLog tag → InspectorEvent translator.
//
// References:
//   am_create_activity   : (User, Token, Task, Component, Action, MIME, URI, Flags)
//   am_resume_activity   : (User, Token, Task, Component)            // newer
//                          (Token, Task, Component)                  // older
//   am_pause_activity    : (User, Token, Component) | (Token, Component)
//   am_finish_activity   : (User, Token, Task, Component, Reason)
//   am_destroy_activity  : (User, Token, Task, Component, Reason)
//   am_create_service    : (User, ServiceRecord, Name, UID, PID)
//   am_start_service     : (User, ServiceRecord, Name, Intent)
//   am_destroy_service   : (User, ServiceRecord, PID)
//   am_proc_start        : (User, PID, UID, ProcessName, Type, Component)
//   am_proc_died         : (User, PID, ProcessName, OomAdj, ProcState)
//   am_broadcast_discard_app : (User, BroadcastSeq, App, Why)
//   am_send_broadcast    : (User, BroadcastSeq, Action)
//   am_receive_broadcast : (User, BroadcastSeq, Action, Receiver)
//   am_provider          : (User, ProcessName, AuthorityName, Component, Reason)
//   notification_posted  : (Tag, UserId, Pkg, Id, ...)
//   am_anr / am_crash    : (User, PID, ProcessName, Reason / Class, ...)
//
// Android 12+ moved activity lifecycle from ActivityManagerService into
// WindowManager / WindowProcessController; the tags were renamed accordingly.
// On those devices `am_resume_activity` etc. are no longer emitted at all
// and are replaced by `wm_*` equivalents with identical (or nearly identical)
// payload shapes:
//   wm_create_activity   : (User, Token, Task, Component, Action, MIME, URI, Flags)
//   wm_resume_activity   : (User, Token, Task, Component)
//   wm_pause_activity    : (User, Token, Component, "userLeaving=…", "pauseBackTasks")
//   wm_stop_activity     : (User, Token, Component)
//   wm_finish_activity   : (User, Token, Task, Component, Reason)
//   wm_destroy_activity  : (User, Token, Task, Component, Reason)
//   wm_restart_activity  : (User, Token, Task, Component)
//   wm_new_intent        : (User, Token, Task, Component, Action, MIME, URI, Flags)
//   wm_task_to_front     : (User, TaskId, Reason)
//
// We reuse the same handler functions for the wm_* aliases; the component
// extraction is positional-by-pattern (`findComponent` finds the part with a
// '/') so trailing metadata fields are tolerated.
//
// Field positions vary slightly between Android versions; we accept either by
// pattern-matching on the component string (it always contains '/').

function findComponent(parts: string[]): { component?: string; index: number } {
  for (let i = 0; i < parts.length; i++) {
    const p = unq(parts[i])
    if (p.includes('/') && !p.startsWith('http')) {
      return { component: p, index: i }
    }
  }
  return { index: -1 }
}

function pkgOf(component: string | undefined): string {
  if (!component) return ''
  const i = component.indexOf('/')
  return i >= 0 ? component.slice(0, i) : component
}

let nextEventId = 1

export function eventFromLine(line: string): IInspectorEvent | null {
  const p = parseLogcatLine(line)
  if (!p) return null

  const handler = TAG_HANDLERS[p.tag]
  if (!handler) return null

  const partial = handler(parsePayload(p.payload))
  if (!partial) return null

  return {
    id: nextEventId++,
    ts: p.ts,
    pid: p.pid,
    pkg: partial.pkg ?? pkgOf(partial.component),
    type: partial.type,
    component: partial.component,
    action: partial.action,
    data: partial.data,
    raw: line,
  }
}

type Partial = {
  type: InspectorEventType
  pkg?: string
  component?: string
  action?: string
  data?: Record<string, string | number | boolean>
}

// Reusable handlers — the wm_* tags use exactly the same payload shape (with
// optional trailing metadata that `findComponent` tolerates), so we register
// each handler under both the legacy am_* and modern wm_* tag names below.
const handleCreateActivity = (parts: string[]): Partial => {
  const { component, index } = findComponent(parts)
  return {
    type: 'activity_create',
    component,
    action: index + 1 < parts.length ? unq(parts[index + 1]) : undefined,
  }
}
const handleResumeActivity = (parts: string[]): Partial => ({
  type: 'activity_resume',
  component: findComponent(parts).component,
})
const handlePauseActivity = (parts: string[]): Partial => ({
  type: 'activity_pause',
  component: findComponent(parts).component,
})
const handleStopActivity = (parts: string[]): Partial => ({
  type: 'activity_stop',
  component: findComponent(parts).component,
})
const handleFinishActivity = (parts: string[]): Partial => {
  const { component, index } = findComponent(parts)
  return {
    type: 'activity_finish',
    component,
    data: { reason: index + 1 < parts.length ? unq(parts[index + 1]) : '' },
  }
}
const handleDestroyActivity = (parts: string[]): Partial => ({
  type: 'activity_destroy',
  component: findComponent(parts).component,
})
// wm_new_intent: a foreground activity received a re-delivered Intent (e.g.
// SingleTop launch). We surface this as `intent_started` so the UI shows
// the action that re-entered the running activity.
const handleNewIntent = (parts: string[]): Partial => {
  const { component, index } = findComponent(parts)
  return {
    type: 'intent_started',
    component,
    action: index + 1 < parts.length ? unq(parts[index + 1]) : undefined,
  }
}

const TAG_HANDLERS: Record<string, (parts: string[]) => Partial | null> = {
  am_create_activity: handleCreateActivity,
  am_resume_activity: handleResumeActivity,
  am_pause_activity: handlePauseActivity,
  am_stop_activity: handleStopActivity,
  am_finish_activity: handleFinishActivity,
  am_destroy_activity: handleDestroyActivity,
  // Android 12+ aliases — same schema. wm_restart_activity surfaces as a
  // resume since the activity is becoming active again from the user's POV.
  wm_create_activity: handleCreateActivity,
  wm_resume_activity: handleResumeActivity,
  wm_pause_activity: handlePauseActivity,
  wm_stop_activity: handleStopActivity,
  wm_finish_activity: handleFinishActivity,
  wm_destroy_activity: handleDestroyActivity,
  wm_restart_activity: handleResumeActivity,
  wm_new_intent: handleNewIntent,

  am_create_service: (parts) => {
    // (User, ServiceRecord, Name, UID, PID) — Name is "pkg/.Cls"
    const { component } = findComponent(parts)
    return { type: 'service_create', component }
  },
  am_start_service: (parts) => {
    const { component, index } = findComponent(parts)
    return {
      type: 'service_start',
      component,
      action: index + 1 < parts.length ? unq(parts[index + 1]) : undefined,
    }
  },
  am_destroy_service: (parts) => ({
    type: 'service_destroy',
    component: findComponent(parts).component,
    data: { pid: parseInt(unq(parts[parts.length - 1]) || '0', 10) },
  }),

  am_send_broadcast: (parts) => {
    // (User, BroadcastSeq, Action). Sender pkg not encoded; we infer from PID.
    return {
      type: 'broadcast_send',
      action: unq(parts[parts.length - 1]),
    }
  },
  am_broadcast: (parts) => {
    // Some frameworks emit am_broadcast with (User, Seq, Pkg, Action, ...).
    let action = ''
    let pkg: string | undefined
    for (const raw of parts) {
      const v = unq(raw)
      if (v.startsWith('android.intent.action.') || v.includes('.action.')) {
        action = v
      } else if (/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(v)) {
        pkg = v
      }
    }
    return { type: 'broadcast_send', action, pkg }
  },
  am_receive_broadcast: (parts) => {
    const { component } = findComponent(parts)
    let action = ''
    for (const raw of parts) {
      const v = unq(raw)
      if (v.startsWith('android.intent.action.') || v.includes('.action.')) {
        action = v
        break
      }
    }
    return { type: 'broadcast_receive', component, action }
  },

  am_provider: (parts) => {
    // (User, ProcessName, AuthorityName, Component, Reason)
    const { component } = findComponent(parts)
    let authority = ''
    for (const raw of parts) {
      const v = unq(raw)
      if (v.includes('.') && !v.includes('/') && !v.startsWith('com.android')) {
        authority = v
        break
      }
    }
    return {
      type: 'provider_access',
      component,
      action: authority,
      data: { authority },
    }
  },

  am_proc_start: (parts) => {
    // (User, PID, UID, ProcessName, Type, Component)
    const { component } = findComponent(parts)
    let pkg: string | undefined
    for (const raw of parts) {
      const v = unq(raw)
      if (/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(v)) {
        pkg = v
        break
      }
    }
    return {
      type: 'process_start',
      pkg,
      component,
      data: {
        pid: parseInt(unq(parts[1]) || '0', 10),
        uid: parseInt(unq(parts[2]) || '0', 10),
      },
    }
  },
  am_proc_died: (parts) => {
    let pkg: string | undefined
    for (const raw of parts) {
      const v = unq(raw)
      if (/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(v)) {
        pkg = v
        break
      }
    }
    return {
      type: 'process_died',
      pkg,
      data: { pid: parseInt(unq(parts[1]) || '0', 10) },
    }
  },
  // am_kill: (User, PID, ProcessName, OomAdj, Reason, RSS) — emitted when AMS
  // actively kills a process (low memory, swiped task, app standby, etc.).
  // We surface it as a process death so the UI shows the reason.
  am_kill: (parts) => {
    const proc = unq(parts[2])
    const reason = unq(parts[4])
    return {
      type: 'process_died',
      pkg: /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(proc) ? proc : undefined,
      action: reason,
      data: {
        pid: parseInt(unq(parts[1]) || '0', 10),
        reason,
      },
    }
  },

  // Notifications:
  //   notification_posted   (older; rarely emitted on Android 12+):
  //     [Tag, UserId, Pkg, Id, ...]
  //   notification_enqueue  (modern; what the system actually emits):
  //     [Uid, Pid, Pkg, Id, Tag, UserId, Notification, IdHash, RankCount]
  //   notification_cancel:
  //     [Uid, Pid, Pkg, Id, Tag, UserId, RequiredFlags, ForbiddenFlags,
  //      Reason, Listener]
  // For all three, the package is at index 2 and the id at index 3, so a
  // single handler suffices.
  notification_posted: (parts) => ({
    type: 'notification_posted',
    pkg: unq(parts[2]) || undefined,
    data: { id: parseInt(unq(parts[3]) || '0', 10) },
  }),
  notification_enqueue: (parts) => ({
    type: 'notification_posted',
    pkg: unq(parts[2]) || undefined,
    data: { id: parseInt(unq(parts[3]) || '0', 10) },
  }),
  notification_cancel: (parts) => ({
    type: 'notification_posted',
    pkg: unq(parts[2]) || undefined,
    data: {
      id: parseInt(unq(parts[3]) || '0', 10),
      cancelled: true,
    },
  }),

  am_crash: (parts) => ({
    type: 'crash',
    pkg: unq(parts[2]) || undefined,
    data: { reason: unq(parts[3]) || '' },
  }),
  am_anr: (parts) => ({
    type: 'anr',
    pkg: unq(parts[2]) || undefined,
    data: { reason: unq(parts[3]) || '' },
  }),
}

// ---------------------------------------------------------------------------
// Main-buffer intent-dispatch parser
// ---------------------------------------------------------------------------
//
// `logcat -b main -v threadtime ActivityTaskManager:I BroadcastQueue:I *:S`
// produces lines whose tags are mixed-case (so they're rejected by `LINE_RE`)
// but whose bodies carry the full Intent record. Two shapes matter:
//
//   ActivityTaskManager: START u0 {act=android.intent.action.MAIN
//     cat=[android.intent.category.LAUNCHER] flg=0x10200000
//     cmp=com.example/.SplashActivity bnds=[0,0][1080,2400]} from uid 10185
//
//   BroadcastQueue: enqueueBroadcastLocked: BroadcastRecord{abc...
//     act=android.intent.action.BOOT_COMPLETED
//     cmp=com.example/.MyReceiver flg=0x42000010}
//
// We treat both as a single `intent_dispatched` event carrying an
// `IIntentDispatch` payload (action, component, categories, flags, data,
// fromUid, implicit, kind). The component string is normalised so a relative
// `pkg/.Inner` becomes `pkg/pkg.Inner` — Inspector tabs always show fully
// qualified component names.

/**
 * Find the outermost `{...}` block in `s` starting at or after `from`.
 * Returns `[content, endIndex]` (exclusive of the closing `}`), or null when
 * no balanced block exists. Resilient to nested `[...]` and `(...)` groups
 * that might appear inside (e.g. `bnds=[0,0][1080,2400]`).
 */
function extractBraced(
  s: string,
  from: number = 0
): [content: string, end: number] | null {
  const open = s.indexOf('{', from)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return [s.slice(open + 1, i), i]
    }
  }
  return null
}

/**
 * Parse the space-separated `key=value` fragments inside an intent dump such
 * as `act=... cat=[...] flg=0x... cmp=... bnds=[...]`. Values may themselves
 * contain whitespace if wrapped in `[...]` (categories) or quoted strings;
 * we read tokens by walking the string while honouring bracket nesting.
 */
function parseIntentKv(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  while (i < body.length) {
    // skip leading whitespace
    while (i < body.length && /\s/.test(body[i])) i++
    if (i >= body.length) break
    // read key up to `=` or space
    const keyStart = i
    while (i < body.length && body[i] !== '=' && !/\s/.test(body[i])) i++
    const key = body.slice(keyStart, i)
    if (body[i] !== '=') {
      // No value — skip past whitespace and continue.
      while (i < body.length && !/\s/.test(body[i])) i++
      continue
    }
    i++ // consume '='
    // Read value: balanced [..] or (..) groups, otherwise to next whitespace.
    const valStart = i
    if (body[i] === '[' || body[i] === '(' || body[i] === '"') {
      const closer =
        body[i] === '[' ? ']' : body[i] === '(' ? ')' : '"'
      let depth = 1
      i++
      while (i < body.length && depth > 0) {
        if (closer === '"') {
          if (body[i] === '"' && body[i - 1] !== '\\') depth--
        } else {
          if (body[i] === body[valStart]) depth++
          else if (body[i] === closer) depth--
        }
        if (depth > 0) i++
      }
      // include the closing char
      i++
    } else {
      while (i < body.length && !/\s/.test(body[i])) i++
    }
    out[key] = body.slice(valStart, i)
  }
  return out
}

/** Normalise component strings like `pkg/.Inner` → `pkg/pkg.Inner`. */
function normaliseComponent(cmp: string | undefined): string | undefined {
  if (!cmp) return undefined
  const slash = cmp.indexOf('/')
  if (slash < 0) return cmp
  const pkg = cmp.slice(0, slash)
  const cls = cmp.slice(slash + 1)
  if (cls.startsWith('.')) return `${pkg}/${pkg}${cls}`
  return cmp
}

/** Strip the `[` and `]` wrapping AOSP applies to category arrays. */
function parseCategories(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined
  let s = raw.trim()
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
  const parts = s
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
  return parts.length ? parts : undefined
}

/**
 * Parse a single line emitted by the main-buffer reader and return an
 * `intent_dispatched` event, or null when the line is irrelevant. The event
 * `pkg` is the *target* package (extracted from the cmp= field) so the
 * Session can apply its package filter without further fanout.
 */
export function intentEventFromLine(line: string): IInspectorEvent | null {
  const m = MAIN_LINE_RE.exec(line)
  if (!m) return null
  const ts = logTimestampToMs(m[1])
  const pid = parseInt(m[2], 10)
  const tag = m[4]
  const body = m[5]

  let kind: IIntentDispatch['kind'] | undefined
  let intentBlock: string | null = null
  let fromUid: number | undefined

  if (tag === 'ActivityTaskManager') {
    // Match "START u<N> {...}" optionally followed by "from uid <N>".
    const startIdx = body.indexOf('START')
    if (startIdx < 0) return null
    const block = extractBraced(body, startIdx)
    if (!block) return null
    intentBlock = block[0]
    kind = 'activity-start'
    const uidM = /\bfrom\s+uid\s+(\d+)/.exec(body.slice(block[1]))
    if (uidM) fromUid = parseInt(uidM[1], 10)
  } else if (tag === 'BroadcastQueue') {
    // Match "BroadcastRecord{...}".
    const idx = body.indexOf('BroadcastRecord')
    if (idx < 0) return null
    const block = extractBraced(body, idx)
    if (!block) return null
    intentBlock = block[0]
    kind = 'broadcast-enqueue'
  } else {
    return null
  }

  // ActivityTaskManager: START blocks are pure key/value (`act=... cmp=...`).
  // BroadcastRecord blocks usually carry positional `<hash> u<userId> <action>`
  // and ONLY sometimes append key/value pairs. We try kv first (covers the
  // ATM case and the rich BroadcastRecord variant) and fall back to the
  // positional layout when no `act=` was found.
  const kv = parseIntentKv(intentBlock)
  const component = normaliseComponent(kv.cmp)
  let action: string | undefined = kv.act ? kv.act.trim() : undefined
  const categories = parseCategories(kv.cat)
  const flags = kv.flg
  const data = kv.dat

  if (kind === 'broadcast-enqueue' && !action) {
    // BroadcastRecord{abc u0 android.intent.action.SCREEN_ON ...}
    const positional = /^\s*[0-9a-fA-F]+\s+u[-\d]+\s+(\S+)/.exec(intentBlock)
    if (positional) action = positional[1]
  }

  const targetPkg = component
    ? component.slice(0, component.indexOf('/'))
    : undefined

  const dispatch: IIntentDispatch = {
    action,
    component,
    categories,
    flags,
    data,
    fromUid,
    implicit: !component,
    kind,
  }

  // Flatten the IIntentDispatch into the event.data shape (Record<string,
  // string|number|boolean>) so it survives the IPC boundary. We additionally
  // keep the structured object reachable through the JSON-friendly fields
  // below; the Intents UI tab pulls these out for rendering.
  const eventData: Record<string, string | number | boolean> = {}
  if (dispatch.kind) eventData.kind = dispatch.kind
  if (dispatch.flags) eventData.flags = dispatch.flags
  if (dispatch.data) eventData.data = dispatch.data
  if (typeof dispatch.fromUid === 'number') eventData.fromUid = dispatch.fromUid
  if (typeof dispatch.implicit === 'boolean') eventData.implicit = dispatch.implicit
  if (dispatch.categories?.length)
    eventData.categories = dispatch.categories.join(',')

  return {
    id: nextEventId++,
    ts,
    pid,
    pkg: targetPkg ?? '',
    type: 'intent_dispatched',
    component: dispatch.component,
    action: dispatch.action,
    data: eventData,
    raw: line,
  }
}
