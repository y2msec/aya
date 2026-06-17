// §6 — Static Analysis store (jadx-gui-style unified tree).
//
// Data model:
//   - One selected APK. Loaded from a package picker independent of the
//     Inspector panel's selection.
//   - One tree (Source code / Resources / APK contents / Tools / Signing).
//   - One open-tabs strip: each open file or tool result is a tab in the
//     right pane. Re-clicking a tree node focuses the existing tab
//     instead of opening a duplicate.
//
// We deliberately keep `IFileTab` shape-flat (one `kind` discriminator)
// rather than splitting per content type — the viewer in `Static.tsx`
// already switches on `kind`, and a flat record is cheaper to MobX-
// observe.

import { action, makeObservable, observable, runInAction } from 'mobx'
import type {
  IApkInfo,
  IApkManifest,
  IApkClassEntry,
  IApkNativeLib,
  IApkSigner,
  IApkFileEntry,
} from 'common/types'

export type TabKind =
  | 'java'
  | 'smali'
  | 'xml'
  | 'text'
  | 'image'
  | 'binary'
  | 'manifest'
  | 'composition'
  | 'translations'
  | 'unused'
  | 'find-usage'
  | 'signing'
  | 'deobf'

export interface IFileTab {
  /** Stable id derived from kind + identifying path. */
  id: string
  /** Display label in the tab strip. */
  label: string
  kind: TabKind
  /** True while initial content is loading. */
  loading: boolean
  /** Text body for java / smali / xml / text / manifest. */
  text?: string
  /** Base64-encoded image bytes for kind === 'image'. */
  imageBase64?: string
  imageMime?: string
  /** Hex preview for kind === 'binary'. First 4 KiB. */
  hex?: string
  /** Free-form payload for tool tabs (composition / translations / unused / find-usage / signing / deobf). */
  data?: any
  /** Optional "scroll to this line and highlight" hint (1-based). */
  highlightLine?: number
  /** Optional highlight string (case-insensitive). */
  highlightText?: string
  /** Error message replacing content when load fails. */
  error?: string
}

export interface TreeNode {
  id: string
  label: string
  /** Internal hint about what double-click should do. */
  kind?: 'class' | 'file' | 'tool' | 'manifest' | 'signing'
  /** APK inner path for files, FQN for classes, tool id for tools. */
  payload?: string
  /** Pre-computed children, or `undefined` for leaves. */
  children?: TreeNode[]
  /** Optional badge text (class count, size, etc.). */
  hint?: string
}

interface InstalledPkg {
  pkg: string
  label?: string
}

export class StaticStore {
  /** True after the package list has been fetched at least once. */
  packagesReady = false
  packages: InstalledPkg[] = []
  packageFilter = ''
  /** Currently-loaded package (empty until the user picks one). */
  pkg = ''
  apkPath = ''
  splitPaths: string[] = []

  info: IApkInfo | null = null
  manifest: IApkManifest | null = null
  /** Error message captured when `apkManifest` rejected, so the UI can
   *  show WHY the manifest is missing instead of a generic "not
   *  available" placeholder. */
  manifestError = ''
  classes: IApkClassEntry[] = []
  nativeLibs: IApkNativeLib[] = []
  signing: IApkSigner[] = []
  fileTree: IApkFileEntry[] = []

  loading = false
  loadingMsg = ''
  error = ''

  /** Multi-tab open files in the right pane. */
  tabs: IFileTab[] = []
  activeTabId: string = ''

  /** Search results (driven by Tools → Find Usage / Strings). */
  searchPattern = ''
  searchKind: 'all' | 'dex' | 'native' | 'resources' = 'all'
  searchResults: Array<{ source: string; string: string }> = []
  searchBusy = false

  constructor() {
    makeObservable(this, {
      packagesReady: observable,
      packages: observable.shallow,
      packageFilter: observable,
      pkg: observable,
      apkPath: observable,
      splitPaths: observable.shallow,
      info: observable.ref,
      manifest: observable.ref,
      manifestError: observable,
      classes: observable.ref,
      nativeLibs: observable.ref,
      signing: observable.ref,
      fileTree: observable.ref,
      loading: observable,
      loadingMsg: observable,
      error: observable,
      tabs: observable.shallow,
      activeTabId: observable,
      searchPattern: observable,
      searchKind: observable,
      searchResults: observable.ref,
      searchBusy: observable,
      setPackageFilter: action,
      setSearchPattern: action,
      setSearchKind: action,
      focusTab: action,
      closeTab: action,
    })
  }

