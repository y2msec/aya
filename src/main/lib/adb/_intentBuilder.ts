// Pure intent-command building extracted from `intent.ts` so tests can
// import without pulling in `./base` (Electron / adbkit). The values
// here mirror the SDK constants exactly.

export type IntentKind = 'activity' | 'broadcast' | 'service'

export type IntentExtraType =
  | 'string'
  | 'int'
  | 'long'
  | 'float'
  | 'bool'
  | 'uri'

export interface IntentExtra {
  key: string
  type: IntentExtraType
  value: string | number | boolean
}

export interface IntentDispatchRequest {
  kind: IntentKind
  target: { pkg: string; component?: string }
  action?: string
  data?: string
  type?: string
  categories?: string[]
  flags?: string[]
  extras?: IntentExtra[]
  force?: boolean
}

const COMPONENT_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+\/(\.|[A-Za-z])[A-Za-z0-9_.$]*$/
const ACTION_RE = /^[A-Za-z][A-Za-z0-9._-]{0,255}$/
const CATEGORY_RE = ACTION_RE
const FLAG_RE = /^[A-Z][A-Z0-9_]{0,63}$/
const URI_RE = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:.{0,2047}$/
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/
const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/

export function isValidPackage(p: string): boolean {
  return typeof p === 'string' && p.length <= 255 && PKG_RE.test(p)
}

export function formatComponentSpec(pkg: string, component: string): string {
  if (component.includes('/')) return component
  if (component.startsWith('.')) return `${pkg}/${component}`
  if (component.includes('.')) return `${pkg}/${component}`
  return `${pkg}/.${component}`
}

export function flagToHex(flag: string): number | null {
  const map: Record<string, number> = {
    FLAG_ACTIVITY_NEW_TASK:           0x10000000,
    FLAG_ACTIVITY_CLEAR_TOP:          0x04000000,
    FLAG_ACTIVITY_SINGLE_TOP:         0x20000000,
    FLAG_ACTIVITY_NO_HISTORY:         0x40000000,
    FLAG_ACTIVITY_CLEAR_TASK:         0x00008000,
    FLAG_ACTIVITY_NEW_DOCUMENT:       0x00080000,
    FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS: 0x00800000,
    FLAG_ACTIVITY_NO_ANIMATION:       0x00010000,
    FLAG_ACTIVITY_REORDER_TO_FRONT:   0x00020000,
    FLAG_ACTIVITY_BROUGHT_TO_FRONT:   0x00400000,
    FLAG_ACTIVITY_CLEAR_WHEN_TASK_RESET: 0x00040000,
    FLAG_ACTIVITY_LAUNCH_ADJACENT:    0x00001000,
    FLAG_ACTIVITY_MULTIPLE_TASK:      0x08000000,
    FLAG_RECEIVER_FOREGROUND:         0x10000000,
    FLAG_RECEIVER_REGISTERED_ONLY:    0x40000000,
    FLAG_RECEIVER_REPLACE_PENDING:    0x20000000,
    FLAG_RECEIVER_NO_ABORT:           0x08000000,
    FLAG_GRANT_READ_URI_PERMISSION:   0x00000001,
    FLAG_GRANT_WRITE_URI_PERMISSION:  0x00000002,
    FLAG_GRANT_PERSISTABLE_URI_PERMISSION: 0x00000040,
    FLAG_GRANT_PREFIX_URI_PERMISSION: 0x00000080,
    FLAG_DEBUG_LOG_RESOLUTION:        0x00000008,
    FLAG_EXCLUDE_STOPPED_PACKAGES:    0x00000010,
    FLAG_INCLUDE_STOPPED_PACKAGES:    0x00000020,
  }
  return Object.prototype.hasOwnProperty.call(map, flag) ? map[flag] : null
}

export class IntentBuildError extends Error {
  readonly kind: string
  readonly remediation?: string[]
  constructor(kind: string, detail: string, remediation?: string[]) {
    super(detail)
    this.kind = kind
    if (remediation) this.remediation = remediation
  }
}

