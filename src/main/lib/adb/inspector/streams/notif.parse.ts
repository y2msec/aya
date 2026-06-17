// Stateless parsers for the notification stream. Split out for unit
// tests so we don't need to boot a session.
//
// `parseNotifLine` understands two stable logcat shapes:
//   * NotificationService: enqueueNotificationInternal: pkg=com.foo id=12 tag=null channel=alerts
//   * NotificationManagerService: cancelNotification: pkg=com.foo id=12 tag=null
//
// `parseDumpsysNotification` walks the `Notification List:` block in
// `dumpsys notification --noredact` and returns one record per active
// notification with title/text we can use to enrich a post event.

export interface NotifLogLine {
  kind: 'post' | 'cancel'
  pkg: string
  id: number
  tag?: string
  channel?: string
}

export function parseNotifLine(line: string): NotifLogLine | null {
  if (!line) return null
  const isPost = /enqueueNotification(Internal)?/i.test(line)
  const isCancel = /cancel(Notification(Internal)?|All)/i.test(line)
  if (!isPost && !isCancel) return null

  const pkgM = /pkg=([^\s]+)/.exec(line)
  const idM = /(?:^|\s)id=([-\d]+)/.exec(line)
  if (!pkgM || !idM) return null
  const tagM = /tag=([^\s,]+)/.exec(line)
  const chanM = /channel(?:Id)?=([^\s,]+)/.exec(line)

  const out: NotifLogLine = {
    kind: isPost ? 'post' : 'cancel',
    pkg: pkgM[1],
    id: parseInt(idM[1], 10),
  }
  if (tagM && tagM[1] !== 'null') out.tag = tagM[1]
  if (chanM && chanM[1] !== 'null') out.channel = chanM[1]
  return out
}

export interface NotifDumpRecord {
  pkg: string
  channel: string
  id: number
  tag?: string
  title?: string
  text?: string
}

export function parseDumpsysNotification(out: string): NotifDumpRecord[] {
  // Each notification block looks like:
  //
  //   NotificationRecord(0x... pkg=com.foo user=UserHandle{0} id=12 tag=null channel=alerts
  //     android.title=Hello
  //     android.text=World
  //     ...
  //   )
  //
  // We hunt for the header line, then read forward for title / text until
  // the next blank line or paren-close.
  const records: NotifDumpRecord[] = []
  const lines = out.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const head = /NotificationRecord\([^)]*pkg=(\S+).*?id=([-\d]+)(?:\s+tag=(\S+))?(?:\s+channel=(\S+))?/.exec(
      lines[i]
    )
    if (!head) continue
    const rec: NotifDumpRecord = {
      pkg: head[1],
      id: parseInt(head[2], 10),
      tag: head[3] && head[3] !== 'null' ? head[3] : undefined,
      channel: head[4] ?? 'unknown',
    }
    for (let j = i + 1; j < lines.length && j < i + 200; j++) {
      const l = lines[j]
      if (!l.trim() || /^\s*\)\s*$/.test(l)) break
      const mt = /android\.title=(.+)$/.exec(l)
      if (mt) {
        rec.title = mt[1].trim()
        continue
      }
      const mx = /android\.text=(.+)$/.exec(l)
      if (mx) {
        rec.text = mx[1].trim()
        continue
      }
    }
    records.push(rec)
  }
  return records
}
