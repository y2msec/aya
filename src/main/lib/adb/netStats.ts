// §6.8 — Network bytes per UID.
//
// Parses `dumpsys netstats detail`. The output structure on Android 11+
// looks like:
//
//   uid=10142 set=DEFAULT tag=0x0 metered=NO defaultNetwork=YES
//   wlan0  rx=12345 tx=234 rxPackets=10 txPackets=8
//   ...
//   uid=10142 set=FOREGROUND tag=0x0 metered=NO defaultNetwork=YES
//   wlan0  rx=987 tx=12 ...
//
// We collapse the per-(uid, iface, set) rows into a `foreground`/`background`
// pair per (uid, iface). UID→package resolution piggybacks on the inspector's
// existing `getUidMap()` so we don't duplicate the `pm list packages -U`
// round-trip.

import { shell } from './base'
import { assertValidDeviceId, assertValidPackage } from './inspector/validate'

export interface INetStatsRow {
  uid: number
  pkg?: string
  iface: string
  foreground: { rxBytes: number; txBytes: number; rxPackets: number; txPackets: number }
  background: { rxBytes: number; txBytes: number; rxPackets: number; txPackets: number }
  metered?: boolean
  defaultNetwork?: boolean
  windowStartMs?: number
  windowEndMs?: number
}

function emptyBucket() {
  return { rxBytes: 0, txBytes: 0, rxPackets: 0, txPackets: 0 }
}

export function parseNetstats(out: string): INetStatsRow[] {
  const rows = new Map<string, INetStatsRow>()
  const lines = out.split(/\r?\n/)
  let cur: { uid: number; set: string; metered: boolean; defaultNetwork: boolean } | null = null
  for (const raw of lines) {
    const line = raw.trim()
    const head = /^uid=(\d+)\s+set=(\w+)(?:\s+tag=0x[0-9a-f]+)?(?:\s+metered=(\w+))?(?:\s+defaultNetwork=(\w+))?/.exec(line)
    if (head) {
      cur = {
        uid: parseInt(head[1], 10),
        set: head[2],
        metered: head[3] === 'YES',
        defaultNetwork: head[4] === 'YES',
      }
      continue
    }
    if (!cur) continue
    const data = /^(\w+)\s+rx=(\d+)\s+tx=(\d+)(?:\s+rxPackets=(\d+))?(?:\s+txPackets=(\d+))?/.exec(line)
    if (!data) continue
    const key = `${cur.uid}/${data[1]}`
    let row = rows.get(key)
    if (!row) {
      row = {
        uid: cur.uid,
        iface: data[1],
        foreground: emptyBucket(),
        background: emptyBucket(),
        metered: cur.metered,
        defaultNetwork: cur.defaultNetwork,
      }
      rows.set(key, row)
    }
    const bucket = cur.set === 'FOREGROUND' ? row.foreground : row.background
    bucket.rxBytes += parseInt(data[2], 10) || 0
    bucket.txBytes += parseInt(data[3], 10) || 0
    if (data[4]) bucket.rxPackets += parseInt(data[4], 10) || 0
    if (data[5]) bucket.txPackets += parseInt(data[5], 10) || 0
  }
  return Array.from(rows.values())
}

export async function getNetworkBytes(
  deviceId: string,
  opts: { pkg?: string } = {}
): Promise<INetStatsRow[]> {
  assertValidDeviceId(deviceId)
  if (opts.pkg !== undefined) assertValidPackage(opts.pkg)
  const out = await shell(deviceId, 'dumpsys netstats detail')
  let rows = parseNetstats(out)
  if (opts.pkg) {
    // Best-effort UID→pkg mapping via `pm list packages -U`.
    const uidMapOut = await shell(deviceId, 'pm list packages -U')
    const uidMap = new Map<number, string>()
    for (const l of uidMapOut.split('\n')) {
      const m = /^package:(\S+)\s+uid:(\d+)/.exec(l.trim())
      if (m) uidMap.set(parseInt(m[2], 10), m[1])
    }
    for (const r of rows) {
      const p = uidMap.get(r.uid)
      if (p) r.pkg = p
    }
    rows = rows.filter((r) => r.pkg === opts.pkg)
  }
  return rows
}

export const netStatsApi = {
  getNetworkBytes,
}
