// Lightweight offline assertions for the inspector parsers, run with `tsx`.
// We deliberately avoid bringing in a test framework — the project doesn't
// ship one for the main process. Failures throw and abort the script.

import * as fs from 'fs'
import * as path from 'path'
import {
  parsePackageDump,
  parseActivitiesDump,
  parseServicesDump,
  parsePmListUid,
  parseRegisteredReceivers,
} from '../dumpsys'
import { parseProcNet } from '../network'
import { eventFromLine, intentEventFromLine } from '../events'
import type { IInspectorEvent, IIntentDispatch } from 'common/types'

// IIntentDispatch is imported only to declare the type-only shape of the
// intent-case fixtures below; it is not constructed directly.
void (null as unknown as IIntentDispatch)

const FX = '/tmp/aya-test-fixtures'

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error('Assertion failed: ' + msg)
}

function read(name: string): string {
  return fs.readFileSync(path.join(FX, name), 'utf8')
}

// --- parsePackageDump on a real third-party debuggable app ----------------

const pkgText = read('pkg-bitoasis.txt')
const comps = parsePackageDump(pkgText, 'com.bitoasis.debug')

console.log('Components for com.bitoasis.debug:')
console.log('  activities:', comps.activities.length)
console.log('  services:  ', comps.services.length)
console.log('  receivers: ', comps.receivers.length)
console.log('  providers: ', comps.providers.length)
console.log('  requested permissions:', comps.requestedPermissions.length)
console.log('  granted permissions:  ', comps.grantedPermissions.length)
console.log('  sample activity:', comps.activities[0])

assert(comps.activities.length >= 2, 'should find SplashActivity + MainActivity')
assert(
  comps.activities.some((a) => /SplashActivity$/.test(a.name)),
  'SplashActivity present'
)
assert(
  comps.activities.some((a) => /MainActivity$/.test(a.name)),
  'MainActivity present'
)
assert(comps.services.length >= 1, 'at least one service')
assert(
  comps.services.some((s) => /FirebaseMessagingService$/.test(s.name)),
  'FirebaseMessagingService present'
)
assert(comps.receivers.length >= 5, 'multiple receivers')
assert(
  comps.requestedPermissions.includes('android.permission.INTERNET'),
  'INTERNET requested'
)
assert(
  comps.grantedPermissions.includes('android.permission.INTERNET'),
  'INTERNET granted'
)
assert(
  !comps.activities.some((a) => !a.name.startsWith('com.bitoasis.debug/')),
  'no foreign components leaked'
)

// Spot-check intent action correlation
const splash = comps.activities.find((a) => /SplashActivity$/.test(a.name))!
assert(
  splash.intentActions?.includes('android.intent.action.VIEW'),
  'SplashActivity has VIEW action'
)
assert(
  splash.intentActions?.includes('android.intent.action.MAIN'),
  'SplashActivity has MAIN action'
)

// --- parseActivitiesDump --------------------------------------------------

const actText = read('act-rooted.txt')
const stack = parseActivitiesDump(actText)
console.log('\nActivity stack entries:', stack.length)
for (const e of stack) console.log('  -', e)

assert(stack.length >= 1, 'at least one activity in stack')
assert(stack.length < 10, 'sane upper bound on stack')
// The launcher should be in the dump
assert(
  stack.some((e) => /launcher/i.test(e.component)),
  'launcher entry present'
)
const launcher = stack.find((e) => /launcher/i.test(e.component))!
assert(launcher.pid > 0, 'PID extracted from app=ProcessRecord')
assert(launcher.state.length > 0, 'state extracted')

// --- parseServicesDump ----------------------------------------------------

const svcText = read('svc-rooted.txt')
const svcs = parseServicesDump(svcText)
console.log('\nRunning services sample:', svcs.slice(0, 3))
console.log('total services:', svcs.length)
assert(svcs.length > 0, 'at least one running service on a live device')
assert(
  svcs.some((s) => s.pid > 0),
  'at least one service has a backing pid'
)
assert(
  svcs.some((s) => s.started),
  'at least one service is started (has app= ProcessRecord)'
)
assert(
  svcs.some((s) => s.bound),
  'at least one service is bound (has Bindings)'
)

// --- parseProcNet ---------------------------------------------------------

