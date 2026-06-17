import { Client } from '@devicefarmer/adbkit'
import fs from 'fs-extra'
import os from 'node:os'
import path from 'node:path'
import { handleEvent } from 'share/main/lib/util'
import { shell as electronShell } from 'electron'
import { isRooted, shell, spawnAdb } from './base'
import map from 'licia/map'
import filter from 'licia/filter'
import startWith from 'licia/startWith'
import contain from 'licia/contain'
import trim from 'licia/trim'
import each from 'licia/each'
import uuid from 'licia/uuid'
import { getPackages } from './package'
import {
  IFile,
  IpcCreateDir,
  IpcDeleteDir,
  IpcDeleteFile,
  IpcMoveFile,
  IpcOpenFile,
  IpcPullFile,
  IpcPushFile,
  IpcReadDir,
  IpcStatFile,
  TransferType,
} from 'common/types'
import * as window from 'share/main/lib/window'
import throttle from 'licia/throttle'
import Semaphore from 'licia/Semaphore'
import splitPath from 'licia/splitPath'
import mime from 'licia/mime'

let client: Client

const fileSemaphore = new Semaphore(5)
const waitFileSemaphore = function (): Promise<void> {
  return new Promise((resolve) => {
    fileSemaphore.wait(() => resolve())
  })
}

// §4.3 — Files >5 MiB take the `adb pull` subprocess path rather than
// adbkit's in-process stream. adbkit's `device.pull` is known to stall on
// multi-MB transfers in some environments (see CLAUDE.md §4.3: a ~11 MB
// libflutter.so hung past the MCP 4-minute timeout). Spawning `adb pull`
// is the same approach `apkPull.ts` uses and finishes in seconds.
const LARGE_PULL_THRESHOLD = 5 * 1024 * 1024

const pullFile: IpcPullFile = async function (deviceId, src, dest) {
  const stat = await statFile(deviceId, src)

  if (stat.directory) {
    await fs.ensureDir(dest)
    const files = await readDir(deviceId, src)
    const pulls: Promise<void>[] = []
    for (let i = 0, len = files.length; i < len; i++) {
      const file = files[i]
      pulls.push(
        pullFile(deviceId, src + '/' + file.name, path.join(dest, file.name))
      )
    }
    await Promise.all(pulls)
  } else {
    await waitFileSemaphore()

    let tmpFilePath = ''
    if (startWith(src, '/data/data/')) {
      if (!(await isRooted(deviceId))) {
        tmpFilePath = '/data/local/tmp/' + uuid()
        await shell(deviceId, `touch "${tmpFilePath}"`)
        await fileShell(deviceId, 'cp', src, tmpFilePath)
        src = tmpFilePath
      }
    }

    const id = uuid()
    window.sendTo(
      'main',
      'startTransfer',
      id,
      TransferType.Download,
      src,
      dest,
      stat.size
    )

    const cleanup = async (err?: any) => {
      if (tmpFilePath) {
        deleteFile(deviceId, tmpFilePath).catch(() => {})
      }
      fileSemaphore.signal()
      window.sendTo('main', 'finishTransfer', id)
      if (err) throw err
    }

    // Large-file fast path: shell out to `adb pull`. spawnAdb resolves
    // when the child exits; the file is fully on disk by then. No in-process
    // buffering, no progress polling for the renderer in this path (large
    // pulls are typically programmatic — the renderer's File panel sticks
    // with the adbkit path so its progress bar keeps working).
    if ((stat.size ?? 0) >= LARGE_PULL_THRESHOLD) {
      try {
        const { code, stderr } = await spawnAdb([
          '-s',
          deviceId,
          'pull',
          '-p',
          src,
          dest,
        ])
        if (code !== 0) {
          throw new Error(`adb pull failed (exit ${code}): ${(stderr || '').trim()}`)
        }
        await cleanup()
        return
      } catch (err) {
        await cleanup(err).catch(() => {})
        throw err
      }
    }

    // Small-file path: keep adbkit's progress events so the renderer's File
    // panel can drive its progress bar over IPC.
    const device = await client.getDevice(deviceId)
    const transfer = await device.pull(src)

    return new Promise<void>((resolve, reject) => {
      const finishOk = () => {
        cleanup().then(() => resolve(), reject)
      }
      const finishErr = (err: any) => {
        cleanup(err).catch(() => {})
        reject(err)
      }
      try {
        const writable = fs.createWriteStream(dest)
        writable.on('finish', finishOk)
        transfer.on(
          'progress',
          throttle(({ bytesTransferred }) => {
            window.sendTo('main', 'updateTransfer', id, bytesTransferred)
          }, 500)
        )
        transfer.on('error', finishErr)
        transfer.pipe(writable)
      } catch (err) {
        finishErr(err)
      }
    })
  }
}

