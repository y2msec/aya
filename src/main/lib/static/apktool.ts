// Resource and smali extraction via `apktool d`.
//
// `apktool d -f -o <out> <apk>` produces:
//
//   <out>/AndroidManifest.xml             # decoded manifest
//   <out>/res/values/strings.xml          # default locale strings
//   <out>/res/values-<locale>/strings.xml # other locales
//   <out>/res/layout/*.xml                # layouts
//   <out>/smali/<pkg path>/<Class>.smali  # smali source
//   <out>/smali_classes2/...              # secondary DEXes
//
// The decode is cached per (apkPath, apk size, mtime) under
// `<userData>/apk-cache/.apktool/<hash>/` so that subsequent `smali` /
// `resources` calls for the same APK don't re-extract. Cache entries are
// reaped when the APK file changes underneath them.

import fs from 'fs-extra'
import path from 'path'
import { createHash } from 'crypto'
import { runTool } from './toolchain'
import { assertValidApkPath, getApkCacheRoot } from './apkPull'
import { assertValidFqn } from './jadx'
import log from 'share/common/log'

const logger = log('static/apktool')

async function cacheKey(apkPath: string): Promise<string> {
  const st = await fs.stat(apkPath)
  const h = createHash('sha1')
  h.update(apkPath)
  h.update('\0')
  h.update(String(st.size))
  h.update('\0')
  h.update(String(Math.floor(st.mtimeMs)))
  return h.digest('hex').slice(0, 16)
}

// Renamed-export for §6.9 use. The original `getOrDecode` private helper
// is kept as the canonical name; `getOrDecodeApktool` is the re-export.
export { getOrDecode as getOrDecodeApktool }
async function getOrDecode(apkPath: string): Promise<string> {
  assertValidApkPath(apkPath)
  const key = await cacheKey(apkPath)
  const cacheRoot = path.join(getApkCacheRoot(), '.apktool', key)
  const sentinel = path.join(cacheRoot, '.aya-ok')
  if (await fs.pathExists(sentinel)) return cacheRoot

  await fs.remove(cacheRoot)
  await fs.ensureDir(path.dirname(cacheRoot))
  logger.debug('apktool decoding', apkPath, '->', cacheRoot)
  await runTool(
    'apktool',
    ['d', '-f', '--no-debug-info', '-o', cacheRoot, apkPath],
    { maxBuffer: 256 * 1024 * 1024 }
  )
  await fs.writeFile(sentinel, String(Date.now()))
  return cacheRoot
}

/**
 * Resolve the smali source for a Java FQN. apktool produces one `.smali`
 * file per class, mirroring the package path under `smali/` (or
 * `smali_classes{2,3,…}/` for secondary DEXes). For inner classes
 * (`Outer$Inner`) the file lives at `smali/.../Outer$Inner.smali` directly,
 * so the FQN→path translation is essentially a slash swap with the dollar
 * sign preserved.
 */
export async function apkClassSmali(
  apkPath: string,
  fqn: string
): Promise<{ smali: string }> {
  assertValidApkPath(apkPath)
  assertValidFqn(fqn)
  const root = await getOrDecode(apkPath)
  const rel = fqn.replace(/\./g, '/') + '.smali'

  // Try smali, smali_classes2, smali_classes3, ... in order.
  for (let i = 0; i < 10; i++) {
    const dir = i === 0 ? 'smali' : `smali_classes${i + 1}`
    const candidate = path.join(root, dir, rel)
    if (await fs.pathExists(candidate)) {
      return { smali: await fs.readFile(candidate, 'utf-8') }
    }
  }
  throw new Error(`smali source not found for ${fqn}`)
}

/** Parse the simple `<string name="key">value</string>` form. */
function parseStringsXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /<string\s+[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    const key = m[1]
    // Decode the small set of XML entities present in strings.xml.
    const val = m[2]
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/\\'/g, "'")
      .replace(/\\"/g, '"')
    out[key] = val
  }
  return out
}

export async function apkResources(
  apkPath: string
): Promise<{ strings: Record<string, string>; layouts: string[] }> {
  assertValidApkPath(apkPath)
  const root = await getOrDecode(apkPath)
  const strings: Record<string, string> = {}
  const stringsPath = path.join(root, 'res', 'values', 'strings.xml')
  if (await fs.pathExists(stringsPath)) {
    const xml = await fs.readFile(stringsPath, 'utf-8')
    Object.assign(strings, parseStringsXml(xml))
  }
  const layoutsDir = path.join(root, 'res', 'layout')
  let layouts: string[] = []
  if (await fs.pathExists(layoutsDir)) {
    layouts = (await fs.readdir(layoutsDir))
      .filter((n) => n.endsWith('.xml'))
      .sort()
  }
  return { strings, layouts }
}