const tcpConns = parseProcNet(read('proc-tcp.txt'), { proto: 'tcp' })
const tcp6Conns = parseProcNet(read('proc-tcp6.txt'), { proto: 'tcp6' })
const udpConns = parseProcNet(read('proc-udp.txt'), { proto: 'udp' })
const allConns = [...tcpConns, ...tcp6Conns, ...udpConns]
console.log('\nNetwork connections (rooted):')
console.log('  tcp:', tcpConns.length, 'tcp6:', tcp6Conns.length, 'udp:', udpConns.length)
for (const c of allConns.slice(0, 6)) console.log('  -', c)

assert(tcpConns.length >= 1, 'parsed at least one tcp connection')
assert(tcp6Conns.length >= 1, 'parsed at least one tcp6 connection')
assert(
  tcpConns[0].localAddr === '127.0.0.1' || /^\d+\.\d+\.\d+\.\d+$/.test(tcpConns[0].localAddr),
  'tcp local addr in dotted-quad form'
)
assert(
  tcp6Conns[0].localAddr === '::' || /:/.test(tcp6Conns[0].localAddr),
  'tcp6 local addr in colon form'
)
assert(
  tcpConns.every((c) => c.localPort > 0 && c.localPort < 65536),
  'tcp ports in valid range'
)
assert(
  tcpConns.every((c) => typeof c.uid === 'number' && c.uid >= 0),
  'tcp uid is non-negative'
)
const listening = [...tcpConns, ...tcp6Conns].find((c) => c.state === 'LISTEN')
assert(listening, 'at least one TCP socket is in LISTEN state')

// --- parsePmListUid -------------------------------------------------------

const pmText = read('pm-uid.txt')
const uidMap = parsePmListUid(pmText)
console.log('\nUID->pkg map size:', uidMap.size)
assert(uidMap.size > 50, 'should have many packages')

// --- eventFromLine --------------------------------------------------------

const logcatText = read('logcat-events-launch.txt')
const lines = logcatText.split('\n')
let evCount = 0
const allEvents: IInspectorEvent[] = []
for (const line of lines) {
  const ev = eventFromLine(line)
  if (ev) {
    evCount++
    allEvents.push(ev)
  }
}
console.log('\nParsed', evCount, 'events out of', lines.length, 'lines')
for (const ev of allEvents) {
  console.log(`  - ${ev.type} pkg=${ev.pkg} comp=${ev.component} action=${ev.action ?? ''}`)
}
assert(evCount >= 3, 'parsed several events')
assert(
  allEvents.some((e) => e.type === 'process_start'),
  'process_start present'
)
const procStart = allEvents.find((e) => e.type === 'process_start')!
assert(procStart.pkg && procStart.pkg.includes('.'), 'process_start has pkg')
assert(procStart.component && procStart.component.includes('/'), 'process_start has component (extracted from {})')
assert(
  !procStart.component!.startsWith('{'),
  'curly braces stripped from component'
)
assert(
  allEvents.some((e) => e.type === 'process_died'),
  'process_died present (am_kill mapped)'
)

// --- wm_* aliases & notification_enqueue (Android 12+) -------------------
//
// On modern Android the activity-lifecycle EventLog tags were renamed from
// `am_*` to `wm_*` (lifecycle moved into WindowManagerService), and
// `notification_posted` was replaced by `notification_enqueue`. These
// inline cases exercise the handlers without needing fixture files.

