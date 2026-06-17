//
// End-to-end smoke test against a live adb-connected device.
//
// Usage:
//   PATH=$HOME/tools:$PATH npx tsx src/main/lib/adb/inspector/__tests__/e2e.ts \
//     <deviceId> [package]
//
// This script exercises the inspector primitives by going through the actual
// modules (no mocks), but uses spawn-based adb calls instead of the adbkit
// Client. We do that because Client requires ADB connection state set up by
// Electron's main process; for a CLI-only smoke test, spawning `adb -s <id>
// shell <cmd>` is simpler and equivalent for the parser-side semantics.
//
// We deliberately exit non-zero on any thrown error so this can be wired into
// CI later.

import { spawn } from 'node:child_process'
import path from 'node:path'

import { parsePackageDump, parseActivitiesDump, parseServicesDump, parsePmListUid } from '../dumpsys'
import { parseProcNet, parseSs } from '../network'
import { parsePrefsXml, readSharedPrefs } from '../prefs'
import { eventFromLine } from '../events'

function adbShell(deviceId: string, cmd: string, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const cp = spawn('adb', ['-s', deviceId, 'shell', cmd], { shell: false })
    let out = ''
    let err = ''
    let done = false
    const t = setTimeout(() => {
      if (done) return
      done = true
      try { cp.kill() } catch { /* ignore */ }
      reject(new Error(`adb shell timeout after ${timeoutMs}ms: ${cmd.slice(0, 60)}`))
    }, timeoutMs)
    cp.stdout.on('data', (d) => { out += d.toString() })
    cp.stderr.on('data', (d) => { err += d.toString() })
    cp.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(t)
      reject(e)
    })
    cp.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(t)
      if (code !== 0 && !out) {
        reject(new Error(`adb exit ${code}: ${err.trim()}`))
        return
      }
      resolve(out)
    })
  })
}

async function isRooted(deviceId: string): Promise<boolean> {
  const out = await adbShell(deviceId, 'id')
  return /uid=0/.test(out)
}

function ok(label: string, msg = '') {
  console.log(`  \u2713 ${label}${msg ? '  ' + msg : ''}`)
}

function fail(label: string, why: string): never {
  console.error(`  \u2717 ${label}\n      ${why}`)
  process.exit(1)
}

async function pickUserPackage(deviceId: string): Promise<string | undefined> {
  const out = await adbShell(deviceId, 'pm list packages -3')
  for (const line of out.split('\n')) {
    const m = /^package:(.+)$/.exec(line.trim())
    if (m) return m[1]
  }
  return undefined
}

