// §6.3 — App database inspector.
//
// Three MCP tools land here:
//   aya_db_list({pkg})           — list `*.db`/`*.sqlite` under
//                                  /data/data/<pkg>/databases/
//   aya_db_schema({pkg, dbName}) — tables / columns / indices / rowCount
//   aya_db_query({pkg, dbName, sql, maxRows?})
//                                — execute SELECT / EXPLAIN / PRAGMA only
//
// SECURITY-CRITICAL: the SQL parser refuses anything that isn't SELECT,
// EXPLAIN, or PRAGMA. We don't pretend to be a full SQL parser — we look
// at the leading keyword (after stripping comments + whitespace) and
// refuse anything else. We additionally refuse multi-statement input
// (semicolons inside string literals are tolerated; semicolons outside
// strings end the allowed statement).
//
// PARAMETER BINDING: caller may pass `params`. We pass them through to
// sqlite3 via `-cmd ".parameter set :name 'value'"` rather than building
// a SQL literal — sqlite3 only treats `:name` / `@name` / `$name` /
// `?` placeholders, so string concatenation is structurally impossible
// in our call path.
//
// ACCESS: rooted device → direct read; debuggable app → run-as; otherwise
// `sandbox_blocked` reason from §5. We don't implement the adb-backup
// fallback for DBs (out of scope; backup format is too messy to extract
// SQLite reliably from).

import path from 'node:path'
import fs from 'fs-extra'
import { execFile as _execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { shell, isRooted, spawnAdb } from './base'
import { assertValidDeviceId, assertValidPackage } from './inspector/validate'
import { ayaError, ErrorKinds } from '../errors'
import { getUserDataPath } from 'share/main/lib/util'
import { isReadOnlySql, sqlHasTopLevelLimit } from './_sqlAllowlist'
export { isReadOnlySql, sqlHasTopLevelLimit }

const execFile = promisify(_execFile)

const DB_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/

function assertValidDbName(n: string): void {
  if (!DB_NAME_RE.test(n)) {
    throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_db_query', `invalid dbName: ${n}`)
  }
  if (n.includes('..')) {
    throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_db_query', `invalid dbName: ${n}`)
  }
}

export interface IDbInfo {
  name: string
  /** Full on-device path. */
  path: string
  sizeBytes: number
  walMode?: boolean
}

export interface IDbSchema {
  tables: Array<{
    name: string
    columns: Array<{ name: string; type: string; notNull: boolean; pk: boolean }>
    indices: string[]
    rowCount: number
  }>
  views: string[]
  triggers: string[]
}

export interface IDbQueryResult {
  columns: string[]
  rows: Array<Record<string, string | number | null>>
  truncated: boolean
}

async function accessLadder(deviceId: string, pkg: string): Promise<'rooted' | 'run-as' | null> {
  if (await isRooted(deviceId)) return 'rooted'
  // Verify run-as works.
  const out = await shell(
    deviceId,
    `run-as ${pkg} ls /data/data/${pkg} 2>&1; echo __aya_rc__=$?`
  )
  if (/run-as: package not debuggable/i.test(out)) return null
  if (/run-as: unknown package/i.test(out)) return null
  if (/__aya_rc__=0/.test(out)) return 'run-as'
  return null
}

export async function listDbs(deviceId: string, pkg: string): Promise<IDbInfo[]> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  const access = await accessLadder(deviceId, pkg)
  if (!access) {
    throw ayaError(
      ErrorKinds.SANDBOX_BLOCKED,
      'aya_db_list',
      'cannot access databases dir',
      [
        'Build a debuggable variant of the app for inspection.',
        'Or use a rooted device / userdebug emulator.',
      ]
    )
  }
  const inner = `ls -1 /data/data/${pkg}/databases 2>/dev/null`
  const cmd = access === 'rooted' ? inner : `run-as ${pkg} ${inner}`
  const out = await shell(deviceId, cmd)
  const names = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\.(db|sqlite|sqlite3)$/i.test(l))
    .filter((l) => !l.endsWith('-journal') && !l.endsWith('-wal') && !l.endsWith('-shm'))
  const out2: IDbInfo[] = []
  for (const n of names) {
    const statCmd = access === 'rooted'
      ? `stat -c %s /data/data/${pkg}/databases/${n} 2>/dev/null`
      : `run-as ${pkg} stat -c %s /data/data/${pkg}/databases/${n} 2>/dev/null`
    const size = parseInt((await shell(deviceId, statCmd)).trim(), 10) || 0
    const wal = (await shell(deviceId, access === 'rooted'
      ? `ls /data/data/${pkg}/databases/${n}-wal 2>/dev/null`
      : `run-as ${pkg} ls /data/data/${pkg}/databases/${n}-wal 2>/dev/null`)).trim()
    out2.push({
      name: n,
      path: `/data/data/${pkg}/databases/${n}`,
      sizeBytes: size,
      walMode: !!wal,
    })
  }
  return out2
}

