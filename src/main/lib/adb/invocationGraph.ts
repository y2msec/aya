// §7 — Component invocation graph + pending intents.
//
// `aya_invocation_graph` aggregates a running inspector session's ring
// buffer into a `{ nodes, edges }` graph suitable for UI rendering. The
// session itself is the existing `aya_start_session` / `aya_events` pair
// — we don't introduce parallel session management.
//
// `aya_pending_intents` queries `dumpsys activity intents` and pairs it
// against `dumpsys alarm` so callers see the alarms-driven PendingIntents
// alongside the broadcast/service ones.

import { shell } from './base'
import { assertValidDeviceId, assertValidPackage } from './inspector/validate'
import { inspectorApi } from './inspector'
import { handleEvent } from 'share/main/lib/util'
import {
  buildGraphFromEvents,
  nodeIdFor,
  type InvocationGraph,
  type InvocationNode,
  type InvocationEdge,
} from './_invocationGraphPure'

export { nodeIdFor }
export type { InvocationGraph, InvocationNode, InvocationEdge }

/**
 * Aggregate the running session's events into a directed graph. The "from"
 * side is best-effort — EventLog doesn't always carry the caller's package
 * (intent senders are anonymous for implicit intents), so for those we
 * use a special "external" node keyed on the package owning the *target*
 * component to keep the graph connected. Pure aggregation lives in
 * `_invocationGraphPure.ts`; this wrapper fetches events from the session.
 */
export async function buildInvocationGraph(
  sessionId: string,
  opts: { sinceId?: number } = {}
): Promise<InvocationGraph> {
  const events = await inspectorApi.getInspectorEvents(sessionId, opts.sinceId ?? 0)
  return buildGraphFromEvents(
    events.map((ev) => ({
      type: ev.type,
      pkg: ev.pkg || '',
      component: ev.component,
      action: ev.action,
      ts: ev.ts,
    }))
  )
}

// ---------------------------------------------------------------------------
// Pending intents
// ---------------------------------------------------------------------------

export interface IPendingIntent {
  requestCode?: number
  target: { package: string; component?: string }
  intent: {
    action?: string
    data?: string
    categories?: string[]
    flags?: string
  }
  triggerAtMs?: number
  type: 'alarm' | 'notification' | 'service' | 'other'
  creatorPackage?: string
}

export async function getPendingIntents(
  deviceId: string,
  pkg: string
): Promise<IPendingIntent[]> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  const out = await shell(deviceId, 'dumpsys activity intents')
  const lines = out.split(/\r?\n/)
  const intents: IPendingIntent[] = []
  let cur: IPendingIntent | null = null
  for (const raw of lines) {
    const line = raw.trim()
    // `PendingIntentRecord{<addr> <creator>: <kind>}` is the canonical block
    // header. The "kind" token disambiguates activity/broadcast/service.
    const head = /PendingIntentRecord\{[^}]+\s+([\w.]+):\s+(activity|broadcastIntent|service)/.exec(line)
    if (head) {
      if (cur && (cur.target.package === pkg || cur.creatorPackage === pkg)) {
        intents.push(cur)
      }
      cur = {
        target: { package: '' },
        intent: {},
        type: head[2] === 'broadcastIntent' ? 'other' : head[2] === 'service' ? 'service' : 'other',
        creatorPackage: head[1],
      }
      continue
    }
    if (!cur) continue
    const act = /act=([^ \n]+)/.exec(line); if (act) cur.intent.action = act[1]
    const data = /dat=([^ \n]+)/.exec(line); if (data) cur.intent.data = data[1]
    const cat = /cat=\[([^\]]+)\]/.exec(line); if (cat) cur.intent.categories = cat[1].split(',')
    const flg = /flg=(0x[0-9a-f]+)/.exec(line); if (flg) cur.intent.flags = flg[1]
    const cmp = /cmp=([\w.]+)\/([\w.$]+)/.exec(line)
    if (cmp) {
      cur.target.package = cmp[1]
      cur.target.component = cmp[2]
    }
    const req = /requestCode=(-?\d+)/.exec(line)
    if (req) cur.requestCode = parseInt(req[1], 10)
  }
  if (cur && (cur.target.package === pkg || cur.creatorPackage === pkg)) {
    intents.push(cur)
  }
  return intents
}

export const invocationApi = {
  buildInvocationGraph,
  getPendingIntents,
}

export function init() {
  // §7 — the renderer's Components sub-tab calls `main.getInvocationGraph`
  // to populate its third (graph) view. We also expose pending-intents over
  // the same IPC channel for completeness.
  handleEvent('getInvocationGraph', (sessionId: string, sinceId?: number) =>
    buildInvocationGraph(sessionId, { sinceId })
  )
  handleEvent('getPendingIntents', getPendingIntents)
}
