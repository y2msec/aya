import each from 'licia/each'
import trim from 'licia/trim'
import startWith from 'licia/startWith'
import map from 'licia/map'
import lowerCase from 'licia/lowerCase'
import Adb, { Client } from '@devicefarmer/adbkit'
import getPort from 'licia/getPort'
import toNum from 'licia/toNum'
import types from 'licia/types'
import isStr from 'licia/isStr'
import log from 'share/common/log'
import { handleEvent, resolveResources } from 'share/main/lib/util'
import isWindows from 'licia/isWindows'
import isStrBlank from 'licia/isStrBlank'
import fs from 'fs-extra'
import { getSettingsStore } from '../store'
import childProcess from 'node:child_process'
import contain from 'licia/contain'
import { IpcGetProcesses, IpcReverseTcp, IProcess } from 'common/types'
import { realignUtf8 } from './_utf8'

const logger = log('adbBase')

const settingsStore = getSettingsStore()

let client: Client

// §2.3 efficiency — `getProcesses` and `getPidNames` were memoised with
// `licia/singleton`, which caches forever. Forever-cached pid→name maps
// produce wrong attribution after processes die and new ones spawn (the
// logcat reader is the symptom). Replace with a per-device TTL cache:
// short enough to pick up changes, long enough to deduplicate back-to-back
// callers (Process tab + MCP /v1/processes + logcat enrichment fire on
// roughly the same tick).
const PROCESSES_TTL_MS = 5_000

interface ProcessesCacheEntry {
  ts: number
  promise: Promise<IProcess[]>
}
const processesCache = new Map<string, ProcessesCacheEntry>()

const getProcessesImpl: IpcGetProcesses = async function (deviceId: string) {
  let columns = ['pid', '%cpu', 'time+', 'res', 'user', 'name', 'args']
  let command = 'top -b -n 1'
  each(columns, (column) => {
    command += ` -o ${column}`
  })

  const result: string = await shell(deviceId, command)
  let lines = result.split('\n')
  let start = -1
  for (let i = 0, len = lines.length; i < len; i++) {
    if (startWith(trim(lines[i]), 'PID')) {
      start = i + 1
      break
    }
  }

  // older version of top command
  if (start < 0) {
    const result: string = await shell(deviceId, 'top -n 1')
    lines = result.split('\n')
    for (let i = 0, len = lines.length; i < len; i++) {
      const line = trim(lines[i])
      if (startWith(line, 'PID')) {
        columns = line.split(/\s+/)
        columns = map(columns, (column) => {
          column = lowerCase(column)
          if (column === 'cpu%') {
            column = '%cpu'
          } else if (column === 'uid') {
            column = 'user'
          } else if (column === 'rss') {
            column = 'res'
          }
          return column
        })
        start = i + 1
        break
      }
    }
  }

  lines = lines.slice(start)
  const processes: IProcess[] = []
  each(lines, (line) => {
    line = trim(line)
    if (!line) {
      return
    }
    const parts = line.split(/\s+/)
    const process: any = {}
    each(columns, (column, index) => {
      if (column === 'args') {
        process[column] = parts.slice(index).join(' ')
      } else {
        process[column] = parts[index] || ''
      }
    })
    if (process.args === command) {
      return
    }
    processes.push(process)
  })

  return processes
}

export const getProcesses: IpcGetProcesses = function (deviceId: string) {
  const now = Date.now()
  const hit = processesCache.get(deviceId)
  if (hit && now - hit.ts < PROCESSES_TTL_MS) {
    return hit.promise
  }
  const promise = getProcessesImpl(deviceId).catch((e) => {
    // Don't cache failures.
    if (processesCache.get(deviceId)?.promise === promise) {
      processesCache.delete(deviceId)
    }
    throw e
  })
  processesCache.set(deviceId, { ts: now, promise })
  return promise
}

export const getPidNames = async (deviceId: string): Promise<Record<string, string>> => {
  const processes = await getProcesses(deviceId)
  const pidNames: Record<string, string> = {}
  each(processes, (process) => {
    pidNames[process.pid] = process.name
  })
  return pidNames
}

export async function init(c: Client) {
  client = c

  handleEvent('reverseTcp', reverseTcp)
  handleEvent('getProcesses', getProcesses)
}

export async function shell(deviceId: string, cmd: string): Promise<string>
export async function shell(deviceId: string, cmd: string[]): Promise<string[]>
export async function shell(
  deviceId: string,
  cmd: string | string[]
): Promise<string | string[]> {
  logger.debug('shell', cmd)

  const device = await client.getDevice(deviceId)
  const cmds: string[] = isStr(cmd) ? [cmd] : cmd

  const socket = await device.shell(cmds.join('\necho "aya_separator"\n'))
  const output: string = (await Adb.util.readAll(socket)).toString()

  if (isStr(cmd)) {
    return trim(output)
  }

  return map(output.split('aya_separator'), (val) => trim(val))
}

// §4.4 — `aya_shell_exec` reported truncation in real use. The MCP bridge
// returns the full stdout but we need a documented cap so the response stays
// reasonable for the protocol, plus a `truncated` flag and byte counts so a
// caller can page through legitimately-large outputs (e.g. dumpsys activity).
//
// Cap is per-call; the cap point is byte-accurate (not char-accurate) so we
// don't accidentally slice in the middle of a multi-byte UTF-8 sequence.
const SHELL_MAX_BYTES = 16 * 1024 * 1024

export interface ShellExecResult {
  /** Output slice. Empty string when `bytesReturned === 0`. */
  stdout: string
  /** Total length of the full command output in bytes. */
  bytesTotal: number
  /** Byte offset of the first byte of `stdout`. */
  byteOffset: number
  /** Length of `stdout` in bytes. */
  bytesReturned: number
  /** True when `bytesTotal > SHELL_MAX_BYTES` (the full output was capped). */
  truncated: boolean
}

