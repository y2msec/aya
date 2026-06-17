// §3 QA — FQN validation. Path-traversal attempts must not survive
// `assertValidFqn`; the cache-key in `decompileCache.ts` builds disk
// paths from FQNs.

import assert from 'node:assert/strict'
import { assertValidFqn } from '../_jadxVersion'

const VALID = [
  'com.foo.Bar',
  'com.foo.Bar$Inner',
  'com.foo.Bar$Inner$Innermost',
  'a.b.c',
  'com.foo._helper',
  '$Generated',
]
for (const f of VALID) {
  let threw = false
  try { assertValidFqn(f) } catch { threw = true }
  assert.equal(threw, false, `should accept: ${f}`)
}

const INVALID: any[] = [
  // path traversal attempts
  '../etc/passwd',
  'com/foo/Bar',
  'com.foo.Bar/Inner',
  // shell injection attempts
  'com.foo.Bar;rm -rf /',
  'com.foo.Bar`id`',
  'com.foo.Bar|cat',
  // empty / whitespace
  '',
  ' com.foo.Bar',
  'com.foo.Bar ',
  // trailing dot
  'com.foo.',
  '.com.foo',
  // non-string
  null,
  undefined,
  42,
  {},
  // oversized
  'a.' + 'b'.repeat(600),
]
for (const f of INVALID) {
  let threw = false
  try { assertValidFqn(f) } catch { threw = true }
  assert.equal(threw, true, `should reject: ${JSON.stringify(f)}`)
}

console.log('jadx FQN validator: all cases passed ✓')
