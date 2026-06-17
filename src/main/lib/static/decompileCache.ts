// §2.4 efficiency — "warm jadx" via a disk-backed decompile cache.
//
// jadx's CLI has no REPL / stdin-driven mode, so we can't literally keep a
// jadx process between calls. The cheapest equivalent is a per-(apkPath,
// mtime, fqn) cache of decompiled source: once a class has been decompiled,
// reopening it costs a file read instead of a fresh jadx invocation. Cache
// lives under `<userData>/apk-cache/<pkg>/_decompile/<sha>.java`.
//
// We also expose a `decompileBatch` operation that lets the renderer
// prefetch a small window of classes around the currently-selected one,
// taking advantage of jadx's startup cost being amortised over N classes.
// (One JVM warm-up, N `--single-class` invocations run in parallel inside
// a concurrency-bounded pool.)
//
// Invalidation is automatic: the key includes the APK's mtime, so re-
// pulling an APK retires its prior cache entries — the disk just grows a
// new set of files alongside the old ones. We don't currently GC the old
// entries; that's tracked as a follow-up.

import path from 'node:path'
import os from 'node:os'
import fs from 'fs-extra'
import { createHash } from 'node:crypto'
import { runTool } from './toolchain'
import { assertValidFqn } from './jadx'
import { assertValidApkPath } from './apkPull'
import log from 'share/common/log'

const logger = log('static/decompileCache')

/**
 * Concurrent jadx invocations. We deliberately keep this LOW (1) because:
 *   * Each jadx invocation reads the full APK from disk. N parallel
 *     invocations thrash the disk and each take ~Nx longer than serial.
 *   * Parallel JVM startup × N starves the foreground "user just clicked
 *     a class" decompile that goes through the same `inflight` map.
 * Serial prefetch with foreground priority is the right default; the
 * cache hit on subsequent clicks is what gives us the perceived speed.
 */
const BATCH_CONCURRENCY = 1

interface CacheCoords {
  apkPath: string
  mtimeMs: number
  fqn: string
}

function cacheKeyHash(c: CacheCoords): string {
  // SHA-256 of (apkPath + mtimeMs + fqn). We don't put the fqn directly in
  // the filename because FQNs like `com.foo.Bar$Inner` contain `$` and `.`
  // which are fine on every modern filesystem but make grep-by-filename
  // surprising. The on-disk neighbour `<sha>.fqn` carries the original
  // FQN for debuggability.
  return createHash('sha256')
    .update(c.apkPath)
    .update('\0')
    .update(String(c.mtimeMs))
    .update('\0')
    .update(c.fqn)
    .digest('hex')
}

/**
 * Per-apk-dir cache root. We sit alongside `base.apk` so removing an APK's
 * cache directory wipes the decompile cache for free, and so on-disk
 * inspection of the cache is per-package.
 *
 * `apkPath` is validated by the caller (assertValidApkPath) before we ever
 * see it, so we trust it for path joining here.
 */
function cacheRoot(apkPath: string): string {
  // `apkPath` has already passed `assertValidApkPath` (which enforces the
  // `apk-cache/` prefix). We sit directly under the package directory.
  const dir = path.dirname(apkPath)
  return path.join(dir, '_decompile')
}

async function readCache(c: CacheCoords): Promise<string | null> {
  const root = cacheRoot(c.apkPath)
  const file = path.join(root, cacheKeyHash(c) + '.java')
  try {
    return await fs.readFile(file, 'utf-8')
  } catch {
    return null
  }
}

async function writeCache(c: CacheCoords, java: string): Promise<void> {
  const root = cacheRoot(c.apkPath)
  try {
    await fs.ensureDir(root)
    const sha = cacheKeyHash(c)
    // Write the source + a sibling `.fqn` marker so a human reading the
    // cache directory can map back from filename to class.
    await fs.writeFile(path.join(root, sha + '.java'), java)
    await fs.writeFile(path.join(root, sha + '.fqn'), c.fqn).catch(() => {})
  } catch (e) {
    // Cache writes are best-effort; never block a decompile on disk failure.
    logger.warn('decompile cache write failed', e as Error)
  }
}

async function coords(apkPath: string, fqn: string): Promise<CacheCoords> {
  const st = await fs.stat(apkPath)
  return { apkPath, mtimeMs: st.mtimeMs, fqn }
}

/**
 * Spawn jadx for a single class. Reused by both the single-class API
 * (when the cache misses) and the batch API (parallelised).
 */
