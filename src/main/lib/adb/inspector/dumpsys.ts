// Parsers for `adb shell dumpsys ...` text output.
//
// dumpsys is the de-facto Android debugging interface. We use:
//   * dumpsys package <pkg>           – declared components + permissions
//   * dumpsys activity activities     – current Activity stack across all apps
//   * dumpsys activity services <pkg> – running services for an app
//   * dumpsys activity broadcasts     – recent broadcast history
//
// All of this is read-only and works on production, non-rooted devices.

import {
  IActivityStackEntry,
  IComponentInfo,
  IComponents,
  IDynamicReceiver,
} from 'common/types'

// ---------------------------------------------------------------------------
// dumpsys package <pkg>
// ---------------------------------------------------------------------------
//
// On Android 12+ the relevant sections look like:
//
//   Activity Resolver Table:                 \
//     Schemes:                                |
//       https:                                |   per-scheme grouping
//         5d4f3e2 com.example/.MainActivity filter abcd123
//           Action: "android.intent.action.VIEW"      <-- intent-filter detail
//           Category: "android.intent.category.DEFAULT"
//           Scheme: "https"
//           Authority: "example.com": -1              -1 means "no port"
//           Path: "PatternMatcher{LITERAL: /foo}"
//     Non-Data Actions:                       |
//       android.intent.action.MAIN:           |
//         5d4f3e2 com.example/.MainActivity filter abcd456
//           Action: "android.intent.action.MAIN"
//           Category: "android.intent.category.LAUNCHER"
//
//   Receiver Resolver Table: ...    same shape
//   Service Resolver Table:  ...    same shape
//
//   Packages:
//     Package [com.example] (3c5114a):
//       versionCode=42 ...
//       versionName=1.2.3
//       flags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ]
//       declared permissions:
//         com.example.MY_PERM: prot=signature
//       requested permissions:
//         android.permission.INTERNET
//       install permissions:
//         android.permission.INTERNET: granted=true
//       User 0: ...
//         runtime permissions:
//           android.permission.CAMERA: granted=true, flags=[...]
//
// We only see this package's components in the resolver tables because the
// command is `dumpsys package <pkg>` (filtered output), so every record line
// `<hash> <pkg>/<component> filter <hash>` is for our package.
//
// On modern AOSP, `dumpsys package <pkg>` typically only surfaces *filtered*
// activities/services/receivers in the resolver tables — components without
// any intent filter are simply absent. Two extra sections close most of that
// gap:
//
//   Registered ContentProviders:                 <-- every provider, even
//     com.example/.MyProvider:                       those without filters
//       Provider{hash com.example/.MyProvider}
//
//   ContentProvider Authorities:                 <-- authority ↔ provider map
//     [com.example.my-authority]:
//       Provider{hash com.example/.MyProvider}
//
// We parse both so the Components panel can show all providers (and their
// authorities) even if the manifest didn't add a <intent-filter>. Activities
// and Services without filters cannot be recovered from this dump — Phase 2
// (static APK analysis via `aapt2 dump components`) is the upgrade path.