/**
 * Like {@link shell}, but returns a paginated result with explicit byte
 * accounting. Suitable for the MCP `aya_shell_exec` endpoint, which has to
 * page through large outputs that would otherwise blow the response size
 * budget.
 *
 * `offset` and `limit` operate on bytes; the slice is realigned to UTF-8
 * boundaries so the returned string never contains a partial codepoint.
 */
export async function shellExec(
  deviceId: string,
  cmd: string,
  opts: { offset?: number; limit?: number } = {}
): Promise<ShellExecResult> {
  logger.debug('shellExec', cmd)
  const device = await client.getDevice(deviceId)
  const socket = await device.shell(cmd)
  const full: Buffer = await Adb.util.readAll(socket)

  const bytesTotal = full.length
  const truncated = bytesTotal > SHELL_MAX_BYTES
  const capped = truncated ? full.slice(0, SHELL_MAX_BYTES) : full

  const rawOffset = Math.max(0, Math.floor(opts.offset ?? 0))
  const rawLimit = Math.max(
    0,
    Math.min(SHELL_MAX_BYTES, Math.floor(opts.limit ?? SHELL_MAX_BYTES))
  )
  const start = Math.min(rawOffset, capped.length)
  const end = Math.min(start + rawLimit, capped.length)
  const slice = capped.slice(start, end)
  const aligned = realignUtf8(slice)

  return {
    stdout: aligned.toString('utf8'),
    bytesTotal,
    byteOffset: start,
    bytesReturned: aligned.length,
    truncated,
  }
}

// Trim trailing bytes that look like the middle of a multi-byte UTF-8
// sequence so the returned slice always ends on a codepoint boundary.
// The implementation lives in `_utf8.ts` so the test file can import it
// without dragging in the rest of `base.ts` (Electron / adbkit).
export { realignUtf8 } from './_utf8'

export async function forwardTcp(deviceId: string, remote: string) {
  const device = await client.getDevice(deviceId)
  const forwards = await device.listForwards()

  for (let i = 0, len = forwards.length; i < len; i++) {
    const forward = forwards[i]
    if (forward.remote === remote && forward.serial === deviceId) {
      return toNum(forward.local.replace('tcp:', ''))
    }
  }

  const port = await getPort()
  const local = `tcp:${port}`
  await device.forward(local, remote)

  return port
}

export const reverseTcp: IpcReverseTcp = async function (deviceId, remote) {
  const device = await client.getDevice(deviceId)
  const reverses = await device.listReverses()

  for (let i = 0, len = reverses.length; i < len; i++) {
    const reverse = reverses[i]
    if (reverse.remote === remote) {
      return toNum(reverse.local.replace('tcp:', ''))
    }
  }

  const port = await getPort()
  const local = `tcp:${port}`
  await device.reverse(remote, local)

  return port
}

const deviceStore: types.PlainObj<any> = {}

export function getDeviceStore(deviceId: string, key: string) {
  return deviceStore[deviceId] && deviceStore[deviceId][key]
}

export function setDeviceStore(deviceId: string, key: string, value: any) {
  if (!deviceStore[deviceId]) {
    deviceStore[deviceId] = {}
  }
  deviceStore[deviceId][key] = value
}

export function getAdbPath() {
  let bin = isWindows
    ? resolveResources('adb/adb.exe')
    : resolveResources('adb/adb')
  const adbPath = settingsStore.get('adbPath')
  if (adbPath === 'adb' || (!isStrBlank(adbPath) && fs.existsSync(adbPath))) {
    bin = adbPath
  }
  return bin
}

export function spawnAdb(args: string[]): Promise<{
  stdout: string
  stderr: string
  code: number | null
}> {
  const bin = getAdbPath()

  return new Promise((resolve, reject) => {
    // §4-fix [CVE-AYA-1] — `shell: true` joined `bin + args` into a single
    // string and handed it to /bin/sh -c (cmd.exe /c on Windows), which
    // means any argument containing shell metacharacters would be
    // interpreted. With this bridge token holding adb-shell authority,
    // that's not a privilege-escalation per se, but it lets a poorly
    // sanitised path like `/sdcard/file;rm -rf ~` execute the second
    // command on the HOST rather than just failing the pull. Drop
    // `shell: true` so args go directly through `exec()`/`CreateProcess()`
    // and are never re-parsed.
    const cp = childProcess.spawn(bin, args, {
      env: { ...process.env },
    })

    let stdout = ''
    let stderr = ''

    cp.stdout?.on('data', (data) => {
      stdout += data.toString()
    })

    cp.stderr?.on('data', (data) => {
      stderr += data.toString()
    })

    cp.on('error', (err) => {
      reject(err)
    })

    cp.on('close', (code) => {
      resolve({ stdout, stderr, code })
    })
  })
}

export async function isRooted(deviceId: string): Promise<boolean> {
  const id = await shell(deviceId, 'id')
  return contain(id, 'uid=0')
}

// MCP-facing surface — see adb.ts. `shell` is the workhorse for arbitrary
// `aya_shell_exec`; `getProcesses` and `reverseTcp` are direct mappings.
//
// Declared at the bottom of the module so all members are initialised
// before the object literal references them. Hoisted function declarations
// (`shell`, `isRooted`) are safe at any position, but `getProcesses` and
// `reverseTcp` are `const` assignments and must precede this literal —
// otherwise we hit a temporal-dead-zone ReferenceError at module load.
export const baseApi = {
  getProcesses,
  reverseTcp,
  shell,
  shellExec,
  isRooted,
}
