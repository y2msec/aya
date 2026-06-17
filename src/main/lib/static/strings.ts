// §6.11 — string search across DEX + native libs of an APK.
//
// Implementation strategy:
//   * Native libs: shell out to `strings` (host binary) on each `.so`.
//     We don't bundle a Rust reimplementation; every dev OS ships it.
//   * DEX: parse the DEX string pool directly. The DEX format puts
//     string_ids_size + string_ids_off in the header (offsets 0x38 / 0x3c
//     for v035), each string_id is a single uint32 string_data_off into
//     a uleb128-prefixed MUTF-8 blob. We don't need a full DEX parser.
//
// `pattern` is a regex (case-sensitive by default; `ignoreCase` toggles
// the `i` flag). We hard-cap matches at 5000 per call to keep the response
// bounded.

import fs from 'fs-extra'
import os from 'node:os'
import { promisify } from 'util'
import { execFile as _execFile } from 'child_process'
import path from 'node:path'
import { assertValidApkPath } from './apkPull'
import { ayaError, ErrorKinds } from '../errors'

const execFile = promisify(_execFile)

export interface IStringMatch {
  source: string
  offset?: number
  string: string
}

const MAX_MATCHES = 5000

function compilePattern(p: string, ignoreCase?: boolean): RegExp {
  if (!p || p.length > 1024) {
    throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_apk_strings', 'pattern is required and ≤ 1024 chars')
  }
  try {
    return new RegExp(p, ignoreCase ? 'i' : '')
  } catch (e: any) {
    throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_apk_strings', `invalid pattern: ${e.message || e}`)
  }
}

// uleb128 decoder used by the DEX string-pool reader.
function readUleb128(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  let result = 0
  let shift = 0
  let cur = offset
  while (cur < buf.length) {
    const b = buf[cur++]
    result |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) return { value: result, nextOffset: cur }
    shift += 7
    if (shift > 28) break
  }
  return { value: result, nextOffset: cur }
}

/**
 * Read every string from one DEX file's string pool. Skips entries that
 * aren't valid MUTF-8 (rare; defensive).
 */
export function readDexStrings(buf: Buffer): string[] {
  if (buf.length < 0x70 || buf.toString('ascii', 0, 3) !== 'dex') return []
  // u32 little-endian
  const sidsSize = buf.readUInt32LE(0x38)
  const sidsOff = buf.readUInt32LE(0x3c)
  if (sidsOff + sidsSize * 4 > buf.length) return []
  const out: string[] = []
  for (let i = 0; i < sidsSize; i++) {
    const dataOff = buf.readUInt32LE(sidsOff + i * 4)
    if (dataOff >= buf.length) continue
    const { value: charLen, nextOffset } = readUleb128(buf, dataOff)
    // charLen is the count in MUTF-8 *characters*; the encoded length is
    // unknown without scanning to the NUL terminator. The MUTF-8 strings
    // are NUL-terminated, so we just scan for the next 0x00.
    let end = nextOffset
    while (end < buf.length && buf[end] !== 0) end++
    try {
      // MUTF-8 ≈ UTF-8 modulo NUL encoding; for the search use case this is
      // close enough — anyone wanting exact MUTF-8 can use the raw search.
      out.push(buf.slice(nextOffset, end).toString('utf8'))
    } catch {
      /* skip malformed */
    }
    void charLen
  }
  return out
}

export type StringSearchKind = 'native' | 'dex' | 'resources' | 'all'

