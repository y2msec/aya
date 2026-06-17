// Phase 5 — Sampled method profile.
//
// Flow:
//   1. `am profile start <pkg> <remoteTrace>` — uses Sampling Profiler when
//      available, otherwise the (slower) full method tracer.
//   2. Wait `durationMs`.
//   3. `am profile stop <pkg>` — closes and flushes the trace file.
//   4. `adb pull <remoteTrace>` to `<userData>/method-profiles/`.
//   5. Parse the Dalvik/ART method-trace format to a top-N method table
//      sorted by self-time (excluding callees).
//
// The trace format is documented (see ART's MethodTracing.cc / TraceFile)
// and is stable enough for a hand-rolled reader. We extract just enough to
// build `topMethods`. The raw `.trace` is kept on disk so users can re-import
// it into Studio for a full call tree / flamegraph.

import path from 'path'
import fs from 'fs/promises'

import { getUserDataPath, handleEvent } from 'share/main/lib/util'
import log from 'share/common/log'

import { shell, spawnAdb } from '../adb/base'
import {
  assertValidDeviceId,
  assertValidPackage,
} from '../adb/inspector/validate'

import type { IpcMethodProfile, IMethodSample } from 'common/types'

const logger = log('diag/profile')

/** Hard cap on profile duration to avoid filling up /data/local/tmp. */
const MAX_DURATION_MS = 60_000
/** Minimum to make a sample meaningful — anything below is noise. */
const MIN_DURATION_MS = 200
/** Cap rows shipped to the renderer. */
const TOP_METHODS = 200

interface MethodMeta {
  className: string
  methodName: string
  signature: string
  fileName: string
}

const methodProfile: IpcMethodProfile = async function (deviceId, pkg, durationMs) {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  if (
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < MIN_DURATION_MS
  ) {
    throw new Error(`invalid_duration: must be >= ${MIN_DURATION_MS}ms`)
  }
  const clipped = Math.min(durationMs, MAX_DURATION_MS)
  const ts = Date.now()
  const remotePath = `/data/local/tmp/${pkg}.${ts}.trace`
  logger.info(`methodProfile deviceId=${deviceId} pkg=${pkg} durationMs=${clipped}`)

  // `am profile start ... --sampling 1000` triggers the sampling profiler
  // at 1ms (least intrusive). The output file is written when `stop` runs.
  await shell(
    deviceId,
    `am profile start --sampling 1000 ${pkg} ${remotePath}`
  )
  try {
    await new Promise((r) => setTimeout(r, clipped))
  } finally {
    try {
      await shell(deviceId, `am profile stop ${pkg}`)
    } catch (e) {
      logger.warn('am profile stop failed:', (e as Error).message)
    }
  }
  await waitForRemoteFile(deviceId, remotePath, 10_000)

  const hostDir = getUserDataPath(path.join('method-profiles', deviceId))
  await fs.mkdir(hostDir, { recursive: true })
  const hostPath = path.join(hostDir, path.basename(remotePath))
  const { code, stderr } = await spawnAdb([
    '-s',
    deviceId,
    'pull',
    remotePath,
    hostPath,
  ])
  if (code !== 0) {
    throw new Error(`adb_pull_failed: ${stderr || `code ${code}`}`)
  }
  try {
    await shell(deviceId, `rm -f ${remotePath}`)
  } catch (e) {
    logger.debug('rm remote trace failed:', (e as Error).message)
  }

  const buf = await fs.readFile(hostPath)
  const topMethods = parseTrace(buf)
  return { tracePath: hostPath, topMethods, capturedAt: ts }
}

async function waitForRemoteFile(
  deviceId: string,
  remotePath: string,
  timeoutMs: number
): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const out = await shell(deviceId, `ls -l ${remotePath} 2>/dev/null`)
      const m = /\s(\d+)\s/.exec(out)
      if (m && parseInt(m[1], 10) > 0) return
    } catch {
      /* try again */
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`profile_timeout: ${remotePath} did not appear`)
}

// ---------------------------------------------------------------------------
// Trace parser
//
// Dalvik trace files have a text header (key=value lines) followed by a
// binary records section starting with the marker line "*records". The
// version line determines the record layout (we support v1..v3, which
// covers every Android build released since 2014).
//
// We only need enough to compute self-time per method:
//   - thread map      : "tid name" lines under `*threads`
//   - method map      : "mid class method signature file" lines under `*methods`
//   - records         : per-event (enter/exit/exception) rows with method id
//                       and a wall-time (microseconds).
//
// Self-time of a method = sum(exit_time - enter_time) MINUS time spent in
// any direct child method calls. We compute it with a per-thread stack.
// ---------------------------------------------------------------------------

interface TraceHeader {
  version: number
  recordSize: number
  dataOffset: number
}

interface StackFrame {
  mid: number
  enterUs: number
  childUs: number
}

