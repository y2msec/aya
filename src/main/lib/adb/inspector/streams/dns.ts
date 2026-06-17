// DNS resolution stream.
//
// Spawns a second logcat reader scoped to `netd:V DnsResolver:V *:S`.
// Android's netd / DnsResolver service logs every DNS query (after the
// debug logging is on by default on most devices). The format varies by
// Android version; we cover the two stable shapes:
//
//   1. Android 9 (netd):
//        netd: resolv_gethostbyname: <host> (no result|<addr>,<addr>,...)
//      no latency.
//   2. Android 10+ (DnsResolver process):
//        DnsResolver: resolv_done(...) hostname=<host> result=<addr>,<addr>,... type=A latency=12ms
//
// We parse the host, addresses, and optional latency in milliseconds.
// Unrecognized lines are skipped (cheaper than guessing wrong).

import { parseDnsLine } from './dns.parse'
import type { StreamStart } from './index'

export const start: StreamStart = async (ctx) => {
  const device = await ctx.client.getDevice(ctx.deviceId)
  // The filter mirrors what Phase 1 does for ATM/BQ — silence everything
  // else with `*:S` so the parsing budget is minimal.
  const socket: any = await device.shell(
    "logcat -b main -v threadtime -T 1 'netd:V' 'DnsResolver:V' '*:S'"
  )
  socket.setEncoding?.('utf8')

  let pending = ''
  let stopped = false

  socket.on('data', (chunk: any) => {
    if (stopped) return
    pending += chunk.toString()
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const parsed = parseDnsLine(line)
      if (!parsed) continue
      // Build a clean Record<string, string|number|boolean> by only
      // including fields that are actually defined; this avoids leaking
      // `undefined` values into IInspectorEvent.data.
      const data: Record<string, string | number | boolean> = {
        host: parsed.host,
        addrs: parsed.addrs,
      }
      if (typeof parsed.latencyMs === 'number') {
        data.latencyMs = parsed.latencyMs
      }
      ctx.emit({
        type: 'dns_resolved',
        pkg: ctx.pkg ?? '',
        data,
      })
    }
  })
  socket.on('error', (e: Error) => ctx.log('dns stream error', e.message))
  socket.on('end', () => ctx.log('dns stream ended'))

  return () => {
    stopped = true
    try {
      socket.end?.()
    } catch {
      /* ignore */
    }
  }
}
