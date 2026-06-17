# AYA Inspector — MCP Bridge

This folder contains a Model Context Protocol (MCP) server that exposes
AYA's Android Inspector to AI tools — Cursor, Claude Desktop, and
anything else that speaks MCP. With this set up, you can ask the AI
questions like:

- "What components is `com.example.app` calling right now?"
- "Show me network connections this app has open."
- "Read the SharedPreferences for `com.example.app` and summarize them."
- "Did this app start any background services in the last minute?"

Everything runs locally on your machine. No data leaves your device.

## How it works

```
┌────────────┐  stdin/stdout (MCP)  ┌────────────────────┐  HTTP+JSON  ┌─────────┐  ADB  ┌────────┐
│  Cursor /  │◀────────────────────▶│ aya-inspector.mjs  │◀───────────▶│  AYA    │◀─────▶│ Android│
│  Claude D. │                      │ (this folder)      │ 127.0.0.1   │ (main)  │       │ device │
└────────────┘                      └────────────────────┘             └─────────┘       └────────┘
```

- AYA exposes a local HTTP API on `127.0.0.1:17319`, protected by a
  per-install bearer token.
- `aya-inspector.mjs` is a tiny stdio server that translates MCP tool
  calls into HTTP requests against AYA's bridge.
- Cursor / Claude Desktop spawn the stdio server when needed.

### Tool parity across MCP clients

The server keeps a single in-memory **`tools`** array inside
`aya-inspector.mjs`. The MCP method **`tools/list`** maps **every**
entry into `{ name, description, inputSchema }` — there is **no**
per-client whitelist. **`tools/call`** looks up by `name`, runs `bridge()`
to the HTTP bridge, and wraps the parsed JSON response as MCP `content`
(one `text` part: `JSON.stringify(result, …)`). **Cursor and Claude Desktop
receive the identical catalog and the same wire format.** Any third-party
host that implements MCP (`tools/list` + `tools/call`) behaves the same.

Older capabilities (Inspector, device/package/file/shell APIs) and newer
ones (phase-3 side-stream config, static APK, HTTP proxy, diagnostics) all
sit in that same array, so Claude Desktop receives the **same tool
catalog** as Cursor; there is no separate “Claude‑only” or “Cursor‑only”
subset wired in code.

## One-time setup

### 1. Enable the bridge in AYA

1. Open AYA → **Settings** → **MCP Bridge**.
2. Toggle **"Expose Inspector to AI tools (Cursor / Claude Desktop) via MCP"** on.
3. Click **"Copy MCP config"**, or copy the **token** displayed below the toggle.

The bridge listens only on `127.0.0.1` — it is **never** reachable from
your LAN.

### 2. Configure your AI tool

Replace `<TOKEN>` with the value you copied from AYA, and `<ABS_PATH>`
with the absolute path to `aya-inspector.mjs` (e.g.
`/Users/you/Downloads/aya-master/mcp/aya-inspector.mjs`).

#### Cursor

Add to `~/.cursor/mcp.json` (create the file if it does not exist):

```json
{
  "mcpServers": {
    "aya-inspector": {
      "command": "node",
      "args": ["<ABS_PATH>/mcp/aya-inspector.mjs"],
      "env": {
        "AYA_BRIDGE_URL": "http://127.0.0.1:17319",
        "AYA_BRIDGE_TOKEN": "<TOKEN>",
        "AYA_DEVICE_ID": "emulator-5556"
      }
    }
  }
}
```

`AYA_DEVICE_ID` is **optional but strongly recommended** when you usually
work against a single device. When set, every tool that takes a
`deviceId` treats it as optional and falls back to this value. The agent
can still pass an explicit `deviceId` to override on individual calls.
Without it, the agent must call `aya_list_devices` first and pass
`deviceId` to every other call.

Restart Cursor. The MCP panel lists **all** Inspector / device /
diagnostic tools (same set as Claude Desktop).

#### Claude Desktop

Use the **same** `mcpServers` JSON as Cursor — only the **config file path**
changes.

| OS | Config file |
|----|--------------|
| **macOS** | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Windows** | `%APPDATA%\Claude\claude_desktop_config.json` |

Merge the `aya-inspector` server object into existing `mcpServers` rather
than replacing the whole file if you already run other MCP servers.

