// §6 — Static Analysis panel, jadx-gui-style.
//
// Layout:
//   [ toolbar: package picker | reload ]
//   ┌────────────┬─────────────────────────────────────┐
//   │ tree       │ tab strip                           │
//   │            ├─────────────────────────────────────┤
//   │            │ viewer for active tab               │
//   └────────────┴─────────────────────────────────────┘
//
// The tree is computed from the loaded APK metadata (manifest, classes,
// fileTree, nativeLibs, signing). Each click maps to one of the
// `openX()` methods on the store, which idempotently upserts a tab and
// fetches content lazily.

import { observer } from 'mobx-react-lite'
import { useEffect, useMemo, useState, useRef, useLayoutEffect } from 'react'
import { t } from 'common/util'
import store from '../../store'
import Style from './Static.module.scss'
import type { TreeNode, IFileTab } from '../../store/staticTab'

const TOOL_NODES: TreeNode[] = [
  { id: 'tool:composition', label: 'Composition', kind: 'tool', payload: 'composition' },
  { id: 'tool:translations', label: 'Translations', kind: 'tool', payload: 'translations' },
  { id: 'tool:unused', label: 'Unused resources', kind: 'tool', payload: 'unused' },
  { id: 'tool:find-usage', label: 'Find usage / search', kind: 'tool', payload: 'find-usage' },
  { id: 'tool:deobf', label: 'Deobfuscate', kind: 'tool', payload: 'deobf' },
]

export default observer(function Static() {
  const { device, staticTab } = store

  // Hydrate the package list (independent of Inspector's list) once per
  // device. We respect the Application panel's sysPackage toggle if the
  // user changed it there, but otherwise default to user-installed apps.
  useEffect(() => {
    if (!device) return
    void staticTab.loadPackages(device.id, store.application.sysPackage)
  }, [device?.id, store.application.sysPackage])

  if (!device) {
    return <div className={Style.empty}>{t('deviceNotConnected')}</div>
  }

  return (
    <div className={Style.container}>
      <Toolbar />
      <div className={Style.workspace}>
        <TreePane />
        <RightPane />
      </div>
    </div>
  )
})

// ---- Toolbar (package picker + actions) ----------------------------

const Toolbar = observer(function Toolbar() {
  const { device, staticTab } = store
  const filter = staticTab.packageFilter.trim().toLowerCase()
  const filtered = filter
    ? staticTab.packages.filter((p) => p.pkg.toLowerCase().includes(filter))
    : staticTab.packages

  return (
    <div className={Style.toolbar}>
      <div className={Style.pkgPicker}>
        <span>Package:</span>
        <input
          className={Style.pkgInput}
          type="text"
          value={staticTab.packageFilter}
          placeholder="filter installed packages…"
          onChange={(e) => staticTab.setPackageFilter(e.target.value)}
        />
        <select
          className={Style.pkgSelect}
          value={staticTab.pkg}
          onChange={(e) => {
            if (e.target.value) void staticTab.load(device!.id, e.target.value)
          }}
        >
          <option value="">— pick a package —</option>
          {filtered.map((p) => (
            <option key={p.pkg} value={p.pkg}>
              {p.pkg}
            </option>
          ))}
        </select>
      </div>
      <button
        onClick={() => {
          if (staticTab.pkg) void staticTab.load(device!.id, staticTab.pkg)
        }}
        disabled={!staticTab.pkg || staticTab.loading}
      >
        {staticTab.loading ? staticTab.loadingMsg || 'Loading…' : 'Reload'}
      </button>
    </div>
  )
})

// ---- Tree pane -----------------------------------------------------

