// §3 QA — structured-error helper. The bridge and MCP server depend on
// this wire shape; future-proofing it is worth a small test.

import assert from 'node:assert/strict'
import {
  AyaError,
  ayaError,
  asAyaError,
  kindToStatus,
  ErrorKinds,
} from '../errors'

// ---- ayaError builds the shape -------------------------------------------

{
  const e = ayaError(ErrorKinds.BAD_REQUEST, 'aya_tool', 'bad input', ['fix it'])
  assert.equal(e.kind, 'bad_request')
  assert.equal(e.tool, 'aya_tool')
  assert.equal(e.detail, 'bad input')
  assert.deepEqual(e.remediation, ['fix it'])
  assert.equal(e.message, 'bad input')
  const j = e.toJSON()
  assert.equal(j.error, 'bad input')
  assert.equal(j.kind, 'bad_request')
  assert.equal(j.tool, 'aya_tool')
  assert.deepEqual(j.remediation, ['fix it'])
}

// Optional fields are omitted when unset.
{
  const e = ayaError(ErrorKinds.INTERNAL, undefined, 'boom')
  const j = e.toJSON()
  assert.ok(!('tool' in j))
  assert.ok(!('remediation' in j))
}

// ---- asAyaError unwraps and tags -----------------------------------------

{
  // Pass-through for AyaError.
  const e = ayaError(ErrorKinds.SANDBOX_BLOCKED, 'aya_shared_prefs', 'nope')
  const w = asAyaError(e)
  assert.equal(w, e, 'should pass through AyaError unchanged')
}

{
  // tool_missing:<name> token gets tagged with the right kind and a
  // suggested install action.
  const w = asAyaError(new Error('tool_missing:jadx — install jadx ...'))
  assert.equal(w.kind, ErrorKinds.TOOL_MISSING)
  assert.ok(w.remediation && w.remediation.some((r) => r.includes('jadx')))
}

{
  // adbkit's `device 'X' not found` → typed kind so callers can re-probe.
  const w = asAyaError(new Error("Failure: 'device 'emulator-5556' not found'"))
  assert.equal(w.kind, ErrorKinds.DEVICE_NOT_FOUND)
}

{
  // Unknown string error falls through to internal.
  const w = asAyaError(new Error('mystery'))
  assert.equal(w.kind, ErrorKinds.INTERNAL)
}

{
  // Non-Error inputs don't crash.
  assert.equal(asAyaError(undefined).kind, ErrorKinds.INTERNAL)
  assert.equal(asAyaError('plain string').kind, ErrorKinds.INTERNAL)
  assert.equal(asAyaError({}).kind, ErrorKinds.INTERNAL)
}

// ---- kindToStatus mapping ------------------------------------------------

{
  assert.equal(kindToStatus(ErrorKinds.BAD_REQUEST), 400)
  assert.equal(kindToStatus(ErrorKinds.NO_DEVICE), 404)
  assert.equal(kindToStatus(ErrorKinds.SANDBOX_BLOCKED), 409)
  assert.equal(kindToStatus(ErrorKinds.TIMEOUT), 504)
  assert.equal(kindToStatus(ErrorKinds.RESOURCE_EXHAUSTED), 429)
  assert.equal(kindToStatus(ErrorKinds.TOOL_MISSING), 503)
  assert.equal(kindToStatus(ErrorKinds.INTERNAL), 500)
  // Unknown kind defaults to 500.
  assert.equal(kindToStatus('completely_made_up'), 500)
}

// ---- AyaError instanceof Error ------------------------------------------

{
  const e = ayaError(ErrorKinds.INTERNAL, 'x', 'y')
  assert.ok(e instanceof Error)
  assert.ok(e instanceof AyaError)
}

console.log('errors helper: all cases passed ✓')
