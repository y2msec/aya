export interface IDevice {
  id: string
  name: string
  serialno: string
  androidVersion: string
  sdkVersion: string
  type: 'emulator' | 'device' | 'offline' | 'unauthorized' | 'unknown'
}

export interface IAvd {
  id: string
  name: string
  abi: string
  sdkVersion: string
  memory: number
  internalStorage: number
  resolution: string
  folder: string
  pid: number
}

export interface IPackageInfo {
  icon: string
  label: string
  enabled: boolean
  packageName: string
  versionName: string
  apkPath: string
  apkSize: number
  system: boolean
  firstInstallTime: number
  lastUpdateTime: number
  minSdkVersion?: number
  targetSdkVersion?: number
  dataSize: number
  cacheSize: number
  appSize: number
  signatures: string[]
}

export interface IFileStat {
  size?: number
  mtime: Date
  directory: boolean
  mode: string
}

export interface IFile extends IFileStat {
  name: string
  mime?: string
}

export interface IWebview {
  title: string
  url: string
  devtoolsFrontendUrl: string
  webSocketDebuggerUrl: string
  faviconUrl?: string
  // Process the WebView is running in. Most apps host WebView in their main
  // process, but Chrome / WebKit-based stacks (and many apps targeting
  // Android 8+) sandbox renderers in a `:sandboxed_process*` or
  // `:webview_service` sub-process whose pid differs from the host app pid.
  // Surfacing this lets users see which process owns each context.
  pid?: number
  processName?: string
  /**
   * Host package the renderer belongs to. For sandboxed children
   * (e.g. `com.example:sandboxed_process0`) this is the parent (`com.example`),
   * not the sub-process name.
   */
  pkg?: string
  /**
   * Why this DevTools socket is exposed at all — answers the question
   * "who owns the WebView debuggable flag for this row?":
   *
   * - `manifest`: the package has `FLAG_DEBUGGABLE` set (i.e.
   *   `android:debuggable="true"`). The app explicitly opted in at build time.
   * - `system`:   `ro.debuggable=1` on the device's system image forces
   *   Chromium WebView to expose a devtools socket for every process,
   *   regardless of the app's manifest. Typical of emulator AVDs and
   *   userdebug/eng OEM builds.
   * - `runtime`:  Neither of the above is true, yet the socket exists. The
   *   only remaining cause is the app calling
   *   `WebView.setWebContentsDebuggingEnabled(true)` at runtime.
   * - `unknown`:  We couldn't resolve the host package (process not in
   *   `top -bn1` output, or a system process with no package mapping).
   */
  exposedBy?: 'manifest' | 'system' | 'runtime' | 'unknown'
}

// `getProcesses` parses `top -bn1` output and writes whichever columns the
// device's `top` reports. `name` and `pid` are always present; the rest are
// best-effort and optional. Declaring them lets consumers (e.g. the WebView
// tab needing `user` to map a sandboxed renderer back to its host app)
// reference them without `any`.
export interface IProcess {
  name: string
  pid: string
  user?: string
  '%cpu'?: string
  'time+'?: string
  res?: string
  args?: string
}

export enum TransferType {
  Upload,
  Download,
}