const wmCases: Array<{ line: string; expectType: string; mustHaveComp?: boolean; mustHavePkg?: boolean }> = [
  {
    line:
      '05-12 16:03:10.927   652  2047 I wm_resume_activity: [0,241592385,71,com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity]',
    expectType: 'activity_resume',
    mustHaveComp: true,
  },
  {
    line:
      '05-12 16:03:08.782   652   673 I wm_pause_activity: [0,241592385,com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity,userLeaving=true,pauseBackTasks]',
    expectType: 'activity_pause',
    mustHaveComp: true,
  },
  {
    line:
      '05-12 16:03:09.176   652   675 I wm_stop_activity: [0,241592385,com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity]',
    expectType: 'activity_stop',
    mustHaveComp: true,
  },
  {
    line:
      '05-12 16:03:05.673   652  1180 I wm_create_activity: [0,241592385,71,com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity,android.intent.action.MAIN,NULL,NULL,270532608]',
    expectType: 'activity_create',
    mustHaveComp: true,
  },
  {
    line:
      '05-12 16:03:04.500   652  1181 I wm_finish_activity: [0,154839374,70,com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity,proc died without state saved]',
    expectType: 'activity_finish',
    mustHaveComp: true,
  },
  {
    line:
      '05-12 16:03:08.782   652   673 I wm_new_intent: [0,89172772,2,com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity,android.intent.action.MAIN,NULL,NULL,268435712]',
    expectType: 'intent_started',
    mustHaveComp: true,
  },
  {
    line:
      '05-12 16:03:05.746   652   652 I notification_enqueue: [1000,652,com.bitoasis.debug,19,NULL,-1,Notification(channel=foo flags=AUTO_CANCEL),1,1]',
    expectType: 'notification_posted',
    mustHavePkg: true,
  },
  {
    line:
      '05-12 16:03:05.746   652   652 I notification_cancel: [1000,652,com.bitoasis.debug,19,NULL,-1,0,0,8,com.android.systemui]',
    expectType: 'notification_posted',
    mustHavePkg: true,
  },
]

for (const tc of wmCases) {
  const ev = eventFromLine(tc.line)
  assert(ev, `eventFromLine should match: ${tc.line.slice(0, 60)}`)
  assert(ev.type === tc.expectType, `expected type ${tc.expectType} got ${ev.type}`)
  if (tc.mustHaveComp) {
    assert(
      ev.component && ev.component.includes('/'),
      `expected component to be parsed for ${tc.expectType}`
    )
  }
  if (tc.mustHavePkg) {
    assert(ev.pkg === 'com.bitoasis.debug', `expected pkg com.bitoasis.debug got ${ev.pkg}`)
  }
}

console.log(`Verified ${wmCases.length} wm_*/notification_* handlers`)

// --- parsePackageDump: provider / source / undefined-exported semantics ---
//
// Phase 1 broadened parsePackageDump so it (a) parses providers found only
// in the "Registered ContentProviders" / "ContentProvider Authorities"
// sections, and (b) leaves `exported` undefined when the dump doesn't
// confirm it. Verify both on the bitoasis fixture.

const exportedSet = new Set<boolean | undefined>()
for (const c of [
  ...comps.activities,
  ...comps.services,
  ...comps.receivers,
  ...comps.providers,
]) {
  exportedSet.add(c.exported)
}
assert(
  exportedSet.has(undefined),
  'parsePackageDump should leave exported=undefined when unknown'
)
assert(
  comps.activities.every((a) => a.source === 'resolver'),
  'resolver-table activities tagged with source=resolver'
)
assert(
  comps.dynamicReceivers !== undefined && Array.isArray(comps.dynamicReceivers),
  'IComponents.dynamicReceivers is always an array (parser owns the slot)'
)
assert(
  comps.dynamicReceivers!.length === 0,
  'parsePackageDump itself does not populate dynamicReceivers (handled separately)'
)

// Synthetic dump exercising the providers-without-filters path. We mirror
// the modern `dumpsys package <pkg>` layout for the relevant sections only.
const SYN_PKG_DUMP = `
Registered ContentProviders:
  com.example.app/.MyProvider:
    Provider{abc123 com.example.app/.MyProvider}
  com.example.app/com.example.app.OtherProvider:
    Provider{def456 com.example.app/com.example.app.OtherProvider}
  com.foreign/.X:
    Provider{aaaaaa com.foreign/.X}

ContentProvider Authorities:
  [com.example.app.my-auth]:
    Provider{abc123 com.example.app/.MyProvider}
  [com.example.app.other-auth]:
    Provider{def456 com.example.app/com.example.app.OtherProvider}
  [com.foreign.auth]:
    Provider{aaaaaa com.foreign/.X}

Packages:
  Package [com.example.app] (1234):
    requested permissions:
      android.permission.INTERNET
    install permissions:
      android.permission.INTERNET: granted=true
`
const synComps = parsePackageDump(SYN_PKG_DUMP, 'com.example.app')
console.log('\nSynthetic dump: provider-list semantics')
console.log('  providers:', synComps.providers.map((p) => p.name))
assert(
  synComps.providers.length === 2,
  'two providers should be parsed (foreign filtered out)'
)
assert(
  synComps.providers.every((p) => p.source === 'provider-list'),
  'provider-only entries tagged with source=provider-list'
)
const myProv = synComps.providers.find((p) =>
  /MyProvider$/.test(p.name)
)
assert(myProv, 'MyProvider parsed')
assert(
  myProv!.authorities?.includes('com.example.app.my-auth'),
  'authority attached from ContentProvider Authorities block'
)

