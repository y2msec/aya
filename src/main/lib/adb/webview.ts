import each from 'licia/each'
import startWith from 'licia/startWith'
import singleton from 'licia/singleton'
import trim from 'licia/trim'
import axios from 'axios'
import { shell, forwardTcp, getProcesses } from './base'
import { handleEvent } from 'share/main/lib/util'
import { IpcGetWebviews, IWebview } from 'common/types'
import { parseWebviewSockets, SocketEntry } from './webview/parsers'
import {
  classifyExposure,
  dumpsysFlagsImplyDebuggable,
} from './webview/exposure'

// ---------------------------------------------------------------------------
// "Who owns this WebView's debuggable flag?" attribution
//
// A devtools socket can appear for one of three reasons. We resolve each one
// independently and cache the result per session, because nothing here
// changes without a reinstall (manifest flag) or reboot (system property).
//
//   1. Manifest:   `dumpsys package <pkg>` shows DEBUGGABLE in `flags=[...]`.
//   2. System:     `getprop ro.debuggable` is `1` on the device image.
//   3. Runtime:    Neither of the above is true but a socket still exists,
//                  so the app must have called
//                  `WebView.setWebContentsDebuggingEnabled(true)`.
//
// The pure regex / decision logic lives in `webview/exposure.ts` so it's
// testable without an Electron / adb dependency.
// ---------------------------------------------------------------------------

const pkgDebuggableCache = new Map<string, boolean>()
const systemDebuggableCache = new Map<string, boolean>()

async function isPackageDebuggable(
  deviceId: string,
  pkg: string
): Promise<boolean | undefined> {
  const key = `${deviceId}::${pkg}`
  const cached = pkgDebuggableCache.get(key)
  if (cached !== undefined) return cached
  try {
    // Filter on-device to keep the payload small. We only need lines that
    // declare the application flag set; both `flags=[...]` and `pkgFlags=[...]`
    // appear in dumpsys output and either is authoritative for FLAG_DEBUGGABLE.
    const out = await shell(
      deviceId,
      `dumpsys package ${pkg} | grep -E '^[[:space:]]*(pkg)?[Ff]lags='`
    )
    if (!out || !trim(out)) {
      // Empty output means the package isn't installed (or `dumpsys` couldn't
      // find it). Don't cache `false` here — let the next call retry rather
      // than hide a real "package missing" error forever.
      return undefined
    }
    const debuggable = dumpsysFlagsImplyDebuggable(out)
    pkgDebuggableCache.set(key, debuggable)
    return debuggable
  } catch {
    return undefined
  }
}