export type IpcGetFps = (deviceId: string, pkg: string) => Promise<number>
export type IpcGetDevices = () => Promise<IDevice[]>
export type IpcSetScreencastAlwaysOnTop = (alwaysOnTop: boolean) => void
export type IpcListForwards = (
  deviceId: string
) => Promise<Array<{ local: string; remote: string }>>
export type IpcListReverses = IpcListForwards
export type IpcForward = (
  deviceId: string,
  local: string,
  remote: string
) => void
export type IpcReverse = (
  deviceId: string,
  remote: string,
  local: string
) => void
export type IpcDumpWindowHierarchy = (deviceId: string) => Promise<string>
export type IpcGetPackageInfos = (
  deviceId: string,
  packageNames: string[]
) => Promise<IPackageInfo[]>
export type IpcGetAvds = (forceRefresh?: boolean) => Promise<IAvd[]>
export type IpcStartAvd = (avdId: string) => Promise<void>
export type IpcStopAvd = IpcStartAvd
export type IpcWipeAvdData = (avdId: string) => Promise<void>
export type IpcPairDevice = (
  host: string,
  port: number,
  password: string
) => Promise<void>
export type IpcCreateShell = (deviceId: string) => Promise<string>
export type IpcWriteShell = (sessionId: string, data: string) => void
export type IpcResizeShell = (
  sessionId: string,
  cols: number,
  rows: number
) => void
export type IpcKillShell = (sessionId: string) => void
export type IpcScreencap = (deviceId: string) => Promise<string>
export type IpcOpenLogcat = (deviceId: string) => Promise<string>
export type IpcCloseLogcat = (logcatId: string) => Promise<void>
export type IpcPauseLogcat = IpcCloseLogcat
export type IpcResumeLogcat = IpcCloseLogcat
export type IpcInputKey = (deviceId: string, keyCode: number) => Promise<void>
export type IpcReverseTcp = (
  deviceId: string,
  remote: string
) => Promise<number>
export type IpcStartScrcpy = (deviceId: string, args: string[]) => Promise<void>
export type IpcConnectDevice = (host: string, port?: number) => Promise<void>
export type IpcDisconnectDevice = IpcConnectDevice
export type IpcMoveFile = (
  deviceId: string,
  src: string,
  dest: string
) => Promise<void>
export type IpcStatFile = (deviceId: string, path: string) => Promise<IFileStat>
export type IpcReadDir = (deviceId: string, path: string) => Promise<IFile[]>
export type IpcCreateDir = (deviceId: string, path: string) => Promise<void>
export type IpcDeleteDir = IpcCreateDir
export type IpcDeleteFile = IpcCreateDir
export type IpcOpenFile = IpcCreateDir
export type IpcPushFile = (
  deviceId: string,
  src: string,
  dest: string
) => Promise<void>
export type IpcPullFile = (
  deviceId: string,
  src: string,
  dest: string
) => Promise<void>
export type IpcEnablePackage = (deviceId: string, pkg: string) => Promise<void>
export type IpcDisablePackage = IpcEnablePackage
export type IpcGetPackages = (
  deviceId: string,
  system?: boolean
) => Promise<string[]>
export type IpcInstallPackage = (
  deviceId: string,
  apkPath: string
) => Promise<void>
export type IpcUninstallPackage = (
  deviceId: string,
  pkg: string
) => Promise<void>
export type IpcStartPackage = (deviceId: string, pkg: string) => Promise<void>
export type IpcStopPackage = IpcStartPackage
export type IpcClearPackage = IpcStartPackage
export type IpcGetTopPackage = (deviceId: string) => Promise<{
  name: string
  pid: number
}>
export type IpcGetWebviews = (
  deviceId: string,
  pid: number
) => Promise<IWebview[]>
export type IpcGetProcesses = (deviceId: string) => Promise<IProcess[]>
export type IpcGetFileUrl = (
  deviceId: string,
  path: string,
  port?: number
) => Promise<string>

// ---------------------------------------------------------------------------
// Inspector
//
// Real-time observation of an app's runtime behaviour: which framework
// components it invokes, which Intents/Broadcasts it dispatches, which
// network endpoints it talks to, and what's in its SharedPreferences.
// ---------------------------------------------------------------------------

