// §6 Tools — jadx deobfuscation.
//
// jadx supports `--deobf` which renames `a.a` / `b.c.d` -style obfuscated
// classes to readable form. We run jadx with deobfuscation enabled
// against the whole APK, write into a stable host directory under the
// APK's cache dir, and return that directory so the renderer can walk
// it. This is the one place we accept jadx's "decompile everything"
// cost (~minutes on a real APK) — the user opted in by clicking Deobf.
//
// The output dir lives at `<apk-cache>/<pkg>/_deobf/` so re-pulling the
// APK retires it automatically (the parent `apk-cache/<pkg>/` is wiped
// by `apkPull.ts`). We don't track per-class freshness — deobf is an
// all-or-nothing transform.

import path from 'node:path'
import fs from 'fs-extra'
import { execFile as _execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolveTool } from './toolchain'
import { assertValidApkPath } from './apkPull'

const execFile = promisify(_execFile)

export interface DeobfResult {
  outDir: string
  classCount: number
  /** Non-fatal per-class errors jadx reported (exit 3). */
  errorCount?: number
}

export async function apkDeobfuscate(apkPath: string): Promise<DeobfResult> {
  assertValidApkPath(apkPath)
  const outDir = path.join(path.dirname(apkPath), '_deobf')
  await fs.remove(outDir).catch(() => {})
  await fs.ensureDir(outDir)

  // §6-fix — jadx returns exit 3 when it FINISHED but with per-class
  // errors (e.g. "finished with errors, count: 55"). The shared
  // `runTool` wrapper throws on any non-zero exit, so we use a
  // dedicated invocation here that accepts exit 3 as partial success
  // (the output directory still contains decompiled classes for the
  // 21k+ that succeeded). Exit codes 1/2/4+ remain fatal.
  const { bin, prefixArgs } = await resolveTool('jadx')
  const finalArgs = [...prefixArgs, '--deobf', '--no-imports', '-d', outDir, apkPath]
  let errorCount = 0
  try {
    const { stderr } = await execFile(bin, finalArgs, { maxBuffer: 256 * 1024 * 1024 })
    // Even with exit 0, jadx may have emitted "finished with errors,
    // count: N" on stderr. Surface that for transparency.
    const m = /finished with errors, count:\s*(\d+)/.exec(stderr)
    if (m) errorCount = parseInt(m[1], 10) || 0
  } catch (e: any) {
    const exit = e?.code
    const stderr = String(e?.stderr || '')
    const m = /finished with errors, count:\s*(\d+)/.exec(stderr)
    if (m) errorCount = parseInt(m[1], 10) || 0
    if (exit === 3) {
      // Partial success — jadx finished but flagged per-class errors.
      // Continue to the class-count walk; surface `errorCount` in the
      // result so the UI can show "21748 classes, 55 errors".
    } else {
      const tail = stderr.length > 4096 ? stderr.slice(0, 4096) + '\n…(truncated)' : stderr
      throw new Error(`jadx --deobf failed (exit ${exit ?? '?'}): ${tail || (e?.message || e)}`)
    }
  }
  // Walk the sources tree to count classes — best-effort metric for the
  // renderer's progress display.
  let classCount = 0
  const sourcesRoot = path.join(outDir, 'sources')
  if (await fs.pathExists(sourcesRoot)) {
    const stack = [sourcesRoot]
    while (stack.length) {
      const dir = stack.pop()!
      let entries: string[]
      try {
        entries = await fs.readdir(dir)
      } catch {
        continue
      }
      for (const name of entries) {
        const full = path.join(dir, name)
        let st
        try {
          st = await fs.stat(full)
        } catch {
          continue
        }
        if (st.isDirectory()) stack.push(full)
        else if (st.isFile() && name.endsWith('.java')) classCount++
      }
    }
  }
  const result: DeobfResult = { outDir, classCount }
  if (errorCount > 0) result.errorCount = errorCount
  return result
}
