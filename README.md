AYA is a desktop application for easily controlling android devices, which can be considered as a GUI wrapper for ADB.

## Installation (pre-built binaries)

Click [here](https://github.com/y2msec/aya) to download and install AYA. Windows x64, Mac arm64, Mac x64 and Linux x86_64 are supported.

## Features

* Screen mirror
* File explorer
* Application manager
* Process monitor
* Layout inspector
* CPU, memory and FPS monitor
* Logcat viewer
* Interactive shell
* **Runtime Inspector** — live components, activity stack, services, broadcasts, network sockets and SharedPreferences for any app
* **MCP bridge** — pipe live runtime data into Cursor / Claude Desktop

---

### Prerequisites (all platforms)

| Tool | Version | Notes |
|------|---------|-------|
| **Node.js** | 18 LTS or newer (20 LTS recommended) | Bundles the `fetch`/`URL` APIs the MCP server uses. |
| **npm** | Ships with Node | `pnpm` and `yarn` also work, but commands below assume `npm`. |
| **Git** | any recent | Required for the two git submodules. |
| **Android Platform-Tools (`adb`)** | latest | Either install separately *or* let AYA use the bundled binary in `resources/adb/` (only present in release tarballs, not in this source tree). For source builds, install platform-tools and ensure `adb` is on your `PATH`. |
| **Java 11+** *(optional)* | only needed if you intend to run the bundled scrcpy / companion server | Skip if you only need Inspector / MCP. |

> **Tip.** AYA's adb path is configurable from inside the app under *Settings → ADB → Path*. Set it to `adb` to use whatever is on your `PATH`, or to an absolute path to a specific binary.

### 1. Clone the repository (with submodules)

The renderer pulls in two submodules (`src/share` and `src/renderer/icon`). The build will fail with `ENOENT … src/share/main/window/terminal` if you forget this step.

```bash
git clone https://github.com/liriliri/aya.git
cd aya
git submodule update --init --recursive
```

If you already cloned without `--recurse-submodules`:

```bash
git submodule update --init --recursive
```

### 2. Install dependencies

A few transitive packages still declare React 18 as a peer dep, so use `--legacy-peer-deps`:

```bash
npm install --legacy-peer-deps
```

### 3. Run in development mode

`npm run dev` starts the Vite watchers for the main process, preload script and renderer concurrently. In a **second terminal**, launch Electron against the freshly built bundles:

```bash
# Terminal 1 — keep this running
npm run dev

# Terminal 2 — wait until you see "main built" + "renderer built", then:
npm start
```

Stop dev mode with `Ctrl+C` in the watcher terminal.

### 4. Build production bundles (no installer)

If you just want a runnable build without producing a platform installer:

```bash
npm run build:main
npm run build:preload
npm run build:renderer
npm start
```

`npm run build` (which calls `script/build.mjs`) additionally copies `resources/` and `build/` into `dist/` for packaging — those folders are not in this source tree, so prefer the three-step form above for plain "run-from-source" workflows.

### 5. Package an installer (optional)

```bash
npm run pack            # produces a platform-native installer in dist/
npm run pack:mas        # macOS App Store build (requires signing identity)
npm run pack:appx       # Windows Store build
```

### Platform notes

#### macOS (Apple Silicon & Intel)

```bash
brew install node git android-platform-tools
git clone https://github.com/liriliri/aya.git
cd aya
git submodule update --init --recursive
npm install --legacy-peer-deps
npm run dev          # Terminal 1
npm start            # Terminal 2
```

If you see a Gatekeeper warning when running an unsigned dev build, right-click the Electron app in `node_modules/electron/dist/` and choose *Open* once.

#### Linux (Debian / Ubuntu / Fedora / Arch)

```bash
# Debian / Ubuntu
sudo apt install -y nodejs npm git android-tools-adb

# Fedora
sudo dnf install -y nodejs npm git android-tools

# Arch
sudo pacman -S --needed nodejs npm git android-tools

git clone https://github.com/liriliri/aya.git
cd aya
git submodule update --init --recursive
npm install --legacy-peer-deps
npm run dev          # Terminal 1
npm start            # Terminal 2
```

USB devices need a udev rule. The simplest way is to install Google's recommended rules:

```bash
sudo bash -c 'curl -fsSL https://raw.githubusercontent.com/M0Rf30/android-udev-rules/master/51-android.rules \
  -o /etc/udev/rules.d/51-android.rules'
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Then unplug / replug your device and accept the RSA debugging prompt.

#### Windows 10 / 11 (PowerShell)

```powershell
# Install prerequisites with winget (or Chocolatey / Scoop)
winget install -e --id OpenJS.NodeJS.LTS
winget install -e --id Git.Git
winget install -e --id Google.PlatformTools

git clone https://github.com/liriliri/aya.git
cd aya
git submodule update --init --recursive
npm install --legacy-peer-deps
npm run dev          # Terminal 1
npm start            # Terminal 2
```

If `npm run dev` fails with "scripts disabled on this system", run PowerShell once as Administrator:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

For USB debugging you also need the OEM USB driver for your device (most major OEMs ship one — Google's universal driver covers Pixel devices).

### Verifying the install

With AYA running and a device attached:

```bash
adb devices                # should list your device(s)
```

In the app, open *Inspector → Start*, pick a package, and you should see live events flowing in. Network and SharedPreferences tabs degrade gracefully on non-rooted, non-debuggable apps.

---

## Connecting AYA Inspector via MCP (Cursor & Claude Desktop)

[`mcp/aya-inspector.mjs`](./mcp/aya-inspector.mjs) is a stdio MCP server that forwards tool calls to AYA's local HTTP bridge. **Cursor and Claude Desktop use the exact same executable and env vars** — they only differ by which JSON file hosts `mcpServers`.

### Tool parity — everything reaches both clients

- The server declares **one** `tools` array. **`tools/list`** returns every entry (name + description + `inputSchema`). There is **no** branching on client type.
- **`tools/call`** returns the bridge JSON as MCP `text` content (pretty-printed). Historical Inspector/device/file/shell tools and Phase 4 (proxy), Phase 5 (heap / profiling / CDP WebView), static APK tooling, Phase 3 side streams, etc. all live in that same array until you explicitly remove code from [`mcp/aya-inspector.mjs`](./mcp/aya-inspector.mjs). **Claude Desktop does not receive a trimmed subset.**

The full categorized **tool reference** (~80 registrations) lives in **[`mcp/README.md`](./mcp/README.md)**.

### 1. Enable the bridge in AYA

1. Launch AYA (`npm start` from a source build, or the installed app).
2. Open *Settings → MCP Bridge*.
3. Turn on **"Expose Inspector to AI tools (Cursor / Claude Desktop) via MCP"**.
4. Click **Copy MCP config** (or copy the **token** shown below the toggle).

The bridge listens on `127.0.0.1:17319` with a bearer token. It exposes the **same read + modify capabilities** as the AYA shell / package manager / Inspector UI (`aya_shell_exec`, installs, clears, deletes, proxies, forwarding, … — see **[`mcp/README.md`](./mcp/README.md)** for the security rundown).

### 2. Cursor

Edit `~/.cursor/mcp.json` (macOS / Linux) or `%USERPROFILE%\.cursor\mcp.json` (Windows). Replace `<ABS_PATH_TO_AYA>` / `<TOKEN>`. Optional: set `AYA_DEVICE_ID` to your adb serial.

```json
{
  "mcpServers": {
    "aya-inspector": {
      "command": "node",
      "args": ["<ABS_PATH_TO_AYA>/mcp/aya-inspector.mjs"],
      "env": {
        "AYA_BRIDGE_URL": "http://127.0.0.1:17319",
        "AYA_BRIDGE_TOKEN": "<TOKEN>",
        "AYA_DEVICE_ID": "emulator-5556"
      }
    }
  }
}
```

If you merge into an existing config, nest `aya-inspector` **inside** existing `mcpServers` alongside other servers rather than overwriting the outer object.

Concrete examples:

* **macOS / Linux**

  ```json
  {
    "mcpServers": {
      "aya-inspector": {
        "command": "node",
        "args": ["/Users/you/Downloads/aya-master/mcp/aya-inspector.mjs"],
        "env": {
          "AYA_BRIDGE_URL": "http://127.0.0.1:17319",
          "AYA_BRIDGE_TOKEN": "paste-token-from-aya-settings",
          "AYA_DEVICE_ID": "emulator-5556"
        }
      }
    }
  }
  ```

* **Windows** (doubled backslashes inside the JSON string)

  ```json
  {
    "mcpServers": {
      "aya-inspector": {
        "command": "node",
        "args": ["C:\\Users\\you\\aya\\mcp\\aya-inspector.mjs"],
        "env": {
          "AYA_BRIDGE_URL": "http://127.0.0.1:17319",
          "AYA_BRIDGE_TOKEN": "paste-token-from-aya-settings",
          "AYA_DEVICE_ID": "emulator-5556"
        }
      }
    }
  }
  ```

Restart **Cursor** completely; open MCP — `aya-inspector` lists the full toolkit.

### 3. Claude Desktop

Merge the **identical `aya-inspector` block**. Config paths:

| OS | File |
|----|------|
| **macOS** | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Windows** | `%APPDATA%\Claude\claude_desktop_config.json` |

Quit Claude (**Cmd+Q** / tray **Exit**) so MCP reloads, then open a **new conversation** and enable MCP tools (`aya_*` should mirror Cursor).

### Quick sanity check

With AYA running and the bridge enabled, you can hit it directly from a shell to confirm the token works before involving Cursor:

```bash
# macOS / Linux
curl -H "Authorization: Bearer <TOKEN>" \
     http://127.0.0.1:17319/v1/health
```

```powershell
# Windows PowerShell
curl.exe -H "Authorization: Bearer <TOKEN>" `
     http://127.0.0.1:17319/v1/health
```

Expected response: `{"ok":true,"version":1}`.

### Troubleshooting

* **`AYA_BRIDGE_TOKEN env var is required`** — the MCP `env` block is missing or empty in **Cursor `mcp.json` or Claude Desktop `claude_desktop_config.json`**. Copy the token from AYA → Settings → MCP Bridge.
* **`HTTP 401 unauthorized`** — token mismatch; toggle the MCP bridge off and on inside AYA, copy the new token, restart **Cursor / Claude**.
* **`aya-inspector: failed to start`** — run `node --version` (≥18) and verify the absolute `args` path to `mcp/aya-inspector.mjs`.
* **`HTTP 500` mentioning ADB** — disconnected device / wrong serial (check `ADB`, `aya_list_devices` once connected).
* **Claude never shows MCP tools after editing JSON** — you must fully quit the desktop app (`Cmd+Q` on macOS) so it picks up `claude_desktop_config.json` changes.

Full security model + exhaustive tool tables → [`mcp/README.md`](./mcp/README.md).