export type InspectorEventType =
  | 'activity_create'
  | 'activity_resume'
  | 'activity_pause'
  | 'activity_stop'
  | 'activity_destroy'
  | 'activity_finish'
  | 'service_create'
  | 'service_start'
  | 'service_bind'
  | 'service_unbind'
  | 'service_destroy'
  | 'broadcast_send'
  | 'broadcast_receive'
  | 'provider_access'
  | 'intent_started'
  /**
   * An Intent dispatch observed on the main logcat buffer (e.g.
   * `ActivityTaskManager: START` or `BroadcastQueue: enqueueBroadcastLocked`).
   * Surfaces both implicit and explicit intents flowing into/out of the app
   * with action, component, categories, flags, and caller uid where
   * available. Captured by the secondary main-buffer reader in
   * `Session.start()`.
   */
  | 'intent_dispatched'
  /**
   * Best-effort hint that a `Context.registerReceiver(...)` happened. We
   * cannot observe `registerReceiver` directly from logcat, but we synthesize
   * this event when polling `dumpsys activity broadcasts` reveals a newly
   * appearing `ReceiverList` whose owning process belongs to the inspected
   * package. Acts as a marker; the actual receiver list is exposed via
   * `getDynamicReceivers`.
   */
  | 'dynamic_receiver_registered'
  | 'process_start'
  | 'process_died'
  | 'notification_posted'
  | 'crash'
  | 'anr'
  /**
   * Phase 3 — opt-in side streams. None are emitted unless the matching
   * `SideStream` has been enabled via `configureSession(...)`. The shape of
   * `IInspectorEvent.data` per type is documented next to each stream's
   * parser in `src/main/lib/adb/inspector/streams/`.
   */
  /** `op`, `path`, optional `bytes` (`fs` stream — inotifywait). */
  | 'file_changed'
  /** `file`, `key`, `op` (`add` | `change` | `remove`), `oldValue`, `newValue` (`prefs` stream). */
  | 'shared_pref_changed'
  /** `path`, `bytes`, `mtime`, optional `schemaDelta` (`sqlite` stream). */
  | 'sqlite_changed'
  /** `host`, `addrs` (comma-joined), optional `latencyMs` (`dns` stream). */
  | 'dns_resolved'
  /** `ownerPkg?`, `bytes`, `sha256`, optional `text` (`clipboard` stream). */
  | 'clipboard_changed'
  /** `permission`, optional `device`, optional `durationMs` (`permUsage` stream). */
  | 'permission_used'
  /** `channel`, `id`, optional `tag`, `title`, `text` (`notif` stream). */
  | 'notification_cancelled'
  /**
   * Phase 4 — an HTTP flow observed by the mitmproxy sidecar. Carries only
   * the flow id (in `data.flowId`) plus a header summary; bodies are
   * persisted to disk under `<userData>/proxy-flows/<deviceId>/<flowId>.{req,res}`
   * and must be fetched via `IpcGetFlow` (which base64-encodes them). The
   * intent is that the events ring never balloons with multi-MB payloads.
   */
  | 'http_flow'
  /**
   * Phase 5 — a follow-up to a `crash` or `anr` event. Emitted after the
   * inspector successfully pulls tombstone(s) and/or ANR traces to the
   * host. `data.path` is the host directory under
   * `<userData>/crashdumps/<sessionId>/<ts>/`.
   */
  | 'crash_dump_saved'

export interface IInspectorEvent {
  /** Monotonic id; unique per session. */
  id: number
  /** Wallclock millis. */
  ts: number
  /** Logcat pid that emitted the event (system_server for am_*). */
  pid: number
  /** Originating package, when resolvable. */
  pkg: string
  type: InspectorEventType
  /** Component name (Activity / Service / Receiver / Provider) when known. */
  component?: string
  /** Intent action / broadcast action / provider authority. */
  action?: string
  /** Free-form supplemental data extracted from the event log payload. */
  data?: Record<string, string | number | boolean>
  /** Original log line, for debugging / power users. */
  raw?: string
}

export interface IComponentInfo {
  name: string
  /**
   * True when the component is reachable from other apps (`android:exported`
   * resolves to true), false when explicitly not exported, and `undefined`
   * when we cannot determine it from the available dumpsys output (e.g. the
   * component only appears in a resolver table without an `Exported:` flag).
   * Treat unknown values as conservatively non-exported in the UI.
   */
  exported?: boolean
  enabled: boolean
  /** For Activities: the launchMode if declared. */
  launchMode?: string
  /** For Services / Receivers / Providers: the permission gate. */
  permission?: string
  /** Intent-filter actions. */
  intentActions?: string[]
  /** Provider authorities. */
  authorities?: string[]
  /**
   * Where this entry was discovered:
   * - `resolver`: emitted by an `Activity|Receiver|Service Resolver Table` in
   *   `dumpsys package <pkg>` (i.e. has at least one declared intent filter).
   * - `provider-list`: emitted by the `Registered ContentProviders:` /
   *   `ContentProvider Authorities:` blocks (covers providers regardless of
   *   filters — they don't appear in resolver tables).
   * - `runtime`: synthesized from runtime sources (e.g. running services,
   *   active tasks) when the static manifest enumeration didn't surface it.
   */
  source?: 'resolver' | 'provider-list' | 'runtime'
}

/**
 * A BroadcastReceiver registered at runtime via `Context.registerReceiver(...)`.
 * Discovered by parsing the `Registered Receivers:` section of
 * `dumpsys activity broadcasts`. Empty when the app isn't running.
 */