function parseTrace(buf: Buffer): IMethodSample[] {
  // The file starts with text lines using \n as separator until "*records".
  // We scan up to that marker, then start reading binary records at the
  // recorded data offset (always part of the SLOW header).
  const textEnd = findRecordsMarker(buf)
  if (textEnd < 0) {
    logger.warn('trace_no_records_section')
    return []
  }
  const headerText = buf.subarray(0, textEnd).toString('utf8')
  const methods = parseMethodMap(headerText)
  const { version, recordSize, dataOffset } = parseBinaryHeader(buf, textEnd)
  if (version < 1 || version > 3) {
    logger.warn(`trace_unsupported_version: ${version}`)
    return []
  }

  const stacks = new Map<number, StackFrame[]>()
  const selfUs = new Map<number, number>()
  const totalUs = new Map<number, number>()
  const hits = new Map<number, number>()

  let off = dataOffset
  while (off + recordSize <= buf.length) {
    const r = readRecord(buf, off, version)
    off += recordSize
    if (!r) continue
    const stack = stacks.get(r.tid) ?? []
    if (r.action === 0) {
      // Enter
      stack.push({ mid: r.mid, enterUs: r.timeUs, childUs: 0 })
      stacks.set(r.tid, stack)
      hits.set(r.mid, (hits.get(r.mid) ?? 0) + 1)
    } else {
      // Exit (or exception unwind — both close a frame).
      const frame = stack.pop()
      if (!frame) continue
      stacks.set(r.tid, stack)
      const dur = Math.max(0, r.timeUs - frame.enterUs)
      const self = Math.max(0, dur - frame.childUs)
      selfUs.set(frame.mid, (selfUs.get(frame.mid) ?? 0) + self)
      totalUs.set(frame.mid, (totalUs.get(frame.mid) ?? 0) + dur)
      const parent = stack[stack.length - 1]
      if (parent) parent.childUs += dur
    }
  }

  const samples: IMethodSample[] = []
  for (const [mid, sus] of selfUs.entries()) {
    const meta = methods.get(mid)
    if (!meta) continue
    samples.push({
      method: `${meta.className}.${meta.methodName}${meta.signature}`,
      selfMs: sus / 1000,
      totalMs: (totalUs.get(mid) ?? 0) / 1000,
      hits: hits.get(mid) ?? 0,
    })
  }
  samples.sort((a, b) => b.selfMs - a.selfMs)
  return samples.slice(0, TOP_METHODS)
}

function findRecordsMarker(buf: Buffer): number {
  // We're looking for a "\n*records\n" sequence. The file size is small
  // enough (< 100MB for the durations we cap) that linear scan is fine.
  const marker = Buffer.from('\n*records')
  const idx = buf.indexOf(marker)
  return idx < 0 ? -1 : idx + marker.length
}

function parseMethodMap(headerText: string): Map<number, MethodMeta> {
  const map = new Map<number, MethodMeta>()
  // Methods are listed after a "*methods" header line, one per row:
  //   <hex id>\t<class>\t<method>\t<signature>\t<sourceFile>
  // The class uses '/' separators (replaced with '.' for readability).
  const lines = headerText.split(/\r?\n/)
  let inMethods = false
  for (const line of lines) {
    if (line.startsWith('*methods')) {
      inMethods = true
      continue
    }
    if (line.startsWith('*')) {
      inMethods = false
      continue
    }
    if (!inMethods || !line) continue
    const cols = line.split('\t')
    if (cols.length < 4) continue
    const mid = parseInt(cols[0], 16)
    if (!Number.isFinite(mid)) continue
    map.set(mid, {
      className: cols[1].replace(/\//g, '.'),
      methodName: cols[2],
      signature: cols[3],
      fileName: cols[4] ?? '',
    })
  }
  return map
}

function parseBinaryHeader(buf: Buffer, textEnd: number): TraceHeader {
  // After "\n*records\n" the binary section starts with a 16-byte (v1)
  // or 32-byte (v3) header:
  //   u32 magic (0x574f4c53 "SLOW")
  //   u16 version
  //   u16 data_offset
  //   u64 start_when (us since epoch)
  //   v3 only: u16 record_size, u16 padding
  //
  // The version we read determines `record_size` if not provided.
  const startBinary = textEnd
  // Skip the trailing newline after the marker if present.
  let off = startBinary
  if (buf[off] === 0x0a /* \n */) off++

  if (buf.length - off < 16) {
    throw new Error('trace_header_truncated')
  }
  const magic = buf.readUInt32LE(off)
  if (magic !== 0x574f4c53) {
    throw new Error(`trace_bad_magic: 0x${magic.toString(16)}`)
  }
  const version = buf.readUInt16LE(off + 4)
  const dataOffsetField = buf.readUInt16LE(off + 6)

  // dataOffsetField is relative to the start of the binary header.
  const dataOffset = off + dataOffsetField

  let recordSize: number
  if (version === 1) recordSize = 9
  else if (version === 2) recordSize = 10
  else if (version === 3) recordSize = buf.readUInt16LE(off + 16)
  else recordSize = 14

  return { version, recordSize, dataOffset }
}

interface RecordRow {
  tid: number
  mid: number
  action: 0 | 1
  timeUs: number
}

function readRecord(buf: Buffer, off: number, version: number): RecordRow | null {
  // v1: u1 tid, u4 method_action, u4 time_delta_us
  // v2: u2 tid, u4 method_action, u4 time_delta_us
  // v3: u2 tid, u4 method_action, u4 wall_time_us, u4 thread_time_us
  //
  // method_action: lower 2 bits = action (0 enter, 1 exit, 2 exception),
  // upper 30 bits = method id (shifted).
  if (off + 9 > buf.length) return null
  let tid: number
  let methodAction: number
  let timeUs: number
  if (version === 1) {
    tid = buf.readUInt8(off)
    methodAction = buf.readUInt32LE(off + 1)
    timeUs = buf.readUInt32LE(off + 5)
  } else if (version === 2) {
    tid = buf.readUInt16LE(off)
    methodAction = buf.readUInt32LE(off + 2)
    timeUs = buf.readUInt32LE(off + 6)
  } else {
    tid = buf.readUInt16LE(off)
    methodAction = buf.readUInt32LE(off + 2)
    timeUs = buf.readUInt32LE(off + 6)
  }
  const actionRaw = methodAction & 0x3
  const mid = methodAction & ~0x3
  const action: 0 | 1 = actionRaw === 0 ? 0 : 1
  return { tid, mid, action, timeUs }
}

export const profileApi = { methodProfile }

export function init(): void {
  handleEvent('methodProfile', methodProfile)
}
