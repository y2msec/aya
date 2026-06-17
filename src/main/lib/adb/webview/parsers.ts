// Pure parsers for the WebView tab. Kept dependency-free so they can be
// unit-tested with `tsx` without dragging Electron / ADB modules.

import trim from 'licia/trim'

// Chromium exposes its DevTools server as a Linux abstract Unix socket whose
// name always contains the literal substring `webview_devtools_remote`. Two
// forms exist in the wild:
//   - `webview_devtools_remote_<pid>`  (modern Android WebView)
//   - `<pname>webview_devtools_remote` (legacy Chrome / older WebView, no pid)
// We deliberately do NOT match `<pname>_devtools_remote` without the
// `webview_` prefix, so unrelated DevTools-protocol services (Stetho,
// React Native debugger, etc.) don't show up in the WebView tab.
const SOCKET_LINE_RE =
  /@([A-Za-z0-9_.:-]*webview_devtools_remote(?:_(\d+))?)\b/

export interface SocketEntry {
  socketName: string
  pid: number | null
}

export function parseWebviewSockets(procNetUnix: string): SocketEntry[] {
  const out: SocketEntry[] = []
  const seen = new Set<string>()
  for (const raw of procNetUnix.split('\n')) {
    const line = trim(raw)
    if (!line) continue
    const m = line.match(SOCKET_LINE_RE)
    if (!m) continue
    const socketName = m[1]
    if (seen.has(socketName)) continue
    seen.add(socketName)
    const pid = m[2] ? parseInt(m[2], 10) : NaN
    out.push({ socketName, pid: Number.isFinite(pid) ? pid : null })
  }
  return out
}