export interface IDynamicReceiver {
  /** Owning process pid (column 2 of the `ReceiverList{...}` header). */
  pid: number
  /** Owning process name (e.g. `com.bitoasis.debug` or `com.example:remote`). */
  processName: string
  /** Linux uid for the owning process. */
  uid: number
  /** Stable id of the receiver list (the hex token in `ReceiverList{...}`). */
  receiverListId: string
  /** Intent actions the receiver subscribed to. */
  actions: string[]
  /** Optional categories declared by the filter. */
  categories?: string[]
  /** Whether the receiver is marked as exported (RECEIVER_EXPORTED) if known. */
  exported?: boolean
}

export interface IComponents {
  activities: IComponentInfo[]
  services: IComponentInfo[]
  receivers: IComponentInfo[]
  providers: IComponentInfo[]
  /**
   * Dynamically-registered receivers (`Context.registerReceiver`). Empty when
   * the app isn't running or when `dumpsys activity broadcasts` is gated by
   * the device's selinux policy. Populated by `getAppComponents` as a
   * best-effort merge from `getDynamicReceivers`.
   */
  dynamicReceivers: IDynamicReceiver[]
  /** Permissions the app has been *granted* at runtime. */
  grantedPermissions: string[]
  /** Permissions declared in the manifest. */
  requestedPermissions: string[]
}

/**
 * One observation of an Intent flowing through the framework. Emitted as the
 * `data` payload of an `intent_dispatched` event and used by the UI's Intents
 * tab to render a chronological feed of activity/broadcast launches.
 */
export interface IIntentDispatch {
  /** Intent action, e.g. `android.intent.action.MAIN`. */
  action?: string
  /** Explicit target component (`pkg/ClassName`), if specified by the sender. */
  component?: string
  /** Categories declared on the intent. */
  categories?: string[]
  /** Hex flag string as reported by AOSP (`flg=0x10200000`). */
  flags?: string
  /** Data URI / dat= field when present. */
  data?: string
  /** Linux uid of the sending process, when present. */
  fromUid?: number
  /**
   * True when no explicit component was specified and the framework resolved
   * the target via the intent filters (i.e. an *implicit* intent).
   */
  implicit?: boolean
  /**
   * Which framework subsystem emitted this dispatch. `activity-start` comes
   * from `ActivityTaskManager: START`; `broadcast-enqueue` from
   * `BroadcastQueue: enqueueBroadcastLocked`.
   */
  kind?: 'activity-start' | 'broadcast-enqueue' | 'service-start'
}

export interface IActivityStackEntry {
  /** "com.example/.MainActivity" */
  component: string
  pkg: string
  state: string
  taskId: number
  pid: number
  visible: boolean
}

export interface ISharedPrefFile {
  name: string
  /** Raw XML — useful, since SharedPreferences XML is human-readable. */
  xml: string
  /** Parsed key/value pairs (best-effort; stringified values). */
  entries: Array<{ key: string; type: string; value: string }>
  /**
   * True iff the file on the device exceeded our memory cap and the XML/
   * entries you receive are derived from a truncated read. The UI should
   * surface this so devs don't think the file is small.
   */
  truncated?: boolean
}

export interface ISharedPrefs {
  pkg: string
  /** True if the app is debuggable (and thus readable without root). */
  debuggable: boolean
  /** True if the device is rooted and we used `su`. */
  rooted: boolean
  /**
   * Whether the app declares `android:allowBackup="true"`. Surfaced even
   * when prefs are read successfully so the UI can show the access matrix
   * consistently.
   */
  allowBackup?: boolean
  /** Device API level. */
  sdkInt?: number
  /**
   * Which path actually produced the result:
   *  - "rooted":     direct cat as root
   *  - "run-as":     `run-as <pkg>` (debuggable apps)
   *  - "adb-backup": `adb backup` fallback (legacy, sdk ≤ 30)
   *  - undefined:    no path worked
   */
  accessPath?: 'rooted' | 'run-as' | 'adb-backup'
  files: ISharedPrefFile[]
  /** Why we couldn't read prefs, if files is empty. */
  error?: string
  /**
   * Structured failure mode when no access path worked (CLAUDE.md §5.1).
   * Always set together with `error` so legacy callers keep working.
   */
  reason?: 'sandbox_blocked'
  /** Ordered remediation steps for the blocked case. */
  remediation?: string[]
}

