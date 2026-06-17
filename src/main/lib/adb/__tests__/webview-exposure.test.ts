import assert from 'node:assert/strict'
import {
  classifyExposure,
  dumpsysFlagsImplyDebuggable,
  DEBUGGABLE_FLAG_RE,
} from '../webview/exposure'

// ---------------------------------------------------------------------------
// classifyExposure: covers every cell of the 3-input truth table that
// reaches the function (pkgDebuggable ∈ {true, false, undefined} ×
// systemDebuggable ∈ {true, false}). The interesting transitions:
//
//   - manifest beats system (an explicit opt-in is the most informative
//     answer, even on a permissive image)
//   - system beats runtime (if the image is permissive, blaming runtime
//     would be misleading — every app would look like a runtime opt-in)
//   - undefined pkg falls through to system if permissive, else `unknown`
//     (we won't fabricate a runtime call attribution for a process we
//     couldn't identify)
// ---------------------------------------------------------------------------

assert.equal(classifyExposure(true, false), 'manifest')
assert.equal(
  classifyExposure(true, true),
  'manifest',
  'manifest opt-in must win over system permissive'
)
assert.equal(classifyExposure(false, true), 'system')
assert.equal(
  classifyExposure(false, false),
  'runtime',
  'socket exists but neither manifest nor system explains it -> runtime'
)
assert.equal(
  classifyExposure(undefined, true),
  'system',
  'permissive image still attributes correctly even if we cannot resolve pkg'
)
assert.equal(
  classifyExposure(undefined, false),
  'unknown',
  'never attribute to runtime when we have no package signal at all'
)

// ---------------------------------------------------------------------------
// dumpsysFlagsImplyDebuggable: anchors and corner cases.
//
// The real `dumpsys package <pkg>` output uses spaces, brackets, and
// occasional capitalisation differences. The regex must:
//   - match a token-bounded `DEBUGGABLE` (preceded by space, followed by
//     space or `]`)
//   - reject `NON_DEBUGGABLE` or `_DEBUGGABLE` substrings (prefixed)
//   - work for both the `flags=[...]` and `pkgFlags=[...]` lines
// ---------------------------------------------------------------------------

assert.equal(
  dumpsysFlagsImplyDebuggable(
    '    flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA DEBUGGABLE LARGE_HEAP ]'
  ),
  true
)
assert.equal(
  dumpsysFlagsImplyDebuggable(
    '    flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA LARGE_HEAP DEBUGGABLE]'
  ),
  true,
  'must accept DEBUGGABLE as the last token even with no trailing space'
)
assert.equal(
  dumpsysFlagsImplyDebuggable(
    '    pkgFlags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ]'
  ),
  true,
  'pkgFlags lines should also be authoritative'
)
assert.equal(
  dumpsysFlagsImplyDebuggable(
    '    flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA LARGE_HEAP ]'
  ),
  false,
  'CoinDCX-style production package: no DEBUGGABLE token'
)
assert.equal(
  dumpsysFlagsImplyDebuggable('    flags=[ NON_DEBUGGABLE HAS_CODE ]'),
  false,
  'must NOT match a hypothetical NON_DEBUGGABLE flag (substring trap)'
)
assert.equal(
  dumpsysFlagsImplyDebuggable('    flags=[ FOO_DEBUGGABLE_BAR HAS_CODE ]'),
  false,
  'must NOT match arbitrary FOO_DEBUGGABLE_BAR substrings'
)
// Sanity: the regex itself is the source of truth — round-trip a positive.
assert.equal(DEBUGGABLE_FLAG_RE.test(' DEBUGGABLE]'), true)
assert.equal(DEBUGGABLE_FLAG_RE.test(' DEBUGGABLE '), true)
assert.equal(DEBUGGABLE_FLAG_RE.test(' DEBUGGABLEX'), false)

console.log('Webview exposure attribution tests passed ✓')