/**
 * Copy the requested DB (and any -wal / -shm sidecars) to the host so we
 * can run the host's `sqlite3` against it. We always copy to a fresh
 * tempdir so concurrent calls don't interfere.
 */
async function fetchDbToHost(
  deviceId: string,
  pkg: string,
  dbName: string,
  access: 'rooted' | 'run-as'
): Promise<{ host: string; cleanup: () => Promise<void> }> {
  assertValidDbName(dbName)
  const tmp = getUserDataPath(path.join('db-cache', deviceId, pkg, String(Date.now())))
  await fs.ensureDir(tmp)
  const remote = `/data/data/${pkg}/databases/${dbName}`
  if (access === 'run-as') {
    // run-as can't be piped through `adb pull` directly; cat to host tmp.
    for (const sfx of ['', '-wal', '-shm']) {
      const out = await shell(
        deviceId,
        `run-as ${pkg} cat ${remote}${sfx} 2>/dev/null | base64`
      )
      const buf = Buffer.from(out.replace(/\s+/g, ''), 'base64')
      if (buf.length === 0 && sfx !== '') continue
      if (buf.length === 0 && sfx === '') {
        await fs.remove(tmp).catch(() => {})
        throw ayaError(
          ErrorKinds.BAD_REQUEST,
          'aya_db_query',
          `database not found: ${dbName}`
        )
      }
      await fs.writeFile(path.join(tmp, dbName + sfx), buf)
    }
  } else {
    // Rooted: `adb pull` the file. The sidecars may not exist; ignore failures.
    for (const sfx of ['', '-wal', '-shm']) {
      const dest = path.join(tmp, dbName + sfx)
      const { code } = await spawnAdb(['-s', deviceId, 'pull', remote + sfx, dest])
      if (code !== 0 && sfx === '') {
        await fs.remove(tmp).catch(() => {})
        throw ayaError(
          ErrorKinds.BAD_REQUEST,
          'aya_db_query',
          `database not found: ${dbName}`
        )
      }
    }
  }
  return {
    host: path.join(tmp, dbName),
    cleanup: async () => {
      await fs.remove(tmp).catch(() => {})
    },
  }
}

async function ensureSqlite3(): Promise<string> {
  // Use the host's sqlite3 — every major dev OS ships one. Adding a
  // bundled binary for this one tool would bloat the installer.
  try {
    const { stdout } = await execFile(
      process.platform === 'win32' ? 'where' : 'which',
      ['sqlite3']
    )
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    if (first) return first
  } catch {
    /* fallthrough */
  }
  throw ayaError(
    ErrorKinds.TOOL_MISSING,
    'aya_db_query',
    'sqlite3 not found on PATH',
    ['Install sqlite3 (e.g. `brew install sqlite`, `apt install sqlite3`).']
  )
}

