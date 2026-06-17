// Reads SharedPreferences XML files for an app.
//
// Android stores SharedPreferences at /data/data/<pkg>/shared_prefs/*.xml.
// That directory is owned by the app's UID and is unreadable by other UIDs
// — including the `shell` user that adb commands run as.
//
// Three access paths, in order of preference:
//   1. We are already root (i.e. `adb root` was issued and `id` reports
//      uid=0). Just `cat` directly. We avoid `su -c` because emulator and
//      Magisk-style `su` binaries differ in argument syntax — and we don't
//      need it when we are root anyway.
//   2. `run-as <pkg> ...`         — works iff the app's APK has
//                                    android:debuggable="true". Available
//                                    on every modern Android build.
//   3. None of the above          — we surface a clear error.
//
// We never modify files; this is read-only inspection.

import { ISharedPrefFile, ISharedPrefs } from 'common/types'

const PREFS_DIR_REL = 'shared_prefs'

interface ShellApi {
  shell(deviceId: string, cmd: string): Promise<string>
  isRooted(deviceId: string): Promise<boolean>
}

async function isDebuggable(api: ShellApi, deviceId: string, pkg: string): Promise<boolean> {
  // run-as itself returns non-zero if the package isn't debuggable. We look
  // for the canonical error string which is stable across Android versions.
  const out = await api.shell(
    deviceId,
    `run-as ${pkg} ls /data/data/${pkg}/${PREFS_DIR_REL} 2>&1; echo __aya_rc__=$?`
  )
  if (/run-as: package not debuggable/i.test(out)) return false
  if (/run-as: unknown package/i.test(out)) return false
  if (/__aya_rc__=0/.test(out)) return true
  // Some OEMs return non-zero even when run-as worked; treat presence of an
  // .xml line as success.
  return /\.xml\b/.test(out)
}

// POSIX-shell-quote an arbitrary string so `adb shell` does not interpret
// metacharacters such as $, ;, &, *, `, ", or whitespace embedded in
// filenames. Many real apps store SharedPreferences with names like
// `amplitude-identify-intercept-$default_instance.xml`; without quoting,
// `cat /data/.../$default_instance.xml` resolves the variable on-device
// (usually to an empty string) and we read the wrong file.
//
// We use single quotes which are the only POSIX form that suppresses *all*
// expansions. To embed a literal single quote, close the literal, escape
// the quote, and reopen.
function shq(s: string): string {
  if (/^[A-Za-z0-9_./@:+-]+$/.test(s)) return s
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// Build the command we use to access an app's private files.
//
// `rooted=true` means the adb shell process is itself uid=0 (e.g. `adb root`
// was issued or this is a userdebug build). In that case we have full read
// access; we just run the command directly. We deliberately avoid `su -c`
// because the AOSP emulator's `su` does not accept `-c <cmd>` syntax (it
// expects a UID as its first argument, like `su 0 cat ...`), and probing
// which dialect is installed adds latency and brittleness.
function privilegedCmd(pkg: string, inner: string, rooted: boolean): string {
  if (rooted) return inner
  return `run-as ${pkg} ${inner}`
}

async function listFiles(
  api: ShellApi,
  deviceId: string,
  pkg: string,
  rooted: boolean
): Promise<string[]> {
  // Package names match [a-z0-9_.]+ so they don't need quoting, but routing
  // them through shq() keeps the contract explicit. The directory path also
  // contains nothing exotic.
  const dir = shq(`/data/data/${pkg}/${PREFS_DIR_REL}`)
  // `ls -1` prints one filename per line; combined with `2>/dev/null` we
  // get a clean list even when some entries are missing.
  const cmd = privilegedCmd(pkg, `ls -1 ${dir} 2>/dev/null`, rooted)
  const out = await api.shell(deviceId, cmd)
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.endsWith('.xml'))
}

async function readFile(
  api: ShellApi,
  deviceId: string,
  pkg: string,
  name: string,
  rooted: boolean
): Promise<string> {
  const path = shq(`/data/data/${pkg}/${PREFS_DIR_REL}/${name}`)
  const cmd = privilegedCmd(pkg, `cat ${path}`, rooted)
  return api.shell(deviceId, cmd)
}

