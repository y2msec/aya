#!/usr/bin/env node
//
// AYA Inspector — Model Context Protocol server.
//
// This is a thin stdio bridge between an MCP client (Cursor, Claude
// Desktop) and AYA's local HTTP bridge. It exposes the Inspector API as
// MCP "tools" so the AI tool can ask things like:
//
//   "What components is com.example calling right now?"
//   "Show me the network connections this app has open."
//   "Read the SharedPreferences for com.example and tell me what's in
//    api_token."
//
// Configuration is via three environment variables:
//
//   AYA_BRIDGE_URL    Default: http://127.0.0.1:17319
//   AYA_BRIDGE_TOKEN  Required. Copy from AYA's Settings → MCP Bridge.
//   AYA_DEVICE_ID     Optional. ADB serial (e.g. emulator-5556 or 192.168.1.4:5555).
//                     When set, every tool accepts a missing `deviceId` arg
//                     and falls back to this value. Without it, the agent
//                     must resolve a device via `aya_list_devices` and pass
//                     `deviceId` explicitly to each call.
//
// Protocol notes:
//   * We implement the JSON-RPC 2.0 framing required by MCP.
//   * Messages are newline-delimited JSON over stdin/stdout, the
//     simplest of the MCP transports — same one used by official servers.
//   * We only handle the methods we need: `initialize`, `tools/list`,
//     `tools/call`, plus the `notifications/initialized` no-op.
//
// This file intentionally has no third-party deps. Node 18+ ships
// `fetch`, `URL`, `process.stdin` async iteration. That's all we need.

import readline from 'node:readline'

const BRIDGE_URL = process.env.AYA_BRIDGE_URL || 'http://127.0.0.1:17319'
const BRIDGE_TOKEN = process.env.AYA_BRIDGE_TOKEN || ''

// User-supplied default. CLAUDE.md §4.5: even if the env var points at a
// stale device id (e.g. emulator-5556 when only emulator-5554 is up), the
// MCP server should auto-detect rather than fail on every call. We treat the
// env var as a *preference*: if it matches a currently-connected device, use
// it; otherwise fall back to the auto-detect ladder below.
const ENV_DEVICE_ID = (process.env.AYA_DEVICE_ID || '').trim() || null

// Cached id resolved at first need from `aya_list_devices`. Refreshed on
// `device_not_found` failures (one retry).
let runtimeDefaultDeviceId = null
let runtimeDefaultProbed = false

if (!BRIDGE_TOKEN) {
  process.stderr.write(
    'AYA_BRIDGE_TOKEN env var is required. Copy it from AYA → Settings → MCP Bridge.\n'
  )
  process.exit(2)
}

// ---------------------------------------------------------------------------
// Bridge client
// ---------------------------------------------------------------------------