  // ----- package list -------------------------------------------------

  loadPackages = async (deviceId: string, includeSystem = false) => {
    if (!deviceId) return
    try {
      const list = await main.getPackages(deviceId, includeSystem)
      runInAction(() => {
        this.packages = list.slice().sort().map((p) => ({ pkg: p }))
        this.packagesReady = true
      })
    } catch {
      runInAction(() => {
        this.packages = []
        this.packagesReady = true
      })
    }
  }

  setPackageFilter = (s: string) => {
    this.packageFilter = s
  }

  // ----- APK load -----------------------------------------------------

  /** Pull the selected package's APK and load the basic metadata. */
  load = async (deviceId: string, pkg: string) => {
    if (!deviceId || !pkg) return
    runInAction(() => {
      this.loading = true
      this.loadingMsg = `Pulling ${pkg}…`
      this.error = ''
      this.pkg = pkg
      this.apkPath = ''
      this.info = null
      this.manifest = null
      this.manifestError = ''
      this.classes = []
      this.nativeLibs = []
      this.signing = []
      this.fileTree = []
      this.tabs = []
      this.activeTabId = ''
    })
    try {
      const pulled = await main.pullApk(deviceId, pkg)
      runInAction(() => {
        this.apkPath = pulled.basePath
        this.splitPaths = pulled.splitPaths
        this.loadingMsg = 'Reading APK info…'
      })
      // Fetch the surfaces the tree depends on in parallel. The cache
      // layer dedups concurrent same-key calls so this is safe even if
      // a sub-tool triggers a parallel fetch later.
      // Capture the manifest reject reason explicitly. Previously the
      // `.catch(() => null)` silently swallowed it, which is how the
      // "(manifest not available)" placeholder ended up in the Manifest
      // tab whenever aapt2 wasn't reachable (e.g. Electron launched
      // from Finder without `$ANDROID_HOME` set).
      const manifestPromise = main
        .apkManifest(pulled.basePath)
        .then((m) => ({ ok: true as const, value: m }))
        .catch((e: any) => ({ ok: false as const, error: e?.message || String(e) }))

      const [info, manifestResult, classes, fileTree, nativeLibs] = await Promise.all([
        main.apkInfo(pulled.basePath),
        manifestPromise,
        main.apkClasses(pulled.basePath).catch(() => []),
        main.apkFileTree(pulled.basePath).catch(() => []),
        main.apkNativeLibs(pulled.basePath).catch(() => []),
      ])
      runInAction(() => {
        this.info = info
        if (manifestResult.ok) {
          this.manifest = manifestResult.value
          this.manifestError = ''
        } else {
          this.manifest = null
          this.manifestError = manifestResult.error
        }
        this.classes = classes
        this.fileTree = fileTree
        this.nativeLibs = nativeLibs
      })
      // Auto-open the manifest tab on first load so the user has
      // something to look at immediately. jadx-gui does the same.
      // We open it even if aapt2 failed — `openManifest` will route
      // through the in-process AXML fallback in that case.
      this.openManifest()
    } catch (e: any) {
      runInAction(() => (this.error = e?.message || String(e)))
    } finally {
      runInAction(() => {
        this.loading = false
        this.loadingMsg = ''
      })
    }
  }

  // ----- tab management ----------------------------------------------

  focusTab = (id: string) => {
    if (this.tabs.find((t) => t.id === id)) this.activeTabId = id
  }

  closeTab = (id: string) => {
    const idx = this.tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const next = [...this.tabs.slice(0, idx), ...this.tabs.slice(idx + 1)]
    this.tabs = next
    if (this.activeTabId === id) {
      this.activeTabId = next[Math.max(0, idx - 1)]?.id ?? ''
    }
  }

  private upsertTab(tab: IFileTab): IFileTab {
    const existing = this.tabs.find((t) => t.id === tab.id)
    if (existing) {
      // Re-focus existing tab; reset highlight hint when the caller
      // passed a fresh one (Search → click jumps to a new line).
      if (tab.highlightLine !== undefined) existing.highlightLine = tab.highlightLine
      if (tab.highlightText !== undefined) existing.highlightText = tab.highlightText
      this.activeTabId = existing.id
      return existing
    }
    runInAction(() => {
      this.tabs = [...this.tabs, tab]
      this.activeTabId = tab.id
    })
    return tab
  }

  // ----- openers (each tree click / tool click maps to one) ----------

