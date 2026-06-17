// Static APK introspection via `aapt2`. We use three sub-commands:
//
//   `aapt2 dump badging <apk>`        — flat key/value summary (package id,
//                                       version codes, sdk versions, splits).
//   `aapt2 dump xmltree <apk>          — binary AndroidManifest decoded to an
//      --file AndroidManifest.xml`      indented Element/Attribute tree.
//   `aapt2 dump permissions <apk>`    — declared + requested permissions.
//
// The xmltree output is *not* XML. It is aapt2's own indented dump, e.g.
//
//   N: android=http://schemas.android.com/apk/res/android
//     E: manifest (line=2)
//       A: package="com.example" (Raw: "com.example")
//       A: android:versionCode(0x0101021b)=(type 0x10)0x1
//       E: application (line=10)
//         A: android:debuggable(0x0101000f)=(type 0x12)0xffffffff
//         E: activity (line=15)
//           A: android:name(0x01010003)="com.example.MainActivity" ...
//
// We parse the indented tree into a real DOM, re-serialize it as plain XML
// for the `raw` field, and derive the typed `IApkManifest` shape from the
// parsed tree.

import fs from 'fs-extra'
import { runTool } from './toolchain'
import { assertValidApkPath } from './apkPull'
import type {
  IApkInfo,
  IApkManifest,
  IComponentInfo,
  IComponents,
} from 'common/types'

// ---------------------------------------------------------------------------
// `aapt2 dump badging` parser
// ---------------------------------------------------------------------------

interface BadgingFields {
  pkg?: string
  versionCode?: number
  versionName?: string
  minSdk?: number
  targetSdk?: number
  compileSdk?: number
  installLocation?: 'auto' | 'internalOnly' | 'preferExternal'
  splits: string[]
}

/**
 * Pluck `key='value'` pairs from a badging line. aapt2 quotes string values
 * with single quotes and emits numeric attributes as bare tokens, so the
 * caller decides how to coerce each field.
 */
function parseBadgingKv(line: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /(\w+)='((?:[^'\\]|\\.)*)'/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    out[m[1]] = m[2]
  }
  return out
}

export function parseBadging(text: string): BadgingFields {
  const fields: BadgingFields = { splits: [] }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('package:')) {
      const kv = parseBadgingKv(line)
      if (kv.name) fields.pkg = kv.name
      if (kv.versionCode) fields.versionCode = Number(kv.versionCode)
      if (kv.versionName) fields.versionName = kv.versionName
      if (kv.compileSdkVersion) fields.compileSdk = Number(kv.compileSdkVersion)
      // aapt2 emits installLocation as a token outside the kv format on some
      // builds; we re-read it below if present.
    } else if (line.startsWith('sdkVersion:')) {
      const m = /sdkVersion:'(\d+)'/.exec(line)
      if (m) fields.minSdk = Number(m[1])
    } else if (line.startsWith('targetSdkVersion:')) {
      const m = /targetSdkVersion:'(\d+)'/.exec(line)
      if (m) fields.targetSdk = Number(m[1])
    } else if (line.startsWith('install-location:')) {
      const m = /install-location:'(\w+)'/.exec(line)
      if (m && (m[1] === 'auto' || m[1] === 'internalOnly' || m[1] === 'preferExternal')) {
        fields.installLocation = m[1]
      }
    } else if (line.startsWith('split:')) {
      const m = /split='([^']+)'/.exec(line)
      if (m) fields.splits.push(m[1])
    }
  }
  return fields
}

export async function apkBadging(apkPath: string): Promise<BadgingFields> {
  assertValidApkPath(apkPath)
  const { stdout } = await runTool('aapt2', ['dump', 'badging', apkPath])
  return parseBadging(stdout)
}

// ---------------------------------------------------------------------------
// `aapt2 dump xmltree` parser
// ---------------------------------------------------------------------------

interface XmlNode {
  tag: string
  attrs: Record<string, string>
  children: XmlNode[]
}

const ATTR_RE = /^A:\s+(?:[^:]+:)?([A-Za-z0-9_]+)(?:\([^)]*\))?=(.*)$/

/**
 * Decode aapt2's attribute value form. Examples:
 *
 *   "com.example"                       → com.example  (quoted string)
 *   (Raw: "com.example")                → com.example  (raw fallback)
 *   (type 0x10)0x1                      → 1            (integer)
 *   (type 0x12)0xffffffff               → true         (boolean true)
 *   (type 0x12)0x0                      → false        (boolean false)
 *   @0x7f0a0001                         → @0x7f0a0001  (resource ref kept)
 */