async function bridge(method, path, body) {
  const url = new URL(path, BRIDGE_URL)
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${BRIDGE_TOKEN}`,
      'Content-Type': 'application/json',
    },
  }
  if (body !== undefined) init.body = JSON.stringify(body)
  const resp = await fetch(url, init)
  const text = await resp.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = { raw: text }
  }
  if (!resp.ok) {
    // The bridge now emits structured error bodies ({ kind, tool, detail,
    // remediation, error }). Surface the structured fields by tacking them
    // onto the thrown Error so callers (and our own retry logic for
    // device-not-found) can branch on them. The legacy message form is
    // preserved as the Error's `.message` so old consumers keep working.
    const msg = parsed && parsed.error ? parsed.error : `HTTP ${resp.status}`
    const err = new Error(`AYA bridge error: ${msg}`)
    if (parsed && typeof parsed === 'object') {
      if (parsed.kind) err.kind = parsed.kind
      if (parsed.tool) err.tool = parsed.tool
      if (parsed.detail) err.detail = parsed.detail
      if (Array.isArray(parsed.remediation)) err.remediation = parsed.remediation
    }
    err.status = resp.status
    throw err
  }
  return parsed
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
//
// Each tool maps an MCP tool call to a single bridge endpoint. Schemas
// are minimal — we keep them precise enough for the model to fill in
// arguments, but small to keep the prompt budget low.
//
// Device handling:
//   * Every tool that hits a device takes a `deviceId` (ADB serial).
//   * `deviceId` is logically required, BUT if `AYA_DEVICE_ID` is set in
//     the environment we treat it as the implicit default and mark
//     `deviceId` as optional in the schema. The agent can still pass an
//     explicit `deviceId` to override.
//   * Without `AYA_DEVICE_ID`, the schema lists `deviceId` as required and
//     callers MUST fetch one via `aya_list_devices` first.
//
// The schema generation is centralised in `withDeviceId()` below so the
// `required` array, the `description`, and the runtime injection stay in
// sync. Drifting these is how you get tools that look optional in the
// prompt but fail at runtime.

// Note (§4.5): the description must NOT bake in a specific stale serial like
// "emulator-5556". The resolver below decides the actual default at call time.
const deviceIdProp = {
  type: 'string',
  description:
    'ADB device serial. Optional when exactly one device is connected — AYA will auto-detect it. Set AYA_DEVICE_ID in the MCP server env to pin a default, or call aya_list_devices to discover available ids.',
}

// Build an inputSchema. We mark `deviceId` as optional in every tool now —
// the MCP server resolves it at call time. The bridge still requires a real
// deviceId in the request, but the model only has to supply one when the
// auto-detect ladder can't pick unambiguously.
function deviceSchema(extraProps = {}, extraRequired = []) {
  return {
    type: 'object',
    properties: { deviceId: deviceIdProp, ...extraProps },
    ...(extraRequired.length ? { required: extraRequired } : {}),
    additionalProperties: false,
  }
}

/**
 * Auto-detect ladder for the deviceId default (CLAUDE.md §4.5).
 *
 *  1. explicit args.deviceId       — used as-is.
 *  2. AYA_DEVICE_ID env, if it     — preferred when present AND visible.
 *     matches a currently-visible
 *     device.
 *  3. exactly one device visible   — auto-use it.
 *  4. zero devices                 — typed `no_device_connected` error.
 *  5. multiple devices             — typed `multiple_devices` error listing
 *                                    the candidates.
 *
 * The resolved default is cached in `runtimeDefaultDeviceId` so we don't
 * hammer `/v1/devices` on every call. Callers (`tools/call` wrapper below)
 * invalidate the cache on a `device_not_found` failure and retry once.
 */
async function probeRuntimeDefault() {
  if (runtimeDefaultProbed) return runtimeDefaultDeviceId
  runtimeDefaultProbed = true
  try {
    const list = await bridge('GET', '/v1/devices')
    const ids = Array.isArray(list)
      ? list.map((d) => d && d.id).filter(Boolean)
      : []
    if (ENV_DEVICE_ID && ids.includes(ENV_DEVICE_ID)) {
      runtimeDefaultDeviceId = ENV_DEVICE_ID
    } else if (ids.length === 1) {
      runtimeDefaultDeviceId = ids[0]
    } else if (ids.length === 0) {
      const err = new Error(
        'No ADB devices are connected. Connect a device or start an emulator, then retry.'
      )
      err.kind = 'no_device_connected'
      throw err
    } else {
      const err = new Error(
        `Multiple devices connected; specify a deviceId. Candidates: ${ids.join(', ')}`
      )
      err.kind = 'multiple_devices'
      err.candidates = ids
      throw err
    }
  } catch (e) {
    // Re-throw the auto-detect errors; for bridge failures we leave the
    // cached default as null so the next call gets to retry.
    if (e && (e.kind === 'no_device_connected' || e.kind === 'multiple_devices')) {
      runtimeDefaultProbed = false // allow retry once the user fixes things
      throw e
    }
    runtimeDefaultProbed = false
    throw e
  }
  return runtimeDefaultDeviceId
}

function invalidateRuntimeDefault() {
  runtimeDefaultProbed = false
  runtimeDefaultDeviceId = null
}

async function resolveDeviceId(args) {
  if (args && typeof args.deviceId === 'string' && args.deviceId.trim()) {
    return args.deviceId.trim()
  }
  const id = await probeRuntimeDefault()
  if (!id) {
    const err = new Error(
      'No deviceId provided and auto-detect failed. Call aya_list_devices first.'
    )
    err.kind = 'no_device_connected'
    throw err
  }
  return id
}

const tools = [
  {
    name: 'aya_list_devices',
    description:
      'List ADB-connected devices and emulators visible to AYA. Each entry has an `id` (the ADB serial used by every other tool) and a `type` ("device" or "emulator"). Use this to resolve a deviceId before calling any other tool when AYA_DEVICE_ID is not configured.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    call: () => bridge('GET', '/v1/devices'),
  },
  {
    name: 'aya_list_sessions',
    description:
      'List active inspector sessions. Each session is a live stream of EventLog events scoped to a (deviceId, optional pkg) tuple.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    call: () => bridge('GET', '/v1/sessions'),
  },
  {
    name: 'aya_start_session',
    description:
      'Start a new inspector session that streams runtime events (Activity / Service / Broadcast / Provider / Process / Crash) for a device. If pkg is provided, events are filtered to that package; otherwise events for all packages are captured.',
    inputSchema: deviceSchema({
      pkg: { type: 'string', description: 'Optional package name to scope to.' },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/sessions/start', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_stop_session',
    description: 'Stop a previously started inspector session.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId }) =>
      bridge('POST', '/v1/sessions/stop', { sessionId }),
  },
  {
    name: 'aya_session_streams',
    description:
      'Toggle Phase 3 side streams on an active inspector session. Each stream emits synthetic IInspectorEvent rows (visible via aya_events) in real time. Available streams: fs (file changes under /data/data/<pkg> via inotifywait), prefs (SharedPreferences diff polling), sqlite (DB file size/mtime polling), dns (netd/DnsResolver logcat parser), clipboard (dumpsys clipboard polling), permUsage (dumpsys permissionusage, Android 12+ only), notif (notification post/cancel via logcat + dumpsys reconciliation). Unknown stream names are silently ignored. Returns the full set of streams enabled after the call.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        enable: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['fs', 'prefs', 'sqlite', 'dns', 'clipboard', 'permUsage', 'notif'],
          },
          description:
            'Streams to start. Already-enabled streams are no-ops. Streams are started in array order.',
        },
        disable: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['fs', 'prefs', 'sqlite', 'dns', 'clipboard', 'permUsage', 'notif'],
          },
          description:
            'Streams to stop. Disable runs before enable, so the same name in both arrays results in a fresh reader.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId, enable, disable }) =>
      bridge('POST', '/v1/sessions/config', {
        sessionId,
        enable: enable ?? [],
        disable: disable ?? [],
      }),
  },
  {
    name: 'aya_events',
    description:
      'Read events from a running session. Pass `sinceId` to incrementally pull new events, and `types` to restrict to specific event types (activity_resume, broadcast_send, ...).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sinceId: { type: 'integer', minimum: 0 },
        types: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Event types to include. Omit to get all types.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId, sinceId, types }) => {
      const q = new URLSearchParams({ sessionId })
      if (sinceId) q.set('sinceId', String(sinceId))
      if (types && types.length) q.set('types', types.join(','))
      return bridge('GET', `/v1/events?${q}`)
    },
  },
  {
    name: 'aya_components',
    description:
      'List all framework components an app declares (Activities, Services, Receivers, Providers) with their exported / enabled / launchMode / permission / intent-filter metadata, and the permissions the app has requested vs. been granted at runtime. Also includes dynamically registered broadcast receivers (registerReceiver at runtime) under the dynamicReceivers field.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/components?${q}`)
    },
  },
  {
    name: 'aya_dynamic_receivers',
    description:
      'List broadcast receivers an app has registered dynamically at runtime via Context.registerReceiver (these do NOT appear in the manifest). Returns the registering pid/process, uid, intent actions, categories, and exported flag where available. Parsed from `dumpsys activity broadcasts`.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/dynamic-receivers?${q}`)
    },
  },
  {
    name: 'aya_activity_stack',
    description: 'Get the current Activity stack across all running tasks on the device.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      return bridge('GET', `/v1/activity-stack?${q}`)
    },
  },
  {
    name: 'aya_network',
    description:
      'Active network sockets attributed to apps by UID. Optionally filter to a single package. Includes proto, local/remote endpoints, TCP state, and resolved package.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.pkg) q.set('pkg', args.pkg)
      return bridge('GET', `/v1/network?${q}`)
    },
  },
  {
    name: 'aya_shared_prefs',
    description:
      "Read an app's SharedPreferences. Requires the app to be debuggable, OR a rooted device. Returns parsed key/value pairs and the raw XML for each prefs file.",
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/shared-prefs?${q}`)
    },
  },
  {
    name: 'aya_snapshot',
    description:
      'Comprehensive one-shot snapshot for an app: components + activity stack (filtered to this app) + network + running services + recent broadcasts.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/snapshot?${q}`)
    },
  },

  // ---------------------------------------------------------------------
  // Overview / Performance — read
  // ---------------------------------------------------------------------
  {
    name: 'aya_overview',
    description:
      'Full device overview — model, CPU, RAM, screen resolution/density, root status, kernel version, IP/MAC, font scale, storage. Equivalent to the Overview tab in AYA.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/overview?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_performance',
    description:
      'Live CPU, memory, and battery snapshot. Equivalent to the Performance tab. Repeat-poll for trend graphs.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/performance?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_uptime',
    description: 'Device uptime in milliseconds (from /proc/uptime).',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/uptime?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_debuggable',
    description:
      'Returns ro.debuggable for the device. On userdebug/eng images (most emulator AVDs) this is true and Chromium WebView exposes a devtools socket for every app regardless of the app manifest. On user builds (production phones) this is false. Use this to disambiguate "WebView is debuggable everywhere" (build-level) from "this specific app opted in" (manifest/setWebContentsDebuggingEnabled).',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge(
        'GET',
        `/v1/debuggable?${new URLSearchParams({ deviceId })}`
      )
    },
  },
  {
    name: 'aya_memory',
    description: 'Total / used memory in bytes (parsed from /proc/meminfo).',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/memory?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_meminfo',
    description:
      'Per-app memory breakdown (Android Studio profiler equivalent) parsed from `dumpsys meminfo <pkg>`. Returns Java heap, Native heap, Code, Stack, Graphics, Private Other, System, plus totals (PSS / USS / RSS / Swap PSS). All values in bytes. Works on every device, no root.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/meminfo?${q}`)
    },
  },
  {
    name: 'aya_processes',
    description: 'Running processes (pid, name, cpu%, memory, args). Equivalent to the Process tab.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/processes?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_screencap',
    description:
      'Capture a screenshot of the device screen as a base64-encoded PNG. The result has shape `{base64Png, mime}`.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/screencap?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_view_hierarchy',
    description:
      'Parsed view tree of the current foreground app. Returns `{tree, screenshot?}` where `tree` is the typed `IViewNode` (class, package, resource-id, text, contentDescription, bounds, clickable, focused, enabled, scrollable, selected, children) and `screenshot` (when `withScreenshot: true`) is the device screencap as base64 PNG. Works on every device — no root or debuggable required. Use this when you want structured layout data; use aya_window_hierarchy for the raw XML.',
    inputSchema: deviceSchema({
      withScreenshot: {
        type: 'boolean',
        description: 'When true, includes the matching screencap as a base64 PNG so the caller can overlay node bounds on the screenshot.',
      },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.withScreenshot) q.set('withScreenshot', '1')
      return bridge('GET', `/v1/view-hierarchy?${q}`)
    },
  },
  {
    name: 'aya_window_hierarchy',
    description:
      'Dump the current foreground window UI tree as XML using `uiautomator dump`. Useful for understanding what is currently on screen and the bounds/text of every visible widget.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge(
        'GET',
        `/v1/window-hierarchy?${new URLSearchParams({ deviceId })}`
      )
    },
  },
  {
    name: 'aya_fps',
    description:
      'Sample current FPS from SurfaceFlinger. Pass the package whose layer you care about; on devices where SurfaceFlinger does not export `flips=`, AYA falls back to per-layer latency math.',
    inputSchema: deviceSchema({
      pkg: { type: 'string', description: 'Package name to attribute FPS to.' },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.pkg) q.set('pkg', args.pkg)
      return bridge('GET', `/v1/fps?${q}`)
    },
  },

  // ---------------------------------------------------------------------
  // Packages / Application — read + modify
  // ---------------------------------------------------------------------
  {
    name: 'aya_packages',
    description:
      'List installed package names. By default includes system packages; pass `system: false` to limit to user-installed apps.',
    inputSchema: deviceSchema({
      system: {
        type: 'boolean',
        description:
          'Include system packages. Defaults to true. Set false for user-installed apps only.',
      },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.system === false) q.set('system', '0')
      return bridge('GET', `/v1/packages?${q}`)
    },
  },
  {
    name: 'aya_top_package',
    description: 'Resolve the package name and pid of the current foreground (top) activity.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/top-package?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_package_infos',
    description:
      'Get rich metadata (icon, version, sizes, install/update timestamps, debuggable flag, signing certs) for one or more packages.',
    inputSchema: deviceSchema({
      packages: {
        type: 'array',
        items: { type: 'string' },
        description: 'Package names to fetch info for. Max 500.',
      },
    }, ['packages']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package-infos', { deviceId, packages: args.packages })
    },
  },
  {
    name: 'aya_start_package',
    description:
      'Launch the main Activity of a package. MODIFY: brings the app to the foreground.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/start', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_stop_package',
    description: 'Force-stop a package (am force-stop). MODIFY.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/stop', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_clear_package',
    description:
      'Clear all of a package\'s data (caches + SharedPreferences + DBs). DESTRUCTIVE: equivalent to "Clear data" in Settings.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/clear', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_install_package',
    description:
      'Install an APK located on the *host* filesystem (the machine running AYA, not the device). MODIFY.',
    inputSchema: deviceSchema({
      apkPath: {
        type: 'string',
        description: 'Absolute path on the host filesystem to the APK file.',
      },
    }, ['apkPath']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/install', {
        deviceId,
        apkPath: args.apkPath,
      })
    },
  },
  {
    name: 'aya_uninstall_package',
    description: 'Uninstall a package. DESTRUCTIVE.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/uninstall', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_enable_package',
    description: 'Re-enable a previously-disabled package (pm enable). MODIFY.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/enable', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_disable_package',
    description: 'Disable a package (pm disable-user). MODIFY.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/package/disable', { deviceId, pkg: args.pkg })
    },
  },

  // ---------------------------------------------------------------------
  // File browser — read + modify
  //
  // For pull/push, the host-side path lives on the same machine as AYA.
  // ---------------------------------------------------------------------
  {
    name: 'aya_file_list',
    description:
      'List a directory on the device. Equivalent to the File tab. Falls back to `run-as` for /data/data/<pkg> paths on debuggable apps when the device is not rooted.',
    inputSchema: deviceSchema({
      path: { type: 'string', description: 'Absolute device path, e.g. "/sdcard/Download".' },
    }, ['path']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, path: args.path })
      return bridge('GET', `/v1/file/list?${q}`)
    },
  },
  {
    name: 'aya_file_stat',
    description: 'Stat a single device file or directory.',
    inputSchema: deviceSchema({ path: { type: 'string' } }, ['path']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, path: args.path })
      return bridge('GET', `/v1/file/stat?${q}`)
    },
  },
  {
    name: 'aya_pull_file',
    description:
      'Pull a file (or directory tree) from the device down to the host. `dest` is a HOST filesystem path. MODIFY (writes on host).',
    inputSchema: deviceSchema({
      src: { type: 'string', description: 'Source path on the device.' },
      dest: { type: 'string', description: 'Destination path on the host filesystem.' },
    }, ['src', 'dest']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/file/pull', {
        deviceId, src: args.src, dest: args.dest,
      })
    },
  },
  {
    name: 'aya_push_file',
    description:
      'Push a file (or directory tree) from the host up to the device. `src` is a HOST path; `dest` is a device path. MODIFY.',
    inputSchema: deviceSchema({
      src: { type: 'string', description: 'Source path on the host filesystem.' },
      dest: { type: 'string', description: 'Destination path on the device.' },
    }, ['src', 'dest']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/file/push', {
        deviceId, src: args.src, dest: args.dest,
      })
    },
  },
  {
    name: 'aya_create_dir',
    description: 'mkdir -p on the device. MODIFY.',
    inputSchema: deviceSchema({ path: { type: 'string' } }, ['path']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/file/mkdir', { deviceId, path: args.path })
    },
  },
  {
    name: 'aya_delete_file',
    description: 'rm a single file on the device. DESTRUCTIVE.',
    inputSchema: deviceSchema({ path: { type: 'string' } }, ['path']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/file/delete', { deviceId, path: args.path })
    },
  },
  {
    name: 'aya_delete_dir',
    description: 'rm -rf on the device. DESTRUCTIVE.',
    inputSchema: deviceSchema({ path: { type: 'string' } }, ['path']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/file/rmdir', { deviceId, path: args.path })
    },
  },
  {
    name: 'aya_move_file',
    description: 'mv on the device. MODIFY.',
    inputSchema: deviceSchema({
      src: { type: 'string' },
      dest: { type: 'string' },
    }, ['src', 'dest']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/file/move', {
        deviceId, src: args.src, dest: args.dest,
      })
    },
  },

  // ---------------------------------------------------------------------
  // Ports — read + modify
  // ---------------------------------------------------------------------
  {
    name: 'aya_forwards',
    description: 'List active host→device port forwards (adb forward --list).',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/forwards?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_reverses',
    description: 'List active device→host reverse forwards (adb reverse --list).',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('GET', `/v1/reverses?${new URLSearchParams({ deviceId })}`)
    },
  },
  {
    name: 'aya_forward',
    description:
      'Add a host→device port forward. `local` is on the host, `remote` is on the device, both in `tcp:<port>`/`localabstract:<name>` form. MODIFY.',
    inputSchema: deviceSchema({
      local: { type: 'string', description: 'e.g. "tcp:8080"' },
      remote: { type: 'string', description: 'e.g. "tcp:80" or "localabstract:foo"' },
    }, ['local', 'remote']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/forward', {
        deviceId, local: args.local, remote: args.remote,
      })
    },
  },
  {
    name: 'aya_reverse',
    description:
      'Add a device→host reverse forward. MODIFY.',
    inputSchema: deviceSchema({
      remote: { type: 'string', description: 'e.g. "tcp:8080" (port the device will see)' },
      local: { type: 'string', description: 'e.g. "tcp:8080" (port on the host)' },
    }, ['remote', 'local']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/reverse', {
        deviceId, remote: args.remote, local: args.local,
      })
    },
  },
  {
    name: 'aya_reverse_tcp',
    description:
      'Reserve a free local TCP port and reverse-forward it to the given device-side `remote`. Returns the chosen port. MODIFY.',
    inputSchema: deviceSchema({
      remote: { type: 'string', description: 'e.g. "tcp:8080" or "localabstract:webview"' },
    }, ['remote']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/reverse-tcp', {
        deviceId, remote: args.remote,
      })
    },
  },
  {
    name: 'aya_forward_remove',
    description:
      'Remove an active host→device port forward (adb forward --remove). MODIFY.',
    inputSchema: deviceSchema({
      local: { type: 'string', description: 'Local endpoint to remove, e.g. "tcp:19999".' },
    }, ['local']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/forward/remove', {
        deviceId, local: args.local,
      })
    },
  },
  {
    name: 'aya_reverse_remove',
    description:
      'Remove an active device→host reverse forward (adb reverse --remove). MODIFY.',
    inputSchema: deviceSchema({
      remote: { type: 'string', description: 'Remote endpoint to remove, e.g. "tcp:8080".' },
    }, ['remote']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/reverse/remove', {
        deviceId, remote: args.remote,
      })
    },
  },

  // ---------------------------------------------------------------------
  // Webview tab — read
  // ---------------------------------------------------------------------
  {
    name: 'aya_webviews',
    description:
      'Inspect debuggable WebView contexts on the device. Two modes: (1) call without `pid` (or pid=0) to discover every process currently exposing a `webview_devtools_remote_<pid>` socket — returns `{ pids: [...] }`. (2) call with a specific `pid` to fetch the Chrome DevTools page list for that process — returns `{ pid, pages: [{ title, url, devtoolsFrontendUrl, pid, processName, pkg, exposedBy, ... }] }`. The `exposedBy` field on each page attributes *why* the socket exists: `manifest` (app set FLAG_DEBUGGABLE), `system` (`ro.debuggable=1` forces it on the device image), `runtime` (app called `WebView.setWebContentsDebuggingEnabled(true)`), or `unknown`. Use mode 1 first, then drill into a pid you care about.',
    inputSchema: deviceSchema({
      pid: {
        type: 'integer',
        minimum: 0,
        description:
          'Pid of the app hosting the WebView. Omit or 0 to discover available pids first.',
      },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const params = { deviceId }
      if (args.pid && args.pid > 0) params.pid = String(args.pid)
      return bridge('GET', `/v1/webviews?${new URLSearchParams(params)}`)
    },
  },

  // ---------------------------------------------------------------------
  // Logcat tab — one-shot dump + buffered session API
  // ---------------------------------------------------------------------
  {
    name: 'aya_logcat_dump',
    description:
      'One-shot dump of the last N lines of logcat. The fastest way to ask "what just happened?". Filter by tag, priority, pid, or package. Returns `{lines, raw}` where `lines` is the post-filter array and `raw` is the unfiltered concatenation.',
    inputSchema: deviceSchema({
      lines: { type: 'integer', minimum: 1, maximum: 5000, description: 'Max lines, default 200.' },
      priority: {
        type: 'string',
        enum: ['V', 'D', 'I', 'W', 'E', 'F'],
        description: 'Minimum priority. Default V (everything).',
      },
      tag: { type: 'string', description: 'Limit to this logcat tag.' },
      pid: { type: 'integer', minimum: 1, description: 'Limit to this pid.' },
      pkg: { type: 'string', description: 'Resolve pid->package and keep only entries whose package matches.' },
      format: {
        type: 'string',
        description: 'logcat -v <format>. Default "threadtime".',
      },
      messagePattern: {
        type: 'string',
        description:
          'Optional regex (case-insensitive) applied to each line after the other filters. Useful for finding "FATAL EXCEPTION", "Process terminated", etc.',
      },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.lines) q.set('lines', String(args.lines))
      if (args.priority) q.set('priority', args.priority)
      if (args.tag) q.set('tag', args.tag)
      if (args.pid) q.set('pid', String(args.pid))
      if (args.pkg) q.set('pkg', args.pkg)
      if (args.format) q.set('format', args.format)
      if (args.messagePattern) q.set('messagePattern', args.messagePattern)
      return bridge('GET', `/v1/logcat/dump?${q}`)
    },
  },
  {
    name: 'aya_logcat_open',
    description:
      'Open a long-lived buffered logcat session. The bridge keeps a 5000-entry ring buffer that you read incrementally with aya_logcat_entries(sinceId). Always close with aya_logcat_close when done.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/logcat/sessions/open', { deviceId })
    },
  },
  {
    name: 'aya_logcat_sessions',
    description: 'List active buffered logcat sessions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    call: () => bridge('GET', '/v1/logcat/sessions'),
  },
  {
    name: 'aya_logcat_entries',
    description:
      'Pull entries from a buffered logcat session. Use `sinceId` for incremental polling. Each entry has `{id, ts, pid, tid, priority, tag, message, pkg}`.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sinceId: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
        priority: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'] },
        tag: { type: 'string' },
        pkg: { type: 'string' },
        messagePattern: {
          type: 'string',
          description:
            'Optional regex (case-insensitive) applied to each entry\'s message after other filters.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId, sinceId, limit, priority, tag, pkg, messagePattern }) => {
      const q = new URLSearchParams({ sessionId })
      if (sinceId) q.set('sinceId', String(sinceId))
      if (limit) q.set('limit', String(limit))
      if (priority) q.set('priority', priority)
      if (tag) q.set('tag', tag)
      if (pkg) q.set('pkg', pkg)
      if (messagePattern) q.set('messagePattern', messagePattern)
      return bridge('GET', `/v1/logcat/entries?${q}`)
    },
  },
  {
    name: 'aya_logcat_pause',
    description: 'Pause a buffered logcat session — new entries are dropped until resume.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId }) =>
      bridge('POST', '/v1/logcat/sessions/pause', { sessionId }),
  },
  {
    name: 'aya_logcat_resume',
    description: 'Resume a paused buffered logcat session.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId }) =>
      bridge('POST', '/v1/logcat/sessions/resume', { sessionId }),
  },
  {
    name: 'aya_logcat_close',
    description: 'Close a buffered logcat session and free its ring buffer.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId }) =>
      bridge('POST', '/v1/logcat/sessions/close', { sessionId }),
  },

  // ---------------------------------------------------------------------
  // Shell tab — RUN
  //
  // The most powerful tool. Equivalent to `adb shell <command>`. Anything
  // an interactive ADB session can do, this tool can do.
  // ---------------------------------------------------------------------
  {
    name: 'aya_invocation_graph',
    description:
      'Aggregate the current `aya_events` ring buffer of a running session into a `{ nodes, edges }` invocation graph. Nodes carry component identity + type (activity/service/receiver/provider/process/external); edges carry intent details (action/data/kind) and the first/last timestamps + count. Pass `sinceId` to scope to events newer than that id; omit to use the full buffer. The session must be running (use `aya_start_session` first).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sinceId: { type: 'integer', minimum: 0 },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId, sinceId }) => {
      const q = new URLSearchParams({ sessionId })
      if (sinceId) q.set('sinceId', String(sinceId))
      return bridge('GET', `/v1/invocation-graph?${q}`)
    },
  },
  {
    name: 'aya_pending_intents',
    description:
      'Snapshot of PendingIntents queued by or targeted at an app. Parsed from `dumpsys activity intents`. Each entry: `{requestCode, target, intent, type, creatorPackage}`.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/pending-intents?${q}`)
    },
  },
  {
    name: 'aya_scheduled_work',
    description:
      'Unified view of scheduled / queued work for an app: JobScheduler jobs, AlarmManager alarms, and WorkManager workers (when accessible). WorkManager direct DB access requires the app to be debuggable or the device to be rooted; when blocked we return `{accessible:false, reason:"sandbox_blocked"}` for that source. JobScheduler + Alarm work on every device, no root.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/scheduled-work?${q}`)
    },
  },
  {
    name: 'aya_db_list',
    description:
      'List SQLite databases under /data/data/<pkg>/databases/. Requires the app to be debuggable or the device to be rooted; otherwise returns `sandbox_blocked`. Each entry: `{name, path, sizeBytes, walMode}`.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg })
      return bridge('GET', `/v1/db/list?${q}`)
    },
  },
  {
    name: 'aya_db_schema',
    description:
      'Return the schema of one app database: `{tables: [{name, columns:[{name,type,notNull,pk}], indices, rowCount}], views, triggers}`.',
    inputSchema: deviceSchema({
      pkg: { type: 'string' },
      dbName: { type: 'string', description: 'File name as returned by aya_db_list (e.g. "androidx.work.workdb").' },
    }, ['pkg', 'dbName']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pkg: args.pkg, dbName: args.dbName })
      return bridge('GET', `/v1/db/schema?${q}`)
    },
  },
  {
    name: 'aya_db_query',
    description:
      'Execute a READ-ONLY SQL statement (SELECT / EXPLAIN / PRAGMA / WITH … SELECT) against an app database. The bridge refuses anything else with a typed `bad_request` error. Use `params` for `:name` bindings — never concatenate values. Returns `{columns, rows, truncated}` with `rows` capped at `maxRows` (default 1000, max 10000).',
    inputSchema: deviceSchema({
      pkg: { type: 'string' },
      dbName: { type: 'string' },
      sql: { type: 'string', description: 'SELECT / EXPLAIN / PRAGMA / WITH only.' },
      maxRows: { type: 'integer', minimum: 1, maximum: 10000 },
      params: {
        type: 'object',
        description: 'Optional bind values keyed by :name. Pass through to sqlite3 as parameters.',
        additionalProperties: { type: ['string', 'number', 'null'] },
      },
    }, ['pkg', 'dbName', 'sql']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/db/query', { deviceId, ...args })
    },
  },
  {
    name: 'aya_network_bytes',
    description:
      'Bytes sent / received per app over recent windows, broken down by foreground vs background. Parsed from `dumpsys netstats detail`. Works on every device, no root. Pass `pkg` to filter to one app.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.pkg) q.set('pkg', args.pkg)
      return bridge('GET', `/v1/network-bytes?${q}`)
    },
  },
  {
    name: 'aya_apk_composition',
    description:
      'APK size breakdown by category (dex / resources / nativeLibs per ABI / assets / META-INF / other) plus bundled-library detection via a class-name fingerprint scan. Static; no device needed.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/composition?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_resources',
    description:
      'Full resource table for an APK. Each entry: `{type, name, values: [{qualifier, value, source}]}`. Decoded via apktool (already plumbed for smali). Use `kind` to filter to one type ("string", "drawable", "dimen", "color", "style"…).',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        kind: { type: 'string', description: 'Filter to one resource type. Omit to return all.' },
      },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath, kind }) => {
      const q = new URLSearchParams({ apkPath })
      if (kind) q.set('kind', kind)
      return bridge('GET', `/v1/apk/resources?${q}`)
    },
  },
  {
    name: 'aya_apk_translation_matrix',
    description:
      'For each string / plurals / string-array key in the APK, which locales (qualifiers) have a translation. Output: `{locales, keys: [{name, present: {locale: bool}}], missingPerLocale}`. Use this to find untranslated keys before shipping a localised release.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/translation-matrix?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_unused_resources',
    description:
      'Resources (strings, drawables, …) with no references anywhere in the APK\'s XML or DEX class names. Set `slow: true` to opt into the scan — it is O(classes × keys) so we refuse to run it implicitly. Results are best-effort "candidates": the scan looks for `@type/name` / `R$type` references and over-marks rather than under-marks.',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        slow: {
          type: 'boolean',
          description:
            'Required true. Acknowledges the O(classes × keys) cost. Default false returns [].',
        },
      },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath, slow }) => {
      const q = new URLSearchParams({ apkPath })
      if (slow) q.set('slow', '1')
      return bridge('GET', `/v1/apk/unused-resources?${q}`)
    },
  },
  {
    name: 'aya_apk_strings',
    description:
      'Regex search across the DEX string pool and native libs of an APK. `kind` selects the search scope ("dex" | "native" | "all"; default "all"). `ignoreCase` toggles case-insensitive matching. `limit` caps results (default 1000, max 5000). Each match: `{source, string}` (offset omitted in this implementation).',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        pattern: { type: 'string' },
        kind: { type: 'string', enum: ['dex', 'native', 'all'] },
        ignoreCase: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
      },
      required: ['apkPath', 'pattern'],
      additionalProperties: false,
    },
    call: ({ apkPath, pattern, kind, ignoreCase, limit }) => {
      const q = new URLSearchParams({ apkPath, pattern })
      if (kind) q.set('kind', kind)
      if (ignoreCase) q.set('ignoreCase', '1')
      if (typeof limit === 'number') q.set('limit', String(limit))
      return bridge('GET', `/v1/apk/strings?${q}`)
    },
  },
  {
    name: 'aya_intent_dispatch',
    description:
      'Dispatch an Intent to an exported component via `am`. `kind` selects the subcommand: "activity" → `am start -W`, "broadcast" → `am broadcast`, "service" → `am startservice`. By default we refuse to dispatch to a non-exported component; pass `force: true` only when you own the dispatching package or are explicitly testing locally. Returns `{ok, command, exitCode, stdout, stderr, resolvedActivity?}`.',
    inputSchema: deviceSchema(
      {
        kind: { type: 'string', enum: ['activity', 'broadcast', 'service'] },
        target: {
          type: 'object',
          properties: {
            pkg: { type: 'string' },
            component: {
              type: 'string',
              description:
                'Component shortname relative to the package, e.g. ".MainActivity", or full class name "com.foo.Bar".',
            },
          },
          required: ['pkg'],
          additionalProperties: false,
        },
        action: { type: 'string' },
        data: { type: 'string', description: 'Intent data URI (scheme:rest).' },
        type: { type: 'string', description: 'MIME type.' },
        categories: { type: 'array', items: { type: 'string' } },
        flags: {
          type: 'array',
          items: { type: 'string' },
          description: 'FLAG_ACTIVITY_* names; mapped to their numeric values.',
        },
        extras: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              type: {
                type: 'string',
                enum: ['string', 'int', 'long', 'float', 'bool', 'uri'],
              },
              value: {},
            },
            required: ['key', 'type', 'value'],
            additionalProperties: false,
          },
        },
        force: {
          type: 'boolean',
          description: 'Allow dispatch to a non-exported component. Default false.',
        },
      },
      ['kind', 'target']
    ),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/intent/dispatch', { deviceId, ...args })
    },
  },
  {
    name: 'aya_shell_exec',
    description:
      'Run an arbitrary ADB shell command on the device and return stdout. Equivalent to `adb shell <command>`. Use this for anything not covered by the other tools (settings, dumpsys, pm, am, getprop, etc.). RUN — has root-equivalent privileges if the device is rooted. Output is paginated: the response always includes `bytesTotal`, `byteOffset`, `bytesReturned`, and `truncated`. Pass `offset` and `limit` (both byte-valued) to page through large outputs. The per-call hard cap is 16 MiB; anything larger sets `truncated: true`.',
    inputSchema: deviceSchema({
      command: {
        type: 'string',
        description:
          'Shell command line as a single string. Up to 8 KiB. Example: "dumpsys activity activities".',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Byte offset into the captured output. Defaults to 0.',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        description:
          'Max bytes to return in this response. Defaults to the full output up to the 16 MiB per-call cap.',
      },
    }, ['command']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/shell', {
        deviceId,
        command: args.command,
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      })
    },
  },

  // ---------------------------------------------------------------------
  // Device control — modify
  // ---------------------------------------------------------------------
  {
    name: 'aya_input_key',
    description:
      'Send a key event to the device. `keyCode` is an Android KeyEvent code (e.g. 4 = BACK, 3 = HOME, 26 = POWER, 24 = VOLUME_UP). MODIFY.',
    inputSchema: deviceSchema({
      keyCode: {
        type: 'integer',
        minimum: 0,
        description: 'Android KeyEvent code.',
      },
    }, ['keyCode']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/key', { deviceId, keyCode: args.keyCode })
    },
  },
  {
    name: 'aya_set_font_scale',
    description:
      'Set system font scale (settings put system font_scale). 1.0 is default; 0.85 small, 1.3 large. MODIFY.',
    inputSchema: deviceSchema({
      scale: { type: 'number', minimum: 0.1, maximum: 4 },
    }, ['scale']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/font-scale', { deviceId, scale: args.scale })
    },
  },
  {
    name: 'aya_root',
    description:
      'Restart adbd as root on the device (adb root). Only works on userdebug/eng builds or on emulators. MODIFY.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/root', { deviceId })
    },
  },
  {
    name: 'aya_connect_device',
    description:
      'Connect to a wireless ADB device. host is an IP or hostname; port defaults to 5555. MODIFY (adds the device to AYA\'s tracker).',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
      },
      required: ['host'],
      additionalProperties: false,
    },
    call: ({ host, port }) =>
      bridge('POST', '/v1/connect', { host, port }),
  },
  {
    name: 'aya_disconnect_device',
    description: 'Disconnect a wireless ADB device. MODIFY.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
      },
      required: ['host'],
      additionalProperties: false,
    },
    call: ({ host, port }) =>
      bridge('POST', '/v1/disconnect', { host, port }),
  },

  // ---------------------------------------------------------------------
  // Static APK Inspector (Phase 2)
  //
  // Host-side analysis of installed APKs — every tool here operates on a
  // host file path under `<userData>/apk-cache/<pkg>/` produced by
  // `aya_apk_pull`. The target app does NOT need to be running.
  //
  // Tool families:
  //   * pull / info / manifest / signing / file-tree — fast metadata.
  //   * classes / decompile / smali                 — DEX + Java/smali.
  //   * native-libs / native-symbols                — .so introspection.
  //   * asset-read                                  — base64 of any zip entry.
  // ---------------------------------------------------------------------
  {
    name: 'aya_apk_pull',
    description:
      'Pull an installed app\'s APK (base + any splits) from the device into the host\'s AYA cache. Returns `{ basePath, splitPaths }` — those paths are the `apkPath` argument every other aya_apk_* tool expects.',
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/apk/pull', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_apk_info',
    description:
      'High-level info for a pulled APK: package id, versionCode/versionName, minSdk/targetSdk/compileSdk, installLocation, total size, every split (with on-disk paths), and per-scheme signing fingerprints (sha1+sha256). The signing array is empty when apksigner is missing — treat absence as "unknown", not "unsigned".',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/info?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_manifest',
    description:
      'Decoded AndroidManifest.xml as both re-serialised plain XML (`raw`) and structured fields: application flags (debuggable, allowBackup, networkSecurityConfig, backupRules, theme), every declared component with exported/enabled/launchMode/permission/intent-filter actions, declared `<uses-feature>` / `<uses-library>` / `<queries>` blocks, and the requested permissions list.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/manifest?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_classes',
    description:
      'List classes from an APK\'s DEX files. Each entry has `fqn` (e.g. com.foo.Bar$Inner), the originating `dex`, and `methodCount` when reported. Use the optional `pattern` (regex, case-insensitive) to filter server-side — e.g. "LicenseActivity$" — so the response stays small. `limit` defaults to 50000 entries.',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        pattern: {
          type: 'string',
          description:
            'Optional regex (case-insensitive) applied to each FQN. Omit to return all classes (subject to `limit`).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          description: 'Max entries to return. Default 50000.',
        },
      },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath, pattern, limit }) => {
      const q = new URLSearchParams({ apkPath })
      if (pattern) q.set('pattern', pattern)
      if (typeof limit === 'number') q.set('limit', String(limit))
      return bridge('GET', `/v1/apk/classes?${q}`)
    },
  },
  {
    name: 'aya_apk_decompile',
    description:
      'Decompile a single class to Java source via jadx --single-class. Inner classes are folded into their enclosing source (you get the outer class\'s file). Returns `{ java: <source> }`.',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        fqn: {
          type: 'string',
          description:
            'Fully-qualified class name in dotted form, e.g. "com.foo.Bar" or "com.foo.Bar$Inner".',
        },
      },
      required: ['apkPath', 'fqn'],
      additionalProperties: false,
    },
    call: ({ apkPath, fqn }) =>
      bridge(
        'GET',
        `/v1/apk/decompile?${new URLSearchParams({ apkPath, fqn })}`
      ),
  },
  {
    name: 'aya_apk_deobfuscate',
    description:
      'Run jadx with `--deobf` against the APK. Renames `a.a` / `b.c.d`-style obfuscated classes to readable form and writes the full decompiled source tree to a stable host directory under the APK\'s cache. SLOW — minutes on a real APK. Returns `{outDir, classCount}`. Cached per `(apkPath, mtime)` so a re-pull retires the prior output.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('POST', '/v1/apk/deobfuscate', { apkPath }),
  },
  {
    name: 'aya_apk_decompile_batch',
    description:
      'Decompile a batch of classes from one APK in a single bounded-concurrency sweep. Hits a disk-backed per-class cache first; only the cache misses spawn jadx (with internal concurrency 3). Returns an array of `{fqn, java?, error?, cached}` in caller order. Use this to prefetch the next N classes the user is likely to inspect — pays jadx\'s JVM startup once for the batch instead of once per click. Batch size capped at 100 FQNs.',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        fqns: {
          type: 'array',
          items: { type: 'string' },
          description: 'Class FQNs in dotted form. Max 100.',
        },
      },
      required: ['apkPath', 'fqns'],
      additionalProperties: false,
    },
    call: ({ apkPath, fqns }) =>
      bridge('POST', '/v1/apk/decompile-batch', { apkPath, fqns }),
  },
  {
    name: 'aya_apk_smali',
    description:
      'Return the smali source for a single class via apktool. Useful when a class fails to decompile to clean Java (heavy obfuscation, kotlin metadata, etc.). Returns `{ smali: <source> }`.',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        fqn: { type: 'string' },
      },
      required: ['apkPath', 'fqn'],
      additionalProperties: false,
    },
    call: ({ apkPath, fqn }) =>
      bridge(
        'GET',
        `/v1/apk/smali?${new URLSearchParams({ apkPath, fqn })}`
      ),
  },
  {
    name: 'aya_apk_native_libs',
    description:
      'Enumerate native libraries packed under `lib/<abi>/*.so` inside the APK. Each entry has the ABI, inner zip path, size in bytes, and SHA-256 of the library contents.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/native-libs?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_native_symbols',
    description:
      'Dump dynamic symbols from a single .so via `nm -D`. Returns `{ exported, imported }` arrays — `imported` is the set of unresolved (`U`) symbols (typically libc/libstdc++ functions the lib calls into).',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        libPath: {
          type: 'string',
          description:
            'Inner zip path of the library, e.g. "lib/arm64-v8a/libfoo.so". Get the value from aya_apk_native_libs.',
        },
      },
      required: ['apkPath', 'libPath'],
      additionalProperties: false,
    },
    call: ({ apkPath, libPath }) =>
      bridge(
        'GET',
        `/v1/apk/native-symbols?${new URLSearchParams({ apkPath, libPath })}`
      ),
  },
  {
    name: 'aya_apk_signing',
    description:
      'Full per-scheme signing chain via `apksigner verify --print-certs --verbose`. Returns an array with one row per (scheme, signer) pair: scheme (v1..v4), subject DN, issuer DN, validity window, sha1/sha256 fingerprints, key algorithm and key size.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/signing?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_file_tree',
    description:
      'Full file listing inside an APK with size, SHA-256 and a best-effort MIME type for every entry. Directory entries are omitted. Hashing every file is expensive on multi-hundred-MB APKs but the call streams entries and caps concurrency internally.',
    inputSchema: {
      type: 'object',
      properties: { apkPath: { type: 'string' } },
      required: ['apkPath'],
      additionalProperties: false,
    },
    call: ({ apkPath }) =>
      bridge('GET', `/v1/apk/file-tree?${new URLSearchParams({ apkPath })}`),
  },
  {
    name: 'aya_apk_asset_read',
    description:
      'Read an arbitrary zip entry out of an APK as base64. Useful for pulling embedded JSON, JS bundles, certificate bundles, or any other resource without decompiling the whole app. Caps responses at 32 MiB.',
    inputSchema: {
      type: 'object',
      properties: {
        apkPath: { type: 'string' },
        innerPath: {
          type: 'string',
          description:
            'Path inside the APK, e.g. "assets/index.android.bundle" or "res/raw/cert.pem".',
        },
      },
      required: ['apkPath', 'innerPath'],
      additionalProperties: false,
    },
    call: ({ apkPath, innerPath }) =>
      bridge('POST', '/v1/apk/asset-read', { apkPath, innerPath }),
  },

  // --------------------------------------------------------------------
  // HTTP proxy (Phase 4) — mitmproxy sidecar driven by AYA. Captures
  // every TCP/IP HTTP(S) flow leaving the device, including TLS pinning
  // failures, and fans them into all active inspector sessions on that
  // device as `http_flow` events. Bodies are NOT in events (they can be
  // large); fetch them with `aya_proxy_flow`.
  //
  // First-time setup needs `aya_proxy_install_ca` so the device trusts
  // mitmproxy's CA. Apps targeting recent Android versions that opt out
  // of the user store will still surface as `tlsPinningSuspected: true`
  // in the flow record (with no plaintext body) — useful signal even
  // when interception fails.
  // --------------------------------------------------------------------
  {
    name: 'aya_proxy_start',
    description:
      "Start the mitmproxy sidecar for a device and route the device's HTTP(S) traffic through it via `adb reverse` + `settings put global http_proxy`. Idempotent — calling twice returns the same port. The proxy emits one `http_flow` event per request/response pair into every active inspector session on the device.",
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/proxy/start', { deviceId })
    },
  },
  {
    name: 'aya_proxy_stop',
    description:
      'Stop the mitmproxy sidecar for a device, clear the device-side http_proxy setting and remove the `adb reverse` mapping. Safe to call when no proxy is running.',
    inputSchema: deviceSchema(),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/proxy/stop', { deviceId })
    },
  },
  {
    name: 'aya_proxy_install_ca',
    description:
      "Push mitmproxy's CA certificate to the device so HTTPS traffic can be intercepted. `user` installs into the user CA store (no root; trusted only by apps that opt-in via networkSecurityConfig). `system` installs into /system/etc/security/cacerts and requires a rooted device or rooted emulator — trusted by every app. Returns `{ ok: false, reason }` instead of throwing when the requested mode is not possible.",
    inputSchema: deviceSchema({
      mode: {
        type: 'string',
        enum: ['user', 'system'],
        description: 'CA install target. Defaults to "user".',
      },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const mode = args.mode === 'system' ? 'system' : 'user'
      return bridge('POST', '/v1/proxy/install-ca', { deviceId, mode })
    },
  },
  {
    name: 'aya_proxy_flows',
    description:
      'List captured HTTP flow summaries for an inspector session. Returns an array of IHttpFlow objects WITHOUT bodies — bodies are file-backed on disk and must be fetched per-flow via `aya_proxy_flow`. Pagination cursor is `sinceId` (the `id` of the last seen flow); pass 0 (or omit) to start from the beginning.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sinceId: {
          type: 'integer',
          minimum: 0,
          description: 'Only return flows whose monotonic id is greater than this.',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    call: ({ sessionId, sinceId }) => {
      const q = new URLSearchParams({ sessionId })
      if (sinceId) q.set('sinceId', String(sinceId))
      return bridge('GET', `/v1/proxy/flows?${q}`)
    },
  },
  {
    name: 'aya_proxy_flow',
    description:
      'Fetch a single HTTP flow by id, including base64-encoded request and response bodies read from disk. Bodies above the body cap are truncated; the byte counts in the response reflect the original (uncapped) length.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        id: { type: 'string', description: 'Flow id from aya_proxy_flows.' },
      },
      required: ['sessionId', 'id'],
      additionalProperties: false,
    },
    call: ({ sessionId, id }) => {
      const q = new URLSearchParams({ sessionId, id })
      return bridge('GET', `/v1/proxy/flow?${q}`)
    },
  },

  // --------------------------------------------------------------------
  // Diagnostics (Phase 5) — operator-triggered deep probes.
  //
  // `aya_heap_dump` captures a full ART heap snapshot (.hprof) and
  // returns a class histogram. Use it to find leaks / outsized retainers
  // — point the agent at suspect classes (top of `histogram` by `bytes`)
  // and have it grep the codebase for refs. The raw .hprof remains on
  // disk under <userData>/heap-dumps/ for offline analysis in MAT.
  //
  // `aya_method_profile` runs the platform's sampling profiler for
  // `durationMs` and returns the top methods by self-time. Cheap and
  // safe to call on any debuggable build. Non-debuggable builds may
  // refuse — that surfaces as a `tool_missing:am_profile_unsupported`
  // error.
  //
  // `aya_webview_inspect` opens a CDP devtools endpoint for a specific
  // WebView host PID and returns the inspectable pages. Pair with
  // `aya_webviews` (PID discovery) to drive deeper inspection from an
  // agent that wants to inspect web content.
  // --------------------------------------------------------------------
  {
    name: 'aya_heap_dump',
    description:
      "Capture a heap snapshot (.hprof) of the target process via `am dumpheap`, pull it to the host, and return a class histogram (top retainers by total bytes) plus the host path for re-export to MAT / hprof-viewer. Requires the app to be running and either debuggable or running on a `userdebug` build. Returns `tool_missing:am_dumpheap_failed` when the device refuses.",
    inputSchema: deviceSchema({ pkg: { type: 'string' } }, ['pkg']),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/diag/heap-dump', { deviceId, pkg: args.pkg })
    },
  },
  {
    name: 'aya_method_profile',
    description:
      'Run the ART sampling profiler against the target process for `durationMs` milliseconds (clamped to 250..60000) via `am profile start/stop`, pull the resulting .trace, and return the top methods by self-time. Useful for "why is this app slow right now" investigations.',
    inputSchema: deviceSchema(
      {
        pkg: { type: 'string' },
        durationMs: {
          type: 'integer',
          minimum: 250,
          maximum: 60000,
          description:
            'How long to sample, in ms. Lower values reduce overhead; higher values give cleaner top-N.',
        },
      },
      ['pkg', 'durationMs']
    ),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      return bridge('POST', '/v1/diag/method-profile', {
        deviceId,
        pkg: args.pkg,
        durationMs: args.durationMs,
      })
    },
  },
  {
    name: 'aya_tombstones',
    description:
      'List recent native tombstones (/data/tombstones/tombstone_NN). Returns parsed `{file, timestamp, signal, signalName, signalCode, cmdline, abortMessage, faultAddress, crashedThread, otherThreads, memoryMaps, raw}`. The text-form tombstones are parsed; .pb (protobuf) variants are ignored. Requires either root or a userdebug build to read `/data/tombstones`; on user builds the directory is unreadable and the call returns an empty array.',
    inputSchema: deviceSchema({
      pkg: { type: 'string', description: 'Optional package filter (matches against the crashed process cmdline).' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max tombstones to return. Default 5.' },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.pkg) q.set('pkg', args.pkg)
      if (typeof args.limit === 'number') q.set('limit', String(args.limit))
      return bridge('GET', `/v1/diag/tombstones?${q}`)
    },
  },
  {
    name: 'aya_anrs',
    description:
      'List recent ANR reports (/data/anr/anr_* and traces.txt). Returns parsed `{file, timestamp, pkg, reason, threads, raw}`. Requires root or userdebug to read /data/anr; on user builds returns an empty array.',
    inputSchema: deviceSchema({
      pkg: { type: 'string', description: 'Optional package filter (exact match against the ANR report\'s Cmd line).' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max ANRs to return. Default 5.' },
    }),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId })
      if (args.pkg) q.set('pkg', args.pkg)
      if (typeof args.limit === 'number') q.set('limit', String(args.limit))
      return bridge('GET', `/v1/diag/anrs?${q}`)
    },
  },
  {
    name: 'aya_webview_inspect',
    description:
      "Inspect a specific WebView host process by PID. Forwards the device's `webview_devtools_remote_<pid>` UNIX socket to a host TCP port, fetches the CDP /json index, and returns the list of inspectable pages (url, title, devtoolsFrontendUrl). Use `aya_webviews` first to discover PIDs.",
    inputSchema: deviceSchema(
      {
        pid: {
          type: 'integer',
          minimum: 1,
          description: 'WebView host PID (from aya_webviews discovery mode).',
        },
      },
      ['pid']
    ),
    call: async (args) => {
      const deviceId = await resolveDeviceId(args)
      const q = new URLSearchParams({ deviceId, pid: String(args.pid) })
      return bridge('GET', `/v1/diag/webview?${q}`)
    },
  },
]