async function spawnSingle(apkPath: string, fqn: string): Promise<string | null> {
  assertValidApkPath(apkPath)
  assertValidFqn(fqn)
  // We need a per-call output dir because jadx writes into it and we don't
  // want two parallel invocations clobbering each other's `sources/` trees.
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aya-jadx-'))
  try {
    // §5-fix — no silencing flag. `--quiet` (jadx 1.5+) swallowed real
    // error output (e.g. "Input class not found"), making genuine
    // failures look identical to mysterious exit-1s. `--no-progress`
    // (jadx 1.4) was removed in 1.5. Without a flag we get progress-bar
    // noise on stderr, which we ignore — `runTool` reads stdout only
    // and the output file lives in `outDir`.
    await runTool(
      'jadx',
      ['--single-class', fqn, '-d', outDir, apkPath],
      { maxBuffer: 256 * 1024 * 1024 }
    )
    const outerFqn = fqn.split('$')[0]
    const relPath = outerFqn.replace(/\./g, '/') + '.java'
    const sourcesRoot = path.join(outDir, 'sources')
    const candidate = path.join(sourcesRoot, relPath)
    if (await fs.pathExists(candidate)) {
      return await fs.readFile(candidate, 'utf-8')
    }
    const target = path.basename(relPath)
    const found = await findFirst(sourcesRoot, target)
    if (found) return await fs.readFile(found, 'utf-8')
    return null
  } finally {
    await fs.remove(outDir).catch((e) =>
      logger.warn('failed to remove jadx tmpdir', e as Error)
    )
  }
}

async function findFirst(root: string, filename: string): Promise<string | null> {
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: string[]
    try { entries = await fs.readdir(dir) } catch { continue }
    for (const name of entries) {
      const full = path.join(dir, name)
      let st
      try { st = await fs.stat(full) } catch { continue }
      if (st.isDirectory()) stack.push(full)
      else if (st.isFile() && name === filename) return full
    }
  }
  return null
}

/**
 * Public read path used by `apkClassDecompile` after Phase 2.
 * - On hit:  read from disk (sub-millisecond).
 * - On miss: spawn jadx, populate the cache, return the source.
 *
 * In-flight deduplication: if the same (apk, fqn) is requested twice in
 * parallel — common during renderer prefetching — only one jadx process
 * runs, and both callers await the same Promise.
 */
const inflight = new Map<string, Promise<string>>()

export async function decompileWithCache(
  apkPath: string,
  fqn: string
): Promise<{ java: string }> {
  const c = await coords(apkPath, fqn)
  const hit = await readCache(c)
  if (hit !== null) return { java: hit }

  const dedupeKey = cacheKeyHash(c)
  const existing = inflight.get(dedupeKey)
  if (existing) return { java: await existing }

  const promise = (async () => {
    const java = await spawnSingle(apkPath, fqn)
    if (java === null) {
      throw new Error(`jadx produced no java file for ${fqn}`)
    }
    await writeCache(c, java)
    return java
  })()
    .finally(() => inflight.delete(dedupeKey))
  inflight.set(dedupeKey, promise)
  return { java: await promise }
}

/**
 * Decompile a batch of FQNs against one APK. Each class is consulted in
 * the cache first; on miss we spawn jadx with `BATCH_CONCURRENCY`
 * parallel single-class invocations. The result map preserves caller
 * order; entries whose decompile failed appear with `error` instead of
 * `java`.
 *
 * This is what `aya_apk_decompile_batch` exposes — it lets a UI client
 * prefetch the next N classes the user is likely to click, paying jadx's
 * JVM startup cost once for the batch rather than once per click.
 */
export interface IBatchEntry {
  fqn: string
  java?: string
  error?: string
  cached: boolean
}

export async function decompileBatchWithCache(
  apkPath: string,
  fqns: string[]
): Promise<IBatchEntry[]> {
  assertValidApkPath(apkPath)
  if (!Array.isArray(fqns)) {
    throw new Error('fqns must be an array')
  }
  if (fqns.length > 100) {
    // Bound the work a single batch call can request. 100 classes × ~3s
    // sequential = ~300s; with concurrency 3 that's ~100s, still bounded.
    throw new Error('batch size capped at 100')
  }
  for (const f of fqns) assertValidFqn(f)

  // Read existing mtime once so every entry uses the same cache version.
  const st = await fs.stat(apkPath)
  const mtimeMs = st.mtimeMs

  // Stage 1: synchronous cache reads.
  const out: IBatchEntry[] = new Array(fqns.length)
  const misses: number[] = []
  await Promise.all(
    fqns.map(async (fqn, i) => {
      const hit = await readCache({ apkPath, mtimeMs, fqn })
      if (hit !== null) {
        out[i] = { fqn, java: hit, cached: true }
      } else {
        misses.push(i)
      }
    })
  )

  // Stage 2: bounded-parallel jadx invocations for the misses. We
  // implement the pool with a simple `runningIndex` ratchet rather than
  // pulling in a dependency.
  if (misses.length === 0) return out
  let nextIdx = 0
  const workers: Promise<void>[] = []
  for (let w = 0; w < Math.min(BATCH_CONCURRENCY, misses.length); w++) {
    workers.push(
      (async () => {
        while (true) {
          const i = nextIdx++
          if (i >= misses.length) return
          const slot = misses[i]
          const fqn = fqns[slot]
          try {
            const { java } = await decompileWithCache(apkPath, fqn)
            out[slot] = { fqn, java, cached: false }
          } catch (e: any) {
            out[slot] = { fqn, error: e?.message || String(e), cached: false }
          }
        }
      })()
    )
  }
  await Promise.all(workers)
  return out
}