export function parsePackageDump(text: string, pkg: string): IComponents {
  const out: IComponents = {
    activities: [],
    services: [],
    receivers: [],
    providers: [],
    dynamicReceivers: [],
    grantedPermissions: [],
    requestedPermissions: [],
  }

  const lines = text.split('\n')

  type Table = 'activity' | 'receiver' | 'service' | 'provider' | null
  let table: Table = null

  // While inside a resolver table, the most-recent component record so we
  // can attach Action/Category/Scheme/Authority/Path lines to it.
  const componentByName = new Map<string, IComponentInfo>()
  let currentComp: IComponentInfo | null = null

  // Top-level non-resolver sections we care about (besides Packages).
  type Section =
    | 'registered-providers'
    | 'provider-authorities'
    | 'permissions'
    | null
  let section: Section = null

  // Map of `pkg/Class` → component info for the providers we add via the
  // `Registered ContentProviders` block so that the subsequent
  // `ContentProvider Authorities` block can attach the authority cleanly.
  const providerByName = new Map<string, IComponentInfo>()
  // Authority block keeps track of the last `[authority]:` header so the
  // `Provider{<hash> pkg/Class}` line beneath it can attach.
  let currentAuthority: string | null = null

  // While inside a Packages -> Package [<pkg>] block.
  let inOurPackage = false

  // While inside a permissions sub-section under our package.
  type PermSection = 'requested' | 'install' | 'runtime' | null
  let permSection: PermSection = null

  const targetPkg = pkg

  const startTable = (t: Table) => {
    table = t
    currentComp = null
    permSection = null
  }

  const ensureProvider = (compName: string): IComponentInfo => {
    let comp = providerByName.get(compName) ?? componentByName.get(compName)
    if (!comp) {
      comp = {
        name: compName,
        // Most AOSP-declared providers default to exported=false on Android
        // 12+, but the dump doesn't always tell us — leave it undefined so
        // callers don't assert a value we didn't observe.
        exported: undefined,
        enabled: true,
        source: 'provider-list',
      }
      out.providers.push(comp)
      providerByName.set(compName, comp)
      componentByName.set(compName, comp)
    }
    return comp
  }

  for (const raw of lines) {
    const noTabs = raw.replace(/\t/g, '  ')
    const trimmed = noTabs.trim()
    if (!trimmed) continue

    // -------- top-level section transitions --------
    if (/^Activity Resolver Table:?$/i.test(trimmed)) {
      startTable('activity')
      section = null
      continue
    }
    if (/^Receiver Resolver Table:?$/i.test(trimmed)) {
      startTable('receiver')
      section = null
      continue
    }
    if (/^Service Resolver Table:?$/i.test(trimmed)) {
      startTable('service')
      section = null
      continue
    }
    if (/^Provider Resolver Table:?$/i.test(trimmed)) {
      startTable('provider')
      section = null
      continue
    }
    if (/^Registered ContentProviders:?$/i.test(trimmed)) {
      startTable(null)
      section = 'registered-providers'
      currentAuthority = null
      continue
    }
    if (/^ContentProvider Authorities:?$/i.test(trimmed)) {
      startTable(null)
      section = 'provider-authorities'
      currentAuthority = null
      continue
    }
    if (/^Permissions:?$/i.test(trimmed)) {
      startTable(null)
      section = 'permissions'
      continue
    }
    // Anything else top-level (no leading whitespace, ends in ':') closes
    // a resolver table. The Packages section starts here.
    if (/^[A-Z][\w ]*:?$/.test(trimmed) && /^[A-Z]/.test(noTabs)) {
      startTable(null)
      if (
        section === 'registered-providers' ||
        section === 'provider-authorities' ||
        section === 'permissions'
      ) {
        section = null
      }
      inOurPackage = false
      permSection = null
      // fall through
    }

    // -------- inside a resolver table: component records & filters --------
    if (table) {
      // Header form: "<hash> <pkg>/<component> filter <fhash>"
      // Hash chars are hex; we accept any non-space token.
      const head = /^([0-9a-fA-F]+)\s+([\w.]+)\/([\w.$]+)\s+filter\s+([0-9a-fA-F]+)/.exec(
        trimmed
      )
      if (head) {
        const recordPkg = head[2]
        if (recordPkg !== targetPkg) {
          // Foreign package — shouldn't happen since the dumpsys is filtered,
          // but guard anyway.
          currentComp = null
          continue
        }
        const compName = `${head[2]}/${head[3]}`
        let comp = componentByName.get(compName)
        if (!comp) {
          comp = {
            name: compName,
            // Resolver-table presence does NOT imply `android:exported=true`
            // — on Android 12+ an intent filter no longer auto-exports the
            // component. Leave `exported` undefined; the UI renders it as
            // "unknown" rather than a misleading `false`.
            exported: undefined,
            enabled: true,
            source: 'resolver',
          }
          componentByName.set(compName, comp)
          if (table === 'activity') out.activities.push(comp)
          else if (table === 'receiver') out.receivers.push(comp)
          else if (table === 'service') out.services.push(comp)
          else if (table === 'provider') out.providers.push(comp)
        } else if (table === 'provider' && comp.source !== 'resolver') {
          // Upgrade a provider-list entry to resolver (it has filters too).
          comp.source = 'resolver'
        }
        currentComp = comp
        continue
      }

      if (currentComp) {
        let m = /^Action:\s*"([^"]+)"$/.exec(trimmed)
        if (m) {
          ;(currentComp.intentActions = currentComp.intentActions || []).push(m[1])
          // De-dup as we go to keep the list compact.
          currentComp.intentActions = Array.from(new Set(currentComp.intentActions))
          continue
        }
        m = /^Authority:\s*"([^"]+)"/.exec(trimmed)
        if (m) {
          ;(currentComp.authorities = currentComp.authorities || []).push(m[1])
          currentComp.authorities = Array.from(new Set(currentComp.authorities))
          continue
        }
        // Categories, schemes, paths are intentionally not surfaced in the
        // current UI but could be added with the same pattern.
      }
    }

    // -------- Registered ContentProviders block --------
    if (section === 'registered-providers') {
      // Header: "com.example/.MyProvider:" or "com.example/com.example.MyProvider:"
      const provHead = /^([\w.]+)\/([\w.$]+):$/.exec(trimmed)
      if (provHead && provHead[1] === targetPkg) {
        ensureProvider(`${provHead[1]}/${provHead[2]}`)
        continue
      }
      // Sub-line: "Provider{<hash> pkg/Class}" — usually redundant with the
      // header above but we still upgrade on it to be safe.
      const provSub = /^Provider\{[0-9a-fA-F]+\s+([\w.]+)\/([\w.$]+)\}$/.exec(
        trimmed
      )
      if (provSub && provSub[1] === targetPkg) {
        ensureProvider(`${provSub[1]}/${provSub[2]}`)
      }
      continue
    }

    // -------- ContentProvider Authorities block --------
    if (section === 'provider-authorities') {
      const authHead = /^\[([^\]]+)\]:$/.exec(trimmed)
      if (authHead) {
        currentAuthority = authHead[1]
        continue
      }
      const provSub = /^Provider\{[0-9a-fA-F]+\s+([\w.]+)\/([\w.$]+)\}$/.exec(
        trimmed
      )
      if (provSub && provSub[1] === targetPkg && currentAuthority) {
        const comp = ensureProvider(`${provSub[1]}/${provSub[2]}`)
        const list = comp.authorities ?? []
        if (!list.includes(currentAuthority)) list.push(currentAuthority)
        comp.authorities = list
      }
      continue
    }

    // -------- Packages: Package [<pkg>] (...) block --------
    const pkgHead = /^Package\s+\[([\w.]+)\]\s*\(/.exec(trimmed)
    if (pkgHead) {
      inOurPackage = pkgHead[1] === targetPkg
      permSection = null
      continue
    }

    if (!inOurPackage) continue

    if (/^declared permissions:$/i.test(trimmed)) {
      permSection = null // we don't surface declared perms
      continue
    }
    if (/^requested permissions:$/i.test(trimmed)) {
      permSection = 'requested'
      continue
    }
    if (/^install permissions:$/i.test(trimmed)) {
      permSection = 'install'
      continue
    }
    if (/^runtime permissions:$/i.test(trimmed)) {
      permSection = 'runtime'
      continue
    }

    // Lines with "User <id>:" or other capitalised section names exit a
    // permissions sub-section but keep us inside the package block.
    if (/^[A-Z][\w]*:?$/.test(trimmed) || /^User\s+\d+:/.test(trimmed)) {
      permSection = null
    }

    if (permSection === 'requested') {
      const m = /^([\w.]+)$/.exec(trimmed)
      if (m) out.requestedPermissions.push(m[1])
      continue
    }
    if (permSection === 'install' || permSection === 'runtime') {
      const m = /^([\w.]+):\s*granted=(true|false)/.exec(trimmed)
      if (m) {
        if (!out.requestedPermissions.includes(m[1])) {
          out.requestedPermissions.push(m[1])
        }
        if (m[2] === 'true') out.grantedPermissions.push(m[1])
      }
      continue
    }
  }

  out.grantedPermissions = Array.from(new Set(out.grantedPermissions))
  out.requestedPermissions = Array.from(new Set(out.requestedPermissions))

  return out
}

