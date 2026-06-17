// Resolves host binaries needed by the Static APK Inspector (Phase 2).
//
// The resolver tries, in order:
//   1. A bundled binary under `resources/static/<tool>/` (placed there by
//      `script/static-tools.mjs`, see PLAN §6.2). Bundling is optional.
//   2. The binary on `$PATH` (looked up via `which` / `where`).
//
// Anything not found throws an `Error` whose message starts with the literal
// token `tool_missing:<name>` so the HTTP bridge can map it to a 503 with an
// actionable hint without the rest of the call stack leaking through.
//
// We intentionally do NOT auto-download tools here: the user opts in via the
// Settings panel (see PLAN §10.3). A missing tool surface should be a clear,
// loud error rather than a silent network fetch.

import path from 'path'
import os from 'os'
import fs from 'fs'
import { promisify } from 'util'
import { execFile as _execFile } from 'child_process'
import { resolveResources } from 'share/main/lib/util'
import log from 'share/common/log'
import { ayaError } from '../errors'

const execFile = promisify(_execFile)
const logger = log('static/toolchain')

export type ToolName =
  | 'aapt2'
  | 'apksigner'
  | 'jadx'
  | 'apktool'
  | 'hprof-conv'
  | 'unzip'
  | 'sha256sum'
  | 'nm'

interface ResolvedTool {
  /** Absolute path to the binary or wrapper. */
  bin: string
  /** Args to prepend before user-supplied args (e.g. `-jar foo.jar`). */
  prefixArgs: string[]
}

const cache = new Map<ToolName, ResolvedTool>()

// Per-tool candidate file names. Windows binaries get `.exe` appended below
// when looking on PATH.
const CANDIDATES: Record<ToolName, string[]> = {
  aapt2: ['aapt2'],
  apksigner: ['apksigner'],
  jadx: ['jadx'],
  apktool: ['apktool'],
  'hprof-conv': ['hprof-conv'],
  unzip: ['unzip'],
  // macOS has `shasum` (perl wrapper) but not `sha256sum`; we accept either.
  sha256sum: ['sha256sum', 'shasum'],
  nm: ['nm', 'llvm-nm'],
}

function existsExec(p: string): boolean {
  try {
    const st = fs.statSync(p)
    if (!st.isFile()) return false
    // On *nix verify the execute bit; on Windows trust the extension.
    if (process.platform === 'win32') return true
    return (st.mode & 0o111) !== 0
  } catch {
    return false
  }
}

async function whichOnPath(name: string): Promise<string | null> {
  const cmd = process.platform === 'win32' ? 'where' : 'which'
  try {
    const { stdout } = await execFile(cmd, [name])
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    if (first && existsExec(first)) return first
  } catch {
    // not found
  }
  return null
}

function bundledCandidate(tool: ToolName, name: string): string {
  // resources/static/<tool>/<name>[.exe|.bat]
  const ext = process.platform === 'win32' ? '.exe' : ''
  return resolveResources(path.join('static', tool, name + ext))
}

/**
 * Default Android Studio / commandline-tools SDK roots. We check these
 * AFTER `$ANDROID_HOME` / `$ANDROID_SDK_ROOT` (which are still
 * authoritative when set) so a user who has just installed Android Studio
 * and never set the env var still gets aapt2 / apksigner picked up.
 *
 * The list is intentionally short — only the genuinely default locations
 * Android Studio / Homebrew / Linux package managers create out of the
 * box. Anything more exotic should rely on `$ANDROID_HOME`.
 */
function defaultSdkRoots(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Android', 'sdk'),
      // Homebrew android-commandlinetools — both architectures.
      '/opt/homebrew/share/android-commandlinetools',
      '/usr/local/share/android-commandlinetools',
    ]
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [
      path.join(localAppData, 'Android', 'Sdk'),
      // Some installers use the older capitalisation.
      path.join(localAppData, 'Android', 'sdk'),
    ]
  }
  // Linux + others.
  return [
    path.join(home, 'Android', 'Sdk'),
    path.join(home, 'Android', 'sdk'),
    '/opt/android-sdk',
    '/usr/lib/android-sdk',
  ]
}

/**
 * §4.1 + UX-fix — Android SDK build-tools fallback. We probe, in order:
 *   1. `$ANDROID_HOME` / `$ANDROID_SDK_ROOT` (authoritative when set)
 *   2. Platform-default SDK roots (Android Studio's out-of-box paths)
 * Inside each root we pick the highest `build-tools/<version>/` directory
 * that contains an executable for the requested tool.
 *
 * The defaults pass unblocks the most common path: a developer installs
 * Android Studio, launches AYA from Finder (no shell env inherited), and
 * the toolchain still resolves aapt2 / apksigner without manual setup.
 */
