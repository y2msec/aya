# Changes in this fork

This document lists everything that was **added**, **modified**, or **fixed**
in this fork of [AYA](https://github.com/liriliri/aya) relative to the upstream
release it was based on (v1.14.2).

The headline additions are:

1. An **MCP bridge** that exposes AYA's device/inspection capabilities to AI
   tools (Cursor, Claude Desktop) over a local, token-authenticated HTTP API.
2. A **Runtime Inspector** tab — live components, events, activity stack,
   network sockets and SharedPreferences for any running app.
3. A **Static APK Analysis** tab — a jadx-gui-style explorer for installed
   APKs (manifest, classes, resources, native libs, signing, composition).
4. A set of **new live-device developer tools** (memory profile, scheduled
   work, database inspector, view hierarchy, network bytes, intent dispatcher,
   component invocation tracing).
5. **Diagnostics & HTTP proxy** support (heap dumps, method profiling, WebView
   CDP inspection, crash/ANR parsing, mitmproxy capture).
6. **Bug fixes and security hardening** in the existing ADB layer.

Everything is surfaced through **both** the desktop UI and the MCP tool
catalog so the two stay in sync.

---

## 1. Added — MCP bridge & server

- **`src/main/lib/mcpBridge.ts`** — a local HTTP bridge running inside the
  Electron main process.
  - Binds to `127.0.0.1:17319` only (never the LAN).
  - **Off by default**; enabled from *Settings → MCP Bridge*.
  - Bearer-token auth (`crypto.randomBytes`), fresh token on each enable.
  - Loopback-only `Host` header check (DNS-rebinding defense), 1 MiB body cap,
    input-size caps on shell commands and paths.
  - `GET /v1/health` → `{"ok":true,"version":1}`; ~100 REST routes covering
    devices, inspector sessions, packages, files, ports, logcat, static APK
    analysis, proxy, diagnostics, and device control.
- **`mcp/aya-inspector.mjs`** — a stdio MCP server (zero npm dependencies)
  that forwards `tools/call` to the bridge. Registers ~98 `aya_*` tools.
- **`mcp/README.md`** — setup instructions for Cursor & Claude Desktop plus a
  categorized tool reference.
- **`src/main/lib/errors.ts`** — structured error model (`AyaError` with
  `kind`, `tool`, `detail`, `remediation`) so failures return actionable JSON
  instead of opaque strings. Error kinds map to HTTP status codes.
- UI: new **MCP Bridge** section in Settings with an enable toggle, token
  display, **Copy token**, and **Copy MCP config** buttons.

## 2. Added — Runtime Inspector

- **`src/main/lib/adb/inspector.ts` + `src/main/lib/adb/inspector/`** —
  session lifecycle with a 5000-event ring buffer fed by `logcat -b events`
  (ActivityManager `am_*` / `wm_*` tags), plus on-demand collectors built on
  `dumpsys` and `/proc/net`.
  - Parsers for package/activities/services/broadcasts dumps, `/proc/net/*`
    (with `ss` fallback), and SharedPreferences.
  - **Side streams**: filesystem changes (`inotifywait`), SharedPreferences
    diffs, SQLite changes, DNS resolutions, clipboard, permission usage
    (Android 12+), and notifications.
  - Input validation guards against shell injection in package / device IDs.
- UI: new **Inspector** tab (`src/renderer/main/components/inspector/`) with
  six sub-views — Live Events, Intents, Components (manifest + invocation
  graph), Activity Stack, Shared Prefs (with an access matrix), and Network —
  backed by `src/renderer/main/store/inspector.ts`.

## 3. Added — Static APK Analysis

- **`src/main/lib/static/`** (~21 modules) — host-side static analysis:
  - Pull base + split APKs to a per-package cache
    (`<userData>/apk-cache/<pkg>/`).
  - Manifest & badging via **aapt2**; APK signing info via **apksigner**.
  - Class list via an in-process **DEX parser** (with optional name `pattern`
    + `limit`); per-class decompilation via **jadx** (single-class, cached on
    disk, with batch prefetch); smali & resource decoding via **apktool**.
  - Native libs + exported symbols via **unzip**/**nm**.
  - File tree + asset read, composition report (size-by-category, per-ABI,
    library fingerprinting), resource/translation/unused-resource reports,
    and a string search across DEX/native/resources.
  - **Toolchain resolution**: bundled binaries → Android SDK `build-tools` →
    `PATH`, with `tool_missing` errors that list every path searched. jadx
    silencing-flag selection adapts to the installed jadx version.
- **`src/renderer/main/lib/axml.ts`** — in-process Android Binary XML decoder
  used as a manifest fallback when aapt2 is unavailable.
- UI: new **Static** tab (`src/renderer/main/components/static/`), a
  jadx-gui-style left-tree + multi-tab viewer, backed by
  `src/renderer/main/store/staticTab.ts`.
- **`script/static-tools.mjs`** + **`script/static-tools.lock.json`** —
  `npm run static-tools` bootstrap that downloads & verifies jadx and apktool
  into `resources/static/`.
- **`resources/static/library-fingerprints.json`** — library detection
  fingerprints for the composition report.

## 4. Added — New live-device developer tools

Each is a new module under `src/main/lib/adb/`, exposed via an MCP tool and
(mostly) a UI surface:

| Feature | Module(s) | Mechanism | Device requirement |
|---|---|---|---|
| App memory profile | `meminfo.ts`, `_meminfoParser.ts` | `dumpsys meminfo` | Works everywhere |
| Scheduled work view | `scheduledWork.ts` | `dumpsys jobscheduler` + `dumpsys alarm` | Works everywhere (WorkManager DB stubbed) |
| Database inspector | `db.ts`, `_sqlAllowlist.ts` | `run-as`/root + host `sqlite3`, read-only SQL | Debuggable app or root |
| View hierarchy inspector | `uiHierarchy.ts` | `uiautomator dump` + `screencap` | Works everywhere |
| Network bytes per UID | `netStats.ts` | `dumpsys netstats detail` | Works everywhere |
| Intent test dispatcher | `intent.ts`, `_intentBuilder.ts` | `am start`/`broadcast`/`startservice` | Works everywhere |
| Component invocation tracing | `invocationGraph.ts`, `_invocationGraphPure.ts` | inspector events → graph; `dumpsys activity intents` | Works everywhere |

## 5. Added — Diagnostics & HTTP proxy

- **`src/main/lib/diag/`** — heap dumps (`am dumpheap` → parsed histogram),
  method profiling (`am profile`), WebView CDP inspection, tombstone/ANR
  parsers, and automatic crash-dump capture on inspector `crash`/`anr` events.
- **`src/main/lib/proxy/`** — mitmproxy sidecar: start/stop a capture, install
  the CA, and stream HTTP flows into live inspector sessions.
  **`resources/proxy/addon.py`** is the bundled mitmdump addon.

## 6. Added — Shell environment bootstrap

- **`src/main/lib/shellEnv.ts` + `_shellEnvPure.ts`** — on macOS/Linux, when
  AYA is launched from Finder/Dock (no shell env), it loads the user's login
  shell environment (`PATH`, `ANDROID_HOME`, `JAVA_HOME`, etc.) so the static
  toolchain and `adb` are found. Fixes spurious "tool not found" errors.

## 7. Fixed / hardened — existing ADB layer

- **`adb/base.ts`**
  - New `shellExec()` with **offset/limit pagination**, a 16 MiB cap, a
    `truncated` flag, and UTF-8 boundary realignment — fixes shell stdout
    truncation on multi-line output.
  - Process list now uses a 5 s TTL cache instead of caching forever.
  - Removed `shell: true` from `spawnAdb` to prevent host shell-metacharacter
    injection.
- **`adb/file.ts`** — files ≥ 5 MiB are pulled via a real `adb pull`
  subprocess instead of an in-process stream, fixing large-file pull
  hangs/timeouts. Device-side paths are single-quoted and the package segment
  is validated before `run-as` (injection fix).
- **`adb/logcat.ts`** — added `messagePattern` (regex content filter), a
  one-shot `dumpLogcat()`, and ring-buffered streaming sessions with
  `sinceId` polling + pause/resume/close.
- **`adb/port.ts`** — `removeForward`/`removeReverse` with endpoint validation.
- **`adb/webview.ts` + `webview/`** — sibling/child renderer-process matching
  and an **"Exposed by"** attribution (manifest / system / runtime / unknown),
  surfaced as a new column in the WebView UI tab.
- **MCP device-ID auto-detection** (`mcp/aya-inspector.mjs`) — resolves the
  target device as: explicit arg → `AYA_DEVICE_ID` (if connected) → the sole
  connected device; returns a typed error listing candidates when ambiguous.
  Replaces the previous hard-coded `emulator-5556` default.
- **`src/preload/main.ts`** — wired ~40 previously missing IPC bindings (the
  Inspector tabs were silently empty without these).
- **`src/main/index.ts`** — async startup that loads the shell environment and
  initializes the static, proxy, diagnostics, and MCP-bridge subsystems.
- **`src/main/lib/adb.ts`** — exports a `deviceApi` surface for the MCP bridge
  and memoizes `ro.debuggable` per device.

## 8. Tests & tooling

- Added unit tests under `src/main/lib/__tests__/`,
  `src/main/lib/adb/__tests__/`, `src/main/lib/adb/inspector/__tests__/`,
  `src/main/lib/static/__tests__/`, and
  `src/renderer/main/lib/__tests__/` covering: meminfo parsing, intent
  building, the SQL allowlist, invocation-graph construction, WebView
  parsing/exposure/matching, device-path quoting, shell pagination, DEX class
  parsing, jadx version handling, AXML decoding, structured errors, and the
  shell-env helpers.
- **`script/test.mjs`** + `npm run test` — discovers and runs `*.test.ts`
  via `tsx`.
- `package.json`: added `test` and `static-tools` scripts; added
  `luna-drag-selector` and `tsx` dependencies.

## 9. Documentation

- **`README.md`** — expanded with a run-from-source guide and full MCP setup
  instructions for Cursor & Claude Desktop.
- **`mcp/README.md`** — MCP tool reference and security notes.

---

## Known limitations / not yet complete

- **Scheduled work**: JobScheduler + AlarmManager work everywhere; direct
  WorkManager DB access is stubbed (`sandbox_blocked`).
- **Static UI**: a few backend capabilities exposed over MCP are not yet wired
  into the desktop tree — native symbol listing, the smali toggle, and the
  raw resource table (the UI browses decoded resource files instead).
- **SharedPreferences `adb backup` fallback**: stubbed; only the root and
  `run-as` (debuggable) access tiers are implemented.
