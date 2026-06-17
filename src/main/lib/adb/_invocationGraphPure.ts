// Pure helpers extracted from `invocationGraph.ts` so tests can import
// them without dragging in `./base` (Electron / adbkit) via
// `./inspector`.
//
// `nodeIdFor` is the collision-safe id minter introduced in Phase 3.
// `buildGraphFromEvents` is the in-memory aggregator the device-side
// `buildInvocationGraph` calls after fetching events from a session.

export type InvocationNodeType =
  | 'activity'
  | 'service'
  | 'receiver'
  | 'provider'
  | 'process'
  | 'external'

export interface InvocationNode {
  id: string
  type: InvocationNodeType
  package: string
}

export interface InvocationEdge {
  from: string
  to: string
  via: {
    action?: string
    data?: string
    categories?: string[]
    kind: string
  }
  count: number
  tsFirst: number
  tsLast: number
}

export interface InvocationGraph {
  nodes: InvocationNode[]
  edges: InvocationEdge[]
}

export interface MinEvent {
  type: string
  pkg: string
  component?: string
  action?: string
  ts: number
}

const KIND_TO_NODE_TYPE: Record<string, InvocationNodeType> = {
  activity_create: 'activity',
  activity_resume: 'activity',
  activity_pause: 'activity',
  activity_stop: 'activity',
  activity_destroy: 'activity',
  activity_finish: 'activity',
  service_create: 'service',
  service_start: 'service',
  service_bind: 'service',
  service_unbind: 'service',
  service_destroy: 'service',
  broadcast_send: 'receiver',
  broadcast_receive: 'receiver',
  provider_access: 'provider',
  intent_started: 'activity',
  intent_dispatched: 'activity',
  process_start: 'process',
  process_died: 'process',
  crash: 'process',
  anr: 'process',
}

export function kindToNodeType(kind: string): InvocationNodeType {
  return KIND_TO_NODE_TYPE[kind] ?? 'external'
}

/**
 * Stable, collision-free node ids. The previous version used `${pkg}`
 * for componentless external nodes and `${pkg}/process` for process
 * nodes, which collided with an activity literally named "process" in
 * the same package. We prefix every id with its node type so two nodes
 * with the same `(pkg, component)` but different types cannot collide.
 */
export function nodeIdFor(
  pkg: string,
  component: string | undefined,
  type: InvocationNodeType
): string {
  const safePkg = pkg || 'unknown'
  const tail = component ? `/${component}` : ''
  return `${type}:${safePkg}${tail}`
}

export function buildGraphFromEvents(events: MinEvent[]): InvocationGraph {
  const nodes = new Map<string, InvocationNode>()
  const edges = new Map<string, InvocationEdge>()
  for (const ev of events) {
    const nodeType = kindToNodeType(ev.type)
    const targetPkg = ev.pkg || ''
    const targetId = nodeIdFor(targetPkg, ev.component, nodeType)
    if (!nodes.has(targetId)) {
      nodes.set(targetId, { id: targetId, type: nodeType, package: targetPkg })
    }
    const fromId = nodeIdFor(targetPkg, undefined, 'external')
    if (!nodes.has(fromId)) {
      nodes.set(fromId, { id: fromId, type: 'external', package: targetPkg })
    }
    const edgeKey = `${fromId}->${targetId}/${ev.type}/${ev.action ?? ''}`
    const existing = edges.get(edgeKey)
    if (existing) {
      existing.count++
      existing.tsLast = ev.ts
    } else {
      const e: InvocationEdge = {
        from: fromId,
        to: targetId,
        via: {
          kind: ev.type,
          ...(ev.action ? { action: ev.action } : {}),
        },
        count: 1,
        tsFirst: ev.ts,
        tsLast: ev.ts,
      }
      edges.set(edgeKey, e)
    }
  }
  return {
    nodes: Array.from(nodes.values()),
    edges: Array.from(edges.values()),
  }
}
