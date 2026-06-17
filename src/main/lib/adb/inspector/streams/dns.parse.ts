// Stateless DNS log parser. Split out so unit tests can feed it lines
// without booting a session.
//
// Returns a `data` blob suitable for `IInspectorEvent.data`. Fields that
// the source line does not contain are omitted (rather than emitting
// empty strings).

// Intentionally not extending `Record<string, string | number | boolean>`:
// optional fields would conflict with the index signature's value type.
// We treat this as a structural payload and cast at the emit boundary,
// where `IInspectorEvent.data` is `Record<string, string | number | boolean>`.
export interface DnsParsed {
  host: string
  addrs: string
  latencyMs?: number
}

const KV_LATENCY = /latency=(\d+)\s*ms/i
const KV_HOSTNAME = /hostname=([^\s]+)/
const KV_RESULT = /result=([^\s]+)/

export function parseDnsLine(line: string): DnsParsed | null {
  if (!line) return null

  // Android 10+ DnsResolver path.
  if (/DnsResolver:.*resolv_done/.test(line)) {
    const h = KV_HOSTNAME.exec(line)
    const r = KV_RESULT.exec(line)
    if (!h) return null
    const out: DnsParsed = {
      host: h[1],
      addrs: r ? r[1] : '',
    }
    const l = KV_LATENCY.exec(line)
    if (l) out.latencyMs = parseInt(l[1], 10)
    return out
  }

  // Android 9 netd path. Example payloads (both observed in the wild):
  //   netd: resolv_gethostbyname: example.com result=93.184.216.34
  //   netd: resolv_gethostbyname: example.com no result
  if (/netd:.*resolv_gethostbyname:/.test(line)) {
    // Capture text after the trailing `:`, then split into host + tail.
    const idx = line.indexOf('resolv_gethostbyname:')
    if (idx === -1) return null
    const tail = line.slice(idx + 'resolv_gethostbyname:'.length).trim()
    if (!tail) return null
    const sp = tail.indexOf(' ')
    if (sp === -1) {
      // host with no tail
      return { host: tail, addrs: '' }
    }
    const host = tail.slice(0, sp)
    const rest = tail.slice(sp + 1)
    if (/^no result/i.test(rest)) {
      return { host, addrs: '' }
    }
    const r = KV_RESULT.exec(rest)
    if (r) return { host, addrs: r[1] }
    // Some builds print the addresses without `result=` prefix.
    const ipLike = /^[0-9a-fA-F:.,\s]+$/.test(rest.trim())
    if (ipLike) return { host, addrs: rest.trim() }
    return { host, addrs: '' }
  }

  return null
}
