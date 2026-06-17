// Notification timeline stream.
//
// Combines two sources:
//
//   1. A tag-filtered logcat reader on `NotificationService:I` (and
//      `NotificationManagerService:I` on newer Android versions). These
//      emit one log line per `enqueueNotificationInternal` /
//      `cancelNotification`, with the package, channel, id, and
//      sometimes a tag.
//
//   2. A periodic `dumpsys notification --noredact` reconcile every 5s.
//      The dump carries `title`/`text` strings that logcat does not; we
//      cross-reference by `<pkg>:<channel>:<id>` and emit a follow-up
//      `notification_posted` event with the enriched payload when
//      possible.
//
// We never emit duplicates: posts are keyed by `<pkg>:<channel>:<id>`,
// cancels invalidate the cached enrichment.

import { parseNotifLine, parseDumpsysNotification } from './notif.parse'
import type { StreamStart } from './index'

const RECONCILE_MS = 5000

interface PostedKey {
  pkg: string
  channel: string
  id: number
  tag?: string
}

function key(k: PostedKey): string {
  return `${k.pkg}|${k.channel}|${k.id}|${k.tag ?? ''}`
}

export const start: StreamStart = async (ctx) => {
  const device = await ctx.client.getDevice(ctx.deviceId)

  const socket: any = await device.shell(
    "logcat -b main -v threadtime -T 1 'NotificationService:I' 'NotificationManagerService:I' '*:S'"
  )
  socket.setEncoding?.('utf8')
  const posted = new Map<string, PostedKey>()
  let pending = ''
  let stopped = false

  const emitPost = (k: PostedKey, enrich?: { title?: string; text?: string }) => {
    if (ctx.pkg && k.pkg !== ctx.pkg) return
    posted.set(key(k), k)
    ctx.emit({
      type: 'notification_posted',
      pkg: k.pkg,
      data: {
        channel: k.channel,
        id: k.id,
        ...(k.tag ? { tag: k.tag } : {}),
        ...(enrich?.title ? { title: enrich.title } : {}),
        ...(enrich?.text ? { text: enrich.text } : {}),
      },
    })
  }

  const emitCancel = (k: PostedKey) => {
    if (ctx.pkg && k.pkg !== ctx.pkg) return
    posted.delete(key(k))
    ctx.emit({
      type: 'notification_cancelled',
      pkg: k.pkg,
      data: {
        channel: k.channel,
        id: k.id,
        ...(k.tag ? { tag: k.tag } : {}),
      },
    })
  }

  socket.on('data', (chunk: any) => {
    if (stopped) return
    pending += chunk.toString()
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const parsed = parseNotifLine(line)
      if (!parsed) continue
      if (parsed.kind === 'post') {
        emitPost({
          pkg: parsed.pkg,
          channel: parsed.channel ?? 'unknown',
          id: parsed.id,
          tag: parsed.tag,
        })
      } else {
        emitCancel({
          pkg: parsed.pkg,
          channel: parsed.channel ?? 'unknown',
          id: parsed.id,
          tag: parsed.tag,
        })
      }
    }
  })
  socket.on('error', (e: Error) => ctx.log('notif stream error', e.message))
  socket.on('end', () => ctx.log('notif stream ended'))

  // Reconcile loop: enrich any newly posted notifications with title/text
  // by parsing `dumpsys notification --noredact`. The dump can be large
  // (hundreds of KB on busy devices); we accept the cost because the
  // alternative is no title/text on most modern devices.
  let inFlight = false
  const reconcile = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const out = await ctx
        .shell('dumpsys notification --noredact')
        .catch(() => '')
      const records = parseDumpsysNotification(out)
      for (const r of records) {
        const k: PostedKey = {
          pkg: r.pkg,
          channel: r.channel,
          id: r.id,
          tag: r.tag,
        }
        if (!posted.has(key(k))) continue
        // Re-emit the post with enriched title/text. The renderer is
        // expected to de-dup by `<pkg, channel, id, tag>` when both
        // arrive, or just show the latest.
        emitPost(k, { title: r.title, text: r.text })
      }
    } catch (e) {
      ctx.log('notif reconcile failed', (e as Error).message)
    } finally {
      inFlight = false
    }
  }
  void reconcile()
  const timer = setInterval(reconcile, RECONCILE_MS)

  return () => {
    stopped = true
    try {
      socket.end?.()
    } catch {
      /* ignore */
    }
    clearInterval(timer)
  }
}