const TreePane = observer(function TreePane() {
  const { staticTab } = store

  // Build the tree from current APK metadata. Memoise per package so we
  // don't recompute on every tab switch.
  const tree = useMemo<TreeNode[]>(() => {
    if (!staticTab.apkPath) return []
    return [
      buildSourceTree(staticTab.classes),
      buildResourcesTree(staticTab.fileTree),
      buildApkTree(staticTab.fileTree),
      {
        id: 'native',
        label: 'Native libs',
        hint: String(staticTab.nativeLibs.length),
        children: staticTab.nativeLibs.map((l) => ({
          id: `native:${l.path}`,
          label: l.path,
          kind: 'file',
          payload: l.path,
          hint: humanBytes(l.bytes),
        })),
      },
      {
        id: 'manifest-root',
        label: 'AndroidManifest.xml',
        kind: 'manifest',
      },
      {
        id: 'signing-root',
        label: 'Signing',
        kind: 'signing',
      },
      {
        id: 'tools-root',
        label: 'Tools',
        children: TOOL_NODES,
      },
    ]
  }, [staticTab.apkPath, staticTab.classes, staticTab.fileTree, staticTab.nativeLibs])

  if (!staticTab.apkPath) {
    if (staticTab.loading) {
      return <div className={Style.tree}><div className={Style.empty}>{staticTab.loadingMsg}</div></div>
    }
    if (staticTab.error) {
      return <div className={Style.tree}><div className={Style.error}>{staticTab.error}</div></div>
    }
    return (
      <div className={Style.tree}>
        <div className={Style.empty}>Pick a package to analyse.</div>
      </div>
    )
  }

  return (
    <div className={Style.tree}>
      {tree.map((n) => (
        <TreeNodeView key={n.id} node={n} depth={0} />
      ))}
    </div>
  )
})

function TreeNodeView({ node, depth }: { node: TreeNode; depth: number }) {
  // Expanded by default for the top-two levels — feels closer to jadx-gui
  // (where Source/Resources are always open). Deeper packages stay
  // collapsed so the initial render isn't a wall of class names.
  const [open, setOpen] = useState(depth < 1)
  const hasKids = Array.isArray(node.children) && node.children.length > 0
  const isLeaf = !hasKids

  const click = () => {
    if (isLeaf) onClickLeaf(node)
    else setOpen((v) => !v)
  }

  return (
    <>
      <div
        className={Style.treeNode}
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={click}
        title={node.payload || node.label}
      >
        <span className={Style.toggle}>
          {isLeaf ? '·' : open ? '▾' : '▸'}
        </span>
        <span className={Style.label}>{node.label}</span>
        {node.hint && <span className={Style.hint}>{node.hint}</span>}
      </div>
      {open &&
        hasKids &&
        node.children!.map((c) => (
          <TreeNodeView key={c.id} node={c} depth={depth + 1} />
        ))}
    </>
  )
}

function onClickLeaf(node: TreeNode) {
  const { staticTab } = store
  switch (node.kind) {
    case 'class':
      if (node.payload) staticTab.openClass(node.payload, 'java')
      return
    case 'file':
      if (node.payload) staticTab.openApkFile(node.payload)
      return
    case 'manifest':
      staticTab.openManifest()
      return
    case 'signing':
      staticTab.openSigning()
      return
    case 'tool':
      if (node.payload === 'composition') staticTab.openComposition()
      else if (node.payload === 'translations') staticTab.openTranslations()
      else if (node.payload === 'unused') staticTab.openUnused()
      else if (node.payload === 'find-usage') staticTab.openFindUsage()
      else if (node.payload === 'deobf') staticTab.openDeobf()
      return
  }
}

// ---- Tree builders -------------------------------------------------

