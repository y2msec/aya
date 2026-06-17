// SharedPreferences live diff stream.
//
// Polls the existing `readSharedPrefs(pkg)` every 2s and diffs against
// the previous snapshot, keyed by `<file>:<key>`. Each delta emits one
// `shared_pref_changed` event with `op` = `add` | `change` | `remove`.
//
// We deliberately reuse the existing reader (which already handles
// debuggable vs root, OEM run-as quirks, and the 4 MiB cap) instead of
// re-implementing reads here. The cost is one shell roundtrip per poll
// interval, which is the right tradeoff for a feature that is opt-in
// and stops as soon as the user toggles it off.

import { readSharedPrefs } from '../prefs'
import type { ISharedPrefs } from 'common/types'
import type { StreamStart } from './index'

const POLL_MS = 2000

function flatten(prefs: ISharedPrefs): Map<string, string> {
  const out = new Map<string, string>()
  for (const f of prefs.files) {
    for (const e of f.entries) {
      out.set(`${f.name}:${e.key}`, e.value)
    }
  }
  return out
}

export const start: StreamStart = (ctx) => {
  const pkg = ctx.pkg
  if (!pkg) {
    ctx.emit({
      type: 'shared_pref_changed',
      pkg: '',
      data: { error: 'prefs_stream_requires_package' },
    })
    return () => {
      /* nothing to tear down */
    }
  }

  let previous: Map<string, string> | null = null
  let stopped = false
  // Track in-flight reads so we don't pile up if a poll takes longer
  // than POLL_MS. A skipped tick is fine; we'll diff against the next
  // successful snapshot.
  let inFlight = false

  const shellApi = {
    shell: (deviceId: string, cmd: string) => ctx.shell(cmd),
    isRooted: () => ctx.isRooted(),
  }

  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const snap = await readSharedPrefs(shellApi, ctx.deviceId, pkg)
      const flat = flatten(snap)
      if (previous !== null) {
        // Adds + changes.
        for (const [k, v] of flat) {
          const old = previous.get(k)
          if (old === undefined) {
            const [file, ...keyParts] = k.split(':')
            ctx.emit({
              type: 'shared_pref_changed',
              pkg,
              data: {
                file,
                key: keyParts.join(':'),
                op: 'add',
                newValue: v,
              },
            })
          } else if (old !== v) {
            const [file, ...keyParts] = k.split(':')
            ctx.emit({
              type: 'shared_pref_changed',
              pkg,
              data: {
                file,
                key: keyParts.join(':'),
                op: 'change',
                oldValue: old,
                newValue: v,
              },
            })
          }
        }
        // Removals.
        for (const [k, old] of previous) {
          if (flat.has(k)) continue
          const [file, ...keyParts] = k.split(':')
          ctx.emit({
            type: 'shared_pref_changed',
            pkg,
            data: {
              file,
              key: keyParts.join(':'),
              op: 'remove',
              oldValue: old,
            },
          })
        }
      }
      previous = flat
    } catch (e) {
      ctx.log('prefs stream read failed', (e as Error).message)
    } finally {
      inFlight = false
    }
  }

  // Run one tick immediately so the first delta arrives quickly when an
  // app writes a pref right after the toggle.
  void tick()
  const timer = setInterval(tick, POLL_MS)

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