export interface INetConnection {
  proto: 'tcp' | 'tcp6' | 'udp' | 'udp6'
  localAddr: string
  localPort: number
  remoteAddr: string
  remotePort: number
  /** ESTABLISHED, TIME_WAIT, LISTEN, ... — TCP only. */
  state?: string
  uid: number
  /** Resolved package name, if mapping succeeds. */
  pkg?: string
}

export interface IInspectorSnapshot {
  components: IComponents
  stack: IActivityStackEntry[]
  network: INetConnection[]
  /** Currently running services for the app. */
  runningServices: Array<{
    component: string
    started: boolean
    bound: boolean
    pid: number
  }>
  /** Recently sent/received broadcasts the app participated in. */
  recentBroadcasts: Array<{
    action: string
    component: string
    ts: number
  }>
  capturedAt: number
}

export type IpcStartInspector = (
  deviceId: string,
  pkg?: string
) => Promise<string>
export type IpcStopInspector = (sessionId: string) => Promise<void>
export type IpcGetInspectorEvents = (
  sessionId: string,
  sinceId?: number,
  types?: InspectorEventType[]
) => Promise<IInspectorEvent[]>
export type IpcGetInspectorSnapshot = (
  deviceId: string,
  pkg: string
) => Promise<IInspectorSnapshot>
export type IpcGetAppComponents = (
  deviceId: string,
  pkg: string
) => Promise<IComponents>
/**
 * Return the list of dynamically registered BroadcastReceivers belonging to
 * `pkg`. Sourced from `dumpsys activity broadcasts -> Registered Receivers:`
 * and filtered down to those whose owning process name matches `pkg` (or a
 * `pkg:subprocess` sibling). Returns `[]` if the app isn't running.
 */
export type IpcGetDynamicReceivers = (
  deviceId: string,
  pkg: string
) => Promise<IDynamicReceiver[]>
export type IpcGetActivityStack = (
  deviceId: string
) => Promise<IActivityStackEntry[]>
export type IpcGetNetworkConnections = (
  deviceId: string,
  pkg?: string
) => Promise<INetConnection[]>
export type IpcGetSharedPrefs = (
  deviceId: string,
  pkg: string
) => Promise<ISharedPrefs>

// ---------------------------------------------------------------------------
// Phase 3 — Opt-in side streams.
//
// Every session is created with all side streams OFF. The renderer (or any
// MCP/HTTP caller) toggles them via `configureSession`. Once enabled, a
// stream pumps `InspectorEventType` rows into the same ring buffer the
// existing logcat reader feeds, so `getInspectorEvents` returns a unified
// timeline. See `src/main/lib/adb/inspector/streams/` for parsers.
// ---------------------------------------------------------------------------

export type SideStream =
  | 'fs'
  | 'prefs'
  | 'sqlite'
  | 'dns'
  | 'clipboard'
  | 'permUsage'
  | 'notif'

/**
 * Enable and/or disable side streams on an existing session. Idempotent —
 * enabling an already-enabled stream is a no-op, and likewise for disabling
 * an already-disabled one. Returns the current enabled set, so the renderer
 * can reconcile its toggle UI without re-querying.
 */
// §7 — Component invocation graph aggregator. Inputs are an already-running
// inspector session id (use IpcStartInspector to get one) and an optional
// since-id; output is a node/edge graph derived from the session's event
// ring buffer.
export type IpcGetInvocationGraph = (
  sessionId: string,
  sinceId?: number
) => Promise<{
  nodes: Array<{
    id: string
    type: 'activity' | 'service' | 'receiver' | 'provider' | 'process' | 'external'
    package: string
  }>
  edges: Array<{
    from: string
    to: string
    via: {
      action?: string
      data?: string
      categories?: string[]
      kind: string
    }
    count: number
    tsFirst: number
    tsLast: number
  }>
}>

export type IpcConfigureSession = (
  sessionId: string,
  enable: SideStream[],
  disable: SideStream[]
) => Promise<{ enabled: SideStream[] }>

/**
 * Per-stream `IInspectorEvent.data` shapes. Stored as a union here so the
 * UI side can do `if (ev.type === 'file_changed') { ... }` and narrow.
 * Backend parsers should populate `data` using these field names verbatim;
 * the parsers themselves return the value-bag in `IInspectorEvent.data`,
 * not a strongly-typed payload.
 */
