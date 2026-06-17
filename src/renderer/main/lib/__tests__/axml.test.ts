// §7 — in-process AXML decoder.
//
// We exercise the structural bits (header, string pool, element open/
// close, attribute decoding) against a synthetic minimal AXML blob
// rather than depending on a real APK fixture so the test stays
// hermetic.

import assert from 'node:assert/strict'
import { decodeAxml } from '../axml'

// ---- non-AXML input throws clearly ----------------------------------

{
  let threw = false
  try {
    decodeAxml(new Uint8Array(0))
  } catch {
    threw = true
  }
  assert.ok(threw, 'empty input must throw')
}

{
  // First two bytes are NOT the XML chunk type.
  const bogus = new Uint8Array(64)
  bogus[0] = 0xff
  bogus[1] = 0xff
  let threw = false
  try {
    decodeAxml(bogus)
  } catch (e: any) {
    threw = e?.message?.includes('not an AXML file')
  }
  assert.ok(threw, 'wrong magic must produce a clear error')
}

// ---- minimal AXML with one element + one attribute -----------------
//
// Layout:
//   [0..8]    RES_XML chunk header
//   [8..]     RES_STRING_POOL_TYPE chunk (4 strings: "" "ns" "manifest" "package")
//   [...]     RES_XML_START_NAMESPACE_TYPE
//   [...]     RES_XML_START_ELEMENT_TYPE
//   [...]     RES_XML_END_ELEMENT_TYPE
//   [...]     RES_XML_END_NAMESPACE_TYPE
//
// We build the buffer with raw bytes via DataView. Building a real-
// world manifest by hand is tedious, but a one-element document is
// enough to exercise:
//   - header + chunk walking
//   - UTF-8 string pool decode
//   - element open with one attribute (raw-value path)
//   - element close

