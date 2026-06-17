// §4.4 — `aya_shell_exec` pagination + UTF-8 alignment.
//
// We can't easily test `shellExec` end-to-end here (it needs an adbkit
// client). But the byte→string realignment is pure and a common source of
// silent corruption, so test it directly.

import assert from 'node:assert/strict'
import { realignUtf8 } from '../_utf8'

// 1-byte / ASCII fast path — input passes through unchanged.
{
  const buf = Buffer.from('hello world', 'utf8')
  assert.deepEqual(realignUtf8(buf), buf)
}

// 2-byte codepoint (£ = 0xC2 0xA3) cleanly at end — preserved.
{
  const buf = Buffer.from('£', 'utf8')
  assert.equal(buf.length, 2)
  assert.deepEqual(realignUtf8(buf), buf)
}

// 2-byte codepoint cut in half (only the lead byte present) — must drop it.
{
  const lead = Buffer.from([0xc2])
  const out = realignUtf8(lead)
  assert.equal(out.length, 0, 'partial 2-byte sequence must be dropped')
}

// 3-byte codepoint (€ = 0xE2 0x82 0xAC) cleanly at end — preserved.
{
  const buf = Buffer.from('€', 'utf8')
  assert.equal(buf.length, 3)
  assert.deepEqual(realignUtf8(buf), buf)
}

// 3-byte codepoint with only the lead byte — must drop it.
{
  const lead = Buffer.from([0xe2])
  const out = realignUtf8(lead)
  assert.equal(out.length, 0, 'partial 3-byte sequence must be dropped')
}

// 3-byte codepoint with lead + one continuation — must drop the partial.
{
  const partial = Buffer.from([0xe2, 0x82])
  const out = realignUtf8(partial)
  assert.equal(out.length, 0, 'partial 3-byte sequence must be dropped')
}

// 4-byte codepoint (emoji "😀" = 0xF0 0x9F 0x98 0x80) cleanly at end.
{
  const buf = Buffer.from('😀', 'utf8')
  assert.equal(buf.length, 4)
  assert.deepEqual(realignUtf8(buf), buf)
}

// 4-byte codepoint cut to three — must drop the partial.
{
  const partial = Buffer.from([0xf0, 0x9f, 0x98])
  const out = realignUtf8(partial)
  assert.equal(out.length, 0, 'partial 4-byte sequence must be dropped')
}

// Mixed: ASCII + partial multibyte at end — must keep ASCII, drop partial.
{
  const ascii = Buffer.from('hi ', 'utf8')
  const partial = Buffer.from([0xe2, 0x82]) // partial €
  const combined = Buffer.concat([ascii, partial])
  const out = realignUtf8(combined)
  assert.equal(out.toString('utf8'), 'hi ')
}

// Empty buffer is a no-op.
{
  assert.equal(realignUtf8(Buffer.alloc(0)).length, 0)
}

console.log('shell pagination tests passed ✓')
