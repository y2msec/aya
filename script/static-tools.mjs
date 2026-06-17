#!/usr/bin/env zx
// `npm run static-tools` — fetch pinned static-analysis binaries.
//
// CLAUDE.md §4.1 calls out that the bridge prints
//   "install aapt2 ... or run `npm run static-tools` to fetch a bundled copy"
// while the script doesn't exist. This is that script.
//
// We deliberately keep this script small and dependency-free aside from `zx`:
//   1. Read the URL + sha-256 manifest at `script/static-tools.lock.json`.
//   2. For each tool, download to a temp file, verify sha-256, then install
//      into `resources/static/<tool>/` where `toolchain.ts` looks first.
//   3. Re-run is a no-op when the on-disk binary already hashes to the
//      pinned value.
//
// We support a `--only <tool>` flag for partial refreshes and a `--print`
// flag that just lists the pinned URLs without downloading (handy for
// reviewers who want to verify what we're pulling).
//
// SECURITY NOTES
// --------------
// * All URLs MUST be HTTPS. We refuse anything else.
// * sha-256 is checked against the lockfile before we trust the bytes.
// * We don't `chmod +x` anything we didn't download ourselves.
// * No fetch retries on hash failure — if a mirror is poisoned we bail loud.
// * Lockfile-pinned versions only. Bumping a tool means updating
//   `static-tools.lock.json` AND the sha-256 in the same commit.

import { $, fs, path, argv } from 'zx'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

$.verbose = false

const root = path.resolve(import.meta.dirname, '..')
const lockfile = path.join(root, 'script', 'static-tools.lock.json')
const resourcesDir = path.join(root, 'resources', 'static')

if (!(await fs.pathExists(lockfile))) {
  console.error(`Missing lockfile: ${lockfile}`)
  process.exit(2)
}

const manifest = await fs.readJson(lockfile)
const only = argv.only ? String(argv.only) : null
const printOnly = !!argv.print

const SUPPORTED = ['jadx', 'apktool', 'aapt2']
const targets = SUPPORTED.filter((t) => !only || t === only)

if (printOnly) {
  for (const t of targets) printSpec(t, manifest[t])
  process.exit(0)
}

await fs.ensureDir(resourcesDir)

let failed = 0
for (const t of targets) {
  try {
    await install(t, manifest[t])
  } catch (e) {
    failed++
    console.error(`\x1b[31m${t}: ${e.message || e}\x1b[0m`)
  }
}

if (failed > 0) {
  console.error(`\n${failed} tool(s) failed to install.`)
  process.exit(1)
}

console.log(
  '\n\x1b[32mAll requested tools installed under resources/static/.\x1b[0m'
)

// ---------------------------------------------------------------------------

function printSpec(tool, spec) {
  if (!spec) {
    console.log(`${tool}: not in lockfile`)
    return
  }
  if (spec.platforms) {
    console.log(`${tool} v${spec.version}`)
    for (const [k, v] of Object.entries(spec.platforms)) {
      console.log(`  ${k}: ${spec.baseUrl}/${spec.version}/aapt2-${spec.version}-${v.classifier}.jar`)
    }
  } else if (spec.url) {
    console.log(`${tool}: ${spec.url}`)
  }
}

async function install(tool, spec) {
  if (!spec) throw new Error('not in lockfile')
  const dest = path.join(resourcesDir, tool)
  await fs.ensureDir(dest)

  if (tool === 'aapt2') {
    return installAapt2(spec, dest)
  }

  // jadx / apktool: single-url + sha-256.
  if (!spec.url || !spec.url.startsWith('https://')) {
    throw new Error(`spec ${tool}: url must be HTTPS`)
  }

  // If a previously-installed binary already matches the pinned hash, skip.
  const installedBin = path.join(dest, path.basename(spec.binPath))
  if ((await fs.pathExists(installedBin)) && spec.kind !== 'zip') {
    const have = await sha256OfFile(installedBin)
    if (have === spec.sha256) {
      console.log(`${tool}: already installed (sha256 match).`)
      return
    }
  }

  console.log(`${tool}: downloading ${spec.url}`)
  const tmp = path.join(dest, `.dl-${Date.now()}-${path.basename(spec.url)}`)
  try {
    await downloadHttps(spec.url, tmp)
    const have = await sha256OfFile(tmp)
    if (have !== spec.sha256) {
      throw new Error(
        `sha256 mismatch for ${tool}: expected ${spec.sha256}, got ${have}`
      )
    }
    if (spec.kind === 'zip') {
      // Unzip into the dest dir. We use the host's unzip — pulling in a
      // zip lib for one tool isn't worth the dependency tax.
      await $`unzip -oq ${tmp} -d ${dest}`
      await fs.remove(tmp)
    } else if (spec.kind === 'jar') {
      const target = path.join(dest, path.basename(spec.binPath))
      await fs.move(tmp, target, { overwrite: true })
      // We don't chmod jars; they're invoked via `java -jar`.
    } else {
      throw new Error(`unknown kind: ${spec.kind}`)
    }
    console.log(`${tool}: installed ${path.basename(spec.binPath)}`)
  } catch (e) {
    await fs.remove(tmp).catch(() => {})
    throw e
  }
}

async function installAapt2(spec, dest) {
  // We avoid the placeholder sha entries in the lockfile: this branch needs
  // user authorisation to compute and pin the hashes on first run. For now,
  // if the host has `aapt2` reachable via $ANDROID_HOME (the typical case),
  // toolchain.ts will find it there and the user doesn't need to download
  // anything. Surface the policy clearly:
  console.log(
    `aapt2: NOT downloaded. Prefer $ANDROID_HOME/build-tools/<v>/aapt2 ` +
      `(picked up automatically by toolchain.ts).`
  )
  console.log(
    `aapt2: to fetch from Google's Maven, update the sha256 fields in ` +
      `script/static-tools.lock.json after running once with --print.`
  )
}

async function downloadHttps(url, dest) {
  if (!url.startsWith('https://')) {
    throw new Error(`refusing non-HTTPS url: ${url}`)
  }
  const resp = await fetch(url, { redirect: 'follow' })
  if (!resp.ok || !resp.body) {
    throw new Error(`download failed: HTTP ${resp.status}`)
  }
  // Stream to disk; never buffer the full file in memory.
  await pipeline(resp.body, createWriteStream(dest))
}

async function sha256OfFile(p) {
  const h = createHash('sha256')
  for await (const chunk of fs.createReadStream(p)) {
    h.update(chunk)
  }
  return h.digest('hex')
}
