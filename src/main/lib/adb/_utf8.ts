// Pure helper extracted from base.ts so it's importable by tests without
// pulling in Electron / adbkit. Re-exported from base.ts as `realignUtf8`.

export function realignUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  // Walk back at most 3 bytes from the end. At each step:
  //  - ASCII (0xxxxxxx): buffer ends cleanly, keep everything.
  //  - Continuation (10xxxxxx): part of a multi-byte sequence; keep walking.
  //  - Lead (11xxxxxx): start of a multi-byte sequence. If from this lead
  //    to the end is enough bytes for its declared length, keep the whole
  //    sequence (return the original buffer). Otherwise drop from the lead
  //    onwards — that's the partial codepoint we must trim.
  let pos = buf.length - 1
  for (let i = 0; i < 4 && pos >= 0; i++) {
    const b = buf[pos]
    if ((b & 0x80) === 0) return buf // ASCII — clean tail
    if ((b & 0xc0) === 0x80) {
      pos--
      continue
    }
    // Lead byte at `pos`.
    const need =
      (b & 0xe0) === 0xc0 ? 2 :
      (b & 0xf0) === 0xe0 ? 3 :
      (b & 0xf8) === 0xf0 ? 4 :
      0
    if (need === 0) return buf.slice(0, pos)
    const have = buf.length - pos
    if (have >= need) return buf
    return buf.slice(0, pos)
  }
  // Never found a lead byte within 4 bytes — buffer is malformed; trim
  // whatever's left back to the last position we saw.
  return buf.slice(0, pos + 1)
}