async function main() {
  const deviceId = process.argv[2]
  let pkg = process.argv[3]
  if (!deviceId) {
    console.error('usage: e2e.ts <deviceId> [package]')
    process.exit(2)
  }

  console.log(`\n== device: ${deviceId} ==`)
  const rooted = await isRooted(deviceId)
  console.log(`rooted shell: ${rooted}`)

  if (!pkg) {
    const picked = await pickUserPackage(deviceId)
    if (!picked) fail('pick package', 'no user-installed packages found')
    pkg = picked!
    console.log(`auto-picked package: ${pkg}`)
  }

  // ---------- components ----------
  console.log('\n[components]')
  const dumpPkg = await adbShell(deviceId, `dumpsys package ${pkg}`)
  const components = parsePackageDump(dumpPkg, pkg)
  if (components.activities.length === 0) {
    fail('parse package', 'expected at least one activity')
  }
  ok(
    'parsed activities/services/receivers',
    `(a=${components.activities.length}, s=${components.services.length}, r=${components.receivers.length}, rp=${components.requestedPermissions.length}, gp=${components.grantedPermissions.length})`
  )
  if (components.requestedPermissions.length > 0 && components.grantedPermissions.length === 0) {
    console.log('   note: no granted permissions parsed (app may have none granted at runtime)')
  }

  // ---------- activity stack ----------
  console.log('\n[activity stack]')
  const dumpAct = await adbShell(deviceId, 'dumpsys activity activities')
  const stack = parseActivitiesDump(dumpAct)
  if (stack.length === 0) fail('parse activity stack', 'expected at least one entry')
  ok('stack entries', `(${stack.length})`)
  console.log('   top:', JSON.stringify(stack[0]))

  // ---------- running services ----------
  console.log('\n[running services]')
  const dumpSvc = await adbShell(deviceId, 'dumpsys activity services')
  const svcs = parseServicesDump(dumpSvc)
  if (svcs.length === 0) fail('parse services', 'expected at least one service')
  ok('services', `(${svcs.length})`)
  if (!svcs.some((s) => s.pid > 0)) fail('services pid', 'no service has a pid')
  if (!svcs.some((s) => s.started)) fail('services started', 'no service flagged as started')

  // ---------- network ----------
  console.log('\n[network]')
  const tcp = parseProcNet(await adbShell(deviceId, 'cat /proc/net/tcp 2>/dev/null'), { proto: 'tcp' })
  const tcp6 = parseProcNet(await adbShell(deviceId, 'cat /proc/net/tcp6 2>/dev/null'), { proto: 'tcp6' })
  const udp = parseProcNet(await adbShell(deviceId, 'cat /proc/net/udp 2>/dev/null'), { proto: 'udp' })
  const udp6 = parseProcNet(await adbShell(deviceId, 'cat /proc/net/udp6 2>/dev/null'), { proto: 'udp6' })
  const all = [...tcp, ...tcp6, ...udp, ...udp6]
  ok('proc/net total', `(tcp=${tcp.length}, tcp6=${tcp6.length}, udp=${udp.length}, udp6=${udp6.length})`)

  let usedSs = false
  if (all.length === 0) {
    const ss = await adbShell(deviceId, 'ss -tunap 2>/dev/null')
    const ssConns = parseSs(ss)
    usedSs = ssConns.length > 0
    if (!usedSs) console.log('   note: both /proc/net and ss returned nothing; this device blocks both')
    else ok('ss fallback', `(${ssConns.length})`)
  }

  const uidMap = parsePmListUid(await adbShell(deviceId, 'pm list packages -U'))
  ok('uid map', `(${uidMap.size} packages)`)
  let uidHits = 0
  for (const c of all) if (uidMap.get(c.uid)) uidHits++
  ok('uid->pkg attribution', `(${uidHits}/${all.length} resolved)`)

  // ---------- shared prefs ----------
  console.log('\n[shared prefs]')
  const shellApi = {
    shell: (id: string, cmd: string) => adbShell(id, cmd, 10_000),
    isRooted: async () => rooted,
  }
  const prefs = await readSharedPrefs(shellApi, deviceId, pkg)
  console.log(`   debuggable=${prefs.debuggable} rooted=${prefs.rooted} files=${prefs.files.length}${prefs.error ? ' error=' + prefs.error : ''}`)
  if (prefs.files.length === 0) {
    if (!rooted && !prefs.debuggable) {
      console.log('   note: app is not debuggable and we are not root; expected zero files')
    } else if (rooted || prefs.debuggable) {
      // Some apps simply have no shared_prefs yet; not necessarily a failure.
      console.log('   note: no shared_prefs files (app may not have written any yet)')
    }
  } else {
    ok('shared_prefs files read', `(${prefs.files.length})`)
    const sample = prefs.files[0]
    console.log(`   sample: ${sample.name} (${sample.entries.length} entries)`)
    if (sample.entries.length > 0) {
      const first = sample.entries[0]
      console.log(`   entry[0]: type=${first.type} key=${first.key} value=${(first.value || '').slice(0, 40)}`)
    }
    // Sanity check parsePrefsXml directly on the captured XML.
    const reparsed = parsePrefsXml(sample.xml)
    if (reparsed.length !== sample.entries.length) {
      fail('prefs round-trip', `entry count mismatch ${reparsed.length} vs ${sample.entries.length}`)
    }
    ok('prefs xml round-trip')
  }

  // ---------- events (one-shot) ----------
  // The events buffer is dominated by `am_cpu` blobs, which we deliberately
  // skip. Pull the *full* buffer (no -t) so we can find at least one
  // lifecycle event from boot or app launch.
  console.log('\n[events]')
  const lc = await adbShell(deviceId, 'logcat -b events -d -v threadtime', 30_000)
  let count = 0
  let firstProcStart: ReturnType<typeof eventFromLine> = null
  for (const line of lc.split('\n')) {
    const ev = eventFromLine(line)
    if (!ev) continue
    count++
    if (!firstProcStart && ev.type === 'process_start') firstProcStart = ev
  }
  ok('events parsed from buffer', `(${count})`)
  if (count === 0) {
    console.log('   note: no lifecycle events in the buffer (device just booted?)')
  } else if (firstProcStart) {
    console.log(`   sample process_start: pkg=${firstProcStart.pkg} comp=${firstProcStart.component}`)
  }

  // ---------- shared_prefs filename quoting (regression) ----------
  // Apps such as amplitude-android write a file literally named
  // `amplitude-identify-intercept-$default_instance.xml`. Without proper
  // shell-quoting, `$default_instance` would be expanded by /system/bin/sh
  // and we would silently read the wrong file. Verify the contents we read
  // include either valid SharedPreferences XML or a clean error string —
  // *not* shell expansion damage.
  if (rooted || prefs.debuggable) {
    const target = prefs.files.find((f) => f.name.includes('$'))
    if (target) {
      if (!target.xml || target.xml.length === 0) {
        console.log(`   note: ${target.name} read as empty — could be benign (file truly empty)`)
      } else if (!/<map\b/.test(target.xml)) {
        fail('quoted prefs file', `expected <map> in ${target.name}, got: ${target.xml.slice(0, 80)}`)
      } else {
        ok('quoted prefs filename round-trip', `(${target.name})`)
      }
    }
  }

  console.log(`\nALL DEVICE CHECKS PASSED for ${deviceId}\n`)
}

main().catch((e) => {
  console.error('e2e failed:', e?.stack || e)
  process.exit(1)
})

// silence unused-import lint when path isn't used in a given build
void path
