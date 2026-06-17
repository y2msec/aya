// Clipboard timeline stream.
//
// Polls `dumpsys clipboard` every 3s and emits a `clipboard_changed`
// event whenever the hash changes. Android 10+ has progressively
// locked this down: the contents may be hidden ("ClipData: null" or
// just metadata), in which case we record the hash of the printed
// dump (which still changes per copy) but omit `text`.

import crypto from 'crypto'

import type { StreamStart } from './index'

const POLL_MS = 3000

interface ParsedClipboard {
  /** Owning package, when dumpsys reports it. */
  ownerPkg?: string
  /** Recovered text content if any (best effort). */
  text?: string
  /** SHA-256 over the entire dumpsys body so we can detect any change. */
  sha256: string
}

function parseDumpsys(out: string): ParsedClipboard {
  const owner = /uid=\S+\s+package=(\S+)/i.exec(out)
    || /Current primary clip from: (\S+)/i.exec(out)
  const item = /ClipData\s*\{[\s\S]*?text=([^,\n}]+)/i.exec(out)
  const sha256 = crypto
    .createHash('sha256')
    .update(out, 'utf8')
    .digest('hex')
  const res: ParsedClipboard = { sha256 }
  if (owner) res.ownerPkg = owner[1]
  if (item) {
    const t = item[1].trim()
    if (t && t !== 'null' && t !== '<null>') res.text = t
  }
  return res
}

export const start: StreamStart = (ctx) => {
  let stopped = false
  let lastHash: string | null = null
  let inFlight = false

  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const out = await ctx.shell('dumpsys clipboard').catch(() => '')
      if (!out) return
      const parsed = parseDumpsys(out)
      if (parsed.sha256 === lastHash) return
      lastHash = parsed.sha256
      ctx.emit({
        type: 'clipboard_changed',
        pkg: ctx.pkg ?? '',
        data: {
          ownerPkg: parsed.ownerPkg ?? '',
          bytes: parsed.text ? Buffer.byteLength(parsed.text, 'utf8') : 0,
          sha256: parsed.sha256,
          ...(parsed.text ? { text: parsed.text } : {}),
        },
      })
    } catch (e) {
      ctx.log('clipboard stream tick failed', (e as Error).message)
    } finally {
      inFlight = false
    }
  }

  void tick()
  const timer = setInterval(tick, POLL_MS)

  return () => {
    stopped = true
    clearInterval(timer)
  }
}

// Re-exported for the parser unit test.
export { parseDumpsys as _parseClipboardDumpsys }