export interface IFileChangedData {
  /** Filesystem op observed by `inotifywait`. */
  op: 'create' | 'modify' | 'delete'
  /** Path relative to `/data/data/<pkg>/`. */
  path: string
  /** Only set for `create`/`modify` when a follow-up `stat` succeeds. */
  bytes?: number
}

export interface ISharedPrefChangedData {
  file: string
  key: string
  op: 'add' | 'change' | 'remove'
  oldValue?: string
  newValue?: string
}

export interface ISqliteChangedData {
  /** Path under `/data/data/<pkg>/databases/`. */
  path: string
  bytes: number
  /** Epoch seconds from `stat -c %Y`. */
  mtime: number
  /**
   * Optional. Populated when the deep-diff codepath is enabled (pulls the
   * file and runs `sqlite3 .schema`).
   */
  schemaDelta?: string
}

export interface IDnsResolvedData {
  host: string
  /** Comma-joined IPv4/IPv6 addresses. */
  addrs: string
  latencyMs?: number
}

export interface IClipboardChangedData {
  ownerPkg?: string
  bytes: number
  sha256: string
  /** Only when accessible to `dumpsys clipboard` (Android < 12 mostly). */
  text?: string
}

export interface IPermissionUsedData {
  /** e.g. `android.permission.CAMERA`. */
  permission: string
  /** e.g. `audio_record_audio_source_mic`. */
  device?: string
  durationMs?: number
}

export interface INotificationData {
  channel: string
  /** System-assigned notification id. */
  id: number
  tag?: string
  title?: string
  text?: string
}

// ---------------------------------------------------------------------------
// Phase 2 — Static APK Inspector.
//
// Surfaces in this section operate on a host-side APK path (pulled by
// `pullApk` into `<userData>/apk-cache/<pkg>/...`). They do NOT require the
// app to be running on the device. See PLAN.md §6 for the full taxonomy.
// ---------------------------------------------------------------------------

export interface IApkInfo {
  /** Application id (e.g. `com.bitoasis.debug`). */
  pkg: string
  /** Monotonically increasing integer version code. */
  versionCode: number
  /** Human-readable version string declared in the manifest. */
  versionName: string
  /** Minimum supported SDK level. */
  minSdk: number
  /** Target SDK level. */
  targetSdk: number
  /** Compile SDK level when reported by aapt2. */
  compileSdk?: number
  /** android:installLocation manifest attribute. */
  installLocation?: 'auto' | 'internalOnly' | 'preferExternal'
  /** Sum of base + split sizes in bytes (host file sizes). */
  totalBytes: number
  /** All APK files including the base, with on-disk paths. */
  splits: Array<{ name: string; path: string; bytes: number }>
  /**
   * Per-scheme signing fingerprints, deduped across signing schemes (v1..v4).
   * Empty when `apksigner` is not installed; the caller should treat absence
   * as "unknown", not "unsigned".
   */
  signingFingerprints: Array<{ sha1: string; sha256: string }>
}

export interface IApkManifest {
  /** Decoded AndroidManifest.xml as plain XML (re-serialized from aapt2). */
  raw: string
  application: {
    debuggable: boolean
    allowBackup: boolean
    networkSecurityConfig?: string
    backupRules?: string
    name?: string
    theme?: string
  }
  /** Derived component inventory (sourced from the manifest itself). */
  components: IComponents
  usesFeatures: Array<{ name: string; required: boolean }>
  usesLibraries: Array<{ name: string; required: boolean }>
  /**
   * `<queries>` block from the manifest (Android 11+ package visibility).
   * Empty when the app does not declare any.
   */
  queries: Array<{
    packageName?: string
    intent?: { action?: string; data?: string }
  }>
}

export interface IApkClassEntry {
  /** Fully-qualified class name in dotted form (`com.foo.Bar$Inner`). */
  fqn: string
  /** Source DEX file inside the APK (`classes.dex`, `classes2.dex`, ...). */
  dex: string
  /** Approximate method count when the underlying tool reports it. */
  methodCount?: number
}

export interface IApkNativeLib {
  /** ABI string (`arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`). */
  abi: string
  /** Inner zip path (`lib/arm64-v8a/libfoo.so`). */
  path: string
  bytes: number
  sha256: string
}