function buildSourceTree(classes: { fqn: string; dex: string }[]): TreeNode {
  // Nest classes into a package tree: "com.foo.Bar" → root.com.foo.Bar.
  // We keep the intermediate nodes' children sorted alphabetically so
  // navigation is predictable across multiple loads of the same APK.
  type Bucket = { children: Map<string, Bucket>; classes: typeof classes }
  const root: Bucket = { children: new Map(), classes: [] }
  for (const c of classes) {
    const segments = c.fqn.split('.')
    let cur = root
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]
      if (!cur.children.has(seg)) {
        cur.children.set(seg, { children: new Map(), classes: [] })
      }
      cur = cur.children.get(seg)!
    }
    cur.classes.push(c)
  }
  const idPrefix = 'src'
  const totalCount = classes.length
  function toNode(bucket: Bucket, packagePath: string[]): TreeNode {
    const children: TreeNode[] = []
    const childPkgs = Array.from(bucket.children.keys()).sort()
    for (const k of childPkgs) {
      children.push(toNode(bucket.children.get(k)!, [...packagePath, k]))
    }
    for (const c of bucket.classes.slice().sort((a, b) => a.fqn.localeCompare(b.fqn))) {
      const shortName = c.fqn.split('.').pop() || c.fqn
      children.push({
        id: `${idPrefix}:cls:${c.fqn}`,
        label: shortName,
        kind: 'class',
        payload: c.fqn,
        hint: c.dex !== 'classes.dex' ? c.dex : undefined,
      })
    }
    const label = packagePath[packagePath.length - 1] || 'Source code'
    const id = packagePath.length
      ? `${idPrefix}:pkg:${packagePath.join('.')}`
      : `${idPrefix}:root`
    return {
      id,
      label,
      children,
      hint: !packagePath.length ? String(totalCount) : undefined,
    }
  }
  return toNode(root, [])
}

function buildResourcesTree(files: { path: string; size: number; mime?: string }[]): TreeNode {
  // Show only entries under `res/`, grouped by qualifier directory
  // (e.g. `res/values`, `res/drawable-hdpi`).
  const groups = new Map<string, typeof files>()
  for (const f of files) {
    if (!f.path.startsWith('res/')) continue
    const parts = f.path.split('/')
    if (parts.length < 3) continue
    const dir = parts[1]
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(f)
  }
  const children: TreeNode[] = []
  for (const dir of Array.from(groups.keys()).sort()) {
    const entries = groups.get(dir)!
    children.push({
      id: `res:${dir}`,
      label: dir,
      hint: String(entries.length),
      children: entries
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((f) => ({
          id: `res:${dir}:${f.path}`,
          label: f.path.split('/').pop() || f.path,
          kind: 'file',
          payload: f.path,
          hint: humanBytes(f.size),
        })),
    })
  }
  return {
    id: 'res:root',
    label: 'Resources',
    hint: String(Array.from(groups.values()).reduce((n, v) => n + v.length, 0)),
    children,
  }
}

function buildApkTree(files: { path: string; size: number; mime?: string }[]): TreeNode {
  // Everything that's not under `res/` (those live in the Resources
  // node already). Render as a nested directory tree.
  type Bucket = { children: Map<string, Bucket>; files: typeof files }
  const root: Bucket = { children: new Map(), files: [] }
  for (const f of files) {
    if (f.path.startsWith('res/')) continue
    const parts = f.path.split('/')
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      if (!cur.children.has(seg)) {
        cur.children.set(seg, { children: new Map(), files: [] })
      }
      cur = cur.children.get(seg)!
    }
    cur.files.push(f)
  }
  function toNode(bucket: Bucket, parts: string[]): TreeNode {
    const children: TreeNode[] = []
    for (const k of Array.from(bucket.children.keys()).sort()) {
      children.push(toNode(bucket.children.get(k)!, [...parts, k]))
    }
    for (const f of bucket.files.slice().sort((a, b) => a.path.localeCompare(b.path))) {
      children.push({
        id: `apk:${f.path}`,
        label: f.path.split('/').pop() || f.path,
        kind: 'file',
        payload: f.path,
        hint: humanBytes(f.size),
      })
    }
    const label = parts.length ? parts[parts.length - 1] : 'APK contents'
    return {
      id: parts.length ? `apk:dir:${parts.join('/')}` : 'apk:root',
      label,
      children,
    }
  }
  return toNode(root, [])
}

// ---- Right pane (tab strip + viewer) -------------------------------

