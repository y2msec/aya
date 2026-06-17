// Phase 3 — Side streams shared types.
//
// Every stream module exports a single `start(ctx)` function that returns
// a teardown callback. The caller (Session) is responsible for storing
// that teardown and invoking it on `disable()` / `destroy()` so we never
// leak adb shell sub-processes or polling timers.
//
// Streams emit synthetic `IInspectorEvent` rows via `ctx.emit(...)`. The
// session attaches monotonic ids and timestamps to each event before
// appending it to the ring buffer, so the stream code itself never has
// to care about those fields.

import type { Client } from '@devicefarmer/adbkit'
import type { IInspectorEvent, InspectorEventType } from 'common/types'

/**
 * Subset of fields a side stream emits. `id` and `ts` are filled in by
 * the session itself; `pid` defaults to `-1` (the event did not come from
 * a single process) when omitted.
 */
export type StreamEvent = Omit<IInspectorEvent, 'id' | 'ts' | 'pid'> &
  Partial<Pick<IInspectorEvent, 'pid'>> & { type: InspectorEventType }

/**
 * Per-session context passed to every stream's `start()`. Streams use
 * `ctx.shell` rather than reaching into the inspector module directly to
 * keep the inversion clean for unit tests.
 */
export interface StreamContext {
  client: Client
  deviceId: string
  /** Optional package filter the session was started with. */
  pkg: string | undefined
  /** Per-stream logger child. */
  log: (msg: string, ...rest: unknown[]) => void
  /** Emit one event into the session ring buffer. */
  emit: (ev: StreamEvent) => void
  /** Run an adb shell command and return its stdout as a single string. */
  shell: (cmd: string) => Promise<string>
  /** True when the adb shell is running as uid=0. */
  isRooted: () => Promise<boolean>
}

/**
 * Standard shape every stream module conforms to: it knows how to start
 * itself and hands back a teardown. The teardown MUST be idempotent — the
 * session may invoke it both on explicit `disable()` and on full
 * `destroy()`.
 */
export type StreamStart = (
  ctx: StreamContext
) => Promise<() => void> | (() => void)
