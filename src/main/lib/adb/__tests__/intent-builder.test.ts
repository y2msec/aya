// §3 QA — `aya_intent_dispatch` command builder.
//
// Regression tests for two bugs found in Phase 3:
//   * Each flag was emitted as a separate `-f` (am refuses) AND the
//     ternary always picked the wrong branch.
//   * Component spec mangled FQNs to `.lastSegment`.
//
// Plus boundary cases: shell-injection attempts in every interpolated
// position, malformed inputs, unknown flags, oversize extras.

import assert from 'node:assert/strict'
import {
  buildAmCommand,
  formatComponentSpec,
  flagToHex,
  IntentBuildError,
} from '../_intentBuilder'

// ---- formatComponentSpec ---------------------------------------------------

{
  // Shortname stays a shortname.
  assert.equal(formatComponentSpec('com.foo', '.Main'), 'com.foo/.Main')
  // Bare class name becomes a shortname under the package.
  assert.equal(formatComponentSpec('com.foo', 'MainActivity'), 'com.foo/.MainActivity')
  // Full FQN under the SAME package — pass through, am accepts it.
  assert.equal(
    formatComponentSpec('com.foo', 'com.foo.MainActivity'),
    'com.foo/com.foo.MainActivity'
  )
  // Full FQN under a DIFFERENT package — pass through. This was the bug:
  // the old code returned `com.foo/.LoginActivity` (pointing at a class
  // that doesn't exist) instead of preserving the cross-package FQN.
  assert.equal(
    formatComponentSpec('com.example', 'com.example.legacy.LoginActivity'),
    'com.example/com.example.legacy.LoginActivity'
  )
  // Already a complete spec — left alone.
  assert.equal(
    formatComponentSpec('com.foo', 'com.bar/.Hello'),
    'com.bar/.Hello'
  )
}

// ---- flagToHex -------------------------------------------------------------

{
  assert.equal(flagToHex('FLAG_ACTIVITY_NEW_TASK'), 0x10000000)
  assert.equal(flagToHex('FLAG_ACTIVITY_CLEAR_TOP'), 0x04000000)
  assert.equal(flagToHex('FLAG_GRANT_READ_URI_PERMISSION'), 0x00000001)
  // Unknown flag → null. The old map fell through to 0, silently
  // producing an empty mask.
  assert.equal(flagToHex('FLAG_NOT_A_REAL_FLAG'), null)
  // Prototype pollution guard: hasOwnProperty check rejects inherited keys.
  assert.equal(flagToHex('toString'), null)
  assert.equal(flagToHex('__proto__'), null)
}

// ---- buildAmCommand happy paths -------------------------------------------

{
  // Implicit activity intent.
  const cmd = buildAmCommand({
    kind: 'activity',
    target: { pkg: 'com.example' },
    action: 'android.intent.action.VIEW',
    data: 'https://example.com',
  })
  assert.ok(cmd.startsWith('am start -W '), `cmd: ${cmd}`)
  assert.ok(cmd.includes('-a android.intent.action.VIEW'))
  assert.ok(cmd.includes('-d https://example.com'))
  assert.ok(cmd.includes('-p com.example'))
}

{
  // Explicit component dispatch with shortname.
  const cmd = buildAmCommand({
    kind: 'activity',
    target: { pkg: 'com.example', component: '.MainActivity' },
  })
  assert.ok(cmd.includes('-n com.example/.MainActivity'))
}

{
  // Multiple flags — OR'd into ONE -f arg. Regression for the bug where
  // each flag emitted its own -f.
  const cmd = buildAmCommand({
    kind: 'activity',
    target: { pkg: 'com.example', component: '.MainActivity' },
    flags: ['FLAG_ACTIVITY_NEW_TASK', 'FLAG_ACTIVITY_CLEAR_TOP'],
  })
  // Combined hex = 0x14000000.
  assert.ok(cmd.includes('-f 0x14000000'), `cmd: ${cmd}`)
  // Make sure -f appears exactly once.
  assert.equal((cmd.match(/-f /g) || []).length, 1)
}

