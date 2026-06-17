// File-tree inspection of an APK.
//
// `unzip -l <apk>` prints, after a header / trailer, lines of the form:
//
//   Archive:  /path/to/sample.apk
//     Length      Date    Time    Name
//   ---------  ---------- -----   ----
//        1234  2024-03-01 10:00   AndroidManifest.xml
//        ...
//   ---------                     -------
//     1234567                     78 files
//
// We parse the body lines (lines between the `----` separators) and compute
// a SHA-256 over every entry by piping `unzip -p <apk> <entry>` through a
// streaming hasher. The hash work is heavy on large APKs, so we cap
// concurrency and skip directory entries.

import fs from 'fs-extra'
import path from 'path'
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { runTool, resolveTool } from './toolchain'
import { assertValidApkPath } from './apkPull'
import type { IApkFileEntry } from 'common/types'

interface RawEntry {
  size: number
  path: string
}

export function parseUnzipList(text: string): RawEntry[] {
  const out: RawEntry[] = []
  let inBody = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '')
    if (/^-{5,}/.test(line)) {
      inBody = !inBody
      continue
    }
    if (!inBody) continue
    // Format: <size> <date> <time> <name>
    const m = /^\s*(\d+)\s+\S+\s+\S+\s+(.+?)\s*$/.exec(line)
    if (!m) continue
    const size = Number(m[1])
    const name = m[2]
    if (name.endsWith('/')) continue // directory
    out.push({ size, path: name })
  }
  return out
}

export async function listZipEntries(apkPath: string): Promise<RawEntry[]> {
  assertValidApkPath(apkPath)
  const { stdout } = await runTool('unzip', ['-l', apkPath], {
    maxBuffer: 128 * 1024 * 1024,
  })
  return parseUnzipList(stdout)
}

const EXT_MIME: Record<string, string> = {
  '.xml': 'application/xml',
  '.dex': 'application/x-dex',
  '.so': 'application/x-sharedlib',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
  '.apk': 'application/vnd.android.package-archive',
  '.pem': 'application/x-pem-file',
  '.cer': 'application/pkix-cert',
  '.proto': 'text/plain',
}

function mimeFor(p: string): string {
  const ext = path.extname(p).toLowerCase()
  return EXT_MIME[ext] || 'application/octet-stream'
}

/** Pipe `unzip -p <apk> <innerPath>` to a streaming sha256 hasher. */
async function sha256Entry(apkPath: string, innerPath: string): Promise<string> {
  const { bin, prefixArgs } = await resolveTool('unzip')
  return new Promise((resolve, reject) => {
    const cp = spawn(bin, [...prefixArgs, '-p', apkPath, innerPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const h = createHash('sha256')
    let errBuf = ''
    cp.stderr?.on('data', (chunk) => {
      errBuf += chunk.toString()
      if (errBuf.length > 4096) errBuf = errBuf.slice(-4096)
    })
    cp.stdout.on('data', (chunk: Buffer) => h.update(chunk))
    cp.stdout.on('end', () => {
      // do nothing — wait for exit
    })
    cp.on('error', reject)
    cp.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`unzip -p exited ${code}: ${errBuf.trim()}`))
      } else {
        resolve(h.digest('hex'))
      }
    })
  })
}

const HASH_CONCURRENCY = 8

export async function apkFileTree(apkPath: string): Promise<IApkFileEntry[]> {
  assertValidApkPath(apkPath)
  const entries = await listZipEntries(apkPath)
  const out: IApkFileEntry[] = new Array(entries.length)

  let cursor = 0
  async function worker() {
    while (true) {
      const i = cursor++
      if (i >= entries.length) return
      const e = entries[i]
      let sha = ''
      try {
        sha = await sha256Entry(apkPath, e.path)
      } catch {
        // Leave hash empty if a specific entry fails; do not abort the tree.
      }
      out[i] = {
        path: e.path,
        size: e.size,
        sha256: sha,
        mime: mimeFor(e.path),
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(HASH_CONCURRENCY, entries.length) }, () => worker())
  )
  return out
}

const MAX_ASSET_BYTES = 32 * 1024 * 1024

export async function apkAssetRead(
  apkPath: string,
  innerPath: string
): Promise<{ base64: string; size: number }> {
  assertValidApkPath(apkPath)
  if (typeof innerPath !== 'string' || innerPath.length === 0) {
    throw new Error('invalid asset path')
  }
  if (innerPath.includes('..') || innerPath.startsWith('/')) {
    throw new Error('asset path must be a relative zip entry')
  }
  if (innerPath.length > 1024) {
    throw new Error('asset path too long')
  }

  const { bin, prefixArgs } = await resolveTool('unzip')
  return new Promise((resolve, reject) => {
    const cp = spawn(bin, [...prefixArgs, '-p', apkPath, innerPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let total = 0
    let err = ''
    cp.stderr?.on('data', (c) => {
      err += c.toString()
      if (err.length > 4096) err = err.slice(-4096)
    })
    cp.stdout.on('data', (c: Buffer) => {
      total += c.length
      if (total > MAX_ASSET_BYTES) {
        cp.kill('SIGKILL')
        reject(
          new Error(
            `asset exceeds maximum size of ${MAX_ASSET_BYTES} bytes (got ${total})`
          )
        )
        return
      }
      chunks.push(c)
    })
    cp.on('error', reject)
    cp.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`unzip -p exited ${code}: ${err.trim()}`))
        return
      }
      const buf = Buffer.concat(chunks, total)
      resolve({ base64: buf.toString('base64'), size: buf.length })
    })
  })
}

/**
 * Extract a single zip entry to a host file. Used by nativeLibs to avoid
 * buffering big `.so` blobs in memory. The destination directory must
 * already exist.
 */
export async function extractZipEntryToFile(
  apkPath: string,
  innerPath: string,
  destFile: string
): Promise<void> {
  const { bin, prefixArgs } = await resolveTool('unzip')
  await new Promise<void>((resolve, reject) => {
    const cp = spawn(bin, [...prefixArgs, '-p', apkPath, innerPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const ws = fs.createWriteStream(destFile)
    let err = ''
    cp.stderr?.on('data', (c) => {
      err += c.toString()
      if (err.length > 4096) err = err.slice(-4096)
    })
    cp.stdout.pipe(ws)
    cp.on('error', reject)
    ws.on('error', reject)
    cp.on('close', (code) => {
      ws.end()
      if (code !== 0) {
        reject(new Error(`unzip -p exited ${code}: ${err.trim()}`))
      } else {
        resolve()
      }
    })
  })
}