function buildMinimal(): Uint8Array {
  // We'll allocate a comfortable buffer, write into it, and trim.
  const buf = new Uint8Array(2048)
  const dv = new DataView(buf.buffer)
  let p = 0

  // --- Outer XML chunk header
  dv.setUint16(p, 0x0003, true)    // RES_XML_TYPE
  dv.setUint16(p + 2, 8, true)     // headerSize
  // chunkSize patched at the end
  const xmlChunkSizeOff = p + 4
  p += 8

  // --- String pool chunk
  const spStart = p
  dv.setUint16(p, 0x0001, true)         // RES_STRING_POOL_TYPE
  dv.setUint16(p + 2, 28, true)         // headerSize (5 u32s + 2 u16 = 28)
  // chunkSize patched later
  const spSizeOff = p + 4
  // String pool header continues:
  dv.setUint32(p + 8, 4, true)          // string_count
  dv.setUint32(p + 12, 0, true)         // style_count
  dv.setUint32(p + 16, 0x100, true)     // flags = UTF-8
  // stringsStart relative to chunk start; computed after we know offsets size
  const spStringsStartFieldOff = p + 20
  dv.setUint32(p + 24, 0, true)         // stylesStart unused
  p += 28
  // 4 offsets follow (one u32 each)
  const offsetsStart = p
  p += 4 * 4
  // strings region begins here
  const stringsStart = p
  dv.setUint32(spStringsStartFieldOff, stringsStart - spStart, true)

  function writePoolUtf8(s: string): number {
    const offFromStringsStart = p - stringsStart
    const enc = new TextEncoder().encode(s)
    dv.setUint8(p, enc.length)         // char-count (assume ≤127)
    p += 1
    dv.setUint8(p, enc.length)         // byte-count (assume ≤127)
    p += 1
    buf.set(enc, p)
    p += enc.length
    dv.setUint8(p, 0)                  // NUL terminator
    p += 1
    return offFromStringsStart
  }
  const off0 = writePoolUtf8('android')
  const off1 = writePoolUtf8('http://schemas.android.com/apk/res/android')
  const off2 = writePoolUtf8('manifest')
  const off3 = writePoolUtf8('package')
  dv.setUint32(offsetsStart + 0, off0, true)
  dv.setUint32(offsetsStart + 4, off1, true)
  dv.setUint32(offsetsStart + 8, off2, true)
  dv.setUint32(offsetsStart + 12, off3, true)
  // Patch chunk size (must be 4-byte-aligned in real AXML, but consumers
  // tolerate unaligned in practice; we round up to be safe).
  while ((p - spStart) % 4 !== 0) {
    dv.setUint8(p, 0)
    p += 1
  }
  dv.setUint32(spSizeOff, p - spStart, true)

  // --- StartNamespace prefix=string[0] uri=string[1]
  {
    const start = p
    dv.setUint16(p, 0x0100, true)        // type
    dv.setUint16(p + 2, 16, true)        // headerSize
    p += 8                                // chunkSize patched later
    dv.setUint32(p, 1, true); p += 4      // lineNumber
    dv.setUint32(p, 0xffffffff, true); p += 4 // commentIdx
    dv.setUint32(p, 0, true); p += 4      // prefix = string[0]
    dv.setUint32(p, 1, true); p += 4      // uri = string[1]
    dv.setUint32(start + 4, p - start, true)
  }

  // --- StartElement name=string[2] (manifest), 1 attribute: package=com.example
  {
    const start = p
    dv.setUint16(p, 0x0102, true)        // type
    dv.setUint16(p + 2, 16, true)        // headerSize
    p += 8                                // chunkSize patched
    dv.setUint32(p, 1, true); p += 4      // lineNumber
    dv.setUint32(p, 0xffffffff, true); p += 4 // commentIdx
    dv.setUint32(p, 0xffffffff, true); p += 4 // nsIdx = none
    dv.setUint32(p, 2, true); p += 4      // nameIdx = "manifest"
    dv.setUint16(p, 20, true); p += 2     // attrStart (after this 14-byte block)
    dv.setUint16(p, 20, true); p += 2     // attrSize
    dv.setUint16(p, 1, true); p += 2      // attrCount
    dv.setUint16(p, 0, true); p += 2      // idIdx
    dv.setUint16(p, 0, true); p += 2      // classIdx
    dv.setUint16(p, 0, true); p += 2      // styleIdx
    // First (and only) attribute:
    //   nsIdx(u32) nameIdx(u32) rawValueIdx(u32) size(u16) res0(u8) type(u8) data(u32)
    dv.setUint32(p, 0xffffffff, true); p += 4 // ns = none
    dv.setUint32(p, 3, true); p += 4          // name = "package"
    // For our test attribute we provide an EXPLICIT raw value index
    // pointing at "manifest" (index 2) so the decoder's "prefer raw"
    // branch fires regardless of dataType. Real manifests usually point
    // raw at the same string as data for TYPE_STRING.
    dv.setUint32(p, 2, true); p += 4          // rawValueIdx = "manifest"
    dv.setUint16(p, 8, true); p += 2          // size
    dv.setUint8(p, 0); p += 1                 // res0
    dv.setUint8(p, 0x03); p += 1              // dataType = TYPE_STRING
    dv.setUint32(p, 2, true); p += 4          // data = string idx 2

    dv.setUint32(start + 4, p - start, true)
  }

  // --- EndElement
  {
    const start = p
    dv.setUint16(p, 0x0103, true)
    dv.setUint16(p + 2, 16, true)
    p += 8
    dv.setUint32(p, 1, true); p += 4
    dv.setUint32(p, 0xffffffff, true); p += 4
    dv.setUint32(p, 0xffffffff, true); p += 4 // nsIdx
    dv.setUint32(p, 2, true); p += 4          // nameIdx = "manifest"
    dv.setUint32(start + 4, p - start, true)
  }

  // --- EndNamespace
  {
    const start = p
    dv.setUint16(p, 0x0101, true)
    dv.setUint16(p + 2, 16, true)
    p += 8
    dv.setUint32(p, 1, true); p += 4
    dv.setUint32(p, 0xffffffff, true); p += 4
    dv.setUint32(p, 0, true); p += 4          // prefix
    dv.setUint32(p, 1, true); p += 4          // uri
    dv.setUint32(start + 4, p - start, true)
  }

  // Patch outer XML chunk size.
  dv.setUint32(xmlChunkSizeOff, p, true)
  return buf.subarray(0, p)
}

{
  const bytes = buildMinimal()
  const xml = decodeAxml(bytes)
  assert.ok(xml.startsWith('<?xml '), 'must emit XML prolog')
  assert.ok(xml.includes('<manifest'), 'must emit the element')
  assert.ok(
    xml.includes('xmlns:android="http://schemas.android.com/apk/res/android"'),
    'must declare the android namespace on the root'
  )
  assert.ok(xml.includes('package="manifest"'), 'must emit the attribute')
  assert.ok(xml.includes('</manifest>'), 'must close the element')
}

console.log('axml decoder: all cases passed ✓')