const RightPane = observer(function RightPane() {
  const { staticTab } = store
  const active = staticTab.tabs.find((t) => t.id === staticTab.activeTabId)
  return (
    <div className={Style.right}>
      <TabStrip />
      {/* §6.1-fix — Viewer goes in a scrollable region. The previous
          implementation rendered the viewer directly inside the flex
          column, so long `<pre>` bodies overflowed the panel without
          producing a scroll bar. Wrapping in `.viewer` (flex:1,
          min-height:0, overflow:auto) gives every content type a
          uniform scrolling parent. */}
      <div className={Style.viewer}>
        {active ? (
          <Viewer tab={active} />
        ) : staticTab.apkPath ? (
          <div className={Style.empty}>
            Pick a file from the tree to open it.
          </div>
        ) : null}
      </div>
    </div>
  )
})

const TabStrip = observer(function TabStrip() {
  const { staticTab } = store
  if (staticTab.tabs.length === 0) return null
  return (
    <div className={Style.tabStrip}>
      {staticTab.tabs.map((tab) => (
        <div
          key={tab.id}
          className={`${Style.tab} ${tab.id === staticTab.activeTabId ? Style.activeTab : ''}`}
          onClick={() => staticTab.focusTab(tab.id)}
          title={tab.id}
        >
          <span>{tab.label}</span>
          <span
            className={Style.closeBtn}
            onClick={(e) => {
              e.stopPropagation()
              staticTab.closeTab(tab.id)
            }}
          >
            ×
          </span>
        </div>
      ))}
    </div>
  )
})

const Viewer = observer(function Viewer({ tab }: { tab: IFileTab }) {
  if (tab.loading) {
    // §6-fix — be honest about what's happening when. Decompiling a
    // class spawns jadx; reading a file is fast; deobf is minutes.
    // Different messages so a click that takes 5s doesn't look like
    // a UI hang.
    let msg = 'Loading…'
    if (tab.kind === 'java') msg = `Decompiling ${tab.label} (jadx)…`
    else if (tab.kind === 'smali') msg = `Disassembling ${tab.label} (apktool)…`
    else if (tab.kind === 'deobf') msg = 'Running jadx --deobf … minutes on a real APK.'
    else if (tab.kind === 'composition') msg = 'Computing APK composition…'
    else if (tab.kind === 'translations') msg = 'Scanning res/values*/strings.xml…'
    else if (tab.kind === 'unused') msg = 'Scanning DEX + XML xrefs for unused resources…'
    return <div className={Style.empty}>{msg}</div>
  }
  if (tab.error && !tab.text && !tab.imageBase64 && !tab.hex && !tab.data) {
    return <div className={Style.error}>{tab.error}</div>
  }
  switch (tab.kind) {
    case 'java':
    case 'smali':
    case 'xml':
    case 'text':
    case 'manifest':
      return <TextViewer tab={tab} />
    case 'image':
      return (
        <div className={Style.imageWrap}>
          <img
            src={`data:${tab.imageMime || 'image/png'};base64,${tab.imageBase64 || ''}`}
            alt={tab.label}
          />
        </div>
      )
    case 'binary':
      return <pre className={Style.codePane}>{tab.hex}</pre>
    case 'signing':
      return <SigningView signers={tab.data || []} />
    case 'composition':
      return <CompositionView data={tab.data} />
    case 'translations':
      return <TranslationsView data={tab.data} />
    case 'unused':
      return <UnusedView data={tab.data} />
    case 'find-usage':
      return <FindUsageView />
    case 'deobf':
      return <DeobfView data={tab.data} />
    default:
      return <div className={Style.empty}>(no viewer for this content type)</div>
  }
})

// ---- Viewers -------------------------------------------------------

const TextViewer = observer(function TextViewer({ tab }: { tab: IFileTab }) {
  const text = tab.text ?? ''
  // §6.2 — search-hit "scroll to + highlight" hint. We render the body
  // into spans split by the matched substring; the first match scrolls
  // into view on mount.
  const hl = tab.highlightText
  const ref = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    if (!ref.current) return
    const first = ref.current.querySelector(`.${Style.highlight}`) as HTMLElement | null
    if (first) first.scrollIntoView({ block: 'center' })
  }, [tab.id, text, hl])
  return (
    <pre className={Style.codePane} ref={ref}>
      {hl ? splitWithHighlight(text, hl) : text}
      {tab.error && <span className={Style.empty}>{`\n\n${tab.error}`}</span>}
    </pre>
  )
})