  openManifest = () => {
    // Three-tier render policy:
    //   1. aapt2-decoded XML (best output, requires aapt2 on PATH or SDK)
    //   2. In-process AXML fallback (no external tool, slightly looser
    //      formatting — see `_axmlParser.ts`)
    //   3. Surfaced error explaining what failed and how to fix it
    if (this.manifest?.raw) {
      return this.upsertTab({
        id: 'tab:manifest',
        label: 'AndroidManifest.xml',
        kind: 'manifest',
        loading: false,
        text: this.manifest.raw,
      })
    }
    // Try the AXML fallback in the background. The tab opens immediately
    // with a "decoding…" hint so the user gets feedback.
    const tab = this.upsertTab({
      id: 'tab:manifest',
      label: 'AndroidManifest.xml',
      kind: 'manifest',
      loading: true,
    })
    void this.loadManifestFallback()
    return tab
  }

  /**
   * Pull `AndroidManifest.xml` (binary AXML) out of the APK directly
   * and decode in-process. Used when aapt2 isn't available. If even
   * this fails, surface the original aapt2 error AND the AXML error
   * with a concrete remediation.
   */
  private async loadManifestFallback() {
    if (!this.apkPath) return
    try {
      const r = await main.apkAssetRead(this.apkPath, 'AndroidManifest.xml')
      const bytes = base64ToUint8(r.base64)
      const { decodeAxml } = await import('../lib/axml')
      const xml = decodeAxml(bytes)
      this.updateTab('tab:manifest', {
        loading: false,
        text: xml,
        error: this.manifestError
          ? `(aapt2 unavailable — used in-process AXML parser as fallback)\n\nOriginal aapt2 error:\n${this.manifestError}`
          : undefined,
      })
    } catch (e: any) {
      const detail =
        (this.manifestError ? `aapt2 error:\n  ${this.manifestError}\n\n` : '') +
        `AXML fallback error:\n  ${e?.message || e}\n\n` +
        `Remediation:\n` +
        `  · Install aapt2: launch AYA from a terminal with ANDROID_HOME set\n` +
        `    (e.g. \`export ANDROID_HOME=$HOME/Library/Android/sdk\`), or\n` +
        `  · \`launchctl setenv ANDROID_HOME $HOME/Library/Android/sdk\` on macOS, or\n` +
        `  · symlink aapt2 onto PATH:\n` +
        `      ln -s $HOME/Library/Android/sdk/build-tools/<v>/aapt2 /usr/local/bin/aapt2\n` +
        `  · Or run \`npm run static-tools\` to fetch a bundled aapt2.`
      this.updateTab('tab:manifest', {
        loading: false,
        text: detail,
        error: 'AXML fallback also failed.',
      })
    }
  }

  openSigning = () => {
    this.upsertTab({
      id: 'tab:signing',
      label: 'Signing',
      kind: 'signing',
      loading: true,
    })
    main
      .apkSigningInfo(this.apkPath)
      .then((data) => this.updateTab('tab:signing', { loading: false, data }))
      .catch((e) =>
        this.updateTab('tab:signing', { loading: false, error: e?.message || String(e) })
      )
  }

  openClass = (fqn: string, kind: 'java' | 'smali' = 'java') => {
    const id = `tab:cls:${kind}:${fqn}`
    this.upsertTab({
      id,
      label: shortClassLabel(fqn) + (kind === 'smali' ? ' (smali)' : ''),
      kind,
      loading: true,
    })
    const fetcher =
      kind === 'java'
        ? main.apkClassDecompile(this.apkPath, fqn).then((r) => r.java)
        : main.apkClassSmali(this.apkPath, fqn).then((r) => r.smali)
    fetcher
      .then((text) => this.updateTab(id, { loading: false, text }))
      .catch((e) =>
        this.updateTab(id, { loading: false, error: e?.message || String(e) })
      )
    // §2.4 idle prefetch — same neighbour-window logic as before, but
    // only meaningful when a Source-tree click selected a class.
    if (kind === 'java') void this.prefetchAround(fqn)
  }

