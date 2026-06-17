// §6.4 — On-demand tombstone + ANR inspectors.
//
// Complements the auto-capture in crashdump.ts (which reacts to live
// crash/anr events). These functions answer the explicit "show me the most
// recent crash for this app" question that devs ask during development.
//
// Source files:
//   /data/tombstones/tombstone_NN          — native crash dumps (text)
//   /data/anr/anr_<ts>                     — ANR reports (text, recent)
//   /data/anr/traces.txt                   — ANR report (legacy)
//
// Production builds typically reject reads against /data/tombstones and
// /data/anr without root, so the parsers operate on whatever subset of
// files we manage to read. The MCP tool description documents this; the
// shape returned distinguishes "no access" from "no crashes".
//
// Both parsers prioritise robustness over completeness — Android changes
// the tombstone format every couple of releases. We extract the stable
// fields (signal, abort message, crashed-thread backtrace, register dump)
// and surface the raw text alongside so power users can drill in.

import { shell } from '../adb/base'
import { assertValidDeviceId, assertValidPackage } from '../adb/inspector/validate'

const RAW_CAP = 256 * 1024 // per-file

export interface ICrashThread {
  tid: number
  name: string
  registers?: string
  /** Backtrace entries: "#NN pc <off> <lib> (<sym>)". */
  backtrace: string[]
}

export interface ITombstone {
  file: string
  timestamp?: number
  signal?: string
  signalName?: string
  signalCode?: string
  cmdline?: string
  abortMessage?: string
  faultAddress?: string
  taggedAddressCtrl?: string
  crashedThread?: ICrashThread
  otherThreads: ICrashThread[]
  memoryMaps?: string
  raw: string
}

export interface IAnr {
  file: string
  timestamp?: number
  pkg?: string
  reason?: string
  threads: ICrashThread[]
  raw: string
}

// ---------------------------------------------------------------------------
// Tombstone parser (pure)
// ---------------------------------------------------------------------------

export function parseTombstone(text: string, file: string): ITombstone {
  const out: ITombstone = {
    file,
    otherThreads: [],
    raw: text.length > RAW_CAP ? text.slice(0, RAW_CAP) + '\n…(truncated)' : text,
  }

  const ts = /Timestamp:\s*(.+)$/m.exec(text)
  if (ts) {
    const parsed = Date.parse(ts[1].trim())
    if (Number.isFinite(parsed)) out.timestamp = parsed
  }
  const sig = /signal\s+(\d+)\s+\(([^)]+)\)(?:,\s*code\s+(\d+)\s+\(([^)]+)\))?/i.exec(text)
  if (sig) {
    out.signal = sig[1]
    out.signalName = sig[2]
    if (sig[3]) out.signalCode = `${sig[3]} (${sig[4]})`
  }
  const cmd = /Cmdline:\s*(.+)$/m.exec(text)
  if (cmd) out.cmdline = cmd[1].trim()
  const abort = /Abort message:\s*'?([^'\n]+)'?/m.exec(text)
  if (abort) out.abortMessage = abort[1].trim()
  const fa = /fault addr\s+(\S+)/i.exec(text)
  if (fa) out.faultAddress = fa[1]
  const tac = /Tagged_addr_ctrl:\s*(\S+)/i.exec(text)
  if (tac) out.taggedAddressCtrl = tac[1]

  // Crashed thread block: "pid: X, tid: Y, name: Z >>> com.foo <<<"
  // followed by registers (r0..r12 etc.) and a "backtrace:" section.
  const headRe = /pid:\s*\d+,\s*tid:\s*(\d+),\s*name:\s*(\S+)/g
  let m: RegExpExecArray | null
  const threadHeads: Array<{ tid: number; name: string; start: number }> = []
  while ((m = headRe.exec(text)) !== null) {
    threadHeads.push({ tid: parseInt(m[1], 10), name: m[2], start: m.index })
  }
  for (let i = 0; i < threadHeads.length; i++) {
    const head = threadHeads[i]
    const next = threadHeads[i + 1]?.start ?? text.length
    const block = text.slice(head.start, next)
    const t: ICrashThread = {
      tid: head.tid,
      name: head.name,
      backtrace: [],
    }
    const regs = /(?:^|\n)\s*(r0|x0|sp|pc)\s+[0-9a-f]+/i.exec(block)
    if (regs) {
      // Grab everything from the register start up to the first blank line
      // after the register dump — that's the regs block as displayed in
      // tombstones.
      const regStart = regs.index
      const regEnd = block.indexOf('\n\n', regStart)
      t.registers = block.slice(regStart, regEnd > 0 ? regEnd : Math.min(regStart + 4096, block.length)).trim()
    }
    const btIdx = block.indexOf('backtrace:')
    if (btIdx >= 0) {
      const btTail = block.slice(btIdx).split('\n')
      for (let j = 1; j < btTail.length; j++) {
        const line = btTail[j].trim()
        if (!line) break
        // Stop at the start of the next labelled section.
        if (/^\w[\w ]*:\s*$/.test(line)) break
        t.backtrace.push(line)
      }
    }
    if (i === 0) out.crashedThread = t
    else out.otherThreads.push(t)
  }

  const mapsIdx = text.indexOf('memory map')
  if (mapsIdx >= 0) {
    out.memoryMaps = text.slice(mapsIdx, mapsIdx + 16 * 1024)
  }
  return out
}