// ---------------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } })
}

async function dispatch(req) {
  const { id, method, params } = req
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'aya-inspector', version: '1.0.0' },
        capabilities: { tools: {} },
      })

    case 'notifications/initialized':
      return // no response for notifications

    case 'tools/list':
      return reply(id, {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      })

    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments || {}
      const tool = tools.find((t) => t.name === name)
      if (!tool) return replyError(id, -32601, `Unknown tool: ${name}`)
      try {
        let result
        try {
          result = await tool.call(args)
        } catch (e) {
          // §4.5: if the bridge reports `device_not_found` and we resolved
          // the device id from a cached default, invalidate the cache and
          // retry once. Explicit deviceId args are NOT retried — the caller
          // asked for a specific device.
          const explicit = !!(args && typeof args.deviceId === 'string' && args.deviceId.trim())
          if (e && e.kind === 'device_not_found' && !explicit) {
            invalidateRuntimeDefault()
            result = await tool.call(args)
          } else {
            throw e
          }
        }
        return reply(id, {
          content: [
            { type: 'text', text: JSON.stringify(result, null, 2) },
          ],
        })
      } catch (e) {
        // Surface structured fields when present so the model can branch.
        const text = e && (e.detail || e.message)
          ? JSON.stringify({
              error: e.detail || e.message,
              ...(e.kind ? { kind: e.kind } : {}),
              ...(e.tool ? { tool: e.tool } : {}),
              ...(Array.isArray(e.remediation) ? { remediation: e.remediation } : {}),
              ...(Array.isArray(e.candidates) ? { candidates: e.candidates } : {}),
            }, null, 2)
          : String(e)
        return reply(id, {
          isError: true,
          content: [{ type: 'text', text }],
        })
      }
    }

    case 'ping':
      return reply(id, {})

    default:
      if (id !== undefined) {
        return replyError(id, -32601, `Method not found: ${method}`)
      }
  }
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch {
    return
  }
  // Errors are reported via the protocol; we never throw out of this loop.
  Promise.resolve(dispatch(req)).catch((e) => {
    if (req?.id !== undefined) {
      replyError(req.id, -32603, String(e?.message || e))
    }
  })
})
