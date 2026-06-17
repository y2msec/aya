// §6.9 — Resource enumeration & locale audit.
//
// Three tools land here:
//   aya_apk_resources({apkPath, kind?})        — full table of every
//     declared resource of `kind` (string|drawable|dimen|color|style|...).
//     Values are grouped per qualifier (locale / density / screen size /
//     ...). Decoded via `apktool d` which is already plumbed elsewhere.
//
//   aya_apk_translation_matrix({apkPath})      — for every string key,
//     which locales have a translation. Useful for finding missing strings
//     before shipping a localised release.
//
//   aya_apk_unused_resources({apkPath, slow})  — string/drawable keys not
//     referenced from any DEX class or another XML resource. Behind a
//     `slow: true` flag because the DEX xref scan is O(classes × keys).
//     Returns `[]` if the caller didn't opt in.
//
// We rely on the apktool decode side-effect that `apkResources()` already
// uses. Decoded output sits under `apk-cache/<pkg>/_apktool/` (so the
// decode is shared across calls within a session).

import path from 'node:path'
import fs from 'fs-extra'
import { assertValidApkPath } from './apkPull'
import { getOrDecodeApktool } from './apktool'
import { apkClasses } from './jadx'

const VALUES_RE = /^values(?:-(.+))?$/

export interface IResourceEntry {
  type: string
  name: string
  values: Array<{ qualifier: string; value: string; source: string }>
}

export interface ITranslationMatrix {
  locales: string[]
  keys: Array<{ name: string; present: Record<string, boolean> }>
  missingPerLocale: Record<string, number>
}

export interface IUnusedResource {
  type: string
  name: string
  declaredIn: string
}

/**
 * Walk every `res/values{-qual}/*.xml` and yield `(qualifier, file, xml)`
 * triples. Centralised so the three callers share parsing logic without
 * each one re-walking the tree.
 */
async function* walkValuesDirs(root: string) {
  const resDir = path.join(root, 'res')
  if (!(await fs.pathExists(resDir))) return
  const entries = await fs.readdir(resDir)
  for (const dirName of entries) {
    const m = VALUES_RE.exec(dirName)
    if (!m) continue
    const qualifier = m[1] || 'default'
    const dirPath = path.join(resDir, dirName)
    const stat = await fs.stat(dirPath).catch(() => null)
    if (!stat?.isDirectory()) continue
    const files = await fs.readdir(dirPath)
    for (const f of files) {
      if (!f.endsWith('.xml')) continue
      const full = path.join(dirPath, f)
      const xml = await fs.readFile(full, 'utf-8').catch(() => '')
      if (xml) yield { qualifier, file: path.join('res', dirName, f), xml }
    }
  }
}

// Lightweight `<resources>`-XML parser. We deliberately don't pull in
// xml2js — the format is tiny and a regex hits the same hit rate without
// the dependency churn.
function parseResourcesXml(xml: string): Array<{ type: string; name: string; value: string }> {
  const out: Array<{ type: string; name: string; value: string }> = []
  // Match <string name="..">val</string>, <integer name=".." />, etc.
  // We tolerate attributes in any order between `name=` and the closing
  // `>` / `/>`.
  const re =
    /<(string|integer|bool|color|dimen|style|plurals|string-array|integer-array|attr|declare-styleable|item)\b[^>]*\bname="([^"]+)"[^>]*(?:\/>|>([\s\S]*?)<\/\1>)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml)) !== null) {
    out.push({
      type: m[1],
      name: m[2],
      value: m[3] ?? '',
    })
  }
  return out
}

export async function apkResourceTable(
  apkPath: string,
  opts: { kind?: string } = {}
): Promise<IResourceEntry[]> {
  assertValidApkPath(apkPath)
  const root = await getOrDecodeApktool(apkPath)
  const wanted = opts.kind
  const byKey = new Map<string, IResourceEntry>()
  for await (const { qualifier, file, xml } of walkValuesDirs(root)) {
    for (const item of parseResourcesXml(xml)) {
      if (wanted && item.type !== wanted) continue
      const key = `${item.type}/${item.name}`
      let slot = byKey.get(key)
      if (!slot) {
        slot = { type: item.type, name: item.name, values: [] }
        byKey.set(key, slot)
      }
      slot.values.push({ qualifier, value: item.value, source: file })
    }
  }
  return Array.from(byKey.values())
}

