// Shell-env loader — pure-parser + platform-detection tests.
//
// We don't unit-test `loadShellEnv` end-to-end here because that would
// spawn a real shell and depend on the test runner's environment. The
// integration smoke test is "open the app from Finder on macOS, confirm
// `aapt2` resolves" — performed manually.

import assert from 'node:assert/strict'
import { parseEnv, shouldLoadShellEnv } from '../_shellEnvPure'

// ---- parseEnv with NUL delimiter ------------------------------------------

{
  const out = 'PATH=/usr/local/bin:/usr/bin\0ANDROID_HOME=/home/u/sdk\0FOO=bar\0'
  const env = parseEnv(out, true)
  assert.equal(env.PATH, '/usr/local/bin:/usr/bin')
  assert.equal(env.ANDROID_HOME, '/home/u/sdk')
  assert.equal(env.FOO, 'bar')
}

// ---- parseEnv with newline delimiter -------------------------------------

{
  const out = 'PATH=/usr/bin\nJAVA_HOME=/opt/java\n'
  const env = parseEnv(out, false)
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.JAVA_HOME, '/opt/java')
}

// ---- parseEnv refuses non-identifier keys --------------------------------

{
  // `bash` exports function definitions as `BASH_FUNC_xx%%=() { ... }`.
  // Our regex must reject these so we don't try to merge them.
  const out = 'BASH_FUNC_x%%=() { :; }\0NORMAL=value\0'
  const env = parseEnv(out, true)
  assert.equal(env.NORMAL, 'value')
  assert.ok(!('BASH_FUNC_x%%' in env), 'function-export key must be skipped')
}

// ---- parseEnv handles values that contain `=` ----------------------------

{
  // Real example: KUBECONFIG sometimes carries `=` in path-like values.
  const out = 'KUBECONFIG=path=with=equals\0'
  const env = parseEnv(out, true)
  assert.equal(env.KUBECONFIG, 'path=with=equals')
}

// ---- parseEnv handles multi-line values when NUL-delimited ---------------

{
  const out = 'PROMPT=multi\nline\nvalue\0PATH=/x\0'
  const env = parseEnv(out, true)
  assert.equal(env.PROMPT, 'multi\nline\nvalue')
  assert.equal(env.PATH, '/x')
}

// ---- parseEnv ignores empty entries / lines without `=` -----------------

{
  const out = '\0=value\0KEY\0OK=yes\0'
  const env = parseEnv(out, true)
  assert.equal(env.OK, 'yes')
  // No `=value` (no key)
  assert.ok(!('' in env))
  // No `KEY` (no `=`)
  assert.ok(!('KEY' in env))
}

// ---- shouldLoadShellEnv platform/launch detection -----------------------

{
  // On macOS/Linux without TERM → load.
  if (process.platform === 'darwin' || process.platform === 'linux') {
    assert.equal(shouldLoadShellEnv({ TERM: undefined } as any), true)
    // With TERM set (terminal launch / npm start) → skip.
    assert.equal(shouldLoadShellEnv({ TERM: 'xterm-256color' } as any), false)
  }
  // On any non-macOS-non-Linux platform → skip regardless of TERM.
  // We can only assert this directly if the test runs there, but the
  // function's first branch covers it.
}

console.log('shellEnv parsers + detection: all cases passed ✓')
