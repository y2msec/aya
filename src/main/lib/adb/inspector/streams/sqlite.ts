// SQLite database tracker.
//
// Lists `*.db` (and the matching `-journal`/`-wal` files) under
// `/data/data/<pkg>/databases/` every 3s. For each database we compare
// the previous (size, mtime) tuple against the current one and emit a
// `sqlite_changed` event when either changes. We do NOT attempt a deep
// diff (that requires pulling the file to host, which is expensive and
// asynchronous) — the size/mtime signal is enough to drive the UI and
// the user can pull-on-demand for a deeper look.
//
// Access path mirrors prefs.ts: root → direct, otherwise `run-as <pkg>`.

import type { StreamStart } from './index'

const POLL_MS = 3000

interface DbStat {
  bytes: number
  mtime: number
}

function parseStatLines(out: string): Map<string, DbStat> {
  // `stat -c '%s %Y %n'` output, one per file:
  //   12288 1715600000 /data/data/com.foo/databases/users.db
  const map = new Map<string, DbStat>()
  for (const raw of out.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (!m) continue
    map.set(m[3], { bytes: parseInt(m[1], 10), mtime: parseInt(m[2], 10) })
  }
  return map
}

export const start: StreamStart = async (ctx) => {
  const pkg = ctx.pkg
  if (!pkg) {
    ctx.emit({
      type: 'sqlite_changed',
      pkg: '',
      data: { error: 'sqlite_stream_requires_package' },
    })
    return () => {
      /* nothing to tear down */
    }
  }

  const rooted = await ctx.isRooted().catch(() => false)
  // -- We list `*.db` only (journal/wal sizes change every write and
  // -- would spam the timeline). The user can pull the journal explicitly
  // -- with the existing file API if they need it.
  const listCmd = rooted
    ? `ls /data/data/${pkg}/databases/*.db 2>/dev/null`
    : `run-as ${pkg} sh -c "ls /data/data/${pkg}/databases/*.db 2>/dev/null"`
  let previous = new Map<string, DbStat>()
  let stopped = false
  let inFlight = false

  const tick = async () => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      const lsOut = await ctx.shell(listCmd).catch(() => '')
      const files = lsOut
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l.endsWith('.db'))
      if (files.length === 0) {
        previous = new Map()
        return
      }
      // One `stat` call for the whole set is cheaper than N round-trips.
      const statTarget = files.map((f) => `'${f.replace(/'/g, "'\\''")}'`).join(' ')
      const statCmd = rooted
        ? `stat -c '%s %Y %n' ${statTarget} 2>/dev/null`
        : `run-as ${pkg} sh -c "stat -c '%s %Y %n' ${statTarget} 2>/dev/null"`
      const statOut = await ctx.shell(statCmd).catch(() => '')
      const current = parseStatLines(statOut)

      // Emit deltas.
      for (const [path, stat] of current) {
        const old = previous.get(path)
        if (!old || old.bytes !== stat.bytes || old.mtime !== stat.mtime) {
          const rel = path.startsWith(`/data/data/${pkg}/`)
            ? path.slice(`/data/data/${pkg}/`.length)
            : path
          ctx.emit({
            type: 'sqlite_changed',
            pkg,
            data: {
              path: rel,
              bytes: stat.bytes,
              mtime: stat.mtime,
            },
          })
        }
      }
      previous = current
    } catch (e) {
      ctx.log('sqlite stream tick failed', (e as Error).message)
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