export async function apkTranslationMatrix(
  apkPath: string
): Promise<ITranslationMatrix> {
  assertValidApkPath(apkPath)
  const root = await getOrDecodeApktool(apkPath)
  const locales = new Set<string>(['default'])
  const keys = new Map<string, Record<string, boolean>>()
  for await (const { qualifier, xml } of walkValuesDirs(root)) {
    locales.add(qualifier)
    for (const item of parseResourcesXml(xml)) {
      if (item.type !== 'string' && item.type !== 'plurals' && item.type !== 'string-array') {
        continue
      }
      let slot = keys.get(item.name)
      if (!slot) {
        slot = {}
        keys.set(item.name, slot)
      }
      slot[qualifier] = true
    }
  }
  const localeList = Array.from(locales).sort()
  const missingPerLocale: Record<string, number> = {}
  for (const loc of localeList) missingPerLocale[loc] = 0
  const out: Array<{ name: string; present: Record<string, boolean> }> = []
  for (const [name, present] of keys) {
    for (const loc of localeList) {
      if (!present[loc]) missingPerLocale[loc]++
    }
    out.push({ name, present })
  }
  return {
    locales: localeList,
    keys: out,
    missingPerLocale,
  }
}

/**
 * §6.9 dead-resource detection. Walks every DEX class FQN and every
 * `res/**` XML for references to each declared resource, then returns the
 * ones with zero references. Gated behind `slow: true` because the inner
 * loop is O(classes × keys) — on a moderately-sized APK with ~30k classes
 * and ~5k keys that's 150M comparisons.
 */
export async function apkUnusedResources(
  apkPath: string,
  opts: { slow?: boolean } = {}
): Promise<IUnusedResource[]> {
  assertValidApkPath(apkPath)
  if (!opts.slow) {
    return []
  }
  const root = await getOrDecodeApktool(apkPath)

  // Collect every declared (type, name).
  const declarations = new Map<string, { type: string; name: string; declaredIn: string }>()
  for await (const { file, xml } of walkValuesDirs(root)) {
    for (const item of parseResourcesXml(xml)) {
      const key = `${item.type}/${item.name}`
      if (!declarations.has(key)) {
        declarations.set(key, { type: item.type, name: item.name, declaredIn: file })
      }
    }
  }
  if (declarations.size === 0) return []

  // Build a set of "could be referenced" candidate strings to grep for.
  // Resource references appear as:
  //   In XML:  @<type>/<name>     or  ?attr/<name>      or  @android:<type>/<name>
  //   In DEX:  R$<type>.<name>    or "name" literal (rare)
  // We compile a single tester per name to keep the inner loop simple.
  const refStrings = new Map<string, Set<string>>()
  for (const [key, decl] of declarations) {
    refStrings.set(key, new Set([
      `@${decl.type}/${decl.name}`,
      `?${decl.type}/${decl.name}`,
      `@android:${decl.type}/${decl.name}`,
      `R$${decl.type}`,
      decl.name,
    ]))
  }

  // Build a "haystack" of every XML file outside `values{-qual}/` plus the
  // full DEX class list. We accumulate hit info per key.
  const used = new Set<string>()

  // 1. XML scan (layouts, drawables, menus, navigation, ...).
  const resDir = path.join(root, 'res')
  async function scanXml(dir: string) {
    let entries: string[]
    try { entries = await fs.readdir(dir) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e)
      let st
      try { st = await fs.stat(full) } catch { continue }
      if (st.isDirectory()) {
        if (path.basename(full).startsWith('values')) continue
        await scanXml(full)
      } else if (e.endsWith('.xml')) {
        const text = await fs.readFile(full, 'utf-8').catch(() => '')
        if (!text) continue
        for (const [key, terms] of refStrings) {
          if (used.has(key)) continue
          // We test against the simple `@type/name` form first — fewest
          // false positives — then fall back to the bare name (which over-
          // matches but only adds an entry to `used`).
          const direct = `@${declarations.get(key)!.type}/${declarations.get(key)!.name}`
          if (text.includes(direct)) {
            used.add(key)
            continue
          }
          for (const t of terms) {
            if (text.includes(t)) { used.add(key); break }
          }
        }
      }
    }
  }
  await scanXml(resDir)

  // 2. DEX class FQN scan. R$<type> appears in any class that references
  //    a resource via R.<type>.<name>.
  const classes = await apkClasses(apkPath)
  for (const c of classes) {
    for (const [key] of refStrings) {
      if (used.has(key)) continue
      const decl = declarations.get(key)!
      // R$type pattern (e.g. com.foo.R$string).
      if (c.fqn.endsWith('.R$' + decl.type)) {
        used.add(key)
        continue
      }
      // Inner-class style: com.foo.R$string$inner. Rare; skip.
    }
  }
  // DEX class names won't carry the resource `name` itself; the name comes
  // from the int constants inside the class, which we don't decode here.
  // The above conservatively marks every key whose declaring `R$<type>` is
  // referenced anywhere. Treat the residual list as "candidates" rather
  // than ground truth — documented in the tool description.

  const out: IUnusedResource[] = []
  for (const [key, decl] of declarations) {
    if (!used.has(key)) {
      out.push({ type: decl.type, name: decl.name, declaredIn: decl.declaredIn })
    }
  }
  return out
}
