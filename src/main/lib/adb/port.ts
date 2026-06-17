import { Client, Forward, Reverse } from '@devicefarmer/adbkit'
import {
  IpcForward,
  IpcListForwards,
  IpcListReverses,
  IpcReverse,
} from 'common/types'
import map from 'licia/map'
import { handleEvent } from 'share/main/lib/util'
import { spawnAdb } from './base'

let client: Client

// Endpoints permitted as `local` / `remote` arguments on forward/reverse
// removal. Restricted to the documented ADB endpoint forms so the strings
// are safe to splice into `spawnAdb` (which runs with `shell: true`).
const ENDPOINT_RE = /^(tcp|localabstract|localreserved|localfilesystem|jdwp|dev):[A-Za-z0-9_./-]+$/

function assertEndpoint(value: string, label: string): void {
  if (!ENDPOINT_RE.test(value)) {
    throw new Error(`Invalid ${label} endpoint: ${value}`)
  }
}

const listForwards: IpcListForwards = async function (deviceId) {
  const device = await client.getDevice(deviceId)
  const forwards = await device.listForwards()
  return map(forwards, (forward: Forward) => {
    return {
      local: forward.local,
      remote: forward.remote,
    }
  })
}

const forward: IpcForward = async function (deviceId, local, remote) {
  const device = await client.getDevice(deviceId)
  await device.forward(local, remote)
}

const listReverses: IpcListReverses = async function (deviceId) {
  const device = await client.getDevice(deviceId)
  const reverses = await device.listReverses()
  return map(reverses, (reverse: Reverse) => {
    return {
      local: reverse.local,
      remote: reverse.remote,
    }
  })
}

const reverse: IpcReverse = async function (deviceId, remote, local) {
  const device = await client.getDevice(deviceId)
  await device.reverse(remote, local)
}

async function removeForward(deviceId: string, local: string): Promise<void> {
  assertEndpoint(local, 'local')
  // deviceId comes from a validated set (real ADB serials), but quote-wrap
  // anyway in case a future change loosens that path.
  const result = await spawnAdb([
    '-s',
    deviceId,
    'forward',
    '--remove',
    local,
  ])
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'adb forward --remove failed')
  }
}

async function removeReverse(deviceId: string, remote: string): Promise<void> {
  assertEndpoint(remote, 'remote')
  const result = await spawnAdb([
    '-s',
    deviceId,
    'reverse',
    '--remove',
    remote,
  ])
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'adb reverse --remove failed')
  }
}

// MCP-facing surface — see adb.ts.
export const portApi = {
  listForwards,
  listReverses,
  forward,
  reverse,
  removeForward,
  removeReverse,
}

export function init(c: Client) {
  client = c

  handleEvent('listForwards', listForwards)
  handleEvent('listReverses', listReverses)
  handleEvent('forward', forward)
  handleEvent('reverse', reverse)
}
