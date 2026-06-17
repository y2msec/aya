// Reads active sockets from the device.
//
// Strategy, in order of preference:
//   1. `cat /proc/net/{tcp,tcp6,udp,udp6}` and parse the kernel format.
//      Works on all rooted devices and on most apps' own UID range on
//      pre-Android-10 builds. The hex addr/port format is shared with Linux.
//   2. `ss -tunap` (busybox-provided on many devices) — easier to parse but
//      not always present.
//   3. `dumpsys netstats detail` — fallback, gives per-UID byte counters but
//      not endpoints; we use it only to confirm an app *is* doing network IO
//      when (1) and (2) are blocked by SELinux.
//
// All commands run on the device via `adb shell`; we only parse here.

import { INetConnection } from 'common/types'

const TCP_STATES: Record<string, string> = {
  '01': 'ESTABLISHED',
  '02': 'SYN_SENT',
  '03': 'SYN_RECV',
  '04': 'FIN_WAIT1',
  '05': 'FIN_WAIT2',
  '06': 'TIME_WAIT',
  '07': 'CLOSE',
  '08': 'CLOSE_WAIT',
  '09': 'LAST_ACK',
  '0A': 'LISTEN',
  '0B': 'CLOSING',
}

function hexToIp4(hex: string): string {
  // /proc/net/tcp encodes IPv4 as little-endian hex, e.g. "0100007F" → 127.0.0.1.
  if (hex.length !== 8) return hex
  const a = parseInt(hex.slice(6, 8), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  const c = parseInt(hex.slice(2, 4), 16)
  const d = parseInt(hex.slice(0, 2), 16)
  return `${a}.${b}.${c}.${d}`
}

function hexToIp6(hex: string): string {
  // 32 hex chars; each 4-byte word is little-endian. Produce the conventional
  // colon-separated form, with ::ffff: collapse for v4-mapped addresses.
  if (hex.length !== 32) return hex
  const words: string[] = []
  for (let i = 0; i < 32; i += 8) {
    const word = hex.slice(i, i + 8)
    const le = (
      word.slice(6, 8) +
      word.slice(4, 6) +
      word.slice(2, 4) +
      word.slice(0, 2)
    ).toLowerCase()
    words.push(le.slice(0, 4), le.slice(4, 8))
  }
  // Detect ::ffff: prefix for IPv4-mapped addresses (first 5 words zero, 6th=ffff).
  if (
    words[0] === '0000' &&
    words[1] === '0000' &&
    words[2] === '0000' &&
    words[3] === '0000' &&
    words[4] === '0000' &&
    words[5] === 'ffff'
  ) {
    const v4 = words
      .slice(6)
      .join('')
      .match(/.{2}/g)!
      .map((h) => parseInt(h, 16))
      .join('.')
    return `::ffff:${v4}`
  }
  return words
    .map((w) => w.replace(/^0+/, '') || '0')
    .join(':')
    .replace(/(^|:)(0:){2,}/, '::')
}

interface ParseOpts {
  proto: 'tcp' | 'tcp6' | 'udp' | 'udp6'
}

/**
 * /proc/net/{tcp,tcp6,udp,udp6} format:
 *   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ...
 *    0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000   1000        0 12345 ...
 */
export function parseProcNet(text: string, opts: ParseOpts): INetConnection[] {
  const out: INetConnection[] = []
  const lines = text.split('\n')
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('sl')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 10) continue
    const local = parts[1]
    const rem = parts[2]
    const st = parts[3]
    const uid = parseInt(parts[7], 10)
    if (Number.isNaN(uid)) continue

    const [localAddrHex, localPortHex] = local.split(':')
    const [remoteAddrHex, remotePortHex] = rem.split(':')
    if (!localAddrHex || !localPortHex || !remoteAddrHex || !remotePortHex) {
      continue
    }
    const isV6 = opts.proto === 'tcp6' || opts.proto === 'udp6'
    out.push({
      proto: opts.proto,
      localAddr: isV6 ? hexToIp6(localAddrHex) : hexToIp4(localAddrHex),
      localPort: parseInt(localPortHex, 16),
      remoteAddr: isV6 ? hexToIp6(remoteAddrHex) : hexToIp4(remoteAddrHex),
      remotePort: parseInt(remotePortHex, 16),
      state:
        opts.proto === 'tcp' || opts.proto === 'tcp6'
          ? TCP_STATES[st.toUpperCase()] || st
          : undefined,
      uid,
    })
  }
  return out
}

/**
 * Parse busybox `ss -tunap` output. Used when /proc/net is locked down.
 * Sample line:
 *   tcp  ESTAB  0  0  10.0.0.5:51234  142.250.74.46:443  uid:10123 ino:5678 ...
 */
export function parseSs(text: string): INetConnection[] {
  const out: INetConnection[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || /^Netid|^State/.test(line)) continue
    const parts = line.split(/\s+/)
    if (parts.length < 6) continue
    const protoTok = parts[0].toLowerCase()
    let proto: INetConnection['proto']
    if (protoTok.startsWith('tcp')) proto = 'tcp'
    else if (protoTok.startsWith('udp')) proto = 'udp'
    else continue

    // Find the two addr:port columns.
    const addrIdx: number[] = []
    for (let i = 0; i < parts.length; i++) {
      if (/^\[?[0-9a-fA-F:.]+\]?:\d+$/.test(parts[i])) addrIdx.push(i)
      if (addrIdx.length === 2) break
    }
    if (addrIdx.length < 2) continue
    const splitAddr = (s: string) => {
      const i = s.lastIndexOf(':')
      return [
        s.slice(0, i).replace(/^\[|\]$/g, ''),
        parseInt(s.slice(i + 1), 10),
      ] as [string, number]
    }
    const [la, lp] = splitAddr(parts[addrIdx[0]])
    const [ra, rp] = splitAddr(parts[addrIdx[1]])
    if (la.includes(':') && proto === 'tcp') proto = 'tcp6'
    if (la.includes(':') && proto === 'udp') proto = 'udp6'

    let uid = -1
    for (const tok of parts) {
      const m = /^uid:(\d+)$/.exec(tok)
      if (m) {
        uid = parseInt(m[1], 10)
        break
      }
    }

    out.push({
      proto,
      localAddr: la,
      localPort: lp,
      remoteAddr: ra,
      remotePort: rp,
      state: parts[1].toUpperCase(),
      uid,
    })
  }
  return out
}
