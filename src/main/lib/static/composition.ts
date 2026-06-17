// §6.5 — APK composition report.
//
// Purely static analysis. Builds on top of the existing apkFileTree (size
// + mime per entry) and apkClasses (DEX class list). We classify each
// file into a category, sum sizes, then run a small library fingerprint
// scan over the class list to identify bundled deps.
//
// Library fingerprints are hand-curated under
// `resources/static/library-fingerprints.json`. The lockfile shape:
//   { libraries: [{ name, signatures: [<class-prefix>], versionFrom? }] }
// `versionFrom` is a regex extracted from any class name; first match
// wins. Missing fingerprint file → empty libraries list (degrades).

import path from 'node:path'
import fs from 'fs-extra'
import { assertValidApkPath } from './apkPull'
import { apkFileTree } from './fileTree'
import { apkClasses } from './jadx'
import { resolveResources } from 'share/main/lib/util'

export interface IApkComposition {
  sizeByCategory: {
    dex: number
    resources: number
    nativeLibs: number
    assets: number
    metaInf: number
    other: number
    perAbi: Record<string, number>
  }
  totalUncompressed: number
  totalCompressed: number
  dexes: Array<{ file: string; classCount: number; methodCount?: number; libraries: string[] }>
  libraries: Array<{ name: string; detectedVersion?: string; evidence: string[] }>
  topFiles: Array<{ path: string; size: number; mime?: string }>
}

interface FingerprintsFile {
  libraries: Array<{
    name: string
    signatures: string[]
    versionFrom?: string
  }>
}

let cachedFp: FingerprintsFile | null = null

async function loadFingerprints(): Promise<FingerprintsFile> {
  if (cachedFp) return cachedFp
  const p = resolveResources(path.join('static', 'library-fingerprints.json'))
  if (!(await fs.pathExists(p))) {
    cachedFp = { libraries: [] }
    return cachedFp
  }
  cachedFp = (await fs.readJson(p)) as FingerprintsFile
  return cachedFp
}

function categorise(innerPath: string): keyof IApkComposition['sizeByCategory'] | 'native' {
  if (innerPath.startsWith('classes') && innerPath.endsWith('.dex')) return 'dex'
  if (innerPath.startsWith('res/')) return 'resources'
  if (innerPath.startsWith('lib/')) return 'native'
  if (innerPath.startsWith('assets/')) return 'assets'
  if (innerPath.startsWith('META-INF/')) return 'metaInf'
  return 'other'
}

export async function apkComposition(apkPath: string): Promise<IApkComposition> {
  assertValidApkPath(apkPath)
  const [tree, classes, fp] = await Promise.all([
    apkFileTree(apkPath),
    apkClasses(apkPath),
    loadFingerprints(),
  ])

  const sizeByCategory: IApkComposition['sizeByCategory'] = {
    dex: 0, resources: 0, nativeLibs: 0, assets: 0, metaInf: 0, other: 0,
    perAbi: {},
  }
  let totalUncompressed = 0
  for (const e of tree) {
    totalUncompressed += e.size
    const c = categorise(e.path)
    if (c === 'native') {
      sizeByCategory.nativeLibs += e.size
      const abi = e.path.split('/')[1]
      if (abi) sizeByCategory.perAbi[abi] = (sizeByCategory.perAbi[abi] || 0) + e.size
    } else {
      ;(sizeByCategory as any)[c] += e.size
    }
  }
  const totalCompressed = (await fs.stat(apkPath)).size

  // Library fingerprint scan.
  const libHits = new Map<string, { evidence: Set<string>; version?: string }>()
  for (const cls of classes) {
    for (const lib of fp.libraries) {
      for (const sig of lib.signatures) {
        if (cls.fqn === sig || cls.fqn.startsWith(sig + '.') || cls.fqn.startsWith(sig)) {
          const slot = libHits.get(lib.name) ?? { evidence: new Set<string>() }
          if (slot.evidence.size < 5) slot.evidence.add(cls.fqn)
          if (lib.versionFrom && !slot.version) {
            const m = new RegExp(lib.versionFrom).exec(cls.fqn)
            if (m && m[1]) slot.version = m[1]
          }
          libHits.set(lib.name, slot)
          break
        }
      }
    }
  }
  const libraries = Array.from(libHits.entries()).map(([name, v]) => ({
    name,
    ...(v.version ? { detectedVersion: v.version } : {}),
    evidence: Array.from(v.evidence),
  }))

  // Per-DEX class counts + library attribution.
  const dexes: IApkComposition['dexes'] = []
  const byDex = new Map<string, { count: number; libs: Set<string> }>()
  for (const c of classes) {
    const d = c.dex || 'classes.dex'
    const slot = byDex.get(d) ?? { count: 0, libs: new Set<string>() }
    slot.count++
    for (const lib of fp.libraries) {
      for (const sig of lib.signatures) {
        if (c.fqn.startsWith(sig)) {
          slot.libs.add(lib.name)
          break
        }
      }
    }
    byDex.set(d, slot)
  }
  for (const [file, v] of byDex) {
    dexes.push({ file, classCount: v.count, libraries: Array.from(v.libs) })
  }
  dexes.sort((a, b) => a.file.localeCompare(b.file))

  // Top files by size.
  const topFiles = [...tree]
    .sort((a, b) => b.size - a.size)
    .slice(0, 20)
    .map((e) => {
      const out: { path: string; size: number; mime?: string } = {
        path: e.path,
        size: e.size,
      }
      if (e.mime) out.mime = e.mime
      return out
    })

  return {
    sizeByCategory,
    totalUncompressed,
    totalCompressed,
    dexes,
    libraries,
    topFiles,
  }
}
