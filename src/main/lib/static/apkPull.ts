// Pull the base APK and any split APKs (Play App Bundle splits, language
// resources, density variants) for an installed package into the host so the
// rest of the Static APK Inspector can operate on host paths.
//
// We use the on-device `pm path` command to resolve every APK file that
// `PackageManager` would load for the application, then `adb pull` each one
// into `<userData>/apk-cache/<pkg>/`. The cache is content-addressed by file
// name (which already encodes split identity) and the directory is wiped on
// re-pull, so we never serve a stale base when the user reinstalls.

import path from 'path'
import fs from 'fs-extra'
import { promisify } from 'util'
import { execFile as _execFile } from 'child_process'
import { assertValidDeviceId, assertValidPackage } from '../adb/inspector/validate'
import { shell, getAdbPath } from '../adb/base'
import { getUserDataPath } from 'share/main/lib/util'
import log from 'share/common/log'
import type { IPulledApk, IpcPullApk } from 'common/types'

const execFile = promisify(_execFile)
const logger = log('static/apkPull')

/**
 * Strip the leading `package:` prefix from `pm path` lines and discard
 * anything that doesn't look like a sane `/data/app/...` (or `/system/...`)
 * APK path. We are paranoid here because the resolved path becomes an
 * argument to `adb pull` further down.
 */
function parsePmPathOutput(out: string): string[] {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const paths: string[] = []
  for (const line of lines) {
    if (!line.startsWith('package:')) continue
    const p = line.slice('package:'.length).trim()
    // Allow common APK locations only. `pm path` historically only emits
    // absolute paths into /data/app or /system, but verify defensively.
    if (!p.startsWith('/')) continue
    if (!p.toLowerCase().endsWith('.apk')) continue
    // Reject any shell metacharacters that could survive into the spawn.
    if (/[\s;|&`$<>"'\\]/.test(p)) continue
    paths.push(p)
  }
  return paths
}

/**
 * Spawn `adb pull <remote> <local>` directly (the adbkit transfer surface
 * dies on multi-GB APKs because it buffers the entire stream in memory).
 * `adb pull` itself streams to disk and is the binary every dev already has.
 */
async function adbPull(
  deviceId: string,
  remote: string,
  local: string
): Promise<void> {
  const bin = getAdbPath()
  // -p disables the progress meter (we don't surface it). We explicitly
  // serialize the device id with -s so a stale `$ANDROID_SERIAL` env var
  // can't redirect the pull.
  const args = ['-s', deviceId, 'pull', '-p', remote, local]
  logger.debug('adb pull', args.join(' '))
  await execFile(bin, args, { maxBuffer: 64 * 1024 * 1024 })
  const st = await fs.stat(local).catch(() => null)
  if (!st || st.size === 0) {
    throw new Error(`adb pull produced an empty/missing file: ${local}`)
  }
}

export function getApkCacheRoot(): string {
  return getUserDataPath('apk-cache')
}

export function getApkCacheDir(pkg: string): string {
  return path.join(getApkCacheRoot(), pkg)
}

export const pullApk: IpcPullApk = async function (
  deviceId,
  pkg
): Promise<IPulledApk> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)

  const out = await shell(deviceId, `pm path ${pkg}`)
  const remotes = parsePmPathOutput(out)
  if (remotes.length === 0) {
    throw new Error(
      `pm path returned no APK paths for ${pkg}. Is the package installed for the current user? (output: ${JSON.stringify(out)})`
    )
  }

  const dest = getApkCacheDir(pkg)
  // Replace the previous cache wholesale to avoid stale splits after
  // reinstall — split sets can shrink as well as grow.
  await fs.remove(dest)
  await fs.ensureDir(dest)

  let basePath = ''
  const splitPaths: string[] = []

  for (const remote of remotes) {
    // pm path emits paths like:
    //   /data/app/<random>==/com.example-<random>/base.apk
    //   /data/app/<random>==/com.example-<random>/split_config.en.apk
    const name = path.basename(remote)
    const local = path.join(dest, name)
    await adbPull(deviceId, remote, local)
    if (name === 'base.apk' || (!basePath && remotes.length === 1)) {
      basePath = local
    } else {
      splitPaths.push(local)
    }
  }

  // If we never saw a literal `base.apk` (rare; e.g. some system images store
  // the base as `<pkg>.apk`), promote the first/largest entry instead.
  if (!basePath) {
    const candidates = await Promise.all(
      remotes.map(async (r) => {
        const local = path.join(dest, path.basename(r))
        const st = await fs.stat(local)
        return { path: local, size: st.size }
      })
    )
    candidates.sort((a, b) => b.size - a.size)
    basePath = candidates[0].path
    const idx = splitPaths.indexOf(basePath)
    if (idx !== -1) splitPaths.splice(idx, 1)
  }

  return { basePath, splitPaths }
}

/**
 * Reject paths that try to escape the APK cache. Any user-facing surface that
 * accepts `apkPath` from a renderer/MCP client should validate via this
 * helper before passing the path to a toolchain spawn — otherwise an attacker
 * who controls the IPC payload could point the tools at `/etc/passwd`.
 */
export function assertValidApkPath(apkPath: string): void {
  if (typeof apkPath !== 'string' || apkPath.length === 0) {
    throw new Error('invalid apk path')
  }
  const normalized = path.resolve(apkPath)
  const root = path.resolve(getApkCacheRoot())
  if (!normalized.startsWith(root + path.sep)) {
    throw new Error('apk path must live under the AYA apk-cache directory')
  }
  if (!normalized.toLowerCase().endsWith('.apk')) {
    throw new Error('apk path must end in .apk')
  }
  // Existence check happens at use-site; here we only enforce the prefix and
  // shape so we never spawn a tool against an attacker-controlled location.
}