function decodeXmlAttrValue(raw: string): string {
  const trimmed = raw.trim()
  // Quoted string form: "value" possibly followed by `(Raw: "...")`.
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(trimmed)
  if (quoted) {
    return quoted[1].replace(/\\(.)/g, '$1')
  }
  // Raw-only fallback: `(Raw: "value")`.
  const rawOnly = /\(Raw:\s*"((?:[^"\\]|\\.)*)"\)/.exec(trimmed)
  if (rawOnly) return rawOnly[1]
  // Boolean.
  const boolMatch = /\(type 0x12\)(0x[0-9a-fA-F]+)/.exec(trimmed)
  if (boolMatch) {
    return boolMatch[1] === '0x0' ? 'false' : 'true'
  }
  // Integer (type 0x10/0x11).
  const intMatch = /\(type 0x1[01]\)(0x[0-9a-fA-F]+|-?\d+)/.exec(trimmed)
  if (intMatch) {
    const n = intMatch[1].startsWith('0x')
      ? parseInt(intMatch[1], 16)
      : parseInt(intMatch[1], 10)
    return String(n)
  }
  return trimmed
}

/**
 * Convert the indented aapt2 xmltree dump into a real DOM. The grammar is:
 *
 *   N: <ns>=<uri>           # namespace declaration (we ignore)
 *   E: <tag> (line=NN)      # opens an element
 *   A: <prefix>:<name>(...)=...  # attribute on the most recent element
 *
 * Indentation is two spaces per level. We never trust the indent alone — we
 * also use the `E:` markers to track open elements.
 */
export function parseXmltree(text: string): XmlNode | null {
  const lines = text.split(/\r?\n/)
  type Frame = { node: XmlNode; depth: number }
  const stack: Frame[] = []
  let root: XmlNode | null = null

  for (const raw of lines) {
    if (!raw) continue
    const indentMatch = /^(\s*)/.exec(raw)
    const indent = indentMatch ? indentMatch[1].length : 0
    const trimmed = raw.trim()
    if (!trimmed) continue

    if (trimmed.startsWith('N:')) continue // namespace declaration

    if (trimmed.startsWith('E:')) {
      const m = /^E:\s+(?:([^:]+):)?([A-Za-z0-9_-]+)/.exec(trimmed)
      if (!m) continue
      const tag = m[2]
      const node: XmlNode = { tag, attrs: {}, children: [] }
      // Pop frames whose indent is >= our indent.
      while (stack.length > 0 && stack[stack.length - 1].depth >= indent) {
        stack.pop()
      }
      const parent = stack[stack.length - 1]
      if (parent) {
        parent.node.children.push(node)
      } else if (!root) {
        root = node
      }
      stack.push({ node, depth: indent })
    } else if (trimmed.startsWith('A:')) {
      const m = ATTR_RE.exec(trimmed)
      if (!m) continue
      const top = stack[stack.length - 1]
      if (!top) continue
      top.node.attrs[m[1]] = decodeXmlAttrValue(m[2])
    }
  }

  return root
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Re-serialize a parsed manifest tree into plain XML (no namespaces). */
export function serializeXml(node: XmlNode, indent = 0): string {
  const pad = '  '.repeat(indent)
  const attrs = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
    .join('')
  if (node.children.length === 0) {
    return `${pad}<${node.tag}${attrs}/>`
  }
  const inner = node.children
    .map((c) => serializeXml(c, indent + 1))
    .join('\n')
  return `${pad}<${node.tag}${attrs}>\n${inner}\n${pad}</${node.tag}>`
}

// ---------------------------------------------------------------------------
// Manifest → IApkManifest derivation
// ---------------------------------------------------------------------------

function findChildren(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c) => c.tag === tag)
}

function findChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag)
}

function boolAttr(node: XmlNode, name: string, fallback?: boolean): boolean | undefined {
  const v = node.attrs[name]
  if (v === undefined) return fallback
  return v === 'true' || v === '1'
}

function actionsOf(node: XmlNode): string[] {
  // Collect actions across all <intent-filter> children.
  const actions: string[] = []
  for (const f of findChildren(node, 'intent-filter')) {
    for (const a of findChildren(f, 'action')) {
      if (a.attrs.name) actions.push(a.attrs.name)
    }
  }
  return actions
}

function asComponent(
  pkg: string,
  node: XmlNode,
  kind: 'activity' | 'service' | 'receiver' | 'provider'
): IComponentInfo {
  const name = node.attrs.name
    ? node.attrs.name.startsWith('.')
      ? pkg + node.attrs.name
      : node.attrs.name.includes('.')
        ? node.attrs.name
        : `${pkg}.${node.attrs.name}`
    : ''
  const c: IComponentInfo = {
    name,
    enabled: boolAttr(node, 'enabled', true) ?? true,
    exported: boolAttr(node, 'exported'),
    source: 'resolver',
  }
  if (node.attrs.launchMode) c.launchMode = node.attrs.launchMode
  if (node.attrs.permission) c.permission = node.attrs.permission
  if (kind === 'provider') {
    c.source = 'provider-list'
    if (node.attrs.authorities) {
      c.authorities = node.attrs.authorities.split(';').filter(Boolean)
    }
  }
  const actions = actionsOf(node)
  if (actions.length > 0) c.intentActions = actions
  return c
}