async function isSystemDebuggable(deviceId: string): Promise<boolean> {
  const cached = systemDebuggableCache.get(deviceId)
  if (cached !== undefined) return cached
  try {
    const out = await shell(deviceId, 'getprop ro.debuggable')
    const value = trim(out) === '1'
    systemDebuggableCache.set(deviceId, value)
    return value
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Webview discovery
//
// Chromium exposes a Unix abstract socket per renderer:
//   `@webview_devtools_remote_<pid>` (and historically `@<pname>_devtools_remote`).
//
// On modern Android, the DevTools server is hosted by *whichever* process is
// rendering the WebView — often a `<pkg>:sandboxed_process*` or
// `<pkg>:webview_service` sub-process, **not** the app's main pid. So when
// the inspector asks "give me WebViews for pid X" we treat X as a hint:
//
//   1. Look up X's process info (uid, name).
//   2. Enumerate every `webview_devtools_remote_*` socket in /proc/net/unix.
//   3. For each socket pid P, include it if P == X _or_ P shares X's uid
//      (i.e. it's a sibling/child of the same app sandbox).
//   4. Forward to each socket and concatenate `/json` results, tagging each
//      page with its real `pid` / `processName` so the UI can surface where
//      the WebView lives.
// ---------------------------------------------------------------------------

const getWebviews = singleton(<IpcGetWebviews>(async (
  deviceId: string,
  pid: number
) => {
  const procNetUnix: string = await shell(deviceId, `cat /proc/net/unix`)
  const sockets = parseWebviewSockets(procNetUnix)
  if (sockets.length === 0) {
    return []
  }

  const processes = await getProcesses(deviceId)
  const procByPid = new Map<number, { user: string; name: string }>()
  for (const p of processes) {
    const n = parseInt(String(p.pid), 10)
    if (Number.isFinite(n)) {
      procByPid.set(n, { user: p.user || '', name: p.name || '' })
    }
  }

  // Decide which sockets we care about.
  const target = pid && pid > 0 ? procByPid.get(pid) : undefined
  const targetUid = target?.user
  const targetPkgPrefix = target?.name?.split(':')[0] || ''

  const matched: { entry: SocketEntry; proc?: { user: string; name: string } }[] =
    []
  for (const entry of sockets) {
    // No specific pid requested -> return everything we found.
    if (!pid || pid <= 0) {
      matched.push({
        entry,
        proc: entry.pid ? procByPid.get(entry.pid) : undefined,
      })
      continue
    }

    // Direct match on pid (covers WebView running in the host process).
    if (entry.pid === pid) {
      matched.push({ entry, proc: target })
      continue
    }

    // Sibling/child match: same uid AND process name starts with the host
    // package (e.g. `com.example` -> `com.example:sandboxed_process0`).
    if (targetUid && entry.pid != null) {
      const proc = procByPid.get(entry.pid)
      if (
        proc &&
        proc.user === targetUid &&
        (proc.name === targetPkgPrefix ||
          startWith(proc.name, targetPkgPrefix + ':'))
      ) {
        matched.push({ entry, proc })
      }
    }
  }

  if (matched.length === 0) {
    return []
  }

  // Resolve the per-package and system debuggable signals up front so we
  // can attribute every row in this batch consistently. We launch all
  // dumpsys lookups in parallel with the socket forwards below.
  //
  // The package heuristic: derive the host package from the process name
  // by stripping the `:subprocess` suffix (sandboxed renderers, web service,
  // etc.). System processes like `webview_zygote` / `system_server` have
  // no `.` in their name and aren't real packages — skip them so we don't
  // run `dumpsys package webview_zygote`, which is meaningless.
  const pkgForProc = (name: string | undefined): string | undefined => {
    if (!name) return undefined
    const base = name.split(':')[0]
    return base.includes('.') ? base : undefined
  }
  const uniquePkgs = new Set<string>()
  for (const m of matched) {
    const p = pkgForProc(m.proc?.name)
    if (p) uniquePkgs.add(p)
  }
  const [systemDebuggable, pkgFlagPairs] = await Promise.all([
    isSystemDebuggable(deviceId),
    Promise.all(
      [...uniquePkgs].map(
        async (pkg) =>
          [pkg, await isPackageDebuggable(deviceId, pkg)] as const
      )
    ),
  ])
  const pkgDebuggable = new Map<string, boolean | undefined>(pkgFlagPairs)

  const webviews: IWebview[] = []
  // Run forwards + /json fetches in parallel; failures from one socket
  // shouldn't blank out the whole tab.
  await Promise.all(
    matched.map(async ({ entry, proc }) => {
      try {
        const remote = `localabstract:${entry.socketName}`
        const port = await forwardTcp(deviceId, remote)
        const { data } = await axios.get(`http://127.0.0.1:${port}/json`, {
          timeout: 5000,
        })
        const pkg = pkgForProc(proc?.name)
        const exposedBy = classifyExposure(
          pkg ? pkgDebuggable.get(pkg) : undefined,
          systemDebuggable
        )
        each(data, (item: any) => {
          webviews.push({
            ...item,
            pid: entry.pid ?? undefined,
            processName: proc?.name,
            pkg,
            exposedBy,
          })
        })
      } catch {
        // Socket may be transient (renderer being torn down); skip silently.
      }
    })
  )

  return webviews
}))

// MCP-facing surface — see adb.ts.
export const webviewApi = { getWebviews, parseWebviewSockets }
// Re-export so callers needing the raw socket type (e.g. mcpBridge) don't
// have to know about the parsers sub-module.
export type { SocketEntry }

export function init() {
  handleEvent('getWebviews', getWebviews)
}
