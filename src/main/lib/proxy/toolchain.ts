// Resolves the host binary needed by the HTTP visibility module (Phase 4).
//
// The resolver looks for `mitmdump` in the following order:
//   1. A bundled binary under `resources/proxy/mitmdump[.exe]`. Bundling is
//      optional and currently not done by the build (see PLAN §8.1); the
//      bundle path remains supported so packagers can drop a binary in
//      without code changes.
//   2. The binary on `$PATH` (`which`/`where`).
//
// We deliberately mirror the shape of `src/main/lib/static/toolchain.ts` —
// callers expect the same `tool_missing:<name>` error contract so the MCP
// bridge can translate it to an actionable 503 with a setup hint.

import path from 'path'
import fs from 'fs'
import { promisify } from 'util'
import { execFile as _execFile } from 'child_process'
import { resolveResources } from 'share/main/lib/util'
import log from 'share/common/log'

const execFile = promisify(_execFile)
const logger = log('proxy/toolchain')

export type ProxyToolName = 'mitmdump'

interface ResolvedTool {
  bin: string
  /** Args to prepend before user-supplied args (unused today; future-proofing). */
  prefixArgs: string[]
}

const cache = new Map<ProxyToolName, ResolvedTool>()

const CANDIDATES: Record<ProxyToolName, string[]> = {
  mitmdump: ['mitmdump'],
}

function existsExec(p: string): boolean {
  try {
    const st = fs.statSync(p)
    if (!st.isFile()) return false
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
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean)
    if (first && existsExec(first)) return first
  } catch {
    // not found
  }
  return null
}

function bundledCandidate(name: string): string {
  const ext = process.platform === 'win32' ? '.exe' : ''
  return resolveResources(path.join('proxy', name + ext))
}

async function locate(tool: ProxyToolName): Promise<ResolvedTool> {
  const names = CANDIDATES[tool]

  // 1. Bundled
  for (const name of names) {
    const candidate = bundledCandidate(name)
    if (existsExec(candidate)) {
      logger.debug('resolved bundled', tool, candidate)
      return { bin: candidate, prefixArgs: [] }
    }
  }

  // 2. PATH
  for (const name of names) {
    const found = await whichOnPath(name)
    if (found) {
      logger.debug('resolved PATH', tool, found)
      return { bin: found, prefixArgs: [] }
    }
  }

  throw new Error(
    `tool_missing:${tool} — install mitmproxy (e.g. \`pipx install mitmproxy\` or \`brew install mitmproxy\`) and ensure ${tool} is on PATH.`
  )
}

export async function resolveProxyTool(
  tool: ProxyToolName
): Promise<ResolvedTool> {
  const hit = cache.get(tool)
  if (hit) return hit
  const r = await locate(tool)
  cache.set(tool, r)
  return r
}

/** Forget any cached resolutions (used by tests). */
export function _resetForTests() {
  cache.clear()
}
