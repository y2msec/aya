// Phase 5 — Diagnostics public surface.
//
// Aggregates the three operator-triggered diagnostics (heap, method
// profile, webview) and the auto-capture subscriber (crashdump) into a
// single API + init() so `src/main/index.ts` only needs one wire-up call.

import * as heap from './heap'
import * as profile from './profile'
import * as webview from './webview'
import * as crashdump from './crashdump'
import { crashInspectApi } from './crashinspect'

export const diagApi = {
  ...heap.heapApi,
  ...profile.profileApi,
  ...webview.webviewApi,
  ...crashInspectApi,
}

export function init(): void {
  heap.init()
  profile.init()
  webview.init()
  crashdump.init()
}