  openApkFile = (innerPath: string, opts?: { highlight?: string; line?: number }) => {
    // Classify the file by extension. Images and the small text/code
    // formats get rendered inline; everything else falls back to a hex
    // preview.
    const ext = innerPath.toLowerCase().match(/\.([^.]+)$/)?.[1] ?? ''
    const isImg = /^(png|jpe?g|webp|gif|bmp)$/.test(ext)
    const isText = isLikelyTextExt(ext) || /(manifest|readme|license|copying|^pom$|^build$)/i.test(innerPath)
    const id = `tab:file:${innerPath}`
    const label = innerPath.split('/').pop() || innerPath
    this.upsertTab({
      id,
      label,
      kind: isImg ? 'image' : isText ? (ext === 'xml' ? 'xml' : 'text') : 'binary',
      loading: true,
      ...(opts?.highlight !== undefined ? { highlightText: opts.highlight } : {}),
      ...(opts?.line !== undefined ? { highlightLine: opts.line } : {}),
    })
    main
      .apkAssetRead(this.apkPath, innerPath)
      .then((r) => {
        // `apkAssetRead` returns `{base64, size}`. Renderer doesn't get
        // `Buffer` reliably (Electron may not expose Node integration to
        // this window), so decode via `atob` → `Uint8Array`.
        const bytes = base64ToUint8(r.base64)
        if (isImg) {
          this.updateTab(id, {
            loading: false,
            imageBase64: r.base64,
            imageMime: mimeFromExt(ext),
          })
          return
        }
        if (isText || looksLikeText(bytes)) {
          // 4 MiB cap — keep the UI responsive on `classes.dex`-sized
          // files that slipped through `isLikelyTextExt`.
          const cap = 4 << 20
          const slice = bytes.length > cap ? bytes.subarray(0, cap) : bytes
          const text = new TextDecoder('utf-8', { fatal: false }).decode(slice)
          this.updateTab(id, {
            loading: false,
            kind: ext === 'xml' ? 'xml' : 'text',
            text,
            ...(bytes.length > cap
              ? { error: `(truncated to first ${cap} bytes of ${bytes.length})` }
              : {}),
          })
          return
        }
        this.updateTab(id, {
          loading: false,
          hex: hexDump(bytes.subarray(0, 4096)),
        })
      })
      .catch((e) => this.updateTab(id, { loading: false, error: e?.message || String(e) }))
  }

  // ----- tools --------------------------------------------------------

  openComposition = () => {
    const id = 'tab:tool:composition'
    this.upsertTab({ id, label: 'Composition', kind: 'composition', loading: true })
    main
      .apkComposition(this.apkPath)
      .then((data) => this.updateTab(id, { loading: false, data }))
      .catch((e) => this.updateTab(id, { loading: false, error: e?.message || String(e) }))
  }

  openTranslations = () => {
    const id = 'tab:tool:translations'
    this.upsertTab({ id, label: 'Translations', kind: 'translations', loading: true })
    main
      .apkTranslationMatrix(this.apkPath)
      .then((data) => this.updateTab(id, { loading: false, data }))
      .catch((e) => this.updateTab(id, { loading: false, error: e?.message || String(e) }))
  }

  openUnused = () => {
    const id = 'tab:tool:unused'
    this.upsertTab({ id, label: 'Unused resources', kind: 'unused', loading: true })
    // The unused-resource scan is opt-in (slow: true) — the renderer
    // already exposed the user-facing button click as consent.
    main
      .apkUnusedResources(this.apkPath, { slow: true })
      .then((data) => this.updateTab(id, { loading: false, data }))
      .catch((e) => this.updateTab(id, { loading: false, error: e?.message || String(e) }))
  }

  openFindUsage = () => {
    this.upsertTab({
      id: 'tab:tool:find-usage',
      label: 'Find Usage',
      kind: 'find-usage',
      loading: false,
      data: { results: [] },
    })
  }

  openDeobf = () => {
    const id = 'tab:tool:deobf'
    this.upsertTab({ id, label: 'Deobfuscate', kind: 'deobf', loading: true })
    main
      .apkDeobfuscate(this.apkPath)
      .then((data) => this.updateTab(id, { loading: false, data }))
      .catch((e) => this.updateTab(id, { loading: false, error: e?.message || String(e) }))
  }

  // ----- Find Usage / Search engine ----------------------------------

  setSearchPattern = (s: string) => {
    this.searchPattern = s
  }
  setSearchKind = (k: 'all' | 'dex' | 'native' | 'resources') => {
    this.searchKind = k
  }

  runSearch = async () => {
    if (!this.apkPath || !this.searchPattern) return
    runInAction(() => {
      this.searchBusy = true
      this.searchResults = []
    })
    try {
      const r = await main.apkStrings(this.apkPath, this.searchPattern, {
        kind: this.searchKind,
        ignoreCase: true,
        limit: 500,
      })
      runInAction(() => (this.searchResults = r))
    } catch (e: any) {
      runInAction(
        () => (this.error = `Search failed: ${e?.message || e}`)
      )
    } finally {
      runInAction(() => (this.searchBusy = false))
    }
  }

