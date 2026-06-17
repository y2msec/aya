// §5 fix — DEX class enumerator. We use a minimal hand-crafted DEX
// blob rather than depending on a real APK fixture so the test stays
// hermetic. The DEX format is well-documented; the fixture here is the
// smallest input that exercises every code path in `readDexClasses`.

import assert from 'node:assert/strict'
import { readDexClasses } from '../_dexClasses'

// ---- non-DEX input falls through safely -----------------------------------

assert.deepEqual(readDexClasses(Buffer.alloc(0)), [])
assert.deepEqual(readDexClasses(Buffer.from('not a dex file at all')), [])
// "ELF" header — common confusion (someone passed a .so).
{
  const elf = Buffer.alloc(0x70)
  elf.write('ELF', 1, 'ascii') // valid ELF starts with 0x7f ELF
  assert.deepEqual(readDexClasses(elf), [])
}

// ---- hand-built minimal DEX with two classes ------------------------------
//
// Layout we'll build:
//   0x00..0x70   header
//   0x70         string_data items
//                  - "Lcom/foo/Bar;\0"
//                  - "Lcom/foo/Baz;\0"
//   0x90         string_ids[0..1]  (each is u32 → string_data_off)
//   0x98         type_ids[0..1]    (each is u32 → string_ids index)
//   0xA0         class_defs[0..1]  (32 bytes each, only class_idx + class_data_off set)
//   0xE0         class_data items
//                  - class 0: fields=0,0  methods=2,3  → method count 5
//                  - class 1: fields=0,0  methods=0,0  → method count 0

function buildMinimalDex(): Buffer {
  const buf = Buffer.alloc(0x200, 0)
  buf.write('dex\n035\0', 0, 'ascii')

  // string_data items at 0x70.
  const s1off = 0x70
  let p = s1off
  buf.writeUInt8(12, p++)              // uleb128 char_len=12
  buf.write('Lcom/foo/Bar;', p)
  p += 13
  buf.writeUInt8(0, p++)               // NUL terminator
  const s2off = p
  buf.writeUInt8(12, p++)
  buf.write('Lcom/foo/Baz;', p)
  p += 13
  buf.writeUInt8(0, p++)

  // string_ids @ 0x90.
  const strIdsOff = 0x90
  buf.writeUInt32LE(s1off, strIdsOff + 0)
  buf.writeUInt32LE(s2off, strIdsOff + 4)

  // type_ids @ 0x98. Each is a u32 string-id index.
  const typeIdsOff = 0x98
  buf.writeUInt32LE(0, typeIdsOff + 0)   // type 0 → string 0 (Lcom/foo/Bar;)
  buf.writeUInt32LE(1, typeIdsOff + 4)   // type 1 → string 1 (Lcom/foo/Baz;)

  // class_defs @ 0xA0. 32 bytes each.
  const classDefsOff = 0xa0
  // class 0: class_idx=0, class_data_off=0xE0
  buf.writeUInt32LE(0, classDefsOff + 0)
  buf.writeUInt32LE(0xe0, classDefsOff + 24)
  // class 1: class_idx=1, class_data_off=0xF0
  buf.writeUInt32LE(1, classDefsOff + 32 + 0)
  buf.writeUInt32LE(0xf0, classDefsOff + 32 + 24)

  // class_data items.
  //   class 0: static_fields=0 instance_fields=0 direct=2 virtual=3
  let q = 0xe0
  buf.writeUInt8(0, q++)
  buf.writeUInt8(0, q++)
  buf.writeUInt8(2, q++)
  buf.writeUInt8(3, q++)
  //   class 1: static_fields=0 instance_fields=0 direct=0 virtual=0
  q = 0xf0
  buf.writeUInt8(0, q++)
  buf.writeUInt8(0, q++)
  buf.writeUInt8(0, q++)
  buf.writeUInt8(0, q++)

  // Header offsets.
  buf.writeUInt32LE(2, 0x38)            // string_ids_size
  buf.writeUInt32LE(strIdsOff, 0x3c)    // string_ids_off
  buf.writeUInt32LE(2, 0x40)            // type_ids_size
  buf.writeUInt32LE(typeIdsOff, 0x44)   // type_ids_off
  buf.writeUInt32LE(2, 0x60)            // class_defs_size
  buf.writeUInt32LE(classDefsOff, 0x64) // class_defs_off

  return buf
}

{
  const buf = buildMinimalDex()
  const classes = readDexClasses(buf)
  assert.equal(classes.length, 2)
  assert.equal(classes[0].fqn, 'com.foo.Bar')
  assert.equal(classes[0].methodCount, 5)
  assert.equal(classes[1].fqn, 'com.foo.Baz')
  assert.equal(classes[1].methodCount, 0)
}

// ---- inner class with `$` ------------------------------------------------

{
  // Build the descriptor "Lcom/foo/Bar$Inner;" and verify it round-trips.
  const buf = Buffer.alloc(0x100, 0)
  buf.write('dex\n035\0', 0, 'ascii')
  const sOff = 0x70
  let p = sOff
  buf.writeUInt8(19, p++)
  buf.write('Lcom/foo/Bar$Inner;', p)
  p += 19
  buf.writeUInt8(0, p++)
  buf.writeUInt32LE(sOff, 0x90)
  buf.writeUInt32LE(0, 0x98)
  buf.writeUInt32LE(0, 0xa0 + 0)
  buf.writeUInt32LE(0, 0xa0 + 24) // no class_data
  buf.writeUInt32LE(1, 0x38)
  buf.writeUInt32LE(0x90, 0x3c)
  buf.writeUInt32LE(1, 0x40)
  buf.writeUInt32LE(0x98, 0x44)
  buf.writeUInt32LE(1, 0x60)
  buf.writeUInt32LE(0xa0, 0x64)
  const cls = readDexClasses(buf)
  assert.equal(cls.length, 1)
  assert.equal(cls[0].fqn, 'com.foo.Bar$Inner')
  assert.equal(cls[0].methodCount, undefined)
}

// ---- bounds checks: header offsets pointing past EOF return [] -----------

{
  const buf = Buffer.alloc(0x80, 0)
  buf.write('dex\n035\0', 0, 'ascii')
  buf.writeUInt32LE(999999, 0x38)           // string_ids_size huge
  buf.writeUInt32LE(0x70, 0x3c)
  buf.writeUInt32LE(0, 0x60)
  assert.deepEqual(readDexClasses(buf), []) // refuses to read past EOF
}

// ---- pathological class_defs_size cap ------------------------------------

{
  const buf = Buffer.alloc(0x80, 0)
  buf.write('dex\n035\0', 0, 'ascii')
  buf.writeUInt32LE(0, 0x38)
  buf.writeUInt32LE(0, 0x3c)
  buf.writeUInt32LE(0, 0x40)
  buf.writeUInt32LE(0, 0x44)
  buf.writeUInt32LE(300_000, 0x60) // way beyond our 250k cap
  buf.writeUInt32LE(0x70, 0x64)
  assert.deepEqual(readDexClasses(buf), [])
}

console.log('dex class enumerator: all cases passed ✓')
