// In-process Android Binary XML (AXML) decoder.
//
// AndroidManifest.xml inside an APK is encoded in Android's binary XML
// format (a chunked container with a string pool, resource map, and
// element/attribute records). aapt2 is the canonical way to decode it
// back to text, but aapt2 may be unavailable (e.g. Electron launched
// from Finder with no `$ANDROID_HOME`). This module is the fallback —
// it reads the binary bytes directly and emits human-readable XML.
//
// The output is intentionally close to what aapt2 produces but not
// identical: we use string-pool names verbatim (no resource-table
// resolution), and we don't restore the framework's `android:` prefix
// on attributes that come from the framework string pool (we use the
// embedded namespace URI when available).
//
// References:
//   - https://justanapplication.wordpress.com/category/android/android-binary-xml/
//   - frameworks/base/include/androidfw/ResourceTypes.h (Android sources)
//
// All-or-nothing: on any structural problem we throw with a short
// message — the caller layers this behind aapt2 and surfaces the
// reason if both fail.

const RES_STRING_POOL_TYPE = 0x0001
const RES_XML_TYPE = 0x0003
const RES_XML_START_NAMESPACE_TYPE = 0x0100
const RES_XML_END_NAMESPACE_TYPE = 0x0101
const RES_XML_START_ELEMENT_TYPE = 0x0102
const RES_XML_END_ELEMENT_TYPE = 0x0103
const RES_XML_CDATA_TYPE = 0x0104
const RES_XML_RESOURCE_MAP_TYPE = 0x0180

// Value types in `Res_value.dataType`.
const TYPE_NULL = 0x00
const TYPE_REFERENCE = 0x01
const TYPE_ATTRIBUTE = 0x02
const TYPE_STRING = 0x03
const TYPE_FLOAT = 0x04
const TYPE_DIMENSION = 0x05
const TYPE_FRACTION = 0x06
const TYPE_INT_DEC = 0x10
const TYPE_INT_HEX = 0x11
const TYPE_INT_BOOLEAN = 0x12
const TYPE_INT_COLOR_ARGB8 = 0x1c
const TYPE_INT_COLOR_RGB8 = 0x1d
const TYPE_INT_COLOR_ARGB4 = 0x1e
const TYPE_INT_COLOR_RGB4 = 0x1f

const STRING_FLAG_UTF8 = 0x100

interface StringPool {
  strings: string[]
}

function readStringPool(bytes: Uint8Array, chunkStart: number): StringPool {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Chunk header: type(u16), header_size(u16), chunk_size(u32)
  const headerType = view.getUint16(chunkStart, true)
  if (headerType !== RES_STRING_POOL_TYPE) {
    throw new Error(`expected string pool at offset ${chunkStart}, got type 0x${headerType.toString(16)}`)
  }
  // After header: string_count(u32), style_count(u32), flags(u32),
  //               strings_start(u32), styles_start(u32)
  const headerSize = view.getUint16(chunkStart + 2, true)
  const stringCount = view.getUint32(chunkStart + 8, true)
  // styleCount unused
  const flags = view.getUint32(chunkStart + 16, true)
  const stringsStart = view.getUint32(chunkStart + 20, true)
  const offsetsStart = chunkStart + headerSize
  const isUtf8 = (flags & STRING_FLAG_UTF8) !== 0
  const strings: string[] = []
  for (let i = 0; i < stringCount; i++) {
    const off = view.getUint32(offsetsStart + i * 4, true)
    const stringStart = chunkStart + stringsStart + off
    strings.push(readPoolString(bytes, stringStart, isUtf8))
  }
  return { strings }
}

