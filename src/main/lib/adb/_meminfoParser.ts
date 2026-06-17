// Pure `dumpsys meminfo <pkg>` parser extracted from `meminfo.ts` so tests
// can import it without dragging in `./base` (Electron / adbkit). Re-exported
// from `meminfo.ts` as `parseDumpsysMeminfo`.

export interface IMeminfoBucket {
  pss?: number
  rss?: number
  privateDirty?: number
  privateClean?: number
  swapPss?: number
  allocBytes?: number
  freeBytes?: number
  used?: number
  total?: number
}

export interface IMeminfo {
  pid: number
  pkg: string
  javaHeap: IMeminfoBucket
  nativeHeap: IMeminfoBucket
  code: IMeminfoBucket
  stack: IMeminfoBucket
  graphics: IMeminfoBucket
  privateOther: IMeminfoBucket
  system: IMeminfoBucket
  totalPss: number
  totalUss: number
  totalRss: number
  totalSwapPss: number
  raw: string
}

const RAW_CAP = 256 * 1024

export function parseDumpsysMeminfo(raw: string, pkg: string): IMeminfo {
  const result: IMeminfo = {
    pid: 0,
    pkg,
    javaHeap: {},
    nativeHeap: {},
    code: {},
    stack: {},
    graphics: {},
    privateOther: {},
    system: {},
    totalPss: 0,
    totalUss: 0,
    totalRss: 0,
    totalSwapPss: 0,
    raw: raw.length > RAW_CAP ? raw.slice(0, RAW_CAP) + '\n…(truncated)' : raw,
  }

  const pidMatch = /MEMINFO in pid (\d+)/.exec(raw)
  if (pidMatch) result.pid = parseInt(pidMatch[1], 10)

  const sumStart = raw.indexOf('App Summary')
  if (sumStart >= 0) {
    const block = raw.slice(sumStart)
    const rowRe = /^\s*([A-Z][A-Za-z ]+):\s+(\d+)(?:\s+(\d+))?\s*$/gm
    let m: RegExpExecArray | null
    while ((m = rowRe.exec(block)) !== null) {
      const label = m[1].trim().toLowerCase()
      const pss = kb(m[2])
      const rss = m[3] ? kb(m[3]) : undefined
      const target = pickBucket(result, label)
      if (target) {
        target.pss = pss
        if (rss !== undefined) target.rss = rss
      }
    }

    const totalPss = /TOTAL\s+PSS:\s+(\d+)/i.exec(block) || /TOTAL:\s+(\d+)/i.exec(block)
    if (totalPss) result.totalPss = kb(totalPss[1])
    const totalRss = /TOTAL\s+RSS:\s+(\d+)/i.exec(block)
    if (totalRss) result.totalRss = kb(totalRss[1])
    const totalSwap = /TOTAL\s+SWAP\s+PSS:\s+(\d+)/i.exec(block)
    if (totalSwap) result.totalSwapPss = kb(totalSwap[1])
  }

  // Per-category detail rows. `dumpsys meminfo` columns vary across Android
  // versions; we treat each row as a whitespace-separated list and pick out
  // PSS (col 0), PrivateDirty (col 2 or 3 depending on header), and the
  // trailing Heap Size / Alloc / Free triple when present.
  for (const [label, target] of [
    ['Native Heap', result.nativeHeap],
    ['Dalvik Heap', result.javaHeap],
  ] as Array<[string, IMeminfoBucket]>) {
    const rowRe = new RegExp(String.raw`^\s*` + label + String.raw`\s+([\d\s]+)$`, 'm')
    const m = rowRe.exec(raw)
    if (!m) continue
    const cols = m[1].trim().split(/\s+/).map((s) => parseInt(s, 10) || 0)
    if (cols.length >= 1) target.pss = kb(String(cols[0]))
    if (cols.length >= 2) target.privateDirty = kb(String(cols[1]))
    if (cols.length >= 3) target.privateClean = kb(String(cols[2]))
    // Trailing Heap Size / Heap Alloc / Heap Free — last three columns when
    // the row has 7+ numbers.
    if (cols.length >= 8) {
      target.total = kb(String(cols[cols.length - 3]))
      target.used = kb(String(cols[cols.length - 2]))
      target.freeBytes = kb(String(cols[cols.length - 1]))
    } else if (cols.length === 7) {
      target.total = kb(String(cols[cols.length - 2]))
      target.used = kb(String(cols[cols.length - 1]))
    }
  }

  let uss = 0
  let any = false
  for (const k of [
    'javaHeap', 'nativeHeap', 'code', 'stack', 'graphics', 'privateOther', 'system',
  ] as const) {
    const b = result[k]
    if (b.privateDirty !== undefined || b.privateClean !== undefined) {
      uss += (b.privateDirty ?? 0) + (b.privateClean ?? 0)
      any = true
    }
  }
  if (any) result.totalUss = uss

  return result
}

function kb(n: string): number {
  return parseInt(n, 10) * 1024
}

function pickBucket(r: IMeminfo, label: string): IMeminfoBucket | null {
  if (label === 'java heap') return r.javaHeap
  if (label === 'native heap') return r.nativeHeap
  if (label === 'code') return r.code
  if (label === 'stack') return r.stack
  if (label === 'graphics') return r.graphics
  if (label === 'private other') return r.privateOther
  if (label === 'system') return r.system
  return null
}
