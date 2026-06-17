// macOS / Linux GUI-launch shell-env loader.
//
// THE PROBLEM
// -----------
// On macOS, an app launched from Finder, Spotlight, or the Dock inherits
// its environment from launchd, not from the user's shell. So even when
// the user has `export ANDROID_HOME=...` in `~/.zshrc`, AYA can't see it
// unless they launch from a Terminal that already sourced the rc files,
// or they explicitly `launchctl setenv ANDROID_HOME ...`.
//
// THE FIX
// -------
// Spawn the user's login shell with `-ilc env`, parse its environment,
// and merge a curated allow-list into `process.env`. The shell runs as a
// login interactive shell so it sources `~/.profile` / `~/.zprofile` /
// `~/.zshrc` / `~/.bash_profile` etc., exactly as a fresh Terminal
// session would.
//
// This is the same trick VS Code, Atom, and a long list of other Electron
// apps use (compare the `shell-env` npm package and `fix-path`). We don't
// pull in those deps — Node's child_process is enough.
//
// SAFETY NOTES
// ------------
// * We only enable on macOS / Linux. Windows GUI launches already inherit
//   env via the user session.
// * We skip when AYA is launched from a Terminal (detected via `TERM`).
//   That session already sourced the rc files, so re-spawning would
//   waste 200–500 ms.
// * We only merge a curated allow-list of variables — never wholesale.
//   Wholesale replacement could clobber Electron-injected env (e.g.
//   `ELECTRON_RUN_AS_NODE`) or downgrade `PATH` in surprising ways.
// * Spawned shell has a 3-second timeout. A pathologically slow
//   `~/.zshrc` shouldn't block startup forever.

import { spawn } from 'node:child_process'
import log from 'share/common/log'
import { parseEnv, shouldLoadShellEnv } from './_shellEnvPure'

export { parseEnv, shouldLoadShellEnv }

const logger = log('shellEnv')

const SPAWN_TIMEOUT_MS = 3_000

// Keys we're willing to import from the user's shell. Authoritative for
// what AYA tooling actually needs:
//   PATH — for `adb`, `sqlite3`, `unzip`, `strings`, `nm`, `java`, etc.
//   ANDROID_HOME / ANDROID_SDK_ROOT — for the aapt2 / apksigner fallback.
//   JAVA_HOME — for jadx / apktool jar invocations.
//   ANDROID_AVD_HOME — for the AVD lister.
const ALLOW_LIST = new Set([
  'PATH',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'ANDROID_AVD_HOME',
  'JAVA_HOME',
  'GRADLE_USER_HOME',
])

/**
 * Spawn the user's shell as login + interactive, run `env` (NUL-delimited
 * for safety), capture and parse output. Resolves to an empty object on
 * any failure — never throws.
 */
async function readShellEnv(): Promise<Record<string, string>> {
  const shell = process.env.SHELL || '/bin/zsh'
  return new Promise((resolve) => {
    let resolved = false
    const settle = (env: Record<string, string>) => {
      if (resolved) return
      resolved = true
      resolve(env)
    }
    let child
    try {
      // `-ilc` flags:
      //   -i  interactive (sources `~/.zshrc` / `~/.bashrc`)
      //   -l  login (sources `~/.zprofile` / `~/.bash_profile`)
      //   -c  command to run, then exit
      //
      // `env -0` prints NUL-separated KEY=VALUE entries so multi-line
      // values survive parsing. macOS / BSD `env` accepts `-0`. If the
      // user's coreutils is exotic we fall back to newline parsing.
      child = spawn(shell, ['-ilc', 'env -0 2>/dev/null || env'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      })
    } catch (e) {
      logger.warn('shell spawn failed:', e as Error)
      settle({})
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8')
      // Cap accumulated output. A pathological shell could try to flood
      // us; 1 MiB is far more than any real environment block.
      if (stdout.length > 1 << 20) {
        stdout = stdout.slice(0, 1 << 20)
      }
    })
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8')
      if (stderr.length > 8 * 1024) stderr = stderr.slice(-8 * 1024)
    })
    const killTimer = setTimeout(() => {
      logger.warn(`shell env probe timed out after ${SPAWN_TIMEOUT_MS}ms; killing`)
      try { child!.kill('SIGKILL') } catch { /* ignore */ }
      settle({})
    }, SPAWN_TIMEOUT_MS)
    child.on('error', (e) => {
      clearTimeout(killTimer)
      logger.warn('shell env probe error:', e)
      settle({})
    })
    child.on('close', () => {
      clearTimeout(killTimer)
      // Prefer NUL form when it produced multiple entries. Fall back to
      // newline parsing when stdout is one big line (some shells reject
      // `env -0`).
      const nul = stdout.includes('\0')
      const parsed = parseEnv(stdout, nul)
      if (Object.keys(parsed).length === 0) {
        logger.warn(`shell env probe produced no entries (stderr tail: ${stderr.slice(-200)})`)
      }
      settle(parsed)
    })
  })
}

/**
 * Merge the user's shell environment into `process.env`. No-op on
 * platforms / launch contexts where it's not needed. Safe to call
 * repeatedly — only the first call actually spawns a shell.
 *
 * Public surface: this is called from `src/main/index.ts` before any
 * toolchain resolver runs.
 */
let loadedOnce = false
export async function loadShellEnv(): Promise<void> {
  if (loadedOnce) return
  loadedOnce = true
  if (!shouldLoadShellEnv()) {
    logger.info('shell env load skipped (terminal launch or unsupported platform)')
    return
  }
  const shellEnv = await readShellEnv()
  const merged: string[] = []
  for (const key of Object.keys(shellEnv)) {
    if (!ALLOW_LIST.has(key)) continue
    // Don't overwrite a value already set in our env unless our value is
    // truly empty. The user may have explicitly set ANDROID_HOME on the
    // command line, and we should respect that.
    if (process.env[key] && process.env[key]!.length > 0 && key !== 'PATH') {
      continue
    }
    // For PATH, merge: prepend the shell's PATH onto ours, deduping. The
    // shell's PATH includes `/usr/local/bin`, `~/.cargo/bin`, etc. that
    // we want; AYA's launchd-injected PATH typically includes Electron's
    // own internal paths that we want to preserve.
    if (key === 'PATH') {
      const have = (process.env.PATH || '').split(':').filter(Boolean)
      const fromShell = shellEnv.PATH.split(':').filter(Boolean)
      const seen = new Set<string>()
      const combined: string[] = []
      for (const p of [...fromShell, ...have]) {
        if (seen.has(p)) continue
        seen.add(p)
        combined.push(p)
      }
      process.env.PATH = combined.join(':')
      merged.push('PATH')
      continue
    }
    process.env[key] = shellEnv[key]
    merged.push(key)
  }
  if (merged.length) {
    logger.info(`shell env loaded: merged ${merged.join(', ')}`)
  } else {
    logger.info('shell env loaded: no allow-listed keys found in shell env')
  }
}

/** Test hook — let tests re-trigger the loader. */
export function _resetShellEnvLoadedFlag() {
  loadedOnce = false
}
