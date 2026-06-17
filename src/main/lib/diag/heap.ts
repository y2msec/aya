// Phase 5 — Heap snapshot.
//
// Flow:
//   1. Resolve pid for pkg via `pidof <pkg>` (falls back to a dumpsys parse
//      if pidof is missing on the image).
//   2. `am dumpheap <pid> /data/local/tmp/<pkg>.<ts>.hprof` on device.
//   3. `adb pull` to `<userData>/heap-dumps/<deviceId>/<pkg>.<ts>.hprof`.
//   4. Parse the HPROF header + LOAD_CLASS + INSTANCE_DUMP records to build
//      a class-name -> {count, bytes} histogram. The full HPROF format is
//      very large; we only need a small subset of records to produce the
//      histogram, so the parser below is a hand-rolled streaming reader
//      rather than a third-party dependency.
//
// The hprof file is kept on disk so users can re-import it into Android
// Studio / MAT for deeper analysis without re-pulling.

import path from 'path'
import fs from 'fs/promises'

import { getUserDataPath, handleEvent } from 'share/main/lib/util'
import log from 'share/common/log'

import { shell, spawnAdb } from '../adb/base'
import {
  assertValidDeviceId,
  assertValidPackage,
} from '../adb/inspector/validate'

import type { IpcHeapDump, IHeapHistogramEntry } from 'common/types'

const logger = log('diag/heap')

/** Cap the histogram so we don't ship 100k rows to the renderer. */
const HISTOGRAM_TOP = 200

// ---------------------------------------------------------------------------
// pid resolution
// ---------------------------------------------------------------------------

async function resolvePid(deviceId: string, pkg: string): Promise<number> {
  // `pidof` is present on all reasonably-recent Android builds. Fall back
  // to `ps -A | grep` if it isn't, because some vendor builds strip it.
  try {
    const out = (await shell(deviceId, `pidof ${pkg}`)).trim()
    if (out) {
      const first = out.split(/\s+/)[0]
      const n = parseInt(first, 10)
      if (Number.isFinite(n) && n > 0) return n
    }
  } catch (e) {
    logger.debug('pidof failed, falling back to ps:', (e as Error).message)
  }
  const ps = await shell(deviceId, `ps -A -o PID,NAME | grep -F ${pkg}`)
  for (const line of ps.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S+)/.exec(line)
    if (m && m[2] === pkg) {
      const n = parseInt(m[1], 10)
      if (Number.isFinite(n) && n > 0) return n
    }
  }
  throw new Error(`process_not_found: ${pkg}`)
}

// ---------------------------------------------------------------------------
// HPROF reader — minimal histogram parse
// ---------------------------------------------------------------------------
//
// HPROF Binary format (Android & HotSpot share the same envelope):
//
//   [magic NUL-terminated ASCII] [u32 id_size] [u32 ts_high] [u32 ts_low]
//   then a stream of records, each:
//     [u8 tag] [u32 time_delta] [u32 length] [length bytes of body]
//
// Tags we care about (Android uses the same numeric values):
//
//   0x01 STRING_IN_UTF8          : id, bytes...
//   0x02 LOAD_CLASS              : serial_no, class_obj_id, stack_serial, name_string_id
//   0x0C HEAP_DUMP / 0x1C HEAP_DUMP_SEGMENT
//        body itself is a sub-stream of sub-records, including
//        0x20 CLASS_DUMP    : class_obj_id, ... instance_size (u32) ...
//        0x21 INSTANCE_DUMP : object_id, stack_trace_serial, class_obj_id, instance_size (u32), bytes[instance_size]
//
// We build:
//   stringTable    : stringId -> utf8
//   classNameById  : classObjId -> stringId    (via LOAD_CLASS)
//   classSizeById  : classObjId -> instance_size (via CLASS_DUMP)
//   histogram      : classObjId -> { count, bytes }   (via INSTANCE_DUMP)
//
// On Android, `id_size` is typically 4. We support 4 and 8 so the same
// reader works against `hprof-conv` output and raw Dalvik dumps.

interface HprofParseResult {
  histogram: IHeapHistogramEntry[]
  totalBytes: number
}