export async function apkStrings(
  apkPath: string,
  pattern: string,
  opts: { kind?: StringSearchKind; ignoreCase?: boolean; limit?: number } = {}
): Promise<IStringMatch[]> {
  assertValidApkPath(apkPath)
  const re = compilePattern(pattern, opts.ignoreCase)
  const kind = opts.kind ?? 'all'
  const limit = Math.max(1, Math.min(MAX_MATCHES, Math.floor(opts.limit ?? 1000)))

  const out: IStringMatch[] = []

  // List APK entries via `unzip -l`. Same regex change as jadx.ts:
  // macOS `unzip` defaults to MM-DD-YYYY; GNU Info-ZIP defaults to
  // YYYY-MM-DD. Don't try to match the exact format — just grab the
  // entry path at the end of each line. The previous YYYY-MM-DD-only
  // regex matched ZERO entries on macOS, which is why
  // `aya_apk_strings` (and therefore the Find Usage tab) returned no
  // results regardless of the search pattern.
  const { stdout } = await execFile('unzip', ['-l', apkPath], {
    maxBuffer: 64 * 1024 * 1024,
  })
  const lines = stdout.split(/\r?\n/)
  const entries: string[] = []
  for (const raw of lines) {
    const m = /^\s*\d+\s+[\d-]+\s+\d{1,2}:\d{2}\s+(.+)$/.exec(raw)
    if (m && !m[1].endsWith('/')) entries.push(m[1])
  }

  // §4-fix — cap the number of entries we'll process per call. Real APKs
  // ship single-digit DEX files and a handful of .so per ABI; anything
  // higher is pathological / hostile and would force us to spawn one
  // unzip child per entry.
  const MAX_DEX = 32
  const MAX_SO = 64
  let dexScanned = 0
  let soScanned = 0

  // DEX scan.
  if (kind === 'dex' || kind === 'all') {
    for (const e of entries) {
      if (out.length >= limit) break
      if (!/^classes\d*\.dex$/.test(e)) continue
      if (dexScanned++ >= MAX_DEX) break
      const { stdout: bin } = await execFile('unzip', ['-p', apkPath, e], {
        encoding: 'buffer' as any,
        maxBuffer: 256 * 1024 * 1024,
      })
      // execFile with encoding:'buffer' returns Buffer regardless of TS types.
      const buf = bin as unknown as Buffer
      const strings = readDexStrings(buf)
      for (const s of strings) {
        if (re.test(s)) {
          out.push({ source: e, string: s })
          if (out.length >= limit) break
        }
      }
    }
  }

  // §6.2-fix — Resources scan. The DEX scan only covers strings the
  // app references from code. User-facing strings (URLs, error
  // messages, API endpoints) often live exclusively in
  // `res/values*/strings.xml` and other resource XML, plus
  // `assets/`, `kotlin/`, and free-standing text files. Previously
  // these were unreachable from the search tab.
  if (kind === 'resources' || kind === 'all') {
    let resScanned = 0
    const MAX_RES = 200
    for (const e of entries) {
      if (out.length >= limit) break
      if (resScanned >= MAX_RES) break
      // Skip the ones the other branches handle.
      if (/^classes\d*\.dex$/.test(e)) continue
      if (/^lib\/.*\.so$/.test(e)) continue
      // Skip obvious binary asset families. Real APKs put lots of
      // images under `res/drawable*/` — opening each one would burn
      // most of our 200-entry budget.
      if (/\.(png|jpe?g|webp|gif|bmp|ttf|otf|woff2?|m4a|mp3|mp4|aac|webm|wav|ogg)$/i.test(e)) continue
      // The aapt2-encoded binary AndroidManifest.xml + ARSC table
      // aren't readable as plain text. We treat them via the manifest
      // and resource-table tools instead.
      if (e === 'AndroidManifest.xml' || e === 'resources.arsc') continue
      resScanned++
      try {
        const { stdout: bin } = await execFile('unzip', ['-p', apkPath, e], {
          encoding: 'buffer' as any,
          maxBuffer: 16 * 1024 * 1024,
        })
        const buf = bin as unknown as Buffer
        // NUL-heavy buffers are binary — skip rather than feeding
        // megabytes of garbage to the regex engine.
        if (looksBinary(buf)) continue
        const text = buf.toString('utf8')
        for (const line of text.split(/\r?\n/)) {
          if (re.test(line)) {
            // Cap individual matches so a giant minified JS line
            // doesn't blow the response budget.
            const trimmed = line.length > 512 ? line.slice(0, 512) + '…' : line
            out.push({ source: e, string: trimmed.trim() })
            if (out.length >= limit) break
          }
        }
      } catch {
        // Some entries (encrypted / compressed-only assets) fail to
        // extract; skipping them is correct.
      }
    }
  }

  // Native libs scan.
  if (kind === 'native' || kind === 'all') {
    for (const e of entries) {
      if (out.length >= limit) break
      if (!/^lib\/.*\.so$/.test(e)) continue
      if (soScanned++ >= MAX_SO) break
      // Extract the .so to a tempfile so the host's `strings` can read it.
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aya-str-'))
      const tmpPath = path.join(tmpDir, path.basename(e))
      try {
        const { stdout: bin } = await execFile('unzip', ['-p', apkPath, e], {
          encoding: 'buffer' as any,
          maxBuffer: 256 * 1024 * 1024,
        })
        await fs.writeFile(tmpPath, bin as unknown as Buffer)
        const { stdout: strs } = await execFile('strings', [tmpPath], {
          maxBuffer: 256 * 1024 * 1024,
        })
        for (const s of strs.split('\n')) {
          if (s && re.test(s)) {
            out.push({ source: e, string: s })
            if (out.length >= limit) break
          }
        }
      } catch {
        /* skip lib on extraction failure */
      } finally {
        await fs.remove(tmpDir).catch(() => {})
      }
    }
  }

  return out
}

function looksBinary(buf: Buffer): boolean {
  // ≥ 1% NUL bytes in the first 4 KiB → treat as binary.
  const slice = buf.subarray(0, 4096)
  if (slice.length === 0) return false
  let nuls = 0
  for (let i = 0; i < slice.length; i++) if (slice[i] === 0) nuls++
  return nuls / slice.length >= 0.01
}