export async function pullFileData(
  deviceId: string,
  path: string
): Promise<Buffer> {
  const device = await client.getDevice(deviceId)
  const transfer = await device.pull(path)

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    transfer.on('data', (chunk) => {
      chunks.push(chunk)
    })
    transfer.on('end', () => {
      resolve(Buffer.concat(chunks))
    })
    transfer.on('error', reject)
  })
}

const openFile: IpcOpenFile = async function (deviceId, p) {
  const dest = path.join(os.tmpdir(), path.basename(p))
  await pullFile(deviceId, p, dest)
  electronShell.openPath(dest)
}

const deleteFile: IpcDeleteFile = async function (deviceId, path) {
  await fileShell(deviceId, 'rm', path)
}

const deleteDir: IpcDeleteDir = async function (deviceId, path) {
  await fileShell(deviceId, 'rm -rf', path)
}

const createDir: IpcCreateDir = async function (deviceId, path) {
  await fileShell(deviceId, 'mkdir -p', path)
}

const pushFile: IpcPushFile = async function (
  deviceId: string,
  src: string,
  dest: string
) {
  const stat = await fs.stat(src)

  if (stat.isDirectory()) {
    await createDir(deviceId, dest)
    const files = await fs.readdir(src)
    const pushes: Promise<void>[] = []
    for (let i = 0, len = files.length; i < len; i++) {
      const name = files[i]
      pushes.push(pushFile(deviceId, path.join(src, name), dest + '/' + name))
    }
    await Promise.all(pushes)
  } else {
    await waitFileSemaphore()

    let tmpFilePath = ''
    if (startWith(dest, '/data/data/')) {
      if (!(await isRooted(deviceId))) {
        tmpFilePath = '/data/local/tmp/' + uuid()
      }
    }

    const device = await client.getDevice(deviceId)
    const transfer = await device.push(src, tmpFilePath || dest)

    const id = uuid()
    window.sendTo(
      'main',
      'startTransfer',
      id,
      TransferType.Upload,
      src,
      dest,
      stat.size
    )

    return new Promise((resolve, reject) => {
      const cleanup = async (err?: any) => {
        if (tmpFilePath) {
          await fileShell(deviceId, 'cp', tmpFilePath, dest)
          deleteFile(deviceId, tmpFilePath)
        }
        fileSemaphore.signal()
        window.sendTo('main', 'finishTransfer', id)
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }
      transfer.on('end', () => cleanup())
      transfer.on(
        'progress',
        throttle(({ bytesTransferred }) => {
          window.sendTo('main', 'updateTransfer', id, bytesTransferred)
        }, 500)
      )
      transfer.on('error', (err) => cleanup(err))
    })
  }
}

const moveFile: IpcMoveFile = async function (deviceId, src, dest) {
  await fileShell(deviceId, 'mv', src, dest)
}

const readDir: IpcReadDir = async function (deviceId, path) {
  if (startWith(path, '/data/') && !startWith(path, '/data/local/tmp/')) {
    if (!(await isRooted(deviceId))) {
      return readDataDir(deviceId, path)
    }
  }

  const device = await client.getDevice(deviceId)
  const files: any[] = await device.readdir(path)

  const ret: any[] = []
  for (let i = 0, len = files.length; i < len; i++) {
    const file = files[i]
    const item: IFile = {
      name: file.name,
      directory: !file.isFile(),
      mtime: new Date(file.mtimeMs),
      mode: file.mode,
    }

    if (!item.directory) {
      item.size = file.size
      const ext = splitPath(file.name).ext
      item.mime = mime(ext.slice(1))
    }

    ret.push(item)
  }

  return ret
}

async function readDataDir(deviceId: string, path: string) {
  if (startWith(path, '/data/app/')) {
    return readDataAppDir(deviceId, path)
  } else if (startWith(path, '/data/data/')) {
    return readDataDataDir(deviceId, path)
  }

  const stat = await statFile(deviceId, '/data')

  if (path === '/data/local/') {
    return [
      {
        name: 'tmp',
        directory: true,
        mtime: stat.mtime,
        mode: stat.mode,
        size: stat.size,
      },
    ]
  }

  return map(['data', 'app', 'local'], (name) => {
    return {
      name,
      directory: true,
      mtime: stat.mtime,
      mode: stat.mode,
      size: stat.size,
    }
  })
}

async function readDataAppDir(deviceId: string, path: string) {
  const packages = await shell(deviceId, 'pm list packages -f')
  const prefix = `package:${path}`
  const lines = filter(
    packages.split('\n'),
    (line) => trim(line) !== '' && contain(line, prefix)
  )
  const paths = map(lines, (line) => line.slice(prefix.length).split('/'))
  const stat = await statFile(deviceId, '/data')
  const ret: any[] = []
  for (let i = 0, len = paths.length; i < len; i++) {
    const segments = paths[i]
    if (segments.length > 1) {
      ret.push({
        name: segments[0],
        directory: true,
        mtime: stat.mtime,
        mode: stat.mode,
        size: stat.size,
      })
    } else {
      if (contain(segments[0], '.apk')) {
        const name = segments[0].split('.apk')[0] + '.apk'
        const stat = await statFile(deviceId, path + name)
        ret.push({
          name,
          directory: false,
          mtime: stat.mtime,
          mode: stat.mode,
          size: stat.size,
        })
      }
    }
  }

  return ret
}