```json
{
  "mcpServers": {
    "aya-inspector": {
      "command": "node",
      "args": ["<ABS_PATH>/mcp/aya-inspector.mjs"],
      "env": {
        "AYA_BRIDGE_URL": "http://127.0.0.1:17319",
        "AYA_BRIDGE_TOKEN": "<TOKEN>",
        "AYA_DEVICE_ID": "emulator-5556"
      }
    }
  }
}
```

**Fully quit and reopen Claude Desktop** (Cmd+Q / Exit, not closing the window)
so it reloads the config. Tools appear under the **hammer / plug-in tools** UI in new conversations.

## Available tools

The MCP server exposes the same surface AYA's own UI uses. Tools are
grouped by AYA tab below. Tools tagged **MODIFY** change device state;
tools tagged **DESTRUCTIVE** are irreversible (data loss, uninstall,
file removal) — use with care. Everything else is read-only.

### Discovery / sessions (Inspector)

| Tool | What it does |
|---|---|
| `aya_list_devices` | List ADB-connected devices/emulators. Use this first to discover the `id` to pass as `deviceId` (or to set in `AYA_DEVICE_ID`). |
| `aya_list_sessions` | List active inspector streaming sessions. |
| `aya_start_session` | Start streaming runtime events for a device + optional package. |
| `aya_stop_session` | Stop a session. |
| `aya_session_streams` | **MODIFY.** Enable/disable Phase-3 side streams on a session (`fs`, `prefs`, `sqlite`, `dns`, `clipboard`, `permUsage`, `notif`) → events flow through `aya_events`. |
| `aya_events` | Pull events incrementally (`sinceId`) and optionally filter by `types`. |
| `aya_components` | All declared Activities / Services / Receivers / Providers + permissions for an app. |
| `aya_dynamic_receivers` | Receivers registered at runtime (`Context.registerReceiver`), not manifest. |
| `aya_activity_stack` | Current Activity stack across the device. |
| `aya_network` | Active sockets attributed to apps by UID. |
| `aya_shared_prefs` | Read SharedPreferences for an app (debuggable / rooted). |
| `aya_snapshot` | One-shot bundle: components + stack + network + services + recent broadcasts. |

### Overview / Performance tabs

| Tool | What it does |
|---|---|
| `aya_overview` | Device-level metadata: model, ABI, CPU, RAM/storage totals, kernel, IP, MAC, screen. |
| `aya_performance` | Per-CPU timing snapshot (used to compute load). |
| `aya_uptime` | Device uptime in milliseconds. |
| `aya_debuggable` | Reads `ro.debuggable`. On userdebug/eng images (most emulator AVDs) it's true and Chromium WebView exposes a devtools socket for every app regardless of manifest; on user builds it's false. Use to disambiguate "build is permissive" from "this app opted in". |
| `aya_memory` | Total + used memory snapshot. |
| `aya_processes` | Full process table (`top -bn1` style). |
| `aya_screencap` | One-shot PNG of the current screen, returned as base64. |
| `aya_window_hierarchy` | UIAutomator-style XML dump of the foreground UI tree. |
| `aya_fps` | Surface FPS for a package. |
| `aya_set_font_scale` | **MODIFY.** Adjust system font scale (`settings put system font_scale …`). |
| `aya_input_key` | **MODIFY.** Inject an `input keyevent <code>` (HOME / BACK / volume / etc.). |
| `aya_root` | **MODIFY.** Restart adbd as root (no-op on production builds). |
| `aya_connect_device` / `aya_disconnect_device` | **MODIFY.** Manage TCP/IP ADB endpoints. |

### Application / Package tab

| Tool | What it does |
|---|---|
| `aya_packages` | List installed packages (`system=0` for user-installed only). |
| `aya_top_package` | Foreground package + pid. |
| `aya_package_infos` | Bulk lookup: name, label, version, icon. |
| `aya_start_package` | **MODIFY.** Launch the main Activity. |
| `aya_stop_package` | **MODIFY.** Force-stop the package. |
| `aya_clear_package` | **DESTRUCTIVE.** Equivalent to "Clear data" in Settings. |
| `aya_install_package` | **MODIFY.** Push + install an APK from a host path. |
| `aya_uninstall_package` | **DESTRUCTIVE.** Uninstall a package. |
| `aya_enable_package` / `aya_disable_package` | **MODIFY.** Enable/disable a component or whole package. |

### File browser tab

