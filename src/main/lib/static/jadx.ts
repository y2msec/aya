// DEX-level introspection:
//
//   apkClasses(apkPath)                      reads each `classes*.dex`
//                                            directly and enumerates the
//                                            `class_defs` table. Doesn't
//                                            invoke jadx at all.
//
//   apkClassDecompile(apkPath, fqn)          shells out to
//                                            `jadx --single-class FQN -d <tmp>`
//                                            via the disk-backed cache.
//                                            Cache lives in
//                                            `<apk-cache>/<pkg>/_decompile/`.
//
// We do NOT call `jadx -d <out> <apk>` (full decompile) — that runs for
// minutes on real apps and we want every surface here to be on-demand
// and bounded. We also no longer use `jadx --list-classes` — it was
// removed in jadx 1.5.

import { execFile as _execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { assertValidApkPath } from './apkPull'
import { readDexClasses } from './_dexClasses'
import log from 'share/common/log'
import type { IApkClassEntry } from 'common/types'

const execFile = promisify(_execFile)
// Static-import the cache layer. There IS a circular reference here —
// `decompileCache.ts` imports `assertValidFqn` from this file — but it's
// a function declaration (hoisted) so ESM's partial-module-resolution
// rule reaches a fixed point on first load. Avoid dynamic `import()`
// here: it would trigger Rollup code-splitting of the main-process
// bundle, which Electron's `dist/main/index.js` loader doesn't
// accommodate.
import {
  decompileWithCache,
  decompileBatchWithCache,
} from './decompileCache'

const logger = log('static/jadx')

import { parseJadxVersion, assertValidFqn, FQN_RE } from './_jadxVersion'
export { parseJadxVersion, assertValidFqn }

/**
 * §4.6 — `apkClasses` accepts an optional `{pattern, limit}` filter so the
 * MCP `aya_apk_classes` tool can avoid returning a multi-MB class list when
 * the caller only wants a few matches. `pattern` is a regex compiled with
 * the `i` flag; an invalid regex raises a typed bad_request error so
 * callers can recover instead of getting a generic JS regex error.
 */
const MAX_CLASS_LIMIT = 50_000

export async function apkClasses(
  apkPath: string,
  opts: { pattern?: string; limit?: number } = {}
): Promise<IApkClassEntry[]> {
  assertValidApkPath(apkPath)
  let re: RegExp | null = null
  if (opts.pattern) {
    if (opts.pattern.length > 512) {
      // Defence-in-depth: refuse pathological regex literals before V8 spends
      // time compiling them. Real class-name patterns are short.
      throw Object.assign(new Error('pattern too long'), { kind: 'bad_request' })
    }
    try {
      re = new RegExp(opts.pattern, 'i')
    } catch (e: any) {
      throw Object.assign(new Error(`invalid pattern: ${e.message || e}`), {
        kind: 'bad_request',
      })
    }
  }
  const limit = Math.max(
    1,
    Math.min(MAX_CLASS_LIMIT, Math.floor(opts.limit ?? MAX_CLASS_LIMIT))
  )

  // §5-fix — jadx 1.5.x removed `--list-classes` entirely (we discovered
  // this when users on the current Homebrew jadx hit `exit 1` with no
  // stderr because `--quiet` was swallowing the "Unknown option" error).
  // Read the DEX `class_defs` table directly instead. Same output shape;
  // no JVM startup; no dependence on jadx's flag surface.
  const dexEntries = await listDexEntries(apkPath)
  if (dexEntries.length === 0) return []

  const out: IApkClassEntry[] = []
  for (const dexName of dexEntries) {
    if (out.length >= limit) break
    let buf: Buffer
    try {
      const result = await execFile('unzip', ['-p', apkPath, dexName], {
        encoding: 'buffer' as any,
        maxBuffer: 256 * 1024 * 1024,
      })
      buf = result.stdout as unknown as Buffer
    } catch (e) {
      logger.warn(`failed to read ${dexName} from ${apkPath}:`, e as Error)
      continue
    }
    const classes = readDexClasses(buf)
    for (const c of classes) {
      if (re && !re.test(c.fqn)) continue
      // Skip obviously-bogus FQNs (defence-in-depth — the DEX parser
      // already restricts to `Lpkg/Class;` shape but a hostile DEX with
      // valid-looking ASCII garbage could slip through).
      if (!FQN_RE.test(c.fqn)) continue
      const entry: IApkClassEntry = { fqn: c.fqn, dex: dexName }
      if (c.methodCount !== undefined) entry.methodCount = c.methodCount
      out.push(entry)
      if (out.length >= limit) break
    }
  }
  return out
}

/**
 * Enumerate `classes*.dex` entries in the APK via `unzip -l`. We use the
 * same `unzip` binary `apkFileTree.ts` resolves through the toolchain so
 * the spawn is one Node-side `execFile` away.
 */
async function listDexEntries(apkPath: string): Promise<string[]> {
  const { stdout } = await execFile('unzip', ['-l', apkPath], {
    maxBuffer: 64 * 1024 * 1024,
  })
  // `unzip -l` lines end with the entry path. The exact whitespace and
  // date format vary across platforms (macOS uses `MM-DD-YYYY` by
  // default; Info-ZIP defaults vary). Rather than trying to match the
  // whole line, scan for a trailing `classes*.dex` after at least one
  // whitespace separator. Defensively exclude paths with `/` so we
  // don't match `assets/classes.dex`-style decoys.
  const out: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const m = /\s(classes\d*\.dex)\s*$/.exec(line)
    if (m) out.push(m[1])
  }
  // Sort so `classes.dex` comes before `classes2.dex` etc. and dedup
  // in case unzip somehow listed an entry twice.
  out.sort((a, b) => {
    const na = parseInt(a.replace(/[^\d]/g, ''), 10) || 1
    const nb = parseInt(b.replace(/[^\d]/g, ''), 10) || 1
    return na - nb
  })
  return Array.from(new Set(out))
}

/**
 * Decompile a single class. Routes through the §2.4 decompile cache so
 * the first visit pays the jadx spawn cost (5–15 s on a moderate APK)
 * and every subsequent visit is a file read (~1 ms). The cache is keyed
 * by `(apkPath, mtimeMs, fqn)`, so re-pulling the APK retires its
 * entries automatically.
 */
export async function apkClassDecompile(
  apkPath: string,
  fqn: string
): Promise<{ java: string }> {
  assertValidApkPath(apkPath)
  assertValidFqn(fqn)
  // `decompileCache` does the inflight-dedup, cache lookup, jadx spawn,
  // and cache write. We keep `apkClassDecompile`'s public signature
  // unchanged so callers don't need to know about the cache.
  return decompileWithCache(apkPath, fqn)
}

// `apkClassDecompileBatch` — public surface for `aya_apk_decompile_batch`.
// Pre-warms the cache for a list of FQNs in one bounded-concurrency
// sweep, amortising jadx's JVM startup over N classes. Used by the
// renderer to idle-prefetch around the currently-selected class.
export async function apkClassDecompileBatch(
  apkPath: string,
  fqns: string[]
): Promise<Array<{ fqn: string; java?: string; error?: string; cached: boolean }>> {
  assertValidApkPath(apkPath)
  return decompileBatchWithCache(apkPath, fqns)
}