// ---------------------------------------------------------------------------
// dumpsys activity broadcasts → Registered Receivers section
// ---------------------------------------------------------------------------
//
// Each runtime-registered receiver appears as:
//
//   * ReceiverList{<hash> <pid> <processName>/<uid>/<user> local|remote:<rh>}
//     app=<pid>:<processName>/<uid> pid=<pid> uid=<uid> user=<user> #receivers=N
//     Filter #0: BroadcastFilter{<hash>}
//       Action: "android.intent.action.BATTERY_CHANGED"
//       Action: "..."
//       Category: "..."
//       mPriority=..., mOrder=..., mHasStaticPartialTypes=...
//     Filter #1: BroadcastFilter{...}
//       Action: "..."
//
// A single `ReceiverList` represents one `registerReceiver(...)` call and may
// own multiple intent filters (each with multiple actions/categories). We
// flatten actions/categories across all filters in the same list so each
// dynamic receiver is one logical row in the UI.
//
// Process names embed sub-process suffixes for multi-process apps (e.g.
// `com.example:remote`). We accept any process name starting with `<pkg>` or
// `<pkg>:` so multi-process apps still surface.
//
// Returns an empty array if the section isn't present (e.g. permission
// denied), if the app isn't running, or if no `ReceiverList` matches `pkg`.

