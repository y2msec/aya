// §2.1 efficiency — APK metadata cache, keyed by (apkPath, mtime).
//
// The Static Analysis UI tab (§9) navigates between Manifest / Classes /
// Native / Signing sub-tabs; each spawn of `jadx`, `aapt2`, or `apksigner`
// against a moderate APK costs 2–15 seconds. Without caching the user
// pays that cost every sub-tab switch.
//
// Invalidation: keyed on `mtimeMs` so re-pulling the APK (which rewrites
// the file in `apk-cache/<pkg>/base.apk` with a fresh mtime) automatically
// busts every entry. We also LRU-cap the cache so a session that opens
// many APKs doesn't pin all of them in memory.

import fs from 'fs-extra'

const CACHE_CAPACITY = 16

interface CacheKey {
  apkPath: string
  mtimeMs: number
}

interface CacheEntry<T> {
  key: CacheKey
  value: Promise<T>
  /** Monotonic insertion id used for LRU eviction. */
  rank: number
}

let rankCounter = 0

class ApkCache<T> {
  private entries = new Map<string, CacheEntry<T>>()

  private keyOf(k: CacheKey): string {
    return `${k.apkPath}@${k.mtimeMs}`
  }

  get(k: CacheKey): Promise<T> | null {
    const hit = this.entries.get(this.keyOf(k))
    if (!hit) return null
    // Touch — bump rank so it survives the next eviction sweep.
    hit.rank = ++rankCounter
    return hit.value
  }

  put(k: CacheKey, value: Promise<T>): Promise<T> {
    const slot: CacheEntry<T> = { key: k, value, rank: ++rankCounter }
    this.entries.set(this.keyOf(k), slot)
    // Eviction: drop oldest-rank entries until we're back under cap.
    while (this.entries.size > CACHE_CAPACITY) {
      let victimKey = ''
      let victimRank = Number.POSITIVE_INFINITY
      for (const [key, ent] of this.entries) {
        if (ent.rank < victimRank) {
          victimRank = ent.rank
          victimKey = key
        }
      }
      if (victimKey) this.entries.delete(victimKey)
      else break
    }
    return value
  }

  /** Test hook — drop everything. */
  clear() {
    this.entries.clear()
  }
}

const caches = new Map<string, ApkCache<any>>()

function cacheFor<T>(tag: string): ApkCache<T> {
  let c = caches.get(tag) as ApkCache<T> | undefined
  if (!c) {
    c = new ApkCache<T>()
    caches.set(tag, c)
  }
  return c
}

/**
 * Memoise `compute(apkPath)` keyed on (apkPath, mtime). Returns the cached
 * Promise on hit so concurrent callers share one in-flight computation.
 * On compute failure we DO NOT cache the rejection — the next call gets
 * to retry. That matches the existing toolchain-resolver behaviour.
 */
export async function memoApk<T>(
  tag: string,
  apkPath: string,
  compute: () => Promise<T>
): Promise<T> {
  let mtimeMs = 0
  try {
    const st = await fs.stat(apkPath)
    mtimeMs = st.mtimeMs
  } catch {
    // File missing — let the compute call surface the real error.
    return compute()
  }
  const cache = cacheFor<T>(tag)
  const k = { apkPath, mtimeMs }
  const hit = cache.get(k)
  if (hit) return hit
  const fresh = compute().catch((e) => {
    // Negative caching is a footgun for transient errors. Drop the slot
    // so the next call retries.
    const slot = (cache as any).entries.get(`${apkPath}@${mtimeMs}`)
    if (slot && slot.value === fresh) {
      ;(cache as any).entries.delete(`${apkPath}@${mtimeMs}`)
    }
    throw e
  })
  return cache.put(k, fresh)
}

/** Test hook — drop everything. */
export function _resetApkCacheForTests() {
  caches.clear()
  rankCounter = 0
}
