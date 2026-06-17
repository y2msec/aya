// §3 QA — `static/cache.ts` mtime-keyed memoiser.
//
// Verifies:
//   * concurrent same-key callers share one in-flight Promise
//   * different mtime values produce distinct cache entries (re-pull
//     invalidates)
//   * compute errors are NOT cached (next call retries)
//   * distinct tag namespaces don't bleed into each other

import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'fs-extra'
import { memoApk, _resetApkCacheForTests } from '../cache'

async function withTempFile<T>(
  contents: string,
  fn: (p: string) => Promise<T>
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aya-cache-test-'))
  const file = path.join(dir, 'fake.apk')
  await fs.writeFile(file, contents)
  try {
    return await fn(file)
  } finally {
    await fs.remove(dir).catch(() => {})
  }
}

async function main() {
  // ---- concurrent callers share one in-flight Promise -------------------
  _resetApkCacheForTests()
  await withTempFile('payload', async (file) => {
    let computeCount = 0
    const compute = async () => {
      computeCount++
      // Simulate non-trivial work so both callers are in-flight at once.
      await new Promise((r) => setTimeout(r, 20))
      return 'value'
    }
    const [a, b] = await Promise.all([
      memoApk('t1', file, compute),
      memoApk('t1', file, compute),
    ])
    assert.equal(a, 'value')
    assert.equal(b, 'value')
    assert.equal(
      computeCount,
      1,
      'two concurrent callers must share one compute invocation'
    )
  })

  // ---- mtime invalidates the cache --------------------------------------
  _resetApkCacheForTests()
  await withTempFile('payload', async (file) => {
    let computeCount = 0
    const compute = async () => {
      computeCount++
      return 'value:' + computeCount
    }
    const first = await memoApk('t2', file, compute)
    assert.equal(first, 'value:1')
    await new Promise((r) => setTimeout(r, 10))
    await fs.writeFile(file, 'payload v2')
    const second = await memoApk('t2', file, compute)
    assert.equal(second, 'value:2', 'mtime change must bust the cache')
  })

  // ---- compute errors are NOT cached ------------------------------------
  _resetApkCacheForTests()
  await withTempFile('payload', async (file) => {
    let computeCount = 0
    const compute = async () => {
      computeCount++
      if (computeCount === 1) throw new Error('boom')
      return 'recovered'
    }
    let threw = false
    try {
      await memoApk('t3', file, compute)
    } catch {
      threw = true
    }
    assert.ok(threw, 'first call should throw')
    const v = await memoApk('t3', file, compute)
    assert.equal(v, 'recovered', 'second call should retry, not return cached failure')
    assert.equal(computeCount, 2)
  })

  // ---- distinct tag namespaces ------------------------------------------
  _resetApkCacheForTests()
  await withTempFile('payload', async (file) => {
    const a = await memoApk('tagA', file, async () => 'A')
    const b = await memoApk('tagB', file, async () => 'B')
    assert.equal(a, 'A')
    assert.equal(b, 'B')
    let cCount = 0
    const c = await memoApk('tagA', file, async () => {
      cCount++
      return 'C'
    })
    assert.equal(c, 'A', 'tagA hit should return cached "A", not call compute')
    assert.equal(cCount, 0)
  })

  console.log('apk cache: all cases passed ✓')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