const RECV_LIST_HEAD =
  /^\*\s+ReceiverList\{([0-9a-fA-F]+)\s+(\d+)\s+([^/\s]+)\/(\d+|u-?\d+)\/(u?-?\d+)\s+(?:local|remote):([0-9a-fA-F]+)\}/

export function parseRegisteredReceivers(
  text: string,
  pkg: string
): IDynamicReceiver[] {
  const lines = text.split('\n')
  const out: IDynamicReceiver[] = []

  let inSection = false
  let cur: IDynamicReceiver | null = null
  let dropCurrent = false

  const matchesPkg = (processName: string): boolean => {
    if (!processName) return false
    if (processName === pkg) return true
    if (processName.startsWith(pkg + ':')) return true
    return false
  }

  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue

    if (/^Registered Receivers:?$/i.test(trimmed)) {
      inSection = true
      cur = null
      dropCurrent = false
      continue
    }

    if (!inSection) continue

    // Any other top-level section (no leading whitespace + ends in ':')
    // closes the Registered Receivers block. dumpsys uses headers like
    // "Historical broadcasts queue [foreground]:", "Foreground broadcast
    // queue ...", etc. — match a generic "<Capital ...>: $" pattern with no
    // leading "* " (which is the receiver-list bullet).
    if (
      /^[A-Z][^*]/.test(raw) &&
      /:\s*$/.test(raw) &&
      !/^Registered Receivers/i.test(trimmed)
    ) {
      // We've left the section.
      inSection = false
      if (cur && !dropCurrent) out.push(cur)
      cur = null
      dropCurrent = false
      continue
    }

    const head = RECV_LIST_HEAD.exec(trimmed)
    if (head) {
      // Finalise previous entry.
      if (cur && !dropCurrent) out.push(cur)
      const processName = head[3]
      const pidVal = parseInt(head[2], 10)
      // We can't yet read uid from the header reliably (it may be `1000` or
      // `u0a137`-style). The `app=` line below carries the canonical uid.
      cur = {
        pid: Number.isFinite(pidVal) ? pidVal : 0,
        processName,
        uid: 0,
        receiverListId: head[1],
        actions: [],
      }
      dropCurrent = !matchesPkg(processName)
      continue
    }

    if (!cur || dropCurrent) continue

    // app=<pid>:<processName>/<uid_token> pid=<pid> uid=<uid> user=<user>
    const appM = /\buid=(\d+)\b/.exec(trimmed)
    if (appM) cur.uid = parseInt(appM[1], 10)

    const actM = /^Action:\s*"([^"]+)"$/.exec(trimmed)
    if (actM) {
      if (!cur.actions.includes(actM[1])) cur.actions.push(actM[1])
      continue
    }
    const catM = /^Category:\s*"([^"]+)"$/.exec(trimmed)
    if (catM) {
      const list = cur.categories ?? []
      if (!list.includes(catM[1])) list.push(catM[1])
      cur.categories = list
      continue
    }
    // Some AOSP builds emit "Instrumentation: ..." or "Flags=0x..." lines
    // that include EXPORTED markers; tolerate either casing.
    if (/RECEIVER_EXPORTED|exported=true/i.test(trimmed)) cur.exported = true
    else if (/RECEIVER_NOT_EXPORTED|exported=false/i.test(trimmed))
      cur.exported = false
  }

  // Flush trailing entry (file may end mid-section).
  if (cur && !dropCurrent) out.push(cur)
  return out
}