| Tool | What it does |
|---|---|
| `aya_file_list` | `ls -la` for a directory on the device. |
| `aya_file_stat` | Stat a single path. |
| `aya_pull_file` | **MODIFY (host).** Pull a file from device to a host path. |
| `aya_push_file` | **MODIFY.** Push a host file to a device path. |
| `aya_create_dir` | **MODIFY.** `mkdir -p` on the device. |
| `aya_delete_file` | **DESTRUCTIVE.** `rm` on the device. |
| `aya_delete_dir` | **DESTRUCTIVE.** `rm -rf` on the device. |
| `aya_move_file` | **MODIFY.** Move/rename on the device. |

### Ports tab

| Tool | What it does |
|---|---|
| `aya_forwards` / `aya_reverses` | List active host↔device forwards/reverses. |
| `aya_forward` | **MODIFY.** Add `adb forward <local> <remote>`. |
| `aya_reverse` | **MODIFY.** Add `adb reverse <remote> <local>`. |
| `aya_reverse_tcp` | **MODIFY.** Pick a free local port and reverse it to a device endpoint. Returns the chosen port. |
| `aya_forward_remove` | **MODIFY.** `adb forward --remove <local>`. |
| `aya_reverse_remove` | **MODIFY.** `adb reverse --remove <remote>`. |

### WebView tab

| Tool | What it does |
|---|---|
| `aya_webviews` | Two modes. Without `pid` (or `pid=0`) it returns `{ pids: [...] }` — every process currently exposing `webview_devtools_remote_<pid>`. With a specific `pid` it returns `{ pid, pages: [...] }` — the Chrome DevTools page list for that process (titles, URLs, `devtoolsFrontendUrl`). Call mode 1 first, then drill in. |
| `aya_webview_inspect` | CDP-backed detail for one WebView PID: forwards the devtools socket and returns `/json` page list (`aya_webviews` discovers PIDs; this probes one process). Requires `debugWebContents` devtools semantics on the device. |

### Static APK analysis (cached APK on host)

Requires `aya_apk_pull` first so the toolchain can read `<userData>/apk-cache/` paths.

| Tool | What it does |
|---|---|
| `aya_apk_pull` | **MODIFY (device→host).** Pull base + splits to cache; returns resolved `apkPath`. |
| `aya_apk_info` | Package metadata summary. |
| `aya_apk_manifest` | Parsed manifest / manifest XML. |
| `aya_apk_classes` | DEX class listing. |
| `aya_apk_decompile` | JADX-ish decompilation for one FQN. |
| `aya_apk_smali` | Baksmali for one FQN. |
| `aya_apk_native_libs` | JNI `.so` inventory. |
| `aya_apk_native_symbols` | `readelf`/NDK-style symbol skim for one lib. |
| `aya_apk_signing` | Signing / certs. |
| `aya_apk_file_tree` | APK zip manifest. |
| `aya_apk_asset_read` | Read one asset by inner zip path from host cache. |

### HTTP proxy (`mitmdump`; TLS visibility)

Needs `mitmdump` on `PATH`; flows also surface as **`http_flow` events** inside active inspector sessions on that device once the proxy runs.

| Tool | What it does |
|---|---|
| `aya_proxy_start` | **MODIFY.** Start sidecar + `adb reverse` + `http_proxy` global. |
| `aya_proxy_stop` | **MODIFY.** Tear down proxy + clear settings. |
| `aya_proxy_install_ca` | **MODIFY.** Push CA for user/system trust profiles. |
| `aya_proxy_flows` | List captured flow summaries (no bodies); cursor `sinceId`. |
| `aya_proxy_flow` | Full flow incl. base64 bodies from disk caps. |

### Diagnostics (runtime heap / method profile)

| Tool | What it does |
|---|---|
| `aya_heap_dump` | `am dumpheap` → `.hprof` on host + class histogram summary. Debuggable/userdebug nuances apply. |
| `aya_method_profile` | ART sampling profile for configurable `durationMs`; top methods by self-time. |

Crash / ANR follow-up artifacts emit **`crash_dump_saved`** events automatically when tombstones/traces pull succeeds (inspector listener); there is **no dedicated MCP tombstone-fetch tool** besides events + file pull.

### Logcat tab

| Tool | What it does |
|---|---|
| `aya_logcat_dump` | One-shot `logcat -d` with optional `lines` / `priority` / `tag` / `pid` filters. |
| `aya_logcat_open` | **MODIFY.** Open a buffered streaming session. Returns `sessionId`. |
| `aya_logcat_sessions` | List open buffered sessions. |
| `aya_logcat_entries` | Read parsed entries (`{ id, ts, pid, tid, priority, tag, message, pkg }`) from a session. Supports `sinceId` for incremental polling. |
| `aya_logcat_pause` / `aya_logcat_resume` / `aya_logcat_close` | **MODIFY.** Lifecycle for a buffered session. |

