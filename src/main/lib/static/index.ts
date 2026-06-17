// Static APK Inspector — public API surface.
//
// One ergonomic object (`staticApi`) the rest of the system (Electron IPC,
// the MCP HTTP bridge, and the renderer over preload) calls into. Every
// method is implemented in a sibling file; this index ties them together,
// signs them with the IPC type aliases from `common/types`, and wires the
// matching channels so the renderer can `ipcRenderer.invoke('apkInfo', …)`.
//
// Calling `init()` is idempotent and side-effect free apart from registering
// the IPC handlers. The toolchain resolver caches lookups internally — we do
// not pre-resolve any binaries here so the app can start even if no static
// tools are installed (each call surfaces `tool_missing:<name>` lazily).

import path from 'path'
import fs from 'fs-extra'
import { handleEvent } from 'share/main/lib/util'
import log from 'share/common/log'
import { pullApk } from './apkPull'
import { apkInfo as _apkInfoBare, apkManifest as _apkManifestBare } from './aapt2'
import { apkSigningInfo as _apkSigningInfoBare } from './apksigner'
import {
  apkClasses as _apkClassesBare,
  apkClassDecompile,
  apkClassDecompileBatch,
} from './jadx'
import { apkClassSmali, apkResources } from './apktool'
import { apkNativeLibs as _apkNativeLibsBare, apkNativeSymbols } from './nativeLibs'
import { apkFileTree as _apkFileTreeBare, apkAssetRead } from './fileTree'
import { memoApk } from './cache'
import { apkComposition } from './composition'
import { apkStrings } from './strings'
import {
  apkResourceTable,
  apkTranslationMatrix,
  apkUnusedResources,
} from './resources'
import { apkDeobfuscate as _apkDeobfBare } from './deobf'
import type {
  IApkInfo,
  IpcApkInfo,
  IpcApkManifest,
  IpcApkClasses,
  IpcApkClassDecompile,
  IpcApkClassDecompileBatch,
  IpcApkClassSmali,
  IpcApkNativeLibs,
  IpcApkNativeSymbols,
  IpcApkSigningInfo,
  IpcApkFileTree,
  IpcApkAssetRead,
  IpcApkComposition,
  IpcApkResourceTable,
  IpcApkTranslationMatrix,
  IpcApkUnusedResources,
  IpcApkStrings,
  IpcApkDeobfuscate,
  IpcPullApk,
} from 'common/types'

const logger = log('static')

// `apkInfo` in aapt2.ts is the low-level parser; we shadow it here with a
// wrapper that composes badging + signing fingerprints + on-disk sizes for
// every split that lives next to the base.apk in the apk-cache, so a
// single MCP/IPC call returns a complete `IApkInfo`. The wrapper also
// degrades gracefully when apksigner is missing — it returns badging info
// with an empty `signingFingerprints` array rather than failing the call.
const apkInfo: IpcApkInfo = (apkPath: string): Promise<IApkInfo> =>
  memoApk('apkInfo', apkPath, () => apkInfoUncached(apkPath))

const apkInfoUncached = async function (apkPath: string): Promise<IApkInfo> {
  // Sibling splits live next to the base APK by `apkPull` convention. We
  // discover them with fs.readdir to avoid threading the pullApk return
  // value through every caller.
  const dir = path.dirname(apkPath)
  const base = path.basename(apkPath)
  let splitPaths: string[] = []
  try {
    const entries = await fs.readdir(dir)
    splitPaths = entries
      .filter(
        (n) =>
          n !== base &&
          n.toLowerCase().endsWith('.apk') &&
          !n.startsWith('.')
      )
      .map((n) => path.join(dir, n))
  } catch {
    // Single-APK callers (host-uploaded APKs) don't sit in a managed cache
    // directory. That's fine; we just report zero splits.
    splitPaths = []
  }

  const signingFingerprints: IApkInfo['signingFingerprints'] = []
  try {
    // Use the cached wrapper so opening the Signing sub-tab doesn't
    // re-spawn apksigner moments after `apkInfo` already produced the
    // signers.
    const signers = await memoApk('apkSigningInfo', apkPath, () =>
      _apkSigningInfoBare(apkPath)
    )
    const seen = new Set<string>()
    for (const s of signers) {
      const key = `${s.fingerprintSha1}/${s.fingerprintSha256}`
      if (seen.has(key)) continue
      seen.add(key)
      signingFingerprints.push({
        sha1: s.fingerprintSha1,
        sha256: s.fingerprintSha256,
      })
    }
  } catch (e) {
    logger.warn(
      'apkSigningInfo failed for',
      apkPath,
      '— continuing without fingerprints:',
      e as Error
    )
  }

  return _apkInfoBare(apkPath, splitPaths, signingFingerprints)
}

// §2.1 efficiency — wrap each expensive single-APK operation in a
// mtime-keyed cache. Concurrent calls share the in-flight Promise so the
// Static Analysis tab's lazy-loads don't double-spawn jadx/aapt2 when the
// user tabs quickly. Failures are NOT cached.
const _pullApk: IpcPullApk = pullApk
const _apkManifest: IpcApkManifest = (apkPath) =>
  memoApk('apkManifest', apkPath, () => _apkManifestBare(apkPath))