class Reader {
  private buf: Buffer
  private off = 0
  constructor(buf: Buffer) {
    this.buf = buf
  }
  remaining(): number {
    return this.buf.length - this.off
  }
  readU1(): number {
    const v = this.buf.readUInt8(this.off)
    this.off += 1
    return v
  }
  readU2(): number {
    const v = this.buf.readUInt16BE(this.off)
    this.off += 2
    return v
  }
  readU4(): number {
    const v = this.buf.readUInt32BE(this.off)
    this.off += 4
    return v
  }
  readId(idSize: number): bigint {
    if (idSize === 4) {
      const v = BigInt(this.buf.readUInt32BE(this.off))
      this.off += 4
      return v
    }
    if (idSize === 8) {
      const v = this.buf.readBigUInt64BE(this.off)
      this.off += 8
      return v
    }
    throw new Error(`unsupported id_size: ${idSize}`)
  }
  readBytes(n: number): Buffer {
    const s = this.buf.subarray(this.off, this.off + n)
    this.off += n
    return s
  }
  skip(n: number): void {
    this.off += n
  }
  /** Locate the trailing NUL in the magic string. */
  readMagic(): string {
    const start = this.off
    while (this.off < this.buf.length && this.buf[this.off] !== 0) this.off++
    const str = this.buf.subarray(start, this.off).toString('utf8')
    this.off++ // consume NUL
    return str
  }
}

/** Size in bytes of each HPROF basic type tag (used to skip CLASS_DUMP static fields). */
const BASIC_TYPE_SIZE: Record<number, number> = {
  2: -1, // object  (id_size; resolved at call site)
  4: 1, // boolean
  5: 2, // char
  6: 4, // float
  7: 8, // double
  8: 1, // byte
  9: 2, // short
  10: 4, // int
  11: 8, // long
}
function basicTypeSize(tag: number, idSize: number): number {
  if (tag === 2) return idSize
  return BASIC_TYPE_SIZE[tag] ?? 0
}

function parseHprof(buf: Buffer): HprofParseResult {
  const r = new Reader(buf)
  const magic = r.readMagic()
  if (!magic.startsWith('JAVA PROFILE')) {
    throw new Error(`hprof_unknown_magic: "${magic}"`)
  }
  const idSize = r.readU4()
  if (idSize !== 4 && idSize !== 8) {
    throw new Error(`hprof_unsupported_id_size: ${idSize}`)
  }
  r.readU4() // ts_high
  r.readU4() // ts_low

  const stringTable = new Map<string, string>()
  const classNameById = new Map<string, string>()
  const classSizeById = new Map<string, number>()
  const counts = new Map<string, number>()
  const bytes = new Map<string, number>()

  const idKey = (b: bigint) => b.toString(16)

  while (r.remaining() > 0) {
    const tag = r.readU1()
    r.readU4() // time_delta
    const len = r.readU4()
    if (r.remaining() < len) {
      logger.warn(`hprof truncated at tag=0x${tag.toString(16)}, want ${len}, have ${r.remaining()}`)
      break
    }
    const body = r.readBytes(len)
    const sub = new Reader(body)
    if (tag === 0x01) {
      // STRING_IN_UTF8
      const id = sub.readId(idSize)
      const text = sub.readBytes(len - idSize).toString('utf8')
      stringTable.set(idKey(id), text)
    } else if (tag === 0x02) {
      // LOAD_CLASS
      sub.readU4() // serial_no
      const classObjId = sub.readId(idSize)
      sub.readU4() // stack_trace_serial
      const nameStringId = sub.readId(idSize)
      const name = stringTable.get(idKey(nameStringId))
      if (name) classNameById.set(idKey(classObjId), normalizeClassName(name))
    } else if (tag === 0x0c || tag === 0x1c) {
      // HEAP_DUMP / HEAP_DUMP_SEGMENT — sub-records.
      parseHeapDump(sub, idSize, classSizeById, counts, bytes, idKey)
    }
    // Other top-level tags are deliberately ignored.
  }

  let total = 0
  const entries: IHeapHistogramEntry[] = []
  for (const [cid, count] of counts.entries()) {
    const b = bytes.get(cid) ?? 0
    total += b
    entries.push({
      className: classNameById.get(cid) ?? `<unknown ${cid}>`,
      instanceCount: count,
      totalBytes: b,
    })
  }
  entries.sort((a, b) => b.totalBytes - a.totalBytes)
  return { histogram: entries.slice(0, HISTOGRAM_TOP), totalBytes: total }
}