{
  // Typed extras of each kind.
  const cmd = buildAmCommand({
    kind: 'broadcast',
    target: { pkg: 'com.example' },
    action: 'X',
    extras: [
      { key: 'k1', type: 'string', value: 'hello world' },
      { key: 'k2', type: 'int', value: 42 },
      { key: 'k3', type: 'bool', value: true },
      { key: 'k4', type: 'uri', value: 'content://foo/bar' },
    ],
  })
  assert.ok(cmd.includes("--es k1 'hello world'"))
  assert.ok(cmd.includes('--ei k2 42'))
  assert.ok(cmd.includes('--ez k3 true'))
  assert.ok(cmd.includes('--eu k4 content://foo/bar'))
}

// ---- shell injection attempts ---------------------------------------------

const INJECTIONS: Array<{ field: string; req: any }> = [
  { field: 'action', req: { kind: 'activity', target: { pkg: 'com.foo' }, action: 'A;rm -rf /' } },
  { field: 'action', req: { kind: 'activity', target: { pkg: 'com.foo' }, action: 'A`id`' } },
  { field: 'data', req: { kind: 'activity', target: { pkg: 'com.foo' }, data: 'not a uri' } },
  { field: 'type', req: { kind: 'activity', target: { pkg: 'com.foo' }, type: 'a/b;c' } },
  { field: 'type', req: { kind: 'activity', target: { pkg: 'com.foo' }, type: 'a/b`id`' } },
  { field: 'category', req: { kind: 'activity', target: { pkg: 'com.foo' }, categories: ['CAT;rm'] } },
  { field: 'flag', req: { kind: 'activity', target: { pkg: 'com.foo' }, flags: ['FLAG_INJ;rm'] } },
  { field: 'extra key', req: { kind: 'activity', target: { pkg: 'com.foo' }, extras: [{ key: 'k;rm', type: 'string', value: 'x' }] } },
  { field: 'pkg', req: { kind: 'activity', target: { pkg: 'com.foo;rm' } } },
]
for (const { field, req } of INJECTIONS) {
  let threw = false
  try {
    buildAmCommand(req)
  } catch (e) {
    if (e instanceof IntentBuildError) threw = true
  }
  assert.ok(threw, `injection through ${field} must be rejected`)
}

// ---- string-valued extras DO accept arbitrary chars; quoting handles them.

{
  // Shell metacharacters in a STRING extra value are legal — they go
  // through single-quoted POSIX form. We don't reject; we just ensure
  // quoting wraps the value.
  const cmd = buildAmCommand({
    kind: 'broadcast',
    target: { pkg: 'com.foo' },
    extras: [{ key: 'k', type: 'string', value: "a; rm -rf / && cat 'oops'" }],
  })
  // Quoted value should appear with the closing quote intact (POSIX
  // single-quote escape uses `'\''`).
  assert.ok(cmd.includes("'a; rm -rf / && cat '\\''oops'\\'''"), `cmd: ${cmd}`)
  // The dangerous chars must NOT appear outside the quotes (heuristic:
  // the unquoted `am` prefix shouldn't contain `;` or backticks).
  const prefix = cmd.split('--es k')[0]
  assert.ok(!/;|`/.test(prefix), `prefix leaked metacharacters: ${prefix}`)
}

// ---- boundary cases -------------------------------------------------------

{
  // Missing kind.
  let threw = false
  try { buildAmCommand({ target: { pkg: 'com.foo' } } as any) } catch (e) { if (e instanceof IntentBuildError) threw = true }
  assert.ok(threw)
}
{
  // Missing target.pkg.
  let threw = false
  try { buildAmCommand({ kind: 'activity', target: {} } as any) } catch (e) { if (e instanceof IntentBuildError) threw = true }
  assert.ok(threw)
}
{
  // Unknown extra type.
  let threw = false
  try {
    buildAmCommand({
      kind: 'activity',
      target: { pkg: 'com.foo' },
      extras: [{ key: 'k', type: 'pickle' as any, value: 'x' }],
    })
  } catch (e) { if (e instanceof IntentBuildError) threw = true }
  assert.ok(threw)
}
{
  // Non-finite int.
  let threw = false
  try {
    buildAmCommand({
      kind: 'activity',
      target: { pkg: 'com.foo' },
      extras: [{ key: 'k', type: 'int', value: Number.NaN as any }],
    })
  } catch (e) { if (e instanceof IntentBuildError) threw = true }
  assert.ok(threw)
}

console.log('intent builder: all cases passed ✓')