function deriveComponents(manifest: XmlNode): IComponents {
  const pkg = manifest.attrs.package || ''
  const application = findChild(manifest, 'application')
  const out: IComponents = {
    activities: [],
    services: [],
    receivers: [],
    providers: [],
    dynamicReceivers: [],
    grantedPermissions: [],
    requestedPermissions: [],
  }

  if (application) {
    for (const a of findChildren(application, 'activity')) {
      out.activities.push(asComponent(pkg, a, 'activity'))
    }
    for (const a of findChildren(application, 'activity-alias')) {
      // Aliases share the activity surface from PackageManager's POV.
      out.activities.push(asComponent(pkg, a, 'activity'))
    }
    for (const s of findChildren(application, 'service')) {
      out.services.push(asComponent(pkg, s, 'service'))
    }
    for (const r of findChildren(application, 'receiver')) {
      out.receivers.push(asComponent(pkg, r, 'receiver'))
    }
    for (const p of findChildren(application, 'provider')) {
      out.providers.push(asComponent(pkg, p, 'provider'))
    }
  }

  for (const up of findChildren(manifest, 'uses-permission')) {
    if (up.attrs.name) out.requestedPermissions.push(up.attrs.name)
  }
  for (const up of findChildren(manifest, 'uses-permission-sdk-23')) {
    if (up.attrs.name) out.requestedPermissions.push(up.attrs.name)
  }
  return out
}

export async function apkManifest(apkPath: string): Promise<IApkManifest> {
  assertValidApkPath(apkPath)
  const { stdout } = await runTool('aapt2', [
    'dump',
    'xmltree',
    apkPath,
    '--file',
    'AndroidManifest.xml',
  ])
  const root = parseXmltree(stdout)
  if (!root) {
    throw new Error('failed to parse AndroidManifest.xml from aapt2 xmltree output')
  }
  const application = findChild(root, 'application') ?? {
    tag: 'application',
    attrs: {},
    children: [],
  }
  const components = deriveComponents(root)
  const usesFeatures = findChildren(root, 'uses-feature').map((f) => ({
    name: f.attrs.name || '',
    required: boolAttr(f, 'required', true) ?? true,
  }))
  const usesLibraries: Array<{ name: string; required: boolean }> = []
  for (const u of findChildren(application, 'uses-library')) {
    usesLibraries.push({
      name: u.attrs.name || '',
      required: boolAttr(u, 'required', true) ?? true,
    })
  }
  const queries: IApkManifest['queries'] = []
  const queriesNode = findChild(root, 'queries')
  if (queriesNode) {
    for (const q of queriesNode.children) {
      if (q.tag === 'package') {
        queries.push({ packageName: q.attrs.name })
      } else if (q.tag === 'intent') {
        const action = findChild(q, 'action')?.attrs.name
        const data = findChild(q, 'data')?.attrs.scheme
        queries.push({ intent: { action, data } })
      }
    }
  }

  return {
    raw: serializeXml(root),
    application: {
      debuggable: boolAttr(application, 'debuggable', false) ?? false,
      allowBackup: boolAttr(application, 'allowBackup', true) ?? true,
      networkSecurityConfig: application.attrs.networkSecurityConfig,
      backupRules: application.attrs.fullBackupContent || application.attrs.dataExtractionRules,
      name: application.attrs.name,
      theme: application.attrs.theme,
    },
    components,
    usesFeatures,
    usesLibraries,
    queries,
  }
}

// ---------------------------------------------------------------------------
// apkInfo — composes badging + apksigner fingerprints + on-disk sizes.
// ---------------------------------------------------------------------------

/**
 * Build the high-level `IApkInfo` for an APK. The signing fingerprints are
 * filled in by the caller (or by the index module) because they live in a
 * separate file (apksigner.ts) and we don't want a circular import here.
 *
 * `splitsOnDisk` is the optional list of split APK files that were pulled
 * alongside the base. If omitted we infer them from the badging output only,
 * which means `bytes` for each split will be 0.
 */
export async function apkInfo(
  apkPath: string,
  splitsOnDisk: string[] = [],
  signingFingerprints: Array<{ sha1: string; sha256: string }> = []
): Promise<IApkInfo> {
  assertValidApkPath(apkPath)
  const badging = await apkBadging(apkPath)
  const baseStat = await fs.stat(apkPath)
  const splits: IApkInfo['splits'] = [
    { name: 'base', path: apkPath, bytes: baseStat.size },
  ]
  for (const p of splitsOnDisk) {
    const st = await fs.stat(p).catch(() => null)
    if (!st) continue
    splits.push({
      name: badging.splits.shift() || `split:${splits.length}`,
      path: p,
      bytes: st.size,
    })
  }
  return {
    pkg: badging.pkg ?? '',
    versionCode: badging.versionCode ?? 0,
    versionName: badging.versionName ?? '',
    minSdk: badging.minSdk ?? 0,
    targetSdk: badging.targetSdk ?? 0,
    compileSdk: badging.compileSdk,
    installLocation: badging.installLocation,
    totalBytes: splits.reduce((acc, s) => acc + s.bytes, 0),
    splits,
    signingFingerprints,
  }
}