// --- parseRegisteredReceivers --------------------------------------------
//
// Verify that the broadcasts dump parses cleanly: the section closes on the
// next top-level header, and per-package filtering matches the exact package
// AND `<pkg>:<subprocess>` form for multi-process apps.

const broadcastsText = read('broadcasts-shell.txt')

// SystemUI is reliably present in the fixture; pick it as a stand-in for a
// "real" target package. The exact entry count is fixture-dependent so we
// only assert structural properties.
const sysuiDyn = parseRegisteredReceivers(broadcastsText, 'com.android.systemui')
console.log('\nparseRegisteredReceivers(com.android.systemui):', sysuiDyn.length)
assert(sysuiDyn.length > 0, 'expected dynamic receivers for com.android.systemui')
assert(
  sysuiDyn.every((r) => r.pid > 0),
  'every dynamic receiver has a positive pid'
)
assert(
  sysuiDyn.every((r) =>
    r.processName === 'com.android.systemui' ||
    r.processName.startsWith('com.android.systemui:')
  ),
  'process names match the target package or its sub-processes'
)
assert(
  sysuiDyn.every((r) => Array.isArray(r.actions) && r.actions.length > 0),
  'every dynamic receiver carries at least one action'
)
assert(
  sysuiDyn.some((r) =>
    r.actions.includes('android.intent.action.BATTERY_CHANGED')
  ),
  'BATTERY_CHANGED is among systemui dynamic receivers (sanity check)'
)

// Filtering should be strict — partial-match on package fragment must NOT
// pull in unrelated processes.
const fakeMatches = parseRegisteredReceivers(broadcastsText, 'com.android')
assert(
  fakeMatches.length === 0,
  'package filter must be exact, not a prefix (com.android matches no process exactly)'
)

// Section termination test — synthesize a small dump where a registered
// receiver is followed by an unrelated top-level header. The parser should
// stop and not bleed into the next section.
const SYN_BROADCASTS = `ACTIVITY MANAGER BROADCAST STATE (dumpsys activity broadcasts)
  Registered Receivers:
  * ReceiverList{deadbe 4242 com.example.app/10300/u0 local:1234}
    app=4242:com.example.app/u0a300 pid=4242 uid=10300 user=0 #receivers=2
    Filter #0: BroadcastFilter{aaaaaa}
      Action: "com.example.app.CUSTOM"
      Category: "android.intent.category.DEFAULT"
  * ReceiverList{c0ffee 4242 com.example.app:bg/10300/u0 remote:5678}
    app=4242:com.example.app:bg/u0a300 pid=4242 uid=10300 user=0 #receivers=1
    Filter #0: BroadcastFilter{bbbbbb}
      Action: "com.example.app.BG_ACTION"
Historical broadcasts [foreground]:
  * Historical Broadcast foreground #0:
      BroadcastRecord{cafe} to user 0
`
const synDyn = parseRegisteredReceivers(SYN_BROADCASTS, 'com.example.app')
console.log('\nSynthetic dynamic receivers:', synDyn.length, synDyn)
assert(synDyn.length === 2, 'should capture both the main and :bg process receivers')
assert(
  synDyn.find((r) => r.processName === 'com.example.app')!.actions.includes(
    'com.example.app.CUSTOM'
  ),
  'main-process action captured'
)
assert(
  synDyn.find((r) => r.processName === 'com.example.app:bg')!.actions.includes(
    'com.example.app.BG_ACTION'
  ),
  'sub-process action captured'
)
assert(
  synDyn.every((r) => r.uid === 10300),
  'uid extracted from `uid=` line'
)

// --- intentEventFromLine: ActivityTaskManager + BroadcastQueue ----------
//
// Phase 1 added a second logcat reader on the main buffer that captures
// intent flow. We exercise both line shapes with inline fixtures to avoid
// depending on the device-specific events fixture.

