// File-system activity stream.
//
// We use `inotifywait -mr -e create,modify,delete /data/data/<pkg>` via
// `run-as <pkg>` (the only way to read into the app's private data dir on
// production devices). When the shell is already root we just call
// `inotifywait` directly.
//
// Output format (default, no `--format`):
//
//   /data/data/com.foo/cache/ CREATE foo.txt
//   /data/data/com.foo/cache/ MODIFY foo.txt
//
// We turn each line into a `file_changed` event with `op`, `path` (made
// relative to `/data/data/<pkg>/`), and `bytes` from a follow-up `stat`
// for create/modify (best-effort — failures degrade to no `bytes`).
//
// If neither `inotifywait` nor `run-as` is available on the device, we
// emit a single diagnostic event with `data.error = 'inotifywait_unavailable'`
// and bail. Better to tell the user once than silently produce no data.

import type { StreamStart } from './index'

function basenameApprox(path: string): string {
  const i = path.lastIndexOf('/')
  return i === -1 ? path : path.slice(i + 1)
}

export const start: StreamStart = async (ctx) => {
  const pkg = ctx.pkg
  if (!pkg) {
    // No package filter means we'd be inotify'ing every app's /data/data,
    // which is both privacy-hostile and outside the SELinux clamp we get
    // through run-as. Refuse cleanly.
    ctx.emit({
      type: 'file_changed',
      pkg: '',
      data: { error: 'fs_stream_requires_package' },
    })
    return () => {
      /* nothing to tear down */
    }
  }

  const rooted = await ctx.isRooted().catch(() => false)
  const base = `/data/data/${pkg}`
  // `inotifywait` may not exist on every emulator image; probe first so we
  // can emit a single helpful diagnostic instead of a stream of errors.
  const probeCmd = rooted
    ? `which inotifywait || command -v inotifywait || echo __aya_missing__`
    : `run-as ${pkg} sh -c 'which inotifywait || command -v inotifywait || echo __aya_missing__'`
  const probe = await ctx.shell(probeCmd).catch(() => '__aya_missing__')
  if (/__aya_missing__/.test(probe) || !probe.trim()) {
    ctx.emit({
      type: 'file_changed',
      pkg,
      data: { error: 'inotifywait_unavailable' },
    })
    return () => {
      /* nothing to tear down */
    }
  }

  // Spawn the long-running reader. `-mr` = monitor + recursive,
  // `-q` = quiet (no "watches established" banner), `--format %w %e %f`
  // gives us a stable parse target (`<watched_dir> <event_mask> <name>`).
  // Multiple events get collapsed into one mask (`CREATE,ISDIR`) which
  // we split below.
  const cmd = rooted
    ? `inotifywait -mr -q -e create,modify,delete --format '%w %e %f' ${base}`
    : `run-as ${pkg} sh -c "inotifywait -mr -q -e create,modify,delete --format '%w %e %f' ${base}"`

  const device = await ctx.client.getDevice(ctx.deviceId)
  const socket: any = await device.shell(cmd)
  socket.setEncoding?.('utf8')

  let pending = ''
  let stopped = false
  socket.on('data', (chunk: any) => {
    if (stopped) return
    pending += chunk.toString()
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const m = /^(\S+)\s+([A-Z,_]+)\s+(.+)$/.exec(line.trim())
      if (!m) continue
      const dir = m[1]
      const masks = m[2].split(',')
      const file = m[3]
      // Convert each individual mask bit to one event row.
      for (const mask of masks) {
        let op: 'create' | 'modify' | 'delete'
        if (mask.startsWith('CREATE')) op = 'create'
        else if (mask.startsWith('MODIFY')) op = 'modify'
        else if (mask.startsWith('DELETE')) op = 'delete'
        else continue
        const absPath = dir.endsWith('/') ? dir + file : dir + '/' + file
        const rel = absPath.startsWith(base + '/')
          ? absPath.slice(base.length + 1)
          : absPath
        ctx.emit({
          type: 'file_changed',
          pkg,
          data: {
            op,
            path: rel,
            // We could `stat` here for bytes, but a sync stat-per-event
            // is far too chatty. Skip it; the UI shows `bytes` only when
            // emitted, and consumers can call dumpFile for size.
          },
        })
      }
    }
  })
  socket.on('error', (e: Error) => {
    ctx.log('fs stream error', e.message)
  })
  socket.on('end', () => {
    ctx.log('fs stream ended')
  })

  return () => {
    stopped = true
    try {
      socket.end?.()
    } catch {
      /* ignore */
    }
    void basenameApprox // keep helper exported for tree-shaking
  }
}
