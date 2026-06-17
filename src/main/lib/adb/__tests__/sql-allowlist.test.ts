// §3 QA — `aya_db_query` SQL allow-list and LIMIT detection.
//
// Regression for the bug where `dbQuery` appended `LIMIT N+1` even when
// the user's query already had one, and for the allow-list missing
// `WITH` (CTE) support.

import assert from 'node:assert/strict'
import { isReadOnlySql, sqlHasTopLevelLimit } from '../_sqlAllowlist'

// ---- isReadOnlySql --------------------------------------------------------

const ALLOWED = [
  'SELECT 1',
  'select * from foo',
  'SELECT * FROM foo;',
  '  \nSELECT * FROM foo',
  '-- a leading comment\nSELECT 1',
  '/* block */ SELECT 1',
  'EXPLAIN QUERY PLAN SELECT * FROM foo',
  'PRAGMA table_info(foo)',
  'WITH x AS (SELECT 1) SELECT * FROM x',
  // Semicolons inside string literals are fine.
  "SELECT 'a;b' AS s",
  'SELECT "a;b" AS s',
]
for (const sql of ALLOWED) {
  assert.equal(isReadOnlySql(sql), true, `should allow: ${sql}`)
}

const REFUSED = [
  '',
  'INSERT INTO foo VALUES (1)',
  'UPDATE foo SET a = 1',
  'DELETE FROM foo',
  'DROP TABLE foo',
  'CREATE TABLE foo (a int)',
  'ATTACH DATABASE "/etc/passwd" AS x',
  // Two statements separated by `;` outside a string.
  'SELECT 1; DELETE FROM foo',
  'SELECT 1;DROP TABLE foo',
  // Block comment hiding a second statement — still refused.
  'SELECT 1; /* nope */ DELETE FROM foo',
  // Non-string types.
  null as any,
  undefined as any,
  42 as any,
]
for (const sql of REFUSED) {
  assert.equal(isReadOnlySql(sql), false, `should refuse: ${JSON.stringify(sql)}`)
}

// ---- sqlHasTopLevelLimit --------------------------------------------------

const HAS_LIMIT = [
  'SELECT * FROM foo LIMIT 10',
  'select x from y limit 5',
  'SELECT * FROM foo  LIMIT  10',
  'SELECT * FROM foo /* c */ LIMIT 10',
  'SELECT * FROM foo LIMIT 10 OFFSET 5',
]
for (const sql of HAS_LIMIT) {
  assert.equal(sqlHasTopLevelLimit(sql), true, `should find LIMIT: ${sql}`)
}

const NO_LIMIT = [
  'SELECT * FROM foo',
  // Column literally named FILE_LIMIT — must not false-positive.
  'SELECT FILE_LIMIT FROM foo',
  // LIMIT inside a string literal — not top-level.
  "SELECT 'LIMIT' FROM foo",
  'SELECT "LIMIT 10" FROM foo',
  // LIMIT inside a line comment — not top-level.
  'SELECT * FROM foo -- LIMIT 10',
  // Block-commented LIMIT.
  'SELECT * FROM foo /* LIMIT 10 */',
]
for (const sql of NO_LIMIT) {
  assert.equal(sqlHasTopLevelLimit(sql), false, `should NOT find LIMIT: ${sql}`)
}

console.log('sql allow-list: all cases passed ✓')
