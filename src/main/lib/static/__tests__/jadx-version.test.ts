// §4.2 — jadx version probe.
//
// Verifies the small parser that turns `jadx --version` output into
// the right silencing flag. We test:
//   * jadx 1.5+ → `quiet`
//   * jadx 1.4.x → `no-progress`
//   * unparseable / empty → `none` (best-effort fallback)

import assert from 'node:assert/strict'
import { parseJadxVersion } from '../_jadxVersion'

const cases: Array<[string, ReturnType<typeof parseJadxVersion>]> = [
  // Modern jadx prints just the version on its own line.
  ['1.5.0\n', 'quiet'],
  ['1.5.1', 'quiet'],
  ['2.0.0', 'quiet'],
  // Some 1.5.x builds embed it in a banner.
  ['jadx 1.5.0 (4f9a...)\n', 'quiet'],
  // Pre-1.5 builds had the dashed form on stderr.
  ['jadx-1.4.7', 'no-progress'],
  ['1.4.10', 'no-progress'],
  ['1.0.0', 'no-progress'],
  // Bad output → `none` (no-flag, falls through).
  ['', 'none'],
  ['not a version', 'none'],
]

for (const [input, expected] of cases) {
  const got = parseJadxVersion(input)
  assert.equal(
    got,
    expected,
    `parseJadxVersion(${JSON.stringify(input)}) = ${got}, want ${expected}`
  )
}

console.log(`jadx version parser: ${cases.length} cases passed ✓`)
