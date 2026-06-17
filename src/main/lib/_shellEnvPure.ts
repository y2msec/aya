// Pure helpers extracted from `shellEnv.ts` so tests can import them
// without dragging in `share/common/log` (which uses Vite's
// `import.meta.env`).

export function parseEnv(out: string, nulDelimited: boolean): Record<string, string> {
  const entries = out.split(nulDelimited ? '\0' : '\n')
  const env: Record<string, string> = {}
  for (const e of entries) {
    if (!e) continue
    const eq = e.indexOf('=')
    if (eq < 0) continue
    const key = e.slice(0, eq)
    const value = e.slice(eq + 1)
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) continue
    env[key] = value
  }
  return env
}

export function shouldLoadShellEnv(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false
  if (env.TERM) return false
  return true
}
