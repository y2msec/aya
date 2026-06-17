// §3 QA — `invocationGraph` node-id collisions and aggregation.
//
// Regression for the bug where `${pkg}/process` could collide with an
// activity literally named "process" in the same package, and where
// componentless external nodes (`${pkg}`) collided with single-pkg
// component nodes.

import assert from 'node:assert/strict'
import {
  nodeIdFor,
  buildGraphFromEvents,
  kindToNodeType,
} from '../_invocationGraphPure'

// ---- nodeIdFor: no collisions across types --------------------------------

{
  // Two events with the same (pkg, component) but different types must
  // produce different ids.
  const a = nodeIdFor('com.foo', 'process', 'activity')
  const p = nodeIdFor('com.foo', undefined, 'process')
  assert.notEqual(a, p, 'activity:process and process node must not collide')

  // Componentless external must NOT collide with another componentless
  // activity in the same package.
  const ext = nodeIdFor('com.foo', undefined, 'external')
  const act = nodeIdFor('com.foo', undefined, 'activity')
  assert.notEqual(ext, act)

  // Empty package → "unknown" sentinel, still type-prefixed.
  assert.equal(nodeIdFor('', undefined, 'external'), 'external:unknown')
}

// ---- buildGraphFromEvents: edge counting + ts tracking --------------------

{
  const events = [
    { type: 'activity_resume', pkg: 'com.foo', component: '.A', action: undefined, ts: 1000 },
    { type: 'activity_resume', pkg: 'com.foo', component: '.A', action: undefined, ts: 2000 },
    { type: 'broadcast_send', pkg: 'com.foo', component: undefined, action: 'A.B', ts: 1500 },
  ]
  const g = buildGraphFromEvents(events)
  // Two unique targets (the activity .A, the broadcast with no component)
  // plus one shared external source node = 3 nodes.
  assert.equal(g.nodes.length, 3)
  assert.equal(g.edges.length, 2, 'one edge per distinct (target, kind, action) tuple')
  const aEdge = g.edges.find((e) => e.to.includes('/.A'))!
  assert.equal(aEdge.count, 2)
  assert.equal(aEdge.tsFirst, 1000)
  assert.equal(aEdge.tsLast, 2000)
}

// ---- kindToNodeType -------------------------------------------------------

{
  assert.equal(kindToNodeType('activity_resume'), 'activity')
  assert.equal(kindToNodeType('service_create'), 'service')
  assert.equal(kindToNodeType('broadcast_send'), 'receiver')
  assert.equal(kindToNodeType('provider_access'), 'provider')
  assert.equal(kindToNodeType('process_start'), 'process')
  assert.equal(kindToNodeType('crash'), 'process')
  assert.equal(kindToNodeType('anr'), 'process')
  // Unknown kinds fall back to "external".
  assert.equal(kindToNodeType('made_up_event'), 'external')
}

console.log('invocation graph pure: all cases passed ✓')