function readPoolString(bytes: Uint8Array, start: number, isUtf8: boolean): string {
  // Length encoding differs between UTF-8 and UTF-16 string pools.
  // For UTF-16: u16 char count (with 0x8000 high-bit extension), then
  //   raw UTF-16LE, then u16 NUL.
  // For UTF-8: u8 char count (with 0x80 extension), u8 byte count (with
  //   0x80 extension), then raw UTF-8, then u8 NUL.
  if (isUtf8) {
    let p = start
    // skip char-count length (extended if high bit set)
    if (bytes[p] & 0x80) p += 2
    else p += 1
    // byte-count length
    let byteLen = bytes[p]
    if (byteLen & 0x80) {
      byteLen = ((byteLen & 0x7f) << 8) | bytes[p + 1]
      p += 2
    } else {
      p += 1
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(
      bytes.subarray(p, p + byteLen)
    )
  }
  // UTF-16
  let p = start
  let charLen = bytes[p] | (bytes[p + 1] << 8)
  p += 2
  if (charLen & 0x8000) {
    charLen = ((charLen & 0x7fff) << 16) | (bytes[p] | (bytes[p + 1] << 8))
    p += 2
  }
  // Read `charLen` UTF-16LE code units. We decode via TextDecoder.
  return new TextDecoder('utf-16le', { fatal: false }).decode(
    bytes.subarray(p, p + charLen * 2)
  )
}

interface AxmlAttribute {
  ns: string
  name: string
  rawValue: string
  resolvedValue: string
}

interface NamespaceState {
  prefix: string
  uri: string
}

/**
 * Decode an AndroidManifest.xml-style AXML buffer into a plain-text XML
 * string. The output uses the conventional `android:` prefix for any
 * attribute whose namespace URI is the Android schema, and the empty
 * prefix for the default namespace.
 */
export function decodeAxml(input: Uint8Array | ArrayBuffer): string {
  const bytes =
    input instanceof Uint8Array
      ? input
      : new Uint8Array(input as ArrayBuffer)
  if (bytes.length < 8) throw new Error('AXML buffer too small')

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // Outer XML chunk header.
  const xmlType = view.getUint16(0, true)
  if (xmlType !== RES_XML_TYPE) {
    throw new Error(
      `not an AXML file (magic 0x${xmlType.toString(16)} at offset 0)`
    )
  }
  const xmlHeaderSize = view.getUint16(2, true)

  // First inner chunk is the string pool.
  let cursor = xmlHeaderSize
  const stringPoolStart = cursor
  const stringPool = readStringPool(bytes, stringPoolStart)
  // Advance past the string pool chunk.
  const stringPoolChunkSize = view.getUint32(stringPoolStart + 4, true)
  cursor = stringPoolStart + stringPoolChunkSize

  // Optional resource map chunk — we skip its contents but record its
  // bounds so we land on the first XML element chunk afterwards.
  if (cursor + 8 <= bytes.length) {
    const maybeMapType = view.getUint16(cursor, true)
    if (maybeMapType === RES_XML_RESOURCE_MAP_TYPE) {
      const mapSize = view.getUint32(cursor + 4, true)
      cursor += mapSize
    }
  }

  // Now iterate the element chunks.
  const out: string[] = []
  const stack: string[] = []
  const nsStack: NamespaceState[] = []

  const indent = () => '  '.repeat(stack.length)

  while (cursor + 8 <= bytes.length) {
    const chunkType = view.getUint16(cursor, true)
    const chunkSize = view.getUint32(cursor + 4, true)
    if (chunkSize === 0) break // malformed
    const chunkEnd = cursor + chunkSize

    switch (chunkType) {
      case RES_XML_START_NAMESPACE_TYPE: {
        // lineNumber(u32) commentIdx(u32) prefixIdx(u32) uriIdx(u32)
        const prefixIdx = view.getUint32(cursor + 16, true)
        const uriIdx = view.getUint32(cursor + 20, true)
        nsStack.push({
          prefix: stringPool.strings[prefixIdx] ?? '',
          uri: stringPool.strings[uriIdx] ?? '',
        })
        break
      }
      case RES_XML_END_NAMESPACE_TYPE: {
        nsStack.pop()
        break
      }
      case RES_XML_START_ELEMENT_TYPE: {
        // lineNumber(u32) commentIdx(u32) nsIdx(u32) nameIdx(u32)
        // attrStart(u16) attrSize(u16) attrCount(u16) idIdx(u16)
        // classIdx(u16) styleIdx(u16)
        const nsIdx = view.getUint32(cursor + 16, true)
        const nameIdx = view.getUint32(cursor + 20, true)
        const attrStart = view.getUint16(cursor + 24, true)
        const attrSize = view.getUint16(cursor + 26, true)
        const attrCount = view.getUint16(cursor + 28, true)
        const elementName = stringPool.strings[nameIdx] ?? `_unk_${nameIdx}`
        const _elementNs = nsIdx === 0xffffffff ? '' : (stringPool.strings[nsIdx] ?? '')
        void _elementNs

        const attrBase = cursor + 16 + attrStart
        const attrs: AxmlAttribute[] = []
        for (let i = 0; i < attrCount; i++) {
          const a = attrBase + i * attrSize
          const aNsIdx = view.getUint32(a + 0, true)
          const aNameIdx = view.getUint32(a + 4, true)
          const aRawIdx = view.getUint32(a + 8, true)
          // Res_value: size(u16) res0(u8) dataType(u8) data(u32)
          const dataType = view.getUint8(a + 12 + 3)
          const data = view.getUint32(a + 12 + 4, true)
          const nsUri =
            aNsIdx === 0xffffffff ? '' : stringPool.strings[aNsIdx] ?? ''
          const nsPrefix = nsUri ? prefixForNs(nsStack, nsUri) : ''
          const rawName = stringPool.strings[aNameIdx] ?? `_unk_${aNameIdx}`
          const fullName = nsPrefix ? `${nsPrefix}:${rawName}` : rawName
          const rawValue =
            aRawIdx !== 0xffffffff ? stringPool.strings[aRawIdx] ?? '' : ''
          const resolved = resolveValue(dataType, data, stringPool, rawValue)
          attrs.push({
            ns: nsUri,
            name: fullName,
            rawValue,
            resolvedValue: resolved,
          })
        }

        // Emit namespace decls on the root element. We only emit
        // declarations registered before this element opened and not
        // yet emitted.
        let nsAttrs = ''
        if (stack.length === 0) {
          for (const ns of nsStack) {
            const attr = ns.prefix
              ? `xmlns:${escapeAttr(ns.prefix)}="${escapeAttr(ns.uri)}"`
              : `xmlns="${escapeAttr(ns.uri)}"`
            nsAttrs += ' ' + attr
          }
        }
        const attrText = attrs
          .map((a) => ` ${escapeAttr(a.name)}="${escapeAttr(a.resolvedValue)}"`)
          .join('')
        out.push(`${indent()}<${elementName}${nsAttrs}${attrText}>`)
        stack.push(elementName)
        break
      }
      case RES_XML_END_ELEMENT_TYPE: {
        const name = stack.pop() ?? ''
        out.push(`${indent()}</${name}>`)
        break
      }
      case RES_XML_CDATA_TYPE: {
        // Skip — manifests don't usually carry CDATA.
        break
      }
      default:
        // Unknown chunk; skip past it.
        break
    }

    cursor = chunkEnd
  }

  return '<?xml version="1.0" encoding="utf-8"?>\n' + out.join('\n') + '\n'
}

function prefixForNs(stack: NamespaceState[], uri: string): string {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].uri === uri) return stack[i].prefix
  }
  // Fallback: well-known Android namespace.
  if (uri === 'http://schemas.android.com/apk/res/android') return 'android'
  return ''
}

