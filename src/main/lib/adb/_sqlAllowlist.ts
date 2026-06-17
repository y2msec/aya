// Pure SQL-allowlist helpers extracted from `db.ts` so tests can import
// without dragging in `./base` / fs-extra / promisified execFile. The
// allow-list refuses anything that isn't SELECT / EXPLAIN / PRAGMA /
// WITH ... SELECT.

export function isReadOnlySql(sql: string): boolean {
  if (typeof sql !== 'string') return false
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/^\s+/, '')
  // Remove a single trailing semicolon (with optional whitespace) — any
  // semicolon elsewhere ends the first statement and starts another, which
  // we refuse.
  const body = stripped.replace(/;+\s*$/, '')
  // Inside a single-quoted string a `;` is fine. We scan the body and
  // ensure no top-level `;` appears outside a string literal.
  if (hasTopLevelSemicolon(body)) return false
  const first = body.match(/^(SELECT|EXPLAIN|PRAGMA|WITH)\b/i)
  return !!first
}

function hasTopLevelSemicolon(s: string): boolean {
  let inStr: '"' | "'" | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    const n = s[i + 1]
    if (inStr) {
      if (c === inStr && n === inStr) { i++; continue }
      if (c === inStr) inStr = null
      continue
    }
    if (c === "'" || c === '"') {
      inStr = c as '"' | "'"
      continue
    }
    if (c === ';') return true
  }
  return false
}

export function sqlHasTopLevelLimit(sql: string): boolean {
  let inStr: '"' | "'" | null = null
  let inLineComment = false
  let inBlockComment = false
  let i = 0
  let prevTokenChar = ''
  while (i < sql.length) {
    const c = sql[i]
    const n = sql[i + 1]
    if (inLineComment) {
      if (c === '\n') inLineComment = false
      i++
      continue
    }
    if (inBlockComment) {
      if (c === '*' && n === '/') { inBlockComment = false; i += 2 } else { i++ }
      continue
    }
    if (inStr) {
      if (c === inStr && n === inStr) { i += 2; continue }
      if (c === inStr) inStr = null
      i++
      continue
    }
    if (c === "'" || c === '"') { inStr = c as '"' | "'"; i++; continue }
    if (c === '-' && n === '-') { inLineComment = true; i += 2; continue }
    if (c === '/' && n === '*') { inBlockComment = true; i += 2; continue }
    if (/[lL]/.test(c) && !/[A-Za-z0-9_]/.test(prevTokenChar)) {
      const remain = sql.slice(i, i + 5)
      if (/^limit$/i.test(remain) && !/[A-Za-z0-9_]/.test(sql[i + 5] || '')) {
        return true
      }
    }
    prevTokenChar = c
    i++
  }
  return false
}
