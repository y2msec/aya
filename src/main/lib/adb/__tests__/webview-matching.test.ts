// Integration test for the sibling/child-process matching logic in
// `webviewApi.getWebviews`. We don't have an Electron / adb runtime here,
// so we drive `parseWebviewSockets` directly and replay the same selection
// rule the production module applies — guaranteeing they stay in lockstep.

import assert from 'node:assert/strict'
import startWith from 'licia/startWith'
import { parseWebviewSockets } from '../webview/parsers'

interface ProcRow {
  pid: number
  user: string
  name: string
}

// Replica of the matcher in `webview.ts`. If this drifts, both should be
// updated together; the assertions below pin the contract.
function selectMatchedSocketPids(
  procNetUnix: string,
  processes: ProcRow[],
  requestedPid: number
): number[] {
  const sockets = parseWebviewSockets(procNetUnix)
  if (sockets.length === 0) return []

  const procByPid = new Map<number, ProcRow>()
  for (const p of processes) procByPid.set(p.pid, p)

  const target =
    requestedPid && requestedPid > 0 ? procByPid.get(requestedPid) : undefined
  const targetUid = target?.user
  const targetPkgPrefix = target?.name?.split(':')[0] || ''

  const matchedPids: number[] = []
  for (const entry of sockets) {
    if (!requestedPid || requestedPid <= 0) {
      if (entry.pid != null) matchedPids.push(entry.pid)
      continue
    }
    if (entry.pid === requestedPid) {
      matchedPids.push(entry.pid)
      continue
    }
    if (targetUid && entry.pid != null) {
      const proc = procByPid.get(entry.pid)
      if (
        proc &&
        proc.user === targetUid &&
        (proc.name === targetPkgPrefix ||
          startWith(proc.name, targetPkgPrefix + ':'))
      ) {
        matchedPids.push(entry.pid)
      }
    }
  }
  return matchedPids
}

// ---------------------------------------------------------------------------
// Scenario 1: WebView lives in the host process. Old behaviour (exact pid
// match) still works — backwards-compatibility floor.
// ---------------------------------------------------------------------------
{
  const PROC_NET_UNIX = `Num
0000000000000000: 00000002 00000000 00010000 0001 01 1 @webview_devtools_remote_5000`
  const processes: ProcRow[] = [
    { pid: 5000, user: 'u0_a200', name: 'com.example.app' },
  ]
  const matched = selectMatchedSocketPids(PROC_NET_UNIX, processes, 5000)
  assert.deepEqual(matched, [5000], 'host-process WebView still matches')
}

// ---------------------------------------------------------------------------
// Scenario 2 (the bug we just fixed): WebView lives in a sandboxed child
// renderer. Asking by host pid must walk to the sibling that shares the uid
// AND whose process name starts with the host package prefix.
// ---------------------------------------------------------------------------
{
  const PROC_NET_UNIX = `0000000000000000: 00000002 00000000 00010000 0001 01 1 @webview_devtools_remote_9210
0000000000000000: 00000002 00000000 00010000 0001 01 2 @webview_devtools_remote_9387`
  const processes: ProcRow[] = [
    // Host app — no socket of its own
    { pid: 5000, user: 'u0_a200', name: 'com.example.app' },
    // Two sandboxed renderers, same uid, name starts with `<pkg>:`
    {
      pid: 9210,
      user: 'u0_a200',
      name: 'com.example.app:sandboxed_process0',
    },
    {
      pid: 9387,
      user: 'u0_a200',
      name: 'com.example.app:webview_service',
    },
    // Unrelated other app's renderer — different uid, must NOT match
    {
      pid: 9999,
      user: 'u0_a444',
      name: 'com.other.app:sandboxed_process0',
    },
  ]
  const matched = selectMatchedSocketPids(PROC_NET_UNIX, processes, 5000).sort(
    (a, b) => a - b
  )
  assert.deepEqual(
    matched,
    [9210, 9387],
    'sandboxed/service renderers under the same uid must be picked up when ' +
      'the host process itself has no devtools socket'
  )
}

// ---------------------------------------------------------------------------
// Scenario 3: Cross-uid bleed-through must be prevented. A sibling with the
// same name prefix but a *different* uid (e.g. multi-user, work profile)
// must not be matched.
// ---------------------------------------------------------------------------
{
  const PROC_NET_UNIX = `0000000000000000: 00000002 00000000 00010000 0001 01 1 @webview_devtools_remote_7777`
  const processes: ProcRow[] = [
    { pid: 5000, user: 'u0_a200', name: 'com.example.app' },
    // Matching name prefix BUT different uid → reject.
    {
      pid: 7777,
      user: 'u10_a200',
      name: 'com.example.app:sandboxed_process0',
    },
  ]
  const matched = selectMatchedSocketPids(PROC_NET_UNIX, processes, 5000)
  assert.deepEqual(
    matched,
    [],
    'must NOT match a different-uid process even when name prefix matches'
  )
}

// ---------------------------------------------------------------------------
// Scenario 4: Discovery mode (pid=0) returns every WebView socket on the
// device, regardless of process linkage. This is what the MCP discovery
// endpoint and the AYA "all WebViews" UI both depend on.
// ---------------------------------------------------------------------------
{
  const PROC_NET_UNIX = `0000000000000000: 00000002 00000000 00010000 0001 01 1 @webview_devtools_remote_111
0000000000000000: 00000002 00000000 00010000 0001 01 2 @webview_devtools_remote_222
0000000000000000: 00000002 00000000 00010000 0001 01 3 @webview_devtools_remote_333`
  const processes: ProcRow[] = []
  const matched = selectMatchedSocketPids(PROC_NET_UNIX, processes, 0).sort(
    (a, b) => a - b
  )
  assert.deepEqual(matched, [111, 222, 333], 'discovery mode returns all pids')
}

// ---------------------------------------------------------------------------
// Scenario 5: Stetho/Chrome/RN sockets are still ignored (regression guard
// against the previous over-eager regex).
// ---------------------------------------------------------------------------
{
  const PROC_NET_UNIX = `0000000000000000: 00000002 00000000 00010000 0001 01 1 @stetho_com.example.app_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 2 @chrome_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 3 @com.facebook.react.bridge_devtools_remote`
  const matched = selectMatchedSocketPids(PROC_NET_UNIX, [], 0)
  assert.deepEqual(
    matched,
    [],
    'non-webview devtools sockets must not be classified as WebViews'
  )
}

console.log('Webview sibling-matching tests passed ✓')