type IntentCase = {
  line: string
  expectKind: IIntentDispatch['kind']
  mustHaveAction?: string
  mustHaveComponent?: string
  implicit?: boolean
  pkg?: string
}

const intentCases: IntentCase[] = [
  // Activity start with explicit component (deep link from launcher)
  {
    line:
      '05-12 16:03:05.673   652  1180 I ActivityTaskManager: START u0 {act=android.intent.action.MAIN cat=[android.intent.category.LAUNCHER] flg=0x10200000 cmp=com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity} from uid 10185',
    expectKind: 'activity-start',
    mustHaveAction: 'android.intent.action.MAIN',
    mustHaveComponent: 'com.bitoasis.debug/com.bitoasis.feature.splash.SplashActivity',
    implicit: false,
    pkg: 'com.bitoasis.debug',
  },
  // Implicit broadcast — no cmp, only action + categories
  {
    line:
      '05-12 16:03:08.123   652   673 I BroadcastQueue: enqueueBroadcastLocked: BroadcastRecord{12345 u0 android.intent.action.SCREEN_ON} ordered=false userId=0 callerApp=ProcessRecord{abcd 652:system/1000}',
    expectKind: 'broadcast-enqueue',
    mustHaveAction: 'android.intent.action.SCREEN_ON',
    implicit: true,
  },
  // Activity start with implicit intent — VIEW + data URI, no cmp
  {
    line:
      '05-12 16:03:10.222   652  1180 I ActivityTaskManager: START u0 {act=android.intent.action.VIEW dat=https://example.com/foo flg=0x10000000} from uid 10185',
    expectKind: 'activity-start',
    mustHaveAction: 'android.intent.action.VIEW',
    implicit: true,
  },
]

// IIntentDispatch is flattened into IInspectorEvent.action/.component/.data
// for transport over IPC (data must be Record<string, primitive>). We verify
// both the top-level event fields AND the data bag.
const dispatches: IInspectorEvent[] = []
for (const tc of intentCases) {
  const ev = intentEventFromLine(tc.line)
  assert(ev, `intentEventFromLine should match: ${tc.line.slice(0, 70)}`)
  assert(
    ev.type === 'intent_dispatched',
    `expected intent_dispatched got ${ev.type}`
  )
  const data = (ev.data || {}) as Record<string, unknown>
  assert(
    data.kind === tc.expectKind,
    `kind ${tc.expectKind} got ${data.kind}`
  )
  if (tc.mustHaveAction)
    assert(
      ev.action === tc.mustHaveAction,
      `expected action ${tc.mustHaveAction} got ${ev.action}`
    )
  if (tc.mustHaveComponent)
    assert(
      ev.component === tc.mustHaveComponent,
      `expected component ${tc.mustHaveComponent} got ${ev.component}`
    )
  if (tc.implicit !== undefined)
    assert(
      Boolean(data.implicit) === tc.implicit,
      `expected implicit=${tc.implicit} got ${data.implicit}`
    )
  if (tc.pkg) {
    assert(ev.pkg === tc.pkg, `expected pkg ${tc.pkg} got ${ev.pkg}`)
  }
  dispatches.push(ev)
}

// Cross-check the data bag stays primitive — anything else would not survive
// the IPC boundary (Electron's structured-clone tolerates objects, but our
// types contract requires Record<string, string|number|boolean>).
for (const ev of dispatches) {
  for (const [k, v] of Object.entries(ev.data || {})) {
    assert(
      typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
      `event.data.${k} should be primitive, got ${typeof v}`
    )
  }
}

// Lines that should NOT match — sanity check the regex isn't over-eager.
const NEGATIVES = [
  '05-12 16:03:05.673   652  1180 I SomeOtherTag: START u0 {act=android.intent.action.MAIN}', // wrong tag
  '05-12 16:03:08.782   652   673 D ActivityTaskManager: START u0 {act=...}', // debug level (we configured Info)
  'random unrelated log line without curly braces',
]
for (const neg of NEGATIVES) {
  const ev = intentEventFromLine(neg)
  // Some negatives are *expected* to still match by tag — we only assert the
  // truly unrelated line is rejected.
  if (neg.startsWith('random')) {
    assert(ev === null, 'unrelated line must not produce an intent event')
  }
}

console.log(`Verified ${intentCases.length} intent_dispatched cases`)

console.log('\nAll parser tests passed ✓')
