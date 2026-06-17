// §6.1 — App memory profile.
//
// The pure parser lives in `_meminfoParser.ts` so tests can import it
// without dragging in `./base` (Electron / adbkit). This file is the
// device-touching thin wrapper.

import { shell } from './base'
import { assertValidDeviceId, assertValidPackage } from './inspector/validate'
import {
  parseDumpsysMeminfo,
  type IMeminfo,
  type IMeminfoBucket,
} from './_meminfoParser'

export type { IMeminfo, IMeminfoBucket }
export { parseDumpsysMeminfo }

export async function getMeminfo(
  deviceId: string,
  pkg: string
): Promise<IMeminfo> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  const out = await shell(deviceId, `dumpsys meminfo ${pkg}`)
  return parseDumpsysMeminfo(out, pkg)
}

export const meminfoApi = {
  getMeminfo,
}
