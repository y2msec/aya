// ---------------------------------------------------------------------------
// "Who owns this WebView's debuggable flag?" attribution — pure logic.
//
// A `webview_devtools_remote_<pid>` socket can appear for one of three
// reasons. We classify each match against three independent signals so the
// UI (and AI agents driving the MCP bridge) can answer the question
// "why does this WebView appear?" *per row*, instead of guessing from a
// single device-wide hint.
//
// Extracted to its own module so tests can exercise the regex + classifier
// without pulling in Electron or adb dependencies.
// ---------------------------------------------------------------------------

/**
 * Detects FLAG_DEBUGGABLE in a `dumpsys package` flags line. dumpsys emits
 * either `flags=[ ... DEBUGGABLE ... ]` or `pkgFlags=[ ... ]`; we want a
 * literal `DEBUGGABLE` token, terminated by either whitespace or `]`. A
 * substring search would false-match e.g. `NON_DEBUGGABLE` if Android ever
 * introduces such a flag, so the regex is anchored.
 */
export const DEBUGGABLE_FLAG_RE = / DEBUGGABLE[ \]]/

export function dumpsysFlagsImplyDebuggable(flagsLine: string): boolean {
  return DEBUGGABLE_FLAG_RE.test(flagsLine)
}

export type ExposedBy = 'manifest' | 'system' | 'runtime' | 'unknown'

/**
 * Classify why a WebView devtools socket exists, given the two independent
 * signals we can resolve via adb.
 *
 * Decision order matters:
 *   1. If the *package* declares FLAG_DEBUGGABLE → `manifest` wins, even on
 *      a permissive image. The intent ("the app opted in") is what the
 *      developer cares about.
 *   2. Else if the *system image* is permissive (`ro.debuggable=1`) → it
 *      explains every socket, regardless of per-app manifest.
 *   3. Else if we couldn't resolve the package at all (system process,
 *      `webview_zygote`, etc.) → `unknown` — we can't make a defensible
 *      claim either way.
 *   4. Else the socket exists despite a non-permissive image and a
 *      non-debuggable manifest. The only remaining cause supported by
 *      Chromium WebView is a runtime call to
 *      `WebView.setWebContentsDebuggingEnabled(true)`. Hence `runtime`.
 *
 * `pkgDebuggable === undefined` is treated as "we don't know about the
 * package" rather than "the package is not debuggable" — important so we
 * don't lie by attributing a system process's socket to a runtime call
 * that didn't happen.
 */
export function classifyExposure(
  pkgDebuggable: boolean | undefined,
  systemDebuggable: boolean
): ExposedBy {
  if (pkgDebuggable === true) return 'manifest'
  if (systemDebuggable) return 'system'
  if (pkgDebuggable === undefined) return 'unknown'
  return 'runtime'
}