export interface IApkSigner {
  scheme: 'v1' | 'v2' | 'v3' | 'v4'
  subject: string
  issuer: string
  /** Epoch ms when the cert became valid. */
  notBefore: number
  /** Epoch ms when the cert expires. */
  notAfter: number
  fingerprintSha1: string
  fingerprintSha256: string
  keyAlgorithm: string
  keySize: number
}

/**
 * Single entry in the APK file tree. Mirrors what `unzip -l` would report,
 * with a content hash for change tracking.
 */
export interface IApkFileEntry {
  path: string
  size: number
  sha256: string
  /** Best-effort MIME type derived from the file extension. */
  mime: string
}

/**
 * Result of `pullApk`. Host-side file paths the rest of the static API can
 * operate on. Paths under `<userData>/apk-cache/<pkg>/`.
 */
export interface IPulledApk {
  basePath: string
  splitPaths: string[]
}

export type IpcPullApk = (
  deviceId: string,
  pkg: string
) => Promise<IPulledApk>
export type IpcApkInfo = (apkPath: string) => Promise<IApkInfo>
export type IpcApkManifest = (apkPath: string) => Promise<IApkManifest>
export type IpcApkClasses = (
  apkPath: string,
  opts?: { pattern?: string; limit?: number }
) => Promise<IApkClassEntry[]>
// §2.4 — batch decompile for the warm-jadx (cache-backed) flow. Each
// entry is either populated with `java`, populated from cache (cached:
// true, java present), or carries an `error` string. The MCP tool
// `aya_apk_decompile_batch` and the renderer's prefetch path use this.
export type IpcApkClassDecompileBatch = (
  apkPath: string,
  fqns: string[]
) => Promise<Array<{ fqn: string; java?: string; error?: string; cached: boolean }>>

export type IpcApkClassDecompile = (
  apkPath: string,
  fqn: string
) => Promise<{ java: string }>
export type IpcApkClassSmali = (
  apkPath: string,
  fqn: string
) => Promise<{ smali: string }>
export type IpcApkNativeLibs = (apkPath: string) => Promise<IApkNativeLib[]>
export type IpcApkNativeSymbols = (
  apkPath: string,
  libPath: string
) => Promise<{ exported: string[]; imported: string[] }>
export type IpcApkSigningInfo = (apkPath: string) => Promise<IApkSigner[]>
export type IpcApkFileTree = (apkPath: string) => Promise<IApkFileEntry[]>
// §6 — Static Analysis IPC surface for the new UI.
// Each one already has an MCP-bridge route; these expose them to the
// renderer over IPC.
export type IpcApkComposition = (apkPath: string) => Promise<{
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
}>

export type IpcApkResourceTable = (
  apkPath: string,
  opts?: { kind?: string }
) => Promise<Array<{
  type: string
  name: string
  values: Array<{ qualifier: string; value: string; source: string }>
}>>

export type IpcApkTranslationMatrix = (apkPath: string) => Promise<{
  locales: string[]
  keys: Array<{ name: string; present: Record<string, boolean> }>
  missingPerLocale: Record<string, number>
}>

export type IpcApkUnusedResources = (
  apkPath: string,
  opts?: { slow?: boolean }
) => Promise<Array<{ type: string; name: string; declaredIn: string }>>

export type IpcApkStrings = (
  apkPath: string,
  pattern: string,
  opts?: { kind?: 'native' | 'dex' | 'resources' | 'all'; ignoreCase?: boolean; limit?: number }
) => Promise<Array<{ source: string; offset?: number; string: string }>>

/**
 * jadx-style deobfuscation. Runs `jadx --deobf --no-imports -d <out>` and
 * returns the host directory containing the deobfuscated sources. Slow on
 * a real APK (minutes) — the renderer surfaces a progress hint.
 */
export type IpcApkDeobfuscate = (apkPath: string) => Promise<{
  outDir: string
  classCount: number
  /** Per-class errors jadx flagged during deobf (exit 3 / "finished with errors"). */
  errorCount?: number
}>

export type IpcApkAssetRead = (
  apkPath: string,
  innerPath: string
) => Promise<{ base64: string; size: number }>