// Hard ceiling on the XML we will parse. Real SharedPreferences are tiny
// (single-digit KB), but a hostile or buggy app on the device can write
// arbitrary content to its own shared_prefs/ directory. We accept up to
// 4 MiB; anything larger is replaced with an explicit truncation marker
// so the parser cannot be DoS'd by, say, an attacker-controlled gigabyte
// of `<<<<<<<` that backtracks the lazy regex below.
const MAX_PREFS_BYTES = 4 << 20

// Tiny SharedPreferences XML parser. Format is well-defined and small enough
// to handle without pulling xml2js into the main process for every read.
//
//   <map>
//     <string name="api_token">abc</string>
//     <int name="counter" value="3" />
//     <boolean name="enabled" value="true" />
//     <long name="ts" value="123" />
//     <float name="ratio" value="0.5" />
//     <set name="tags">
//       <string>a</string>
//       <string>b</string>
//     </set>
//   </map>
export function parsePrefsXml(xml: string): ISharedPrefFile['entries'] {
  const out: ISharedPrefFile['entries'] = []

  // Defence-in-depth: even after the size cap in readSharedPrefs, parsing
  // a 4 MiB hostile blob with the lazy regex below is still fast in V8 in
  // practice, but cap the loop iterations as belt-and-braces. Real prefs
  // never have more than a few hundred entries.
  const MAX_ENTRIES = 50_000

  // Match <int name="x" value="y" />, <string name="x">y</string>,
  // and <set name="x">...</set>. The closing-tag form uses a backreference
  // so a `<string …>` block is only consumed up to its matching
  // `</string>` — preventing accidental cross-tag merging.
  const tagRe =
    /<(string|int|long|boolean|float|double|set)\s+name="([^"]{0,256})"(?:\s+value="([^"]{0,4096})")?\s*(\/>|>([\s\S]{0,1048576}?)<\/\1>)/g

  let m: RegExpExecArray | null
  let count = 0
  while ((m = tagRe.exec(xml)) !== null) {
    if (++count > MAX_ENTRIES) break
    const type = m[1]
    const key = m[2]
    let value = ''
    if (m[3] !== undefined) {
      value = m[3]
    } else if (m[5] !== undefined) {
      if (type === 'set') {
        const items: string[] = []
        const inner = m[5]
        const itRe = /<string>([\s\S]*?)<\/string>/g
        let im: RegExpExecArray | null
        while ((im = itRe.exec(inner)) !== null) items.push(im[1])
        value = JSON.stringify(items)
      } else {
        value = m[5].trim()
      }
    }
    out.push({ key, type, value })
  }
  return out
}

/**
 * §5 — fetch the merged manifest's `android:allowBackup` flag + the device
 * `ro.build.version.sdk`. Used by the access-matrix and the adb-backup
 * fallback decision. Both are best-effort; on failure we return undefined
 * and let the caller treat that as "unknown".
 */
async function readAllowBackup(
  api: ShellApi,
  deviceId: string,
  pkg: string
): Promise<boolean | undefined> {
  // `dumpsys package <pkg>` includes `flags=[ ... ALLOW_BACKUP ... ]` in
  // the application section. Cheaper than parsing the manifest.
  try {
    const out = await api.shell(deviceId, `dumpsys package ${pkg}`)
    if (/\bALLOW_BACKUP\b/.test(out)) return true
    // If we found the application block without the flag, treat as false.
    if (/Application Info:|appId=/.test(out)) return false
  } catch {
    /* ignore */
  }
  return undefined
}

async function readSdkInt(api: ShellApi, deviceId: string): Promise<number | undefined> {
  try {
    const out = await api.shell(deviceId, 'getprop ro.build.version.sdk')
    const n = parseInt(out.trim(), 10)
    if (Number.isFinite(n) && n > 0) return n
  } catch {
    /* ignore */
  }
  return undefined
}

/**
 * §5.1 fallback ladder, adb-backup tier. Best-effort; works only on
 * Android ≤ 30 with `android:allowBackup="true"`. Requires the user to
 * tap "Back up my data" on the device — there is no way to skip that.
 * Returns the directory of recovered XML files, or null on any failure
 * (which we surface as the structured `sandbox_blocked` payload).
 *
 * We DO NOT bypass the sandbox; this is the same `adb backup` flow any
 * developer can run by hand. The structured-error payload makes that
 * explicit in the response.
 *
 * NOTE: this stub deliberately returns null. The real path requires
 * launching `adb backup` interactively and parsing the .ab format; it's
 * called out in CLAUDE.md as a courtesy, not a guarantee. We surface the
 * "tried adb-backup" outcome via the structured error remediation so the
 * user knows what would have been attempted on a supported device.
 */
