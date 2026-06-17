// Phase 5 — Tombstone & ANR auto-capture.
//
// Subscribes to the inspector event stream and reacts to `crash` and `anr`
// events by pulling tombstones / ANR traces to the host. After a successful
// pull we emit a `crash_dump_saved` event back into the same session so the
// UI can highlight the persisted artifact in-place.
//
// Tombstones live in `/data/tombstones/tombstone_*` (or
// `/data/tombstones/tombstone_NN.pb` on Android 13+). ANR traces live in
// `/data/anr/traces.txt` (legacy) or `/data/anr/anr_*` (modern). All of
// those paths require either root or the platform's adbd to be running
// as root (`adb root` on emulators, or rooted production builds), because
// the directories are owned by `system:system` with `0700` perms.
//
// We make a best-effort attempt and surface the failure mode in
// `data.error` if the pull fails — better to know "you need to root the
// device first" than to silently swallow the request.

import path from 'path'
import fs from 'fs/promises'

import { getUserDataPath } from 'share/main/lib/util'
import log from 'share/common/log'

import { shell, spawnAdb, isRooted } from '../adb/base'
import { inspectorApi } from '../adb/inspector'

import type { IInspectorEvent } from 'common/types'

const logger = log('diag/crashdump')

/**
 * Wait window after a crash/anr before we attempt to pull artifacts. The
 * platform writes tombstones asynchronously — kicking off `adb pull`
 * immediately races with the writer and frequently finds an empty file.
 */
const PULL_DELAY_MS = 2_500

let unsubscribe: (() => void) | null = null

export function init(): void {
  if (unsubscribe) return
  unsubscribe = inspectorApi.addEventListener(onEvent)
}

export function shutdown(): void {
  unsubscribe?.()
  unsubscribe = null
}

function onEvent(
  sessionId: string,
  deviceId: string,
  _pkg: string | undefined,
  ev: IInspectorEvent
): void {
  if (ev.type !== 'crash' && ev.type !== 'anr') return
  // Fire-and-forget; the listener contract demands we don't block append.
  void capture(sessionId, deviceId, ev).catch((e) => {
    logger.warn(`capture failed: ${(e as Error).message}`)
  })
}

async function capture(
  sessionId: string,
  deviceId: string,
  triggerEv: IInspectorEvent
): Promise<void> {
  await new Promise((r) => setTimeout(r, PULL_DELAY_MS))

  const ts = Date.now()
  const hostDir = getUserDataPath(
    path.join('crashdumps', sessionId, String(ts))
  )
  await fs.mkdir(hostDir, { recursive: true })

  const remotePaths = triggerEv.type === 'anr'
    ? ['/data/anr/anr_latest', '/data/anr/traces.txt']
    : []
  const tombstones = await listTombstones(deviceId)
  remotePaths.push(...tombstones)

  if (!remotePaths.length) {
    inspectorApi.emitToDevice(deviceId, {
      type: 'crash_dump_saved',
      data: {
        sessionId,
        triggerId: triggerEv.id,
        path: hostDir,
        files: 0,
        error: 'no_artifacts_found',
      },
    })
    return
  }

  let pulled = 0
  const errors: string[] = []
  for (const remote of remotePaths) {
    const dst = path.join(hostDir, path.basename(remote))
    const { code, stderr } = await spawnAdb([
      '-s',
      deviceId,
      'pull',
      remote,
      dst,
    ])
    if (code === 0) {
      pulled++
    } else {
      errors.push(`${remote}: ${stderr.trim() || `code ${code}`}`)
    }
  }

  const data: Record<string, string | number | boolean> = {
    sessionId,
    triggerId: triggerEv.id,
    path: hostDir,
    files: pulled,
  }
  if (pulled === 0 && errors.length) {
    data.error = errors[0]
    // Include a hint about root when the failure smells like a perms issue.
    if (
      /permission|denied|EACCES|not permitted/i.test(errors.join(' ')) &&
      !(await isRooted(deviceId))
    ) {
      data.hint = 'tombstones require root; try `adb root` on the emulator'
    }
  }
  inspectorApi.emitToDevice(deviceId, {
    type: 'crash_dump_saved',
    data,
  })
}

async function listTombstones(deviceId: string): Promise<string[]> {
  try {
    const out = await shell(deviceId, 'ls -1 /data/tombstones 2>/dev/null')
    const names = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && /^tombstone_/.test(l))
    // The latest tombstones tend to have the highest suffix; pull at most
    // 3 to keep host disk usage bounded.
    names.sort()
    return names.slice(-3).map((n) => `/data/tombstones/${n}`)
  } catch (e) {
    logger.debug('listTombstones failed:', (e as Error).message)
    return []
  }
}