function splitWithHighlight(text: string, hl: string): React.ReactNode[] {
  if (!hl) return [text]
  // Case-insensitive, but we preserve the original casing in the output
  // by slicing the input rather than replacing.
  const lower = text.toLowerCase()
  const needle = hl.toLowerCase()
  const out: React.ReactNode[] = []
  let i = 0
  let key = 0
  while (i < text.length) {
    const at = lower.indexOf(needle, i)
    if (at < 0) {
      out.push(text.slice(i))
      break
    }
    if (at > i) out.push(text.slice(i, at))
    out.push(
      <mark key={key++} className={Style.highlight}>
        {text.slice(at, at + needle.length)}
      </mark>
    )
    i = at + needle.length
  }
  return out
}

function SigningView({ signers }: { signers: any[] }) {
  if (!signers.length) return <div className={Style.empty}>No signing info available.</div>
  return (
    <div>
      {signers.map((s, i) => (
        <div className={Style.section} key={i}>
          <h3>{s.scheme} — {s.subject}</h3>
          <table className={Style.kvTable}>
            <tbody>
              <tr><td style={{ width: 120 }}>Issuer</td><td>{s.issuer}</td></tr>
              <tr><td>SHA-1</td><td style={{ fontFamily: 'monospace' }}>{s.fingerprintSha1}</td></tr>
              <tr><td>SHA-256</td><td style={{ fontFamily: 'monospace' }}>{s.fingerprintSha256}</td></tr>
              <tr><td>Algorithm</td><td>{s.keyAlgorithm} {s.keySize}-bit</td></tr>
              <tr><td>Validity</td><td>{new Date(s.notBefore).toISOString().slice(0, 10)} → {new Date(s.notAfter).toISOString().slice(0, 10)}</td></tr>
            </tbody>
          </table>
        </div>
      ))}
    </div>
  )
}