const _apkClasses: IpcApkClasses = (apkPath, opts) => {
  // Caching keys on `(apkPath, mtime, pattern, limit)` would balloon the
  // cache. Instead we cache the FULL list once and filter in-memory on hit.
  if (opts && (opts.pattern || opts.limit)) {
    return _apkClassesBare(apkPath, opts)
  }
  return memoApk('apkClasses', apkPath, () => _apkClassesBare(apkPath))
}
const _apkClassDecompile: IpcApkClassDecompile = apkClassDecompile
const _apkClassDecompileBatch: IpcApkClassDecompileBatch = apkClassDecompileBatch
const _apkClassSmali: IpcApkClassSmali = apkClassSmali
const _apkNativeLibs: IpcApkNativeLibs = (apkPath) =>
  memoApk('apkNativeLibs', apkPath, () => _apkNativeLibsBare(apkPath))
const _apkNativeSymbols: IpcApkNativeSymbols = apkNativeSymbols
const _apkSigningInfo: IpcApkSigningInfo = (apkPath) =>
  memoApk('apkSigningInfo', apkPath, () => _apkSigningInfoBare(apkPath))
const _apkFileTree: IpcApkFileTree = (apkPath) =>
  memoApk('apkFileTree', apkPath, () => _apkFileTreeBare(apkPath))
const _apkAssetRead: IpcApkAssetRead = apkAssetRead

// §6 — new Static Analysis tools, all cached on `(apkPath, mtime)` so a
// jadx-gui-style click-around stays fast. Each function is a 1-line
// adapter — the heavy lifting lives in its own module.
const _apkComposition: IpcApkComposition = (apkPath) =>
  memoApk('apkComposition', apkPath, () => apkComposition(apkPath))
const _apkResourceTable: IpcApkResourceTable = (apkPath, opts) => {
  if (opts && opts.kind) return apkResourceTable(apkPath, opts)
  return memoApk('apkResourceTable', apkPath, () => apkResourceTable(apkPath))
}
const _apkTranslationMatrix: IpcApkTranslationMatrix = (apkPath) =>
  memoApk('apkTranslationMatrix', apkPath, () => apkTranslationMatrix(apkPath))
const _apkUnusedResources: IpcApkUnusedResources = (apkPath, opts) =>
  // `slow: true` is the rare slow path; default-arg version returns []
  // immediately and isn't worth caching.
  apkUnusedResources(apkPath, opts ?? {})
const _apkStrings: IpcApkStrings = (apkPath, pattern, opts) =>
  // String-search results are pattern-keyed, so we don't cache them at
  // the static-api layer.
  apkStrings(apkPath, pattern, opts ?? {})
const _apkDeobf: IpcApkDeobfuscate = (apkPath) =>
  memoApk('apkDeobf', apkPath, () => _apkDeobfBare(apkPath))

// Public API used by the HTTP/MCP bridge to avoid duplicating the channel
// wiring. The function shapes match the IPC types one-to-one.
export const staticApi = {
  pullApk: _pullApk,
  apkInfo,
  apkManifest: _apkManifest,
  apkClasses: _apkClasses,
  apkClassDecompile: _apkClassDecompile,
  apkClassDecompileBatch: _apkClassDecompileBatch,
  apkClassSmali: _apkClassSmali,
  apkNativeLibs: _apkNativeLibs,
  apkNativeSymbols: _apkNativeSymbols,
  apkSigningInfo: _apkSigningInfo,
  apkFileTree: _apkFileTree,
  apkAssetRead: _apkAssetRead,
  apkComposition: _apkComposition,
  apkResourceTable: _apkResourceTable,
  apkTranslationMatrix: _apkTranslationMatrix,
  apkUnusedResources: _apkUnusedResources,
  apkStrings: _apkStrings,
  apkDeobfuscate: _apkDeobf,
  // Useful side-channel for callers that want to dig into resources but
  // we don't expose this over IPC yet — keep it accessible for in-process
  // consumers (e.g. future renderer side-streams).
  apkResources,
}

export function init() {
  handleEvent('pullApk', _pullApk)
  handleEvent('apkInfo', apkInfo)
  handleEvent('apkManifest', _apkManifest)
  handleEvent('apkClasses', _apkClasses)
  handleEvent('apkClassDecompile', _apkClassDecompile)
  handleEvent('apkClassDecompileBatch', _apkClassDecompileBatch)
  handleEvent('apkClassSmali', _apkClassSmali)
  handleEvent('apkNativeLibs', _apkNativeLibs)
  handleEvent('apkNativeSymbols', _apkNativeSymbols)
  handleEvent('apkSigningInfo', _apkSigningInfo)
  handleEvent('apkFileTree', _apkFileTree)
  handleEvent('apkAssetRead', _apkAssetRead)
  handleEvent('apkComposition', _apkComposition)
  handleEvent('apkResourceTable', _apkResourceTable)
  handleEvent('apkTranslationMatrix', _apkTranslationMatrix)
  handleEvent('apkUnusedResources', _apkUnusedResources)
  handleEvent('apkStrings', _apkStrings)
  handleEvent('apkDeobfuscate', _apkDeobf)
  logger.info('static API channels registered')
}
