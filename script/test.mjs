#!/usr/bin/env zx
// Test runner. Discovers every `*.test.ts` under `src/**/__tests__/` and
// executes them via `tsx`. Failures abort with the runner's exit code so
// CI can gate on `npm run test`.
//
// Why not a full test framework: the existing tests use `node:assert` with
// no describe/it scaffolding (see `src/main/lib/adb/inspector/__tests__/`).
// Bringing in Vitest/Jest would add ~50 MB and a new config surface for no
// gain at the current scale. `node --test` would be ideal but the project
// targets Node 18 (.github/workflows/build.yml), which predates the
// reliable --test surface for TS-from-imports.

import { $, fs, glob, path } from 'zx'

$.verbose = false

const root = path.resolve(import.meta.dirname, '..')

const patterns = [
  'src/**/__tests__/*.test.ts',
  // Future home for static-tool tests:
  'src/main/lib/static/__tests__/*.test.ts',
]

const files = []
for (const p of patterns) {
  const matches = await glob(p, { cwd: root, absolute: true })
  files.push(...matches)
}
files.sort()

if (files.length === 0) {
  console.log('No test files found.')
  process.exit(0)
}

// Confirm tsx is available before we try to invoke it.
const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx')
if (!(await fs.pathExists(tsxBin))) {
  console.error(
    'tsx not installed. Run `npm i` (after this change pulls tsx into devDependencies).'
  )
  process.exit(2)
}

console.log(`Running ${files.length} test file(s)…\n`)

let failed = 0
for (const file of files) {
  const rel = path.relative(root, file)
  process.stdout.write(`\x1b[1m${rel}\x1b[0m\n`)
  try {
    // tsx supports the tsconfig path aliases AYA uses (`share/...`,
    // `common/...`) via the project's tsconfig.json. We pass `--no-warnings`
    // so node's ExperimentalWarning chatter doesn't spam the test output.
    await $({ cwd: root, stdio: 'inherit' })`node --no-warnings --import tsx ${file}`
  } catch (e) {
    failed++
  }
}

if (failed > 0) {
  console.error(`\n\x1b[31m${failed} test file(s) failed.\x1b[0m`)
  process.exit(1)
} else {
  console.log('\n\x1b[32mAll test files passed.\x1b[0m')
}