// ---------------------------------------------------------------------------
// Phase 4 — HTTP visibility via a mitmproxy sidecar.
//
// Flows are persisted to disk under
// `<userData>/proxy-flows/<deviceId>/<flowId>.{req,res}` and tracked
// in-memory in a bounded ring per device. Renderer + MCP clients read the
// summary list with `listFlows`; payload bytes are returned base64-encoded
// from `getFlow` so they never inflate event streams.
// ---------------------------------------------------------------------------

export interface IHttpFlow {
  /** mitmproxy-assigned flow id (UUID-like). Stable across stream + fetch. */
  id: string
  ts: number
  /** Resolved owning package (best-effort via UID; may be empty). */
  appPkg?: string
  method: string
  scheme: 'http' | 'https'
  host: string
  port: number
  /** Path including the query string, mirroring `flow.request.path`. */
  path: string
  reqHeaders: Array<[string, string]>
  /** Absolute path under `<userData>/proxy-flows/...` when a body exists. */
  reqBodyRef?: string
  reqBodyBytes: number
  resStatus?: number
  resHeaders?: Array<[string, string]>
  resBodyRef?: string
  resBodyBytes?: number
  durationMs?: number
  /**
   * True when mitm reported a handshake error or the TLS layer was
   * skipped entirely (cert pinning, custom trust store, etc.). The UI
   * uses this to surface a hint without diagnosing the cause.
   */
  tlsPinningSuspected?: boolean
}

export type IpcStartProxy = (
  deviceId: string
) => Promise<{ port: number }>
export type IpcStopProxy = (deviceId: string) => Promise<void>
export type IpcInstallCa = (
  deviceId: string,
  mode: 'user' | 'system'
) => Promise<{ ok: true; path: string } | { ok: false; reason: string }>
export type IpcListFlows = (
  sessionId: string,
  sinceId?: number
) => Promise<IHttpFlow[]>
export type IpcGetFlow = (
  sessionId: string,
  flowId: string
) => Promise<
  IHttpFlow & {
    /** Base64 of `reqBodyRef` contents when present. */
    reqBody?: string
    /** Base64 of `resBodyRef` contents when present. */
    resBody?: string
  }
>

// ---------------------------------------------------------------------------
// Phase 5 — On-demand deep capture.
//
// Heap snapshot, sampled method profile, and WebView inspection. Each
// operation persists its artifact under `<userData>/heap-dumps/`,
// `<userData>/method-profiles/`, or `<userData>/crashdumps/` so the user
// can re-export the raw file (`hprof`, `.trace`, etc.) without re-pulling.
// ---------------------------------------------------------------------------

export interface IHeapHistogramEntry {
  className: string
  instanceCount: number
  totalBytes: number
}

export interface IMethodSample {
  /** Fully-qualified method name (`com.foo.Bar.baz(II)V` or similar). */
  method: string
  /** Time spent in the method itself (excluding callees), milliseconds. */
  selfMs: number
  /** Total wall time the method appears on the stack, milliseconds. */
  totalMs: number
  /** Sample count attributed to this method. */
  hits: number
}

export type IpcHeapDump = (
  deviceId: string,
  pkg: string
) => Promise<{
  /** Host path under `<userData>/heap-dumps/`. */
  hprofPath: string
  /** Top 200 classes by total bytes. */
  histogram: IHeapHistogramEntry[]
  totalBytes: number
  capturedAt: number
}>

export type IpcMethodProfile = (
  deviceId: string,
  pkg: string,
  durationMs: number
) => Promise<{
  /** Host path under `<userData>/method-profiles/`. */
  tracePath: string
  /** Top 200 methods by self-time. */
  topMethods: IMethodSample[]
  capturedAt: number
}>

export type IpcWebViewInspect = (
  deviceId: string,
  pid: number
) => Promise<{
  pages: Array<{ url: string; title: string; devtoolsFrontendUrl: string }>
  /**
   * Names visible on the page's `window` object. Best-effort; if the
   * remote eval fails we still return the pages array with an empty list
   * here so the UI can render something useful.
   */
  exposedInterfaces: string[]
}>

// MCP bridge (off by default; user opts-in via Settings).
export type IpcGetMcpBridgeStatus = () => Promise<{
  enabled: boolean
  port: number
  token: string
}>
export type IpcSetMcpBridgeEnabled = (enabled: boolean) => Promise<{
  enabled: boolean
  port: number
  token: string
}>