export async function getDbSchema(
  deviceId: string,
  pkg: string,
  dbName: string
): Promise<IDbSchema> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  assertValidDbName(dbName)
  const access = await accessLadder(deviceId, pkg)
  if (!access) {
    throw ayaError(ErrorKinds.SANDBOX_BLOCKED, 'aya_db_schema', 'cannot read database')
  }
  const sqlite = await ensureSqlite3()
  const { host, cleanup } = await fetchDbToHost(deviceId, pkg, dbName, access)
  try {
    // List tables / views / triggers via sqlite_master.
    const { stdout: tablesOut } = await execFile(sqlite, [
      host,
      "-json",
      "SELECT name, type FROM sqlite_master WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ])
    const meta: Array<{ name: string; type: string }> = tablesOut.trim() ? JSON.parse(tablesOut) : []
    const tables = meta.filter((m) => m.type === 'table')
    const views = meta.filter((m) => m.type === 'view').map((m) => m.name)
    const triggers = meta.filter((m) => m.type === 'trigger').map((m) => m.name)
    const tableInfos: IDbSchema['tables'] = []
    for (const t of tables) {
      const { stdout: cols } = await execFile(sqlite, [
        host,
        '-json',
        `PRAGMA table_info(${quoteIdent(t.name)})`,
      ])
      const colMeta: Array<{ name: string; type: string; notnull: number; pk: number }> = cols.trim() ? JSON.parse(cols) : []
      const { stdout: idx } = await execFile(sqlite, [
        host,
        '-json',
        `PRAGMA index_list(${quoteIdent(t.name)})`,
      ])
      const idxMeta: Array<{ name: string }> = idx.trim() ? JSON.parse(idx) : []
      const { stdout: rowCntOut } = await execFile(sqlite, [
        host,
        '-cmd',
        '.headers off',
        `SELECT COUNT(*) FROM ${quoteIdent(t.name)}`,
      ])
      tableInfos.push({
        name: t.name,
        columns: colMeta.map((c) => ({
          name: c.name,
          type: c.type,
          notNull: !!c.notnull,
          pk: !!c.pk,
        })),
        indices: idxMeta.map((i) => i.name),
        rowCount: parseInt(rowCntOut.trim(), 10) || 0,
      })
    }
    return { tables: tableInfos, views, triggers }
  } finally {
    await cleanup()
  }
}

export async function dbQuery(
  deviceId: string,
  pkg: string,
  dbName: string,
  sql: string,
  opts: { maxRows?: number; params?: Record<string, string | number | null> } = {}
): Promise<IDbQueryResult> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  assertValidDbName(dbName)
  if (typeof sql !== 'string' || sql.length === 0 || sql.length > 64 * 1024) {
    throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_db_query', 'sql is required and ≤ 64 KiB')
  }
  if (!isReadOnlySql(sql)) {
    throw ayaError(
      ErrorKinds.BAD_REQUEST,
      'aya_db_query',
      'only SELECT / EXPLAIN / PRAGMA / WITH ... SELECT are permitted',
      ['Rewrite the query to avoid INSERT / UPDATE / DELETE / DDL.']
    )
  }
  const maxRows = Math.max(1, Math.min(10_000, Math.floor(opts.maxRows ?? 1000)))
  const access = await accessLadder(deviceId, pkg)
  if (!access) {
    throw ayaError(ErrorKinds.SANDBOX_BLOCKED, 'aya_db_query', 'cannot read database')
  }
  const sqlite = await ensureSqlite3()
  const { host, cleanup } = await fetchDbToHost(deviceId, pkg, dbName, access)
  try {
    const args = [host, '-json', '-readonly']
    // Set parameter bindings via .parameter set — sqlite3 will only resolve
    // them where the SQL has placeholders (:name / @name / $name), so this
    // is structurally safe from concatenation.
    for (const [k, v] of Object.entries(opts.params || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) {
        throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_db_query', `bad param name: ${k}`)
      }
      args.push('-cmd', `.parameter set :${k} ${quoteSqlValue(v)}`)
    }
    // §3-fix — Append a guard LIMIT so a `SELECT *` against a huge table
    // doesn't pull billions of rows into the host. We only do this when
    // the user didn't already specify a LIMIT (case-insensitive token
    // search outside string literals — see `sqlHasTopLevelLimit`). PRAGMA
    // statements never want a trailing LIMIT either; skip them.
    const stripped = sql.trim().replace(/;\s*$/, '')
    const isPragma = /^PRAGMA\b/i.test(stripped)
    const needsGuard = !isPragma && !sqlHasTopLevelLimit(stripped)
    args.push(needsGuard ? `${stripped}\nLIMIT ${maxRows + 1}` : stripped)
    const { stdout } = await execFile(sqlite, args, { maxBuffer: 64 * 1024 * 1024 })
    const all: Array<Record<string, string | number | null>> = stdout.trim()
      ? JSON.parse(stdout)
      : []
    const truncated = all.length > maxRows
    const rows = truncated ? all.slice(0, maxRows) : all
    const columns = rows.length ? Object.keys(rows[0]) : []
    return { columns, rows, truncated }
  } finally {
    await cleanup()
  }
}

function quoteIdent(s: string): string {
  return '"' + s.replace(/"/g, '""') + '"'
}


function quoteSqlValue(v: string | number | null): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw ayaError(ErrorKinds.BAD_REQUEST, 'aya_db_query', 'non-finite number')
    return String(v)
  }
  return "'" + String(v).replace(/'/g, "''") + "'"
}

export const dbApi = {
  listDbs,
  getDbSchema,
  dbQuery,
}