// ---------------------------------------------------------------------------
// dumpsys activity activities
// ---------------------------------------------------------------------------
//
// Modern (Android 10+) format excerpt:
//
//   Display #0 (...)
//     Stack #1: type=home mode=fullscreen
//       Task id=12 ...
//         * ActivityRecord{abc u0 com.example/.MainActivity t12}
//             packageName=com.example processName=com.example
//             pid=4567
//             state=RESUMED
//             visible=true
//
// Older format uses "Hist #0:" preambles. We accept both.

// Matches the *header* of an activity history record. Older AOSP uses a single
// line like "Hist #0: ActivityRecord{...}", newer (>=14) emits "* Hist  #0:"
// (note: two spaces). Some builds also start a record with bare "* ActivityRecord{...}"
// inside a Task block. We deliberately do NOT match every ActivityRecord{}
// occurrence because the same identifier shows up in mLastPausedActivity,
// mFocusedApp, Resumed:, etc. — those would create phantom entries.
const HIST_HEADER =
  /(?:^|\s)\*?\s*Hist\s+#\d+:\s+ActivityRecord\{[\w]+\s+u\d+\s+([\w.]+\/[\w.$]+)\s+t(\d+)\}/
const TASK_RECORD_HEADER =
  /^\*\s+ActivityRecord\{[\w]+\s+u\d+\s+([\w.]+\/[\w.$]+)\s+t(\d+)\}\s*$/

export function parseActivitiesDump(text: string): IActivityStackEntry[] {
  const out: IActivityStackEntry[] = []
  const seen = new Set<string>()
  const lines = text.split('\n')
  let cur: IActivityStackEntry | null = null
  for (const raw of lines) {
    const line = raw.trim()
    const h = HIST_HEADER.exec(line) || TASK_RECORD_HEADER.exec(line)
    if (h) {
      const key = `${h[1]}#${h[2]}`
      if (seen.has(key)) {
        // Re-attach to existing entry so subsequent fields update it.
        cur = out.find((e) => `${e.component}#${e.taskId}` === key) || null
        continue
      }
      seen.add(key)
      cur = {
        component: h[1],
        pkg: h[1].split('/')[0],
        taskId: parseInt(h[2], 10),
        state: '',
        pid: 0,
        visible: false,
      }
      out.push(cur)
      continue
    }
    if (!cur) continue
    const stateM = /^state=([A-Z_]+)/.exec(line)
    if (stateM) cur.state = stateM[1]
    // Modern: PID is embedded in `app=ProcessRecord{<hash> <pid>:<pkg>/<uid>}`.
    const procM = /app=ProcessRecord\{[^ }]+\s+(\d+):/.exec(line)
    if (procM) cur.pid = parseInt(procM[1], 10)
    // Legacy: explicit pid=NNN.
    const pidM = /\bpid=(\d+)\b/.exec(line)
    if (pidM && !cur.pid) cur.pid = parseInt(pidM[1], 10)
    // mVisible=true or mVisibleRequested=true or visible=true. Reading
    // mVisibleRequested catches activities that are about to surface but
    // haven't drawn yet, which matches what "currently visible to the user"
    // means for our use-case.
    const visM = /\b(?:m)?Visible(?:Requested)?=(true|false)\b/.exec(line)
    if (visM && visM[1] === 'true') cur.visible = true
  }
  return out
}

// ---------------------------------------------------------------------------
// dumpsys activity services [<pkg>]
// ---------------------------------------------------------------------------
//
// Modern (Android 14+) format excerpt:
//
//   * ServiceRecord{3eed11e u0 com.example/.MyService c:android}
//     intent={cmp=com.example/.MyService}
//     packageName=com.example
//     processName=com.example
//     app=ProcessRecord{b9a5dff 1632:com.example/u0a137}
//     createTime=-2h6m39s92ms startingBgTimeout=--
//     Bindings:
//     * IntentBindRecord{...}
//
// The post-Android-14 format dropped the literal `started=true|false` line.
// We now infer:
//   started: an app= ProcessRecord is attached AND it is currently running
//            (createTime is set means the service is alive, not a stub).
//   bound:   a non-empty `Bindings:` section follows.
//
// The trailing ` c:android}` on the header indicates the user/profile this
// service runs in — we ignore it but our regex must allow it.