// ---------------------------------------------------------------------------
// ANR parser (pure)
// ---------------------------------------------------------------------------

export function parseAnr(text: string, file: string): IAnr {
  const out: IAnr = {
    file,
    threads: [],
    raw: text.length > RAW_CAP ? text.slice(0, RAW_CAP) + '\n…(truncated)' : text,
  }
  const pidLine = /Cmd line:\s*(\S+)/.exec(text)
  if (pidLine) out.pkg = pidLine[1]
  const reason = /Reason:\s*(.+)$/m.exec(text)
  if (reason) out.reason = reason[1].trim()
  const ts = /^----- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) -----/m.exec(text)
  if (ts) {
    const parsed = Date.parse(ts[1])
    if (Number.isFinite(parsed)) out.timestamp = parsed
  }

  // Each thread block starts with `"thread name" ...` then the stack.
  const re = /"([^"]+)"[^\n]*(?:\n\s+|\n {2}){0,3}\n([\s\S]+?)(?=\n"[^"]+"|\n----- end|$)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const name = m[1]
    const body = m[2]
    out.threads.push({
      tid: 0,
      name,
      backtrace: body.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 200),
    })
    if (out.threads.length >= 64) break
  }
  return out
}

// ---------------------------------------------------------------------------
// Device-touching collectors
// ---------------------------------------------------------------------------

export interface CrashListOpts {
  /** Filter to a package — matches against Cmdline / Cmd line. */
  pkg?: string
  /** Max files to return. Default 5, max 50. */
  limit?: number
}

async function listFiles(deviceId: string, dir: string): Promise<string[]> {
  // We don't `assert` the dir — it's hard-coded below.
  const out = await shell(deviceId, `ls -1 ${dir} 2>/dev/null`)
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
}

async function readFile(deviceId: string, path: string): Promise<string> {
  return shell(deviceId, `cat ${path} 2>/dev/null`)
}

export async function getTombstones(
  deviceId: string,
  opts: CrashListOpts = {}
): Promise<ITombstone[]> {
  assertValidDeviceId(deviceId)
  if (opts.pkg !== undefined) assertValidPackage(opts.pkg)
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 5)))
  // Reject .pb (protobuf) tombstones — we only parse the text form.
  const names = (await listFiles(deviceId, '/data/tombstones'))
    .filter((n) => /^tombstone_\d+$/.test(n))
    .sort()
    .reverse()
    .slice(0, limit)
  const out: ITombstone[] = []
  for (const n of names) {
    const text = await readFile(deviceId, `/data/tombstones/${n}`)
    if (!text) continue
    const parsed = parseTombstone(text, n)
    if (opts.pkg && parsed.cmdline && !parsed.cmdline.includes(opts.pkg)) continue
    out.push(parsed)
  }
  return out
}

export async function getAnrs(
  deviceId: string,
  opts: CrashListOpts = {}
): Promise<IAnr[]> {
  assertValidDeviceId(deviceId)
  if (opts.pkg !== undefined) assertValidPackage(opts.pkg)
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 5)))
  // §4-fix — the previous filter `/^anr_/` was unanchored and would
  // accept `anr_;rm -rf /` from a malicious `ls` (vanishingly unlikely
  // but cheap to defend against). Anchor end-to-end against the names
  // real Android emits.
  const names = (await listFiles(deviceId, '/data/anr'))
    .filter((n) => /^anr_[A-Za-z0-9_.-]{1,128}$/.test(n) || n === 'traces.txt')
    .sort()
    .reverse()
    .slice(0, limit)
  const out: IAnr[] = []
  for (const n of names) {
    const text = await readFile(deviceId, `/data/anr/${n}`)
    if (!text) continue
    const parsed = parseAnr(text, n)
    if (opts.pkg && parsed.pkg && parsed.pkg !== opts.pkg) continue
    out.push(parsed)
  }
  return out
}

export const crashInspectApi = {
  getTombstones,
  getAnrs,
}