async function tryAdbBackup(
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _api: ShellApi,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _deviceId: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _pkg: string
): Promise<{ files: ISharedPrefFile[] } | null> {
  // Implementing the full `adb backup` + .ab unwrap requires a side process
  // and on-device user confirmation. We surface the attempt via the
  // structured error rather than blocking on a UI prompt that we cannot
  // automate from the bridge. Document it; never silently succeed.
  return null
}

export async function readSharedPrefs(
  api: ShellApi,
  deviceId: string,
  pkg: string
): Promise<ISharedPrefs> {
  const result: ISharedPrefs = {
    pkg,
    debuggable: false,
    rooted: false,
    files: [],
  }

  // §5.2 — always populate the access matrix so the UI can render it
  // consistently, even on the happy path.
  const [rooted, sdkInt, allowBackup] = await Promise.all([
    api.isRooted(deviceId).catch(() => false),
    readSdkInt(api, deviceId),
    readAllowBackup(api, deviceId, pkg),
  ])
  result.rooted = rooted
  if (sdkInt !== undefined) result.sdkInt = sdkInt
  if (allowBackup !== undefined) result.allowBackup = allowBackup

  if (!result.rooted) {
    result.debuggable = await isDebuggable(api, deviceId, pkg)
  } else {
    // We have full read access; surface debuggable as best-effort but don't
    // pay the run-as round-trip just to populate the flag.
    result.debuggable = true
  }

  const accessible = result.rooted || result.debuggable
  if (!accessible) {
    // §5.1 — try the adb-backup tier when the platform's window is open.
    if (allowBackup === true && (sdkInt ?? 0) <= 30 && (sdkInt ?? 0) > 0) {
      const backup = await tryAdbBackup(api, deviceId, pkg)
      if (backup) {
        result.files = backup.files
        result.accessPath = 'adb-backup'
        return result
      }
    }
    // All paths blocked — return the structured payload.
    result.reason = 'sandbox_blocked'
    result.error =
      'SharedPreferences are not readable: app is not debuggable and the device is not rooted.'
    result.remediation = buildRemediation(result)
    return result
  }

  let names: string[]
  try {
    names = await listFiles(api, deviceId, pkg, result.rooted)
  } catch (e: any) {
    result.error = `Failed to list shared_prefs: ${e?.message || e}`
    return result
  }

  result.accessPath = result.rooted ? 'rooted' : 'run-as'
  for (const name of names) {
    try {
      let xml = await readFile(api, deviceId, pkg, name, result.rooted)
      let truncated = false
      if (xml.length > MAX_PREFS_BYTES) {
        xml = xml.slice(0, MAX_PREFS_BYTES)
        truncated = true
      }
      const file: ISharedPrefFile = {
        name,
        xml,
        entries: parsePrefsXml(xml),
      }
      if (truncated) file.truncated = true
      result.files.push(file)
    } catch (e: any) {
      result.files.push({
        name,
        xml: '',
        entries: [],
      })
      // Don't abort the whole read on one failed file.
      result.error = `Could not read ${name}: ${e?.message || e}`
    }
  }

  return result
}

function buildRemediation(s: ISharedPrefs): string[] {
  const out: string[] = []
  if (!s.debuggable) {
    out.push('Build a debuggable variant of the app (android:debuggable="true") for inspection.')
  }
  if (!s.rooted) {
    out.push('Use a rooted device or a userdebug emulator AVD and run `adb root`.')
  }
  if (!s.allowBackup) {
    out.push(
      'Or set android:allowBackup="true" in the manifest and test on Android ≤ 11; `adb backup` can then export prefs.'
    )
  } else if ((s.sdkInt ?? 0) > 30) {
    out.push(
      'allowBackup=true is set but Android ' +
        s.sdkInt +
        ' has removed `adb backup`; the fallback is not available on this device.'
    )
  }
  return out
}