function resolveValue(
  dataType: number,
  data: number,
  pool: StringPool,
  rawValue: string
): string {
  // Prefer the explicit rawValue when the attribute carries one — it
  // matches what aapt2 emits for `app:name="com.example"`-style attrs.
  if (rawValue) return rawValue
  switch (dataType) {
    case TYPE_NULL:
      return ''
    case TYPE_STRING:
      return pool.strings[data] ?? `@string/_${data}`
    case TYPE_REFERENCE:
      // Frameworks framework refs use the @android: prefix; user-defined
      // refs just emit the resource id in hex (we don't resolve here).
      return data === 0 ? '@null' : `@${(data >>> 0).toString(16).padStart(8, '0')}`
    case TYPE_ATTRIBUTE:
      return `?attr/0x${(data >>> 0).toString(16)}`
    case TYPE_FLOAT:
      return new Float32Array(new Uint32Array([data]).buffer)[0].toString()
    case TYPE_INT_HEX:
      return '0x' + (data >>> 0).toString(16)
    case TYPE_INT_BOOLEAN:
      return data !== 0 ? 'true' : 'false'
    case TYPE_INT_COLOR_ARGB8:
    case TYPE_INT_COLOR_RGB8:
    case TYPE_INT_COLOR_ARGB4:
    case TYPE_INT_COLOR_RGB4:
      return '#' + (data >>> 0).toString(16).padStart(8, '0')
    case TYPE_INT_DEC:
    case TYPE_DIMENSION:
    case TYPE_FRACTION:
    default:
      // Treat as signed for dec.
      if (dataType === TYPE_INT_DEC) {
        return ((data | 0) >>> 0).toString(10)
      }
      return String(data)
  }
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
