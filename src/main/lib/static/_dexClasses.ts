// Pure DEX class-defs enumerator.
//
// jadx 1.5.x removed `--list-classes`, so we can no longer outsource the
// "enumerate classes in an APK" job to a subprocess. The DEX format is
// well-documented and the class list lives in a fixed table — parsing it
// directly is faster, has no JVM startup cost, and doesn't depend on any
// jadx version.
//
// We only need a small subset of the DEX spec:
//
//   DEX header (v035, all uint32 LE unless noted):
//     0x38: string_ids_size    0x3C: string_ids_off
//     0x40: type_ids_size      0x44: type_ids_off
//     0x60: class_defs_size    0x64: class_defs_off
//
//   class_def_item (32 bytes):
//     0:  class_idx   (u32 → type_ids)
//     4:  access_flags
//     8:  superclass_idx
//    12:  interfaces_off
//    16:  source_file_idx
//    20:  annotations_off
//    24:  class_data_off       (we follow this to count methods)
//    28:  static_values_off
//
//   type_id_item (4 bytes):
//     0:  descriptor_idx (u32 → string_ids)
//
//   string_id_item (4 bytes):
//     0:  string_data_off
//
//   string_data_item:
//     uleb128 char_len
//     MUTF-8 bytes, NUL-terminated
//
//   class_data_item (when present):
//     uleb128 static_fields_size
//     uleb128 instance_fields_size
//     uleb128 direct_methods_size
//     uleb128 virtual_methods_size
//
// Class descriptors look like `Lcom/foo/Bar;` — strip the leading `L`
// and trailing `;`, replace `/` with `.`. Inner classes use `$`.

export interface DexClass {
  /** Fully-qualified dotted class name. */
  fqn: string
  /** direct_methods + virtual_methods. `undefined` when class_data is missing. */
  methodCount?: number
}

function readUleb128(buf: Buffer, offset: number): { value: number; next: number } {
  let result = 0
  let shift = 0
  let cur = offset
  while (cur < buf.length) {
    const b = buf[cur++]
    result |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) return { value: result, next: cur }
    shift += 7
    if (shift > 28) break
  }
  return { value: result, next: cur }
}

/** Read the NUL-terminated MUTF-8 string at `dataOff`. */
function readString(buf: Buffer, dataOff: number): string | null {
  if (dataOff < 0 || dataOff >= buf.length) return null
  const { next: afterLen } = readUleb128(buf, dataOff)
  let end = afterLen
  while (end < buf.length && buf[end] !== 0) end++
  // MUTF-8 ≈ UTF-8 for class descriptors (which use only [A-Za-z0-9_$/;]
  // plus `L` and `;`). UTF-8 decoding is safe.
  return buf.slice(afterLen, end).toString('utf8')
}

/**
 * Convert a JVM type descriptor `Lcom/foo/Bar$Inner;` to dotted form
 * `com.foo.Bar$Inner`. Returns null for non-class descriptors (primitive
 * types, array types — those shouldn't appear as class_def descriptors
 * but we defend against malformed DEX anyway).
 */
function descriptorToFqn(d: string | null): string | null {
  if (!d) return null
  if (!d.startsWith('L') || !d.endsWith(';')) return null
  return d.slice(1, -1).replace(/\//g, '.')
}

/**
 * Enumerate every defined class in one DEX file. Returns the list in
 * the order the DEX presents them (which is stable for a given build).
 * Malformed files return `[]` rather than throwing — callers iterate
 * multiple DEX files and shouldn't fail the whole APK on one bad blob.
 */
export function readDexClasses(buf: Buffer): DexClass[] {
  if (buf.length < 0x70) return []
  if (buf.toString('ascii', 0, 3) !== 'dex') return []

  const stringIdsSize = buf.readUInt32LE(0x38)
  const stringIdsOff = buf.readUInt32LE(0x3c)
  const typeIdsSize = buf.readUInt32LE(0x40)
  const typeIdsOff = buf.readUInt32LE(0x44)
  const classDefsSize = buf.readUInt32LE(0x60)
  const classDefsOff = buf.readUInt32LE(0x64)

  // Sanity-check every offset / size before we trust them. A hostile DEX
  // could point class_defs_off at the middle of the file and a huge
  // class_defs_size to make us read garbage.
  if (
    stringIdsOff + stringIdsSize * 4 > buf.length ||
    typeIdsOff + typeIdsSize * 4 > buf.length ||
    classDefsOff + classDefsSize * 32 > buf.length
  ) {
    return []
  }
  // Pathological cap. Real APKs ship < ~100k classes per DEX (the legacy
  // 65536 limit); 250k is plenty of headroom.
  if (classDefsSize > 250_000) return []

  const out: DexClass[] = []
  for (let i = 0; i < classDefsSize; i++) {
    const classDefOff = classDefsOff + i * 32
    const classIdx = buf.readUInt32LE(classDefOff)
    if (classIdx >= typeIdsSize) continue
    const descriptorIdx = buf.readUInt32LE(typeIdsOff + classIdx * 4)
    if (descriptorIdx >= stringIdsSize) continue
    const stringDataOff = buf.readUInt32LE(stringIdsOff + descriptorIdx * 4)
    const desc = readString(buf, stringDataOff)
    const fqn = descriptorToFqn(desc)
    if (!fqn) continue
    // Best-effort method count via the class_data section.
    const classDataOff = buf.readUInt32LE(classDefOff + 24)
    let methodCount: number | undefined
    if (classDataOff !== 0 && classDataOff < buf.length) {
      const a = readUleb128(buf, classDataOff)           // static_fields_size
      const b = readUleb128(buf, a.next)                  // instance_fields_size
      const c = readUleb128(buf, b.next)                  // direct_methods_size
      const d = readUleb128(buf, c.next)                  // virtual_methods_size
      methodCount = c.value + d.value
    }
    const entry: DexClass = { fqn }
    if (methodCount !== undefined) entry.methodCount = methodCount
    out.push(entry)
  }
  return out
}