function parseHeapDump(
  sub: Reader,
  idSize: number,
  classSizeById: Map<string, number>,
  counts: Map<string, number>,
  bytes: Map<string, number>,
  idKey: (b: bigint) => string
): void {
  while (sub.remaining() > 0) {
    const subtag = sub.readU1()
    switch (subtag) {
      case 0xff: // ROOT_UNKNOWN
        sub.readId(idSize)
        break
      case 0x01: // ROOT_JNI_GLOBAL
        sub.readId(idSize)
        sub.readId(idSize)
        break
      case 0x02: // ROOT_JNI_LOCAL
      case 0x03: // ROOT_JAVA_FRAME
        sub.readId(idSize)
        sub.readU4()
        sub.readU4()
        break
      case 0x04: // ROOT_NATIVE_STACK
        sub.readId(idSize)
        sub.readU4()
        break
      case 0x05: // ROOT_STICKY_CLASS
      case 0x06: // ROOT_THREAD_BLOCK
      case 0x07: // ROOT_MONITOR_USED
      case 0x08: // ROOT_THREAD_OBJECT
        sub.readId(idSize)
        if (subtag === 0x06 || subtag === 0x08) sub.readU4()
        if (subtag === 0x08) sub.readU4()
        break
      case 0x20: {
        // CLASS_DUMP
        const classObjId = sub.readId(idSize)
        sub.readU4() // stack_trace_serial
        sub.readId(idSize) // super_class_obj_id
        sub.readId(idSize) // class_loader_obj_id
        sub.readId(idSize) // signers
        sub.readId(idSize) // prot_domain
        sub.readId(idSize) // reserved 1
        sub.readId(idSize) // reserved 2
        const instSize = sub.readU4()
        classSizeById.set(idKey(classObjId), instSize)
        // const_pool
        const constPoolLen = sub.readU2()
        for (let i = 0; i < constPoolLen; i++) {
          sub.readU2() // index
          const ty = sub.readU1()
          sub.skip(basicTypeSize(ty, idSize))
        }
        // static fields
        const staticLen = sub.readU2()
        for (let i = 0; i < staticLen; i++) {
          sub.readId(idSize) // name
          const ty = sub.readU1()
          sub.skip(basicTypeSize(ty, idSize))
        }
        // instance fields
        const instLen = sub.readU2()
        for (let i = 0; i < instLen; i++) {
          sub.readId(idSize) // name
          sub.readU1() // type tag
        }
        break
      }
      case 0x21: {
        // INSTANCE_DUMP
        sub.readId(idSize) // obj id
        sub.readU4() // stack_trace
        const classObjId = sub.readId(idSize)
        const remaining = sub.readU4()
        sub.skip(remaining)
        const k = idKey(classObjId)
        counts.set(k, (counts.get(k) ?? 0) + 1)
        const sz = classSizeById.get(k) ?? remaining
        bytes.set(k, (bytes.get(k) ?? 0) + sz)
        break
      }
      case 0x22: {
        // OBJECT_ARRAY_DUMP
        sub.readId(idSize) // obj id
        sub.readU4() // stack
        const numEl = sub.readU4()
        sub.readId(idSize) // elem class id
        sub.skip(numEl * idSize)
        break
      }
      case 0x23: {
        // PRIMITIVE_ARRAY_DUMP
        sub.readId(idSize) // obj id
        sub.readU4() // stack
        const numEl = sub.readU4()
        const ty = sub.readU1()
        sub.skip(numEl * basicTypeSize(ty, idSize))
        break
      }
      default:
        // Android adds vendor-specific sub-records we don't care about.
        // Without knowing the length we can't recover; bail out of this
        // segment to avoid mis-decoding the rest.
        return
    }
  }
}

function normalizeClassName(raw: string): string {
  // Class names in HPROF use `/` separators and array shorthand. Convert
  // to a more readable Java form so the UI doesn't have to.
  let s = raw
  if (s.startsWith('[')) {
    let dims = 0
    while (s.startsWith('[')) {
      dims++
      s = s.slice(1)
    }
    if (s.startsWith('L') && s.endsWith(';')) s = s.slice(1, -1)
    s = s.replace(/\//g, '.')
    return s + '[]'.repeat(dims)
  }
  return s.replace(/\//g, '.')
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const heapDump: IpcHeapDump = async function (deviceId, pkg) {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)

  const pid = await resolvePid(deviceId, pkg)
  const ts = Date.now()
  const remotePath = `/data/local/tmp/${pkg}.${ts}.hprof`
  logger.info(`heapDump deviceId=${deviceId} pkg=${pkg} pid=${pid}`)

  // `am dumpheap` writes asynchronously. Older Android versions returned
  // immediately; newer ones block until the snapshot is written. We
  // tolerate either by polling for the file with `ls -l`.
  await shell(deviceId, `am dumpheap ${pid} ${remotePath}`)
  await waitForRemoteFile(deviceId, remotePath, 30_000)

  const hostDir = getUserDataPath(path.join('heap-dumps', deviceId))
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
  // Be polite to device storage even though /data/local/tmp gets cleaned up.
  try {
    await shell(deviceId, `rm -f ${remotePath}`)
  } catch (e) {
    logger.debug('rm remote hprof failed:', (e as Error).message)
  }

  const buf = await fs.readFile(hostPath)
  const { histogram, totalBytes } = parseHprof(buf)
  return { hprofPath: hostPath, histogram, totalBytes, capturedAt: ts }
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
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(`heap_dump_timeout: ${remotePath} did not appear`)
}

export const heapApi = { heapDump }

export function init(): void {
  handleEvent('heapDump', heapDump)
}