export interface IRunningService {
  component: string
  started: boolean
  bound: boolean
  pid: number
}

export function parseServicesDump(text: string): IRunningService[] {
  const out: IRunningService[] = []
  const lines = text.split('\n')
  let cur: IRunningService | null = null
  let inBindings = false
  for (const raw of lines) {
    const line = raw.trim()
    // Allow optional " c:..." or other suffixes before the closing brace.
    const h = /ServiceRecord\{[\w]+\s+u\d+\s+([\w.]+\/[\w.$]+)(?:\s+[^}]*)?\}/.exec(
      line
    )
    if (h) {
      cur = { component: h[1], started: false, bound: false, pid: 0 }
      out.push(cur)
      inBindings = false
      continue
    }
    if (!cur) continue
    if (/^Bindings:$/.test(line)) {
      inBindings = true
      continue
    }
    if (inBindings && /^\*\s+IntentBindRecord\{/.test(line)) {
      cur.bound = true
    }
    // Legacy explicit started= still honoured if a future device emits it.
    const startedM = /\bstarted=(true|false)\b/.exec(line)
    if (startedM) cur.started = startedM[1] === 'true'
    const bindM = /\bnConnections=(\d+)\b|bindings=(\d+)/.exec(line)
    if (bindM) {
      const n = parseInt(bindM[1] || bindM[2] || '0', 10)
      cur.bound = n > 0
    }
    const procM = /^app=ProcessRecord\{[^ }]+\s+(\d+):/.exec(line)
    if (procM) {
      cur.pid = parseInt(procM[1], 10)
      // A live process backing the record means the service is running.
      // We treat that as "started" since either explicit startService()
      // calls or active bindings keep it alive.
      cur.started = true
    }
    const pidM = /\bpid=(\d+)\b/.exec(line)
    if (pidM && !cur.pid) cur.pid = parseInt(pidM[1], 10)
  }
  return out
}

// ---------------------------------------------------------------------------
// dumpsys activity broadcasts (history slice)
// ---------------------------------------------------------------------------
//
// Output is verbose; we extract the "Historical broadcasts" section per queue:
//
//   Historical broadcasts [foreground]:
//     Historical Broadcast foreground #0:
//       BroadcastRecord{... act=android.intent.action.BATTERY_CHANGED ...}
//           targetComp{com.example/.MyReceiver}
//
// We capture (action, component, ts) tuples; ts comes from a "ts=" field when
// present, otherwise we fall back to the snapshot moment supplied by caller.

export interface IRecentBroadcast {
  action: string
  component: string
  ts: number
}

export function parseBroadcastsDump(
  text: string,
  pkgFilter: string,
  fallbackTs: number
): IRecentBroadcast[] {
  const out: IRecentBroadcast[] = []
  const lines = text.split('\n')
  let curAction = ''
  let curTs = 0
  for (const raw of lines) {
    const line = raw.trim()
    const recM = /BroadcastRecord\{[^}]*\bact=([^ }]+)/.exec(line)
    if (recM) {
      curAction = recM[1]
      curTs = 0
      continue
    }
    const tsM = /\bts=(\d+)\b/.exec(line)
    if (tsM) curTs = parseInt(tsM[1], 10)
    const tgt = /targetComp\{([\w.]+\/[\w.$]+)\}/.exec(line)
    if (tgt) {
      const comp = tgt[1]
      if (!pkgFilter || comp.startsWith(pkgFilter + '/')) {
        out.push({ action: curAction, component: comp, ts: curTs || fallbackTs })
      }
    }
  }
  return out.slice(-50) // most-recent slice
}

// ---------------------------------------------------------------------------
// pm list packages -U  →  uid → pkg map
// ---------------------------------------------------------------------------
//
// "package:com.example uid:10123" — one per line. We need this to attribute
// /proc/net/* sockets to apps. Cached per device by the orchestrator.

export function parsePmListUid(text: string): Map<number, string> {
  const map = new Map<number, string>()
  for (const raw of text.split('\n')) {
    const m = /^package:([\w.]+)\s+uid:(\d+)/.exec(raw.trim())
    if (m) map.set(parseInt(m[2], 10), m[1])
  }
  return map
}