export function shq(s: string): string {
  if (/^[A-Za-z0-9_./@:+-]+$/.test(s)) return s
  return `'${s.replace(/'/g, `'\\''`)}'`
}

function extraArg(x: IntentExtra): string {
  switch (x.type) {
    case 'string':
      return `--es ${shq(x.key)} ${shq(String(x.value))}`
    case 'int':
      if (!Number.isFinite(Number(x.value))) {
        throw new IntentBuildError('bad_request', `extra ${x.key}: not an int`)
      }
      return `--ei ${shq(x.key)} ${Math.trunc(Number(x.value))}`
    case 'long':
      if (!Number.isFinite(Number(x.value))) {
        throw new IntentBuildError('bad_request', `extra ${x.key}: not a long`)
      }
      return `--el ${shq(x.key)} ${Math.trunc(Number(x.value))}`
    case 'float':
      if (!Number.isFinite(Number(x.value))) {
        throw new IntentBuildError('bad_request', `extra ${x.key}: not a float`)
      }
      return `--ef ${shq(x.key)} ${Number(x.value)}`
    case 'bool':
      return `--ez ${shq(x.key)} ${x.value ? 'true' : 'false'}`
    case 'uri':
      if (!URI_RE.test(String(x.value))) {
        throw new IntentBuildError('bad_request', `extra ${x.key}: invalid uri`)
      }
      return `--eu ${shq(x.key)} ${shq(String(x.value))}`
    default:
      throw new IntentBuildError(
        'bad_request',
        `unknown extra type: ${(x as any).type}`
      )
  }
}

export function buildAmCommand(req: IntentDispatchRequest): string {
  if (!req || !req.kind) {
    throw new IntentBuildError('bad_request', 'kind required')
  }
  if (!req.target || typeof req.target.pkg !== 'string') {
    throw new IntentBuildError('bad_request', 'target.pkg required')
  }
  if (!isValidPackage(req.target.pkg)) {
    throw new IntentBuildError('bad_request', `invalid package: ${req.target.pkg}`)
  }

  let subcmd: string
  switch (req.kind) {
    case 'activity':  subcmd = 'start -W'; break
    case 'broadcast': subcmd = 'broadcast'; break
    case 'service':   subcmd = 'startservice'; break
    default:
      throw new IntentBuildError('bad_request', `unknown kind: ${req.kind}`)
  }

  const parts: string[] = [`am ${subcmd}`]

  if (req.action) {
    if (!ACTION_RE.test(req.action)) {
      throw new IntentBuildError('bad_request', `invalid action: ${req.action}`)
    }
    parts.push(`-a ${shq(req.action)}`)
  }
  if (req.data) {
    if (!URI_RE.test(req.data)) {
      throw new IntentBuildError('bad_request', 'data must be a URI (scheme:rest)')
    }
    parts.push(`-d ${shq(req.data)}`)
  }
  if (req.type) {
    if (req.type.length > 128 || /[\s;|&`$<>"'\\]/.test(req.type)) {
      throw new IntentBuildError('bad_request', `invalid mime type: ${req.type}`)
    }
    parts.push(`-t ${shq(req.type)}`)
  }
  for (const cat of req.categories ?? []) {
    if (!CATEGORY_RE.test(cat)) {
      throw new IntentBuildError('bad_request', `invalid category: ${cat}`)
    }
    parts.push(`-c ${shq(cat)}`)
  }
  let flagMask = 0
  for (const flag of req.flags ?? []) {
    if (!FLAG_RE.test(flag)) {
      throw new IntentBuildError('bad_request', `invalid flag: ${flag}`)
    }
    const v = flagToHex(flag)
    if (v == null) {
      throw new IntentBuildError('bad_request', `unknown flag: ${flag}`)
    }
    flagMask |= v
  }
  if (flagMask !== 0) {
    parts.push(`-f 0x${(flagMask >>> 0).toString(16)}`)
  }
  for (const x of req.extras ?? []) {
    if (!KEY_RE.test(x.key)) {
      throw new IntentBuildError('bad_request', `invalid extra key: ${x.key}`)
    }
    parts.push(extraArg(x))
  }
  if (req.target.component) {
    const cs = formatComponentSpec(req.target.pkg, req.target.component)
    if (!COMPONENT_RE.test(cs)) {
      throw new IntentBuildError(
        'bad_request',
        `invalid component spec: ${cs}`
      )
    }
    parts.push(`-n ${shq(cs)}`)
  } else {
    parts.push(`-p ${shq(req.target.pkg)}`)
  }
  return parts.join(' ')
}