  /** Open the file containing the search match and scroll to it. */
  openSearchHit = (hit: { source: string; string: string }) => {
    if (hit.source.endsWith('.dex')) {
      // The string came from a DEX string pool. We can't render that
      // file usefully — instead surface the matched string as a one-
      // line "preview" tab so the user at least sees it.
      const id = `tab:hit:${hit.source}:${hit.string.slice(0, 32)}`
      this.upsertTab({
        id,
        label: `${hit.source}: ${hit.string.slice(0, 40)}`,
        kind: 'text',
        loading: false,
        text: hit.string,
      })
      return
    }
    this.openApkFile(hit.source, { highlight: hit.string })
  }

  // ----- prefetch (deprioritised after user-reported slow opens) ----
  //
  // Each jadx invocation reads the full APK from disk and spins up a
  // JVM. Running prefetch in parallel with the user's foreground click
  // thrashes the disk and makes the foreground click visibly slower.
  // The current policy:
  //   * radius 2 (4 neighbours total, not 8)
  //   * delay 1500 ms before starting — long enough for the
  //     foreground decompile to either finish or hit the cache
  //   * latch on `prefetchToken` so rapid clicks cancel earlier
  //     prefetch waves
  //   * `BATCH_CONCURRENCY = 1` in `decompileCache.ts` so neighbours
  //     run serially, leaving disk bandwidth for the foreground.

  private prefetchInflight = new Set<string>()
  private prefetchToken = 0
  private async prefetchAround(centerFqn: string) {
    if (!this.apkPath) return
    if (this.classes.length === 0) return
    const idx = this.classes.findIndex((c) => c.fqn === centerFqn)
    if (idx < 0) return
    const myToken = ++this.prefetchToken
    await new Promise((r) => setTimeout(r, 1500))
    if (myToken !== this.prefetchToken) return
    const RADIUS = 2
    const start = Math.max(0, idx - RADIUS)
    const end = Math.min(this.classes.length, idx + RADIUS + 1)
    const candidates: string[] = []
    for (let i = start; i < end; i++) {
      const fqn = this.classes[i].fqn
      if (fqn === centerFqn) continue
      if (this.prefetchInflight.has(fqn)) continue
      candidates.push(fqn)
    }
    if (candidates.length === 0) return
    for (const f of candidates) this.prefetchInflight.add(f)
    try {
      await main.apkClassDecompileBatch(this.apkPath, candidates)
    } catch {
      /* swallow */
    } finally {
      for (const f of candidates) this.prefetchInflight.delete(f)
    }
  }

  // ----- internal -----------------------------------------------------

  private updateTab = (id: string, patch: Partial<IFileTab>) => {
    runInAction(() => {
      this.tabs = this.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t))
    })
  }
}

// ---- helpers ---------------------------------------------------------

function shortClassLabel(fqn: string): string {
  const i = fqn.lastIndexOf('.')
  return i >= 0 ? fqn.slice(i + 1) + '.java' : fqn + '.java'
}

const TEXT_EXTS = new Set([
  'xml', 'json', 'txt', 'md', 'properties', 'cfg', 'conf', 'ini',
  'java', 'kt', 'smali', 'pem', 'crt', 'cer', 'csv', 'tsv',
  'js', 'mjs', 'ts', 'sh', 'rb', 'py', 'gradle', 'toml', 'yaml', 'yml',
  'html', 'htm', 'css', 'svg',
])

function isLikelyTextExt(ext: string): boolean {
  return TEXT_EXTS.has(ext)
}

function looksLikeText(bytes: Uint8Array): boolean {
  // Heuristic: < 1% NUL bytes in the first 4 KiB → text.
  const slice = bytes.subarray(0, 4096)
  let nuls = 0
  for (let i = 0; i < slice.length; i++) if (slice[i] === 0) nuls++
  return slice.length > 0 && nuls / slice.length < 0.01
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function mimeFromExt(ext: string): string {
  switch (ext) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'gif': return 'image/gif'
    case 'bmp': return 'image/bmp'
    default: return 'application/octet-stream'
  }
}

function hexDump(bytes: Uint8Array): string {
  const out: string[] = []
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.subarray(i, i + 16)
    const hex = Array.from(slice)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
    const ascii = Array.from(slice)
      .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.'))
      .join('')
    out.push(
      `${i.toString(16).padStart(8, '0')}  ${hex.padEnd(48)}  ${ascii}`
    )
  }
  return out.join('\n')
}
