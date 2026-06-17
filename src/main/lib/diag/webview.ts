// Phase 5 — WebView inspection.
//
// Android WebViews (and Chrome on a debug build) expose the Chrome DevTools
// Protocol on a unix-domain socket named `webview_devtools_remote_<pid>`.
// We forward that to a free localhost port with `adb forward`, then query
// `/json/version` + `/json` to enumerate inspectable pages and (best-effort)
// the page's exposed JS interfaces.
//
// Notes:
//   - Apps must have `WebView.setWebContentsDebuggingEnabled(true)` for
//     this to surface anything. We surface the empty result rather than
//     throwing so the caller knows it isn't available.
//   - Apps targeting recent SDKs may also restrict debugging to debug
//     builds; on a release build the unix socket simply isn't created.
//   - We don't keep the forward open after the call — every invocation
//     allocates a fresh host port to keep state minimal.

import http from 'http'

import { handleEvent } from 'share/main/lib/util'
import log from 'share/common/log'

import { spawnAdb } from '../adb/base'
import { assertValidDeviceId } from '../adb/inspector/validate'

import type { IpcWebViewInspect } from 'common/types'

const logger = log('diag/webview')

const CDP_TIMEOUT_MS = 5_000

const webViewInspect: IpcWebViewInspect = async function (deviceId, pid) {
  assertValidDeviceId(deviceId)
  if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
    throw new Error(`invalid_pid: ${pid}`)
  }
  const socketName = `webview_devtools_remote_${pid}`
  // adb forward tcp:0 -> let adb pick a free host port; it prints the port
  // chosen on stdout.
  const { code, stdout, stderr } = await spawnAdb([
    '-s',
    deviceId,
    'forward',
    'tcp:0',
    `localabstract:${socketName}`,
  ])
  if (code !== 0) {
    throw new Error(`adb_forward_failed: ${stderr || `code ${code}`}`)
  }
  const hostPort = parseInt(stdout.trim().split(/\r?\n/).pop() ?? '0', 10)
  if (!Number.isFinite(hostPort) || hostPort <= 0) {
    throw new Error(`adb_forward_no_port: ${stdout || '(empty)'}`)
  }
  logger.info(
    `webViewInspect deviceId=${deviceId} pid=${pid} socket=${socketName} hostPort=${hostPort}`
  )

  try {
    const pages = await fetchPages(hostPort)
    const exposedInterfaces = await safeFetchExposedInterfaces(hostPort, pages)
    return { pages, exposedInterfaces }
  } finally {
    // Always tear the forward down so we don't leak host ports.
    try {
      await spawnAdb([
        '-s',
        deviceId,
        'forward',
        '--remove',
        `tcp:${hostPort}`,
      ])
    } catch (e) {
      logger.warn('forward --remove failed:', (e as Error).message)
    }
  }
}

interface CdpTarget {
  url?: string
  title?: string
  devtoolsFrontendUrl?: string
  type?: string
  // We also receive id/webSocketDebuggerUrl but don't surface them.
  webSocketDebuggerUrl?: string
}

async function fetchPages(port: number): Promise<
  Array<{ url: string; title: string; devtoolsFrontendUrl: string }>
> {
  const list = await getJson<CdpTarget[]>(port, '/json')
  if (!Array.isArray(list)) return []
  // Filter to "page" type — service workers / shared workers show up too.
  return list
    .filter((t) => !t.type || t.type === 'page')
    .map((t) => ({
      url: t.url ?? '',
      title: t.title ?? '',
      devtoolsFrontendUrl: t.devtoolsFrontendUrl ?? '',
    }))
}

async function safeFetchExposedInterfaces(
  port: number,
  pages: Array<{ url: string }>
): Promise<string[]> {
  // Implementing window.Object.keys evaluation requires a full WebSocket
  // CDP client. For Phase 5 we ship the cheap-and-useful shape: an empty
  // list when we can't speak the WS protocol, so the UI still renders a
  // meaningful pages list. A follow-up can add `Runtime.evaluate` here
  // without changing this module's public surface.
  void port
  void pages
  return []
}

function getJson<T>(port: number, path: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        timeout: CDP_TIMEOUT_MS,
        headers: { Host: 'localhost' }, // some Chromium builds require this
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8')
          try {
            resolve(JSON.parse(body) as T)
          } catch (e) {
            reject(new Error(`cdp_bad_json: ${(e as Error).message}`))
          }
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error('cdp_timeout')))
    req.on('error', reject)
    req.end()
  })
}

export const webviewApi = { webViewInspect }

export function init(): void {
  handleEvent('webViewInspect', webViewInspect)
}