function sdkBuildToolsCandidates(name: string): string[] {
  const roots: string[] = []
  // Env-var roots first (authoritative).
  const envRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  if (envRoot) roots.push(envRoot)
  // Platform defaults. We deliberately don't dedupe against `envRoot` —
  // `fs.readdirSync` failures below are cheap, and the dedupe risks
  // hiding a partial install at one location when another has the tool.
  for (const r of defaultSdkRoots()) roots.push(r)

  const ext = process.platform === 'win32' ? '.exe' : ''
  const out: string[] = []
  for (const root of roots) {
    const buildTools = path.join(root, 'build-tools')
    let versions: string[]
    try {
      versions = fs.readdirSync(buildTools)
    } catch {
      continue
    }
    // Highest version first. Directory names are dotted semver-ish
    // (`34.0.0`, `33.0.2`). Sort numerically, highest first.
    versions.sort((a, b) => {
      const av = a.split('.').map((s) => parseInt(s, 10) || 0)
      const bv = b.split('.').map((s) => parseInt(s, 10) || 0)
      for (let i = 0; i < Math.max(av.length, bv.length); i++) {
        const diff = (bv[i] ?? 0) - (av[i] ?? 0)
        if (diff !== 0) return diff
      }
      return 0
    })
    for (const v of versions) {
      out.push(path.join(buildTools, v, name + ext))
    }
  }
  return out
}

async function locate(tool: ToolName): Promise<ResolvedTool> {
  const names = CANDIDATES[tool]
  const searched: string[] = []

  // 1. Bundled
  for (const name of names) {
    const candidate = bundledCandidate(tool, name)
    searched.push(candidate)
    if (existsExec(candidate)) {
      logger.debug('resolved bundled', tool, candidate)
      return { bin: candidate, prefixArgs: [] }
    }
    // Some tools ship as a jar with a shell wrapper alongside; if the wrapper
    // is missing but a `<name>.jar` lives next to it, fall back to `java -jar`.
    const jar = path.join(path.dirname(candidate), name + '.jar')
    searched.push(jar)
    if (existsExec(jar) || fs.existsSync(jar)) {
      const java = await whichOnPath('java')
      if (java) {
        logger.debug('resolved bundled jar', tool, jar)
        return { bin: java, prefixArgs: ['-jar', jar] }
      }
    }
  }

  // 2. Android SDK build-tools (aapt2 + apksigner ship here, others don't).
  if (tool === 'aapt2' || tool === 'apksigner') {
    for (const name of names) {
      for (const candidate of sdkBuildToolsCandidates(name)) {
        searched.push(candidate)
        if (existsExec(candidate)) {
          logger.debug('resolved sdk build-tools', tool, candidate)
          return { bin: candidate, prefixArgs: [] }
        }
      }
    }
  }

  // 3. PATH
  for (const name of names) {
    const found = await whichOnPath(name)
    if (found) {
      logger.debug('resolved PATH', tool, found)
      return { bin: found, prefixArgs: [] }
    }
  }

  // Build a detailed remediation list so the user sees every path we looked
  // at — CLAUDE.md §4.1 calls this out as a UX requirement.
  const remediation = [
    `Run \`npm run static-tools\` to fetch a bundled ${tool}.`,
    `Or install ${tool} on PATH.`,
  ]
  if (tool === 'aapt2' || tool === 'apksigner') {
    remediation.push(
      'Or set ANDROID_HOME / ANDROID_SDK_ROOT to a directory containing build-tools/<version>/.'
    )
  }
  if (searched.length) {
    remediation.push(`Searched: ${searched.join(', ')}`)
  }
  throw ayaError(
    'tool_missing',
    undefined,
    `tool_missing:${tool} — could not locate ${tool} on this host.`,
    remediation
  )
}

export async function resolveTool(tool: ToolName): Promise<ResolvedTool> {
  const hit = cache.get(tool)
  if (hit) return hit
  const r = await locate(tool)
  cache.set(tool, r)
  return r
}

/**
 * Run a tool with arbitrary args. Throws on non-zero exit with the captured
 * stderr in the message so the caller can surface it to the user.
 *
 * `maxBuffer` defaults to 64MB — `aapt2 dump xmltree` on a large app can
 * easily exceed the Node default of 1MB.
 */
export async function runTool(
  tool: ToolName,
  args: string[],
  opts: { maxBuffer?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<{ stdout: string; stderr: string }> {
  const { bin, prefixArgs } = await resolveTool(tool)
  const finalArgs = [...prefixArgs, ...args]
  logger.debug('run', tool, bin, finalArgs.join(' '))
  try {
    const { stdout, stderr } = await execFile(bin, finalArgs, {
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      cwd: opts.cwd,
      env: opts.env,
    })
    return { stdout, stderr }
  } catch (e: any) {
    // execFile rejection: e.stdout / e.stderr are present, e.code is exit code.
    const stderr = String(e?.stderr || '').trim()
    const stdout = String(e?.stdout || '').trim()
    const tail = stderr || stdout || String(e?.message || e)
    const cap = tail.length > 4096 ? tail.slice(0, 4096) + '\n…(truncated)' : tail
    const err = new Error(`${tool} failed (exit ${e?.code ?? '?'}): ${cap}`)
    ;(err as any).stdout = stdout
    ;(err as any).stderr = stderr
    ;(err as any).exitCode = e?.code
    throw err
  }
}

/** Forget any cached resolutions (used by tests). */
export function _resetForTests() {
  cache.clear()
}
