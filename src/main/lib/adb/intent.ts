// §6.6 — Intent test dispatcher (device-touching wrapper).
//
// All command-building logic lives in `_intentBuilder.ts` so it's
// importable by unit tests without dragging in `./base` / `./inspector`.
// This file is the thin shell that runs the built command on a device
// and applies the exported-component safety net.
//
// SECURITY NOTES
// --------------
// * We refuse to dispatch to a non-exported component unless `force: true`
//   is explicitly set. The check is a string match on the component spec
//   against the manifest's exported-components list; the safety net is
//   conservative — when in doubt we refuse.
// * Extras keys and values pass through `shq()` which uses single-quoted
//   POSIX form and escapes embedded single quotes correctly. No value
//   reaches the device shell without quoting.
// * Component spec format is validated against
//     `<pkg>/<class-with-leading-dot-allowed>`
//   before we pass it to `am`. Anything outside that shape is rejected
//   with a typed bad_request error.

import { shell } from './base'
import { assertValidDeviceId } from './inspector/validate'
import { ayaError, ErrorKinds } from '../errors'
import { inspectorApi } from './inspector'
import {
  buildAmCommand,
  formatComponentSpec,
  flagToHex,
  IntentBuildError,
  type IntentDispatchRequest,
  type IntentKind,
  type IntentExtra,
  type IntentExtraType,
} from './_intentBuilder'

export { buildAmCommand, formatComponentSpec, flagToHex }
export type { IntentDispatchRequest, IntentKind, IntentExtra, IntentExtraType }

export interface IntentDispatchResult {
  ok: boolean
  command: string
  exitCode: number
  stdout: string
  stderr: string
  resolvedActivity?: string
  reason?: string
}

/**
 * Verify the target component is exported. We consult the inspector's
 * components API (which reads `dumpsys package <pkg>`) and look for the
 * matching entry. If the entry is missing or the parsed `exported` field
 * is undefined, treat as non-exported (conservative).
 */
async function isExported(
  deviceId: string,
  pkg: string,
  componentSpec: string
): Promise<boolean> {
  try {
    const comps = await inspectorApi.getAppComponents(deviceId, pkg)
    const wantedClass = componentSpec.split('/')[1] || ''
    const fq = wantedClass.startsWith('.') ? pkg + wantedClass : wantedClass
    const all = [
      ...(comps.activities || []),
      ...(comps.services || []),
      ...(comps.receivers || []),
      ...(comps.providers || []),
    ]
    for (const c of all) {
      const cname = c.name
      if (cname === fq || cname === wantedClass) {
        return c.exported === true
      }
    }
  } catch {
    /* fall through to refuse */
  }
  return false
}

export async function dispatchIntent(
  deviceId: string,
  req: IntentDispatchRequest
): Promise<IntentDispatchResult> {
  assertValidDeviceId(deviceId)
  let cmd: string
  try {
    cmd = buildAmCommand(req)
  } catch (e) {
    if (e instanceof IntentBuildError) {
      throw ayaError(e.kind, 'aya_intent_dispatch', e.message, e.remediation)
    }
    throw e
  }

  // Exported-component safety net.
  if (req.target.component && !req.force) {
    const cs = formatComponentSpec(req.target.pkg, req.target.component)
    if (!(await isExported(deviceId, req.target.pkg, cs))) {
      throw ayaError(
        ErrorKinds.UNSUPPORTED,
        'aya_intent_dispatch',
        `component ${cs} is not exported; pass force: true to override.`,
        [
          'Confirm the component is meant to receive intents from outside its own app.',
          'Pass `force: true` only when you know the component is owned by the dispatching package or is being tested locally.',
        ]
      )
    }
  }

  let stdout = ''
  try {
    stdout = await shell(deviceId, cmd)
  } catch (e: any) {
    return {
      ok: false,
      command: cmd,
      exitCode: -1,
      stdout: '',
      stderr: e?.message || String(e),
      reason: 'shell_failed',
    }
  }
  const resolved = /Activity:\s*(\S+)/m.exec(stdout)
  const okMatch = /Status:\s*ok/i.test(stdout) || req.kind !== 'activity'
  const result: IntentDispatchResult = {
    ok: okMatch,
    command: cmd,
    exitCode: okMatch ? 0 : 1,
    stdout,
    stderr: '',
  }
  if (resolved) result.resolvedActivity = resolved[1]
  return result
}

export const intentApi = {
  dispatchIntent,
  buildAmCommand,
}