### Shell

| Tool | What it does |
|---|---|
| `aya_shell_exec` | **RUN.** Execute an arbitrary shell command on the device (`adb shell <command>`). Subject to a hard length cap; output is streamed back as `{ command, stdout }`. Treat this as full-trust — anything the AI sends here will run on the device with `shell` (or `root`, on a rooted/eng build) privileges. |

### Device targeting

Every tool that talks to a device takes a `deviceId` argument. There are
three ways to provide it, in order of precedence:

1. **Explicit argument** — pass `deviceId` in the tool call. Always wins.
2. **`AYA_DEVICE_ID` env var** — set in the MCP server config. Used when
   the call omits `deviceId`. The schema description for `deviceId`
   automatically reflects the configured default so the agent knows the
   parameter is optional.
3. **Required argument** — when neither of the above is present, tools
   list `deviceId` in `required` and a missing value produces an error
   that points the agent at `aya_list_devices`.

This means a typical session has the agent calling `aya_list_devices`
once, then calling everything else with just `pkg`.

## Quick sanity check

With the bridge enabled and AYA running, you can hit it directly with
`curl` to verify the token works before configuring the AI tool:

```sh
curl -H "Authorization: Bearer $AYA_BRIDGE_TOKEN" \
     http://127.0.0.1:17319/v1/health
```

You should see `{"ok":true,"version":1}`.

## Security model

- Token is generated by `crypto.randomBytes(24)` and persisted in AYA's
  settings store. Toggling the bridge off and back on **rotates** the
  token — invalidating any previously distributed config.
- The HTTP server binds to `127.0.0.1` only, so even if your firewall
  is permissive it is unreachable off-host. Every request is also
  validated against a strict `Host:` header allow-list, defeating
  DNS-rebinding from a browser.
- The MCP surface includes **MODIFY** and **RUN** tools (see the table
  above). They are the same operations AYA itself performs through its
  UI; nothing here gives the AI more access than a developer with the
  AYA window open. Specifically:
  - `aya_shell_exec` runs arbitrary `adb shell` commands. Treat any AI
    with this tool as having full developer access to the device.
  - `aya_install_package` / `aya_uninstall_package` / `aya_clear_package`
    / `aya_delete_file` / `aya_delete_dir` are irreversible.
  - `aya_input_key`, `aya_set_font_scale`, `aya_root`,
    `aya_connect_device` / `aya_disconnect_device` change device state.
  - Port endpoints (`aya_forward`, `aya_reverse`, `aya_reverse_tcp`,
    `aya_forward_remove`, `aya_reverse_remove`) are validated against a
    strict `tcp:|localabstract:|...` regex before being passed to ADB,
    so they can't be smuggled into a shell command.
- All inputs are length-capped (paths, shell commands, log filters) to
  prevent unbounded resource use from a buggy or hostile client.
- The bridge is **off by default**. Disabling it stops the HTTP server
  and removes the token from environment-variable lookups; existing AI
  tool sessions will see auth failures on next call.

If you want a strictly read-only experience, do not approve the
MODIFY/RUN tools when your AI client offers per-tool consent.

## Troubleshooting

**`AYA_BRIDGE_TOKEN env var is required`**
You forgot to set the env var in your MCP config. Copy it from AYA →
Settings → MCP Bridge.

**`HTTP 401 unauthorized`**
The token in your config no longer matches what AYA has. Toggle the
bridge off and on in AYA, copy the new token, restart Cursor / Claude.

**`HTTP 500` with text mentioning ADB**
The device disconnected, or the package you asked about isn't
installed. Re-check `aya_list_sessions` / device list in AYA.

**`No deviceId provided and AYA_DEVICE_ID is not set.`**
You omitted `deviceId` in a tool call and didn't set the env default.
Either add `AYA_DEVICE_ID` to the MCP server config, or call
`aya_list_devices` first and pass `deviceId` explicitly.

**`AYA bridge error: Failure: 'device 'X' not found'`**
The configured `AYA_DEVICE_ID` doesn't match any currently connected
device. Run `adb devices` (or call `aya_list_devices`), update the env
var, and restart your MCP client.
