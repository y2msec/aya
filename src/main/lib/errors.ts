// Structured error helper.
//
// CLAUDE.md §8.2 calls out that AYA returns most failures as opaque strings
// ("AYA bridge error: jadx failed (exit 1): ..."). Switching to structured
// error objects lets MCP clients (and the desktop UI) react to a typed
// `kind` instead of regex'ing English prose that can change between
// releases.
//
// Wire shape (what the bridge serialises to the response body):
//
//   {
//     error: string          // human-readable summary (legacy callers)
//     kind?: string          // stable token, e.g. "sandbox_blocked"
//     tool?: string          // which AYA tool produced this
//     detail?: unknown       // free-form structured detail
//     remediation?: string[] // human actions in suggested order
//   }
//
// Older clients only read `error`. New clients prefer `kind`. Both are
// always present when `ayaError(...)` is used.

export interface AyaErrorShape {
  /** Stable machine-readable token. See KINDS below. */
  kind: string
  /** Source tool, e.g. "aya_shell_exec". Optional but encouraged. */
  tool?: string
  /** Human-readable detail; safe to display in a toast / log. */
  detail: string
  /** Ordered list of remediation steps the user can take. */
  remediation?: string[]
}

export class AyaError extends Error {
  readonly kind: string
  readonly tool?: string
  readonly detail: string
  readonly remediation?: string[]
  /** HTTP status — set by the bridge from `kindToStatus`. */
  status?: number

  constructor(shape: AyaErrorShape) {
    super(shape.detail)
    this.name = 'AyaError'
    this.kind = shape.kind
    this.tool = shape.tool
    this.detail = shape.detail
    this.remediation = shape.remediation
  }

  toJSON(): AyaErrorShape & { error: string } {
    return {
      error: this.detail,
      kind: this.kind,
      ...(this.tool !== undefined ? { tool: this.tool } : {}),
      detail: this.detail,
      ...(this.remediation ? { remediation: this.remediation } : {}),
    }
  }
}

/** Convenience constructor. */
export function ayaError(
  kind: string,
  tool: string | undefined,
  detail: string,
  remediation?: string[]
): AyaError {
  return new AyaError({ kind, tool, detail, remediation })
}

/** Common error kinds. Not exhaustive — tools may invent their own. */
export const ErrorKinds = {
  BAD_REQUEST: 'bad_request',
  TOOL_MISSING: 'tool_missing',
  NO_DEVICE: 'no_device_connected',
  MULTIPLE_DEVICES: 'multiple_devices',
  DEVICE_NOT_FOUND: 'device_not_found',
  SANDBOX_BLOCKED: 'sandbox_blocked',
  TIMEOUT: 'timeout',
  RESOURCE_EXHAUSTED: 'resource_exhausted',
  UNSUPPORTED: 'unsupported',
  INTERNAL: 'internal',
} as const

/** Map a kind to an HTTP status for the bridge. */
export function kindToStatus(kind: string): number {
  switch (kind) {
    case ErrorKinds.BAD_REQUEST:
    case ErrorKinds.MULTIPLE_DEVICES:
      return 400
    case ErrorKinds.NO_DEVICE:
    case ErrorKinds.DEVICE_NOT_FOUND:
      return 404
    case ErrorKinds.SANDBOX_BLOCKED:
    case ErrorKinds.UNSUPPORTED:
      return 409
    case ErrorKinds.TIMEOUT:
      return 504
    case ErrorKinds.RESOURCE_EXHAUSTED:
      return 429
    case ErrorKinds.TOOL_MISSING:
      return 503
    default:
      return 500
  }
}

/**
 * If the thrown value is or wraps an `AyaError`, return it. Otherwise wrap.
 * Used by the bridge to make sure every error response has a structured
 * shape, even when an unrelated module threw a plain `Error`.
 */
export function asAyaError(e: unknown, tool?: string): AyaError {
  if (e instanceof AyaError) return e
  const msg = e instanceof Error ? e.message : String(e ?? 'unknown error')
  // Detect tool_missing:<name> tokens emitted by static/toolchain.ts so we
  // tag them correctly without forcing every caller to switch.
  const tm = /^tool_missing:([\w-]+)\b(.*)$/.exec(msg)
  if (tm) {
    return ayaError(
      ErrorKinds.TOOL_MISSING,
      tool,
      msg,
      [`Install ${tm[1]} or run \`npm run static-tools\` to fetch a bundled copy.`]
    )
  }
  // Surface "device 'X' not found" from adbkit as a typed kind so callers
  // can decide to re-probe.
  const dnf = /device '([^']+)' not found/.exec(msg)
  if (dnf) {
    return ayaError(
      ErrorKinds.DEVICE_NOT_FOUND,
      tool,
      msg,
      ['Call aya_list_devices to refresh the device list.']
    )
  }
  return ayaError(ErrorKinds.INTERNAL, tool, msg)
}