async function readDataDataDir(deviceId: string, path: string) {
  const stat = await statFile(deviceId, '/data')
  if (path === '/data/data/') {
    const packages = await getPackages(deviceId)
    return map(packages, (pkg) => {
      return {
        name: pkg,
        directory: true,
        mtime: stat.mtime,
        mode: stat.mode,
        size: stat.size,
      }
    })
  }

  const ls = await fileShell(deviceId, `ls -al`, path)
  if (!contain(ls, 'not debuggable')) {
    const ret: any[] = []
    each(ls.split('\n'), (line) => {
      const item = parseLsLine(line)
      if (item) {
        ret.push(item)
      }
    })
    return ret
  }

  return []
}

const regLsLine =
  /^([drwxs-]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.+)$/
function parseLsLine(line: string) {
  line = trim(line)
  const match = line.match(regLsLine)
  if (!match) {
    return null
  }
  const name = match[8]
  if (name === '.' || name === '..') {
    return
  }
  return {
    name,
    directory: match[1][0] === 'd',
    mtime: new Date(`${match[6]} ${match[7]}`),
    mode: match[1],
    size: parseInt(match[5], 10),
  }
}

// §4-fix [CVE-AYA-2] — paths were interpolated with DOUBLE quotes, which
// POSIX shells still expand `$VAR`, `$(cmd)`, and backticks within. A path
// like `/sdcard/$(id).txt` would have the substitution executed device-
// side. Single-quoted POSIX form (via `devShq`) suppresses every form of
// expansion. The exception is `'` itself, which we encode with the
// standard close-reopen pattern `'\''`.
function devShq(s: string): string {
  if (/^[A-Za-z0-9_./@:+-]+$/.test(s)) return s
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// Android package-name regex matches the live-inspector validator
// (validate.ts). Used here to verify the `<pkg>` segment extracted from
// a `/data/data/<pkg>/...` path before splicing it into a shell command.
const PATH_PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/

async function fileShell(
  deviceId: string,
  cmd: string,
  path: string,
  dest?: string
) {
  if (
    startWith(path, '/data/data/') ||
    (dest && startWith(dest, '/data/data/'))
  ) {
    if (!(await isRooted(deviceId))) {
      let segments: string[] = []
      if (dest && startWith(dest, '/data/data/')) {
        segments = dest.replace('/data/data/', '').split('/')
      } else {
        segments = path.replace('/data/data/', '').split('/')
      }
      const pkg = segments[0]
      // §4-fix [CVE-AYA-2] — `pkg` was interpolated raw into the run-as
      // command. If a caller supplied path = "/data/data/$(id)/x", `pkg`
      // became `$(id)` and the device shell substituted it. Validate
      // against the same regex `validate.ts` uses for inspector tools.
      if (!PATH_PKG_RE.test(pkg) || pkg.length > 255) {
        throw new Error(`invalid /data/data/<pkg> segment: ${pkg}`)
      }
      return shell(
        deviceId,
        `run-as ${pkg} ${cmd} ${devShq(path)}${dest ? ` ${devShq(dest)}` : ''}`
      )
    }
  }

  return shell(deviceId, `${cmd} ${devShq(path)}${dest ? ` ${devShq(dest)}` : ''}`)
}

const statFile: IpcStatFile = async function (deviceId, path) {
  if (startWith(path, '/data/data/')) {
    if (!(await isRooted(deviceId))) {
      const ls = await fileShell(deviceId, 'ls -ld', path)
      const item = parseLsLine(trim(ls))
      if (!item) {
        throw new Error(`Failed to stat file: ${path}`)
      }
      return {
        size: item.size,
        mtime: item.mtime,
        directory: item.directory,
        mode: item.mode,
      }
    }
  }

  const device = await client.getDevice(deviceId)
  const stat = await device.stat(path)

  return {
    size: stat.size,
    mtime: new Date(stat.mtimeMs),
    directory: !stat.isFile(),
    mode: stat.mode,
  }
}

// MCP-facing surface — see adb.ts. `openFile` is omitted because it launches
// the host's default GUI viewer, which makes no sense over an MCP transport.
export const fileApi = {
  readDir,
  statFile,
  pullFile,
  pushFile,
  createDir,
  deleteFile,
  deleteDir,
  moveFile,
}

export async function init(c: Client) {
  client = c

  handleEvent('pullFile', pullFile)
  handleEvent('pushFile', pushFile)
  handleEvent('readDir', readDir)
  handleEvent('openFile', openFile)
  handleEvent('deleteFile', deleteFile)
  handleEvent('deleteDir', deleteDir)
  handleEvent('createDir', createDir)
  handleEvent('moveFile', moveFile)
  handleEvent('statFile', statFile)
}
