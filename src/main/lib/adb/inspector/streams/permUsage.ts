// Permission usage stream.
//
// Polls `dumpsys permissionusage` every 5s on Android 12+. We diff
// against the previous snapshot keyed by `<pkg>:<permission>` and emit a
// `permission_used` event for every new or extended access. On older
// devices the service does not exist; we send one diagnostic event with
// `data.error = 'permissionusage_unavailable'` and stop.
//
// We deliberately avoid `appops` parsing here: it covers different
// surfaces (uri grants, etc.) and varies wildly by OEM. `permissionusage`
// is the closest analogue to "what dangerous permissions did each app
// actually exercise recently".

import type { StreamStart } from './index'

const POLL_MS = 5000

interface PermUsageRecord {
  pkg: string
  permission: string
  device?: string
  /** Epoch ms of last access reported by the OS. */
  lastAccessMs: number
  durationMs?: number
}

export function parsePermissionUsage(out: string): PermUsageRecord[] {
  // Output (Android 13, simplified):
  //
  //   Package: com.foo (uid 10123)
  //     Accesses [...]
  //       android.permission.CAMERA
  //         Last access: +1m23s ago, duration=1800ms
  //         Device: audio_record_audio_source_mic
  //
  // The Android-side wallclock is in `+<delta> ago` form so we convert
  // to an absolute epoch ms using Date.now() as the anchor. That's
  // close-enough — we only use it for change detection.
  const records: PermUsageRecord[] = []
  const lines = out.split('\n')
  let pkg = ''
  let perm = ''
  let device: string | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const mp = /^Package:\s+(\S+)/.exec(line)
    if (mp) {
      pkg = mp[1]
      perm = ''
      device = undefined
      continue
    }
    const mperm = /^\s{6,}(android\.permission\.[A-Z_]+)\s*$/.exec(line)
    if (mperm && pkg) {
      perm = mperm[1]
      device = undefined
      continue
    }
    const md = /Device:\s+(\S+)/.exec(line)
    if (md) {
      device = md[1]
      continue
    }
    const ml = /Last access:\s+\+([^,]+)\s+ago(?:,\s*duration=(\d+)ms)?/.exec(
      line
    )
    if (ml && pkg && perm) {
      const ago = parseDuration(ml[1])
      const lastAccessMs = Date.now() - ago
      const durationMs = ml[2] ? parseInt(ml[2], 10) : undefined
      records.push({ pkg, permission: perm, device, lastAccessMs, durationMs })
    }
  }
  return records
}

function parseDuration(s: string): number {
  // Examples: "1m23s", "300ms", "12s", "2h"
  let ms = 0
  const re = /(\d+)(ms|s|m|h)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s)) !== null) {
    const v = parseInt(m[1], 10)
    switch (m[2]) {
      case 'ms':
        ms += v
        break
      case 's':
        ms += v * 1000
        break
      case 'm':
        ms += v * 60_000
        break
      case 'h':
        ms += v * 3_600_000
        break
    }
  }
  return ms
}

export const start: StreamStart = (ctx) => {
  let stopped = false
  let inFlight = false
  /** Highest lastAccessMs seen per `<pkg>:<permission>`. */
  const seen = new Map<string, number>()
  let probed = false

  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const out = await ctx.shell('dumpsys permissionusage 2>&1').catch(() => '')
      if (!out || /Can't find service/.test(out)) {
        if (!probed) {
          probed = true
          ctx.emit({
            type: 'permission_used',
            pkg: ctx.pkg ?? '',
            data: { error: 'permissionusage_unavailable' },
          })
        }
        return
      }
      probed = true
      const records = parsePermissionUsage(out)
      for (const r of records) {
        if (ctx.pkg && r.pkg !== ctx.pkg) continue
        const k = `${r.pkg}:${r.permission}`
        const prev = seen.get(k) ?? 0
        if (r.lastAccessMs <= prev) continue
        seen.set(k, r.lastAccessMs)
        ctx.emit({
          type: 'permission_used',
          pkg: r.pkg,
          data: {
            permission: r.permission,
            ...(r.device ? { device: r.device } : {}),
            ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
          },
        })
      }
    } catch (e) {
      ctx.log('permUsage stream tick failed', (e as Error).message)
    } finally {
      inFlight = false
    }
  }

  void tick()
  const timer = setInterval(tick, POLL_MS)

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
