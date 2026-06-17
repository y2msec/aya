// Pure parsers + validators extracted from `jadx.ts` so tests can import
// them without dragging in `./toolchain` (Electron + fs).

export type JadxSilenceMode = 'quiet' | 'no-progress' | 'none'

export function parseJadxVersion(out: string): JadxSilenceMode {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out)
  if (!m) return 'none'
  const major = parseInt(m[1], 10)
  const minor = parseInt(m[2], 10)
  if (major > 1 || (major === 1 && minor >= 5)) return 'quiet'
  return 'no-progress'
}

// Permit only Java identifier characters, `.` for package separators, and
// `$` for inner classes. Anything else points at a path-traversal attempt.
// The decompile cache uses FQNs as part of disk paths, so this is
// security-critical.
export const FQN_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/

export function assertValidFqn(fqn: unknown): asserts fqn is string {
  if (typeof fqn !== 'string' || !FQN_RE.test(fqn)) {
    throw new Error('invalid class fqn')
  }
  if (fqn.length > 512) {
    throw new Error('class fqn too long')
  }
}