function CompositionView({ data }: { data: any }) {
  if (!data) return <div className={Style.empty}>Loading…</div>
  const cats = data.sizeByCategory
  const total =
    cats.dex + cats.resources + cats.nativeLibs + cats.assets + cats.metaInf + cats.other
  const cat = (name: string, color: string, val: number) => ({
    name,
    color,
    val,
    pct: total ? (val / total) * 100 : 0,
  })
  const segments = [
    cat('dex', '#5a9eff', cats.dex),
    cat('resources', '#f5a623', cats.resources),
    cat('nativeLibs', '#7ed321', cats.nativeLibs),
    cat('assets', '#bd10e0', cats.assets),
    cat('metaInf', '#9013fe', cats.metaInf),
    cat('other', '#888', cats.other),
  ]
  return (
    <div className={Style.section}>
      <h3>Size by category</h3>
      <div className={Style.barchart}>
        {segments.map((s) => (
          <div
            key={s.name}
            className={Style.barseg}
            style={{ width: `${s.pct}%`, background: s.color }}
            data-label={`${s.name}: ${humanBytes(s.val)} (${s.pct.toFixed(1)}%)`}
          />
        ))}
      </div>
      <table className={Style.kvTable}>
        <thead><tr><th>Category</th><th>Size</th><th>%</th></tr></thead>
        <tbody>
          {segments.map((s) => (
            <tr key={s.name}>
              <td>{s.name}</td>
              <td>{humanBytes(s.val)}</td>
              <td>{s.pct.toFixed(1)}%</td>
            </tr>
          ))}
          <tr><td>uncompressed total</td><td>{humanBytes(data.totalUncompressed)}</td><td /></tr>
          <tr><td>compressed (APK on disk)</td><td>{humanBytes(data.totalCompressed)}</td><td /></tr>
        </tbody>
      </table>

      {Object.keys(cats.perAbi || {}).length > 0 && (
        <>
          <h3 style={{ marginTop: 16 }}>Native libs per ABI</h3>
          <table className={Style.kvTable}>
            <tbody>
              {Object.entries(cats.perAbi as Record<string, number>).map(([abi, bytes]) => (
                <tr key={abi}><td>{abi}</td><td>{humanBytes(bytes)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3 style={{ marginTop: 16 }}>Detected libraries ({data.libraries.length})</h3>
      <table className={Style.kvTable}>
        <thead><tr><th>Library</th><th>Version</th><th>Evidence</th></tr></thead>
        <tbody>
          {data.libraries.map((l: any) => (
            <tr key={l.name}>
              <td>{l.name}</td>
              <td>{l.detectedVersion || '—'}</td>
              <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{(l.evidence || []).slice(0, 2).join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 style={{ marginTop: 16 }}>DEX files</h3>
      <table className={Style.kvTable}>
        <thead><tr><th>File</th><th>Classes</th><th>Libraries</th></tr></thead>
        <tbody>
          {data.dexes.map((d: any) => (
            <tr key={d.file}>
              <td>{d.file}</td>
              <td>{d.classCount}</td>
              <td>{(d.libraries || []).join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 style={{ marginTop: 16 }}>Top files by size</h3>
      <table className={Style.kvTable}>
        <thead><tr><th>Path</th><th>Size</th><th>MIME</th></tr></thead>
        <tbody>
          {data.topFiles.map((f: any) => (
            <tr key={f.path}>
              <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{f.path}</td>
              <td>{humanBytes(f.size)}</td>
              <td>{f.mime || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const TranslationsView = observer(function TranslationsView({ data }: { data: any }) {
  const { staticTab } = store
  if (!data) return <div className={Style.empty}>Loading…</div>
  const locales: string[] = data.locales

  // §6.4-fix — clickable rows. Clicking a locale opens its
  // `res/values{-qual}/strings.xml`. Clicking a cell opens that
  // locale's strings.xml AND highlights the key name (so the user
  // jumps straight to the line that's missing/present).
  const localePath = (loc: string) =>
    loc === 'default' ? 'res/values/strings.xml' : `res/values-${loc}/strings.xml`
  return (
    <div className={Style.section}>
      <h3>Translation matrix ({data.keys.length} keys × {locales.length} locales)</h3>
      <table className={Style.kvTable}>
        <thead>
          <tr>
            <th>Locale</th>
            <th>Missing keys</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {locales.map((loc) => (
            <tr
              key={loc}
              style={{ cursor: 'pointer' }}
              onClick={() => staticTab.openApkFile(localePath(loc))}
              title={`Open ${localePath(loc)}`}
            >
              <td>{loc}</td>
              <td>{data.missingPerLocale[loc] || 0}</td>
              <td style={{ color: 'var(--vscode-descriptionForeground, #888)', fontSize: 10 }}>
                {localePath(loc)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3 style={{ marginTop: 16 }}>Keys</h3>
      <div style={{ fontSize: 10, color: 'var(--vscode-descriptionForeground, #888)', marginBottom: 6 }}>
        Click a row to open the default `strings.xml` jumped to that key. Click
        a cell to open the matching locale's `strings.xml`.
      </div>
      <table className={Style.kvTable}>
        <thead>
          <tr>
            <th>Key</th>
            {locales.map((l) => <th key={l}>{l}</th>)}
          </tr>
        </thead>
        <tbody>
          {data.keys.slice(0, 2000).map((k: any) => (
            <tr key={k.name}>
              <td
                style={{ fontFamily: 'monospace', fontSize: 10, cursor: 'pointer' }}
                onClick={() =>
                  staticTab.openApkFile('res/values/strings.xml', {
                    highlight: `"${k.name}"`,
                  })
                }
                title="Open default strings.xml at this key"
              >
                {k.name}
              </td>
              {locales.map((l) => (
                <td
                  key={l}
                  style={{ textAlign: 'center', cursor: 'pointer' }}
                  onClick={() =>
                    staticTab.openApkFile(localePath(l), {
                      highlight: `"${k.name}"`,
                    })
                  }
                  title={`Open ${localePath(l)}`}
                >
                  {k.present[l] ? '✓' : '·'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
})

function UnusedView({ data }: { data: any }) {
  if (!data) return <div className={Style.empty}>Loading…</div>
  const list: any[] = Array.isArray(data) ? data : []
  if (list.length === 0) {
    return <div className={Style.section}>No unused-resource candidates found. (Candidates are best-effort — see CHANGES.md §6.9.)</div>
  }
  return (
    <div className={Style.section}>
      <h3>Unused resource candidates ({list.length})</h3>
      <table className={Style.kvTable}>
        <thead><tr><th>Type</th><th>Name</th><th>Declared in</th></tr></thead>
        <tbody>
          {list.slice(0, 5000).map((r, i) => (
            <tr key={i}>
              <td>{r.type}</td>
              <td>{r.name}</td>
              <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{r.declaredIn}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const FindUsageView = observer(function FindUsageView() {
  const { staticTab } = store
  return (
    <div>
      <div className={Style.searchInputRow}>
        <input
          type="text"
          value={staticTab.searchPattern}
          placeholder="regex pattern… e.g. ^https?:// or AUTH_TOKEN"
          onChange={(e) => staticTab.setSearchPattern(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void staticTab.runSearch()
          }}
          style={{ flex: 1 }}
        />
        <select
          value={staticTab.searchKind}
          onChange={(e) => staticTab.setSearchKind(e.target.value as any)}
          title="What to search"
        >
          <option value="all">Everything (DEX + resources + native)</option>
          <option value="resources">Resources / XML / assets</option>
          <option value="dex">DEX string pool</option>
          <option value="native">Native libs</option>
        </select>
        <button onClick={() => staticTab.runSearch()} disabled={staticTab.searchBusy || !staticTab.searchPattern}>
          {staticTab.searchBusy ? 'Searching…' : 'Search'}
        </button>
      </div>
      <div className={Style.section}>
        {staticTab.searchResults.length === 0 ? (
          <div className={Style.empty}>No results.</div>
        ) : (
          <>
            <h3>{staticTab.searchResults.length} match{staticTab.searchResults.length === 1 ? '' : 'es'}</h3>
            <table className={Style.kvTable}>
              <thead><tr><th>Source</th><th>Match</th></tr></thead>
              <tbody>
                {staticTab.searchResults.map((r, i) => (
                  <tr
                    key={i}
                    style={{ cursor: 'pointer' }}
                    onClick={() => staticTab.openSearchHit(r)}
                    title="Click to open the file with the match highlighted"
                  >
                    <td>{r.source}</td>
                    <td style={{ fontFamily: 'monospace', fontSize: 10 }}>{r.string}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  )
})

function DeobfView({ data }: { data: any }) {
  if (!data) return <div className={Style.empty}>Running jadx --deobf … this can take a few minutes.</div>
  return (
    <div className={Style.section}>
      <h3>
        Deobfuscation complete
        {data.errorCount ? (
          <span style={{ color: 'var(--vscode-editorWarning-foreground, #cca700)', marginLeft: 8, fontSize: 11 }}>
            ({data.errorCount} per-class errors)
          </span>
        ) : null}
      </h3>
      <table className={Style.kvTable}>
        <tbody>
          <tr><td>Class count</td><td>{data.classCount}</td></tr>
          {data.errorCount ? <tr><td>Errors</td><td>{data.errorCount} (partial success)</td></tr> : null}
          <tr><td>Output directory</td><td style={{ fontFamily: 'monospace', fontSize: 10 }}>{data.outDir}</td></tr>
        </tbody>
      </table>
      <p style={{ fontSize: 11, marginTop: 12 }}>
        The deobfuscated sources are on disk. Open individual classes from
        the Source tree on the left.
        {data.errorCount
          ? ' Most classes decompiled successfully; the per-class errors above mean a handful of classes (typically heavily-obfuscated or Kotlin metadata-only) produced incomplete output.'
          : ''}
      </p>
    </div>
  )
}

// ---- utils ---------------------------------------------------------

function humanBytes(n: number | undefined): string {
  if (!n || n < 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}
