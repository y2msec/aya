// Native (`.so`) extraction from an APK.
//
// APKs store native libraries under `lib/<abi>/*.so`. We enumerate them with
// `unzip -l` (parsed via fileTree below — but we replicate the small bit we
// need here so this module stays small and self-contained), then on demand
// extract a single `.so` to a temp dir and run `nm -D` to dump exported and
// imported symbols.
//
// `nm` is preferred (BSD/macOS, GNU/Linux, llvm-nm all share enough flags).
// `readelf -s` is a future fallback.

import fs from 'fs-extra'
import path from 'path'
import os from 'os'
import { createHash } from 'crypto'
import { runTool } from './toolchain'
import { assertValidApkPath } from './apkPull'
import { listZipEntries, extractZipEntryToFile } from './fileTree'
import type { IApkNativeLib } from 'common/types'

// `lib/<abi>/...so` with strict ABI / filename charsets.
const LIB_RE = /^lib\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.+-]+\.so)$/

export async function apkNativeLibs(apkPath: string): Promise<IApkNativeLib[]> {
  assertValidApkPath(apkPath)
  const entries = await listZipEntries(apkPath)
  const out: IApkNativeLib[] = []
  for (const e of entries) {
    const m = LIB_RE.exec(e.path)
    if (!m) continue
    const abi = m[1]
    // To compute sha256 cheaply we'd need to extract; deferred to fileTree's
    // own pass. We replicate via a streamed extract+hash to avoid double work
    // on later asset-read calls.
    const sha256 = await sha256OfZipEntry(apkPath, e.path)
    out.push({ abi, path: e.path, bytes: e.size, sha256 })
  }
  return out
}

async function sha256OfZipEntry(apkPath: string, innerPath: string): Promise<string> {
  // Extract to a small temp file so we don't blow up memory on giant .so
  // files, then hash from disk.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aya-so-'))
  try {
    const dest = path.join(tmp, path.basename(innerPath))
    await extractZipEntryToFile(apkPath, innerPath, dest)
    return await sha256File(dest)
  } finally {
    await fs.remove(tmp).catch(() => undefined)
  }
}

async function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('data', (chunk) => h.update(chunk))
    s.on('end', () => resolve(h.digest('hex')))
    s.on('error', reject)
  })
}

/**
 * `nm -D` (dynamic symbols) on a single library extracted from the APK.
 * Symbols flagged `U` are imports; everything else with a non-undefined
 * section letter is treated as an export (`T`, `R`, `D`, `B`, `W`, …).
 */
export async function apkNativeSymbols(
  apkPath: string,
  libPath: string
): Promise<{ exported: string[]; imported: string[] }> {
  assertValidApkPath(apkPath)
  if (!LIB_RE.test(libPath)) {
    throw new Error('libPath must match lib/<abi>/<file>.so')
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'aya-so-'))
  try {
    const dest = path.join(tmp, path.basename(libPath))
    await extractZipEntryToFile(apkPath, libPath, dest)
    const { stdout } = await runTool('nm', ['-D', '--defined-only', dest], {
      maxBuffer: 64 * 1024 * 1024,
    }).catch(async (e: Error) => {
      // BSD nm doesn't know `--defined-only`. Retry plain `nm -D`.
      void e
      return runTool('nm', ['-D', dest], { maxBuffer: 64 * 1024 * 1024 })
    })
    const { stdout: allOut } = await runTool('nm', ['-D', dest], {
      maxBuffer: 64 * 1024 * 1024,
    })
    const exported = parseNmExports(stdout)
    const imported = parseNmImports(allOut)
    return { exported, imported }
  } finally {
    await fs.remove(tmp).catch(() => undefined)
  }
}

const NM_LINE_RE = /^([0-9a-fA-F]+)?\s*([A-Za-z?])\s+(.+)$/

export function parseNmExports(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = NM_LINE_RE.exec(line)
    if (!m) continue
    // Capital letters are global exports (T, R, D, B, W, V, A). 'U' is
    // undefined (an import). Lowercase = local; skip.
    const sym = m[2]
    if (sym === 'U' || sym === sym.toLowerCase()) continue
    out.push(m[3])
  }
  return out
}

export function parseNmImports(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = NM_LINE_RE.exec(line)
    if (!m) continue
    if (m[2] !== 'U') continue
    out.push(m[3])
  }
  return out
}
