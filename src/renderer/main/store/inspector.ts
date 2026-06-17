// MobX store for the Inspector panel.
//
// Holds the live event ring buffer (mirrored from the main process), the
// currently chosen package + sub-tab, and the latest snapshot for the
// non-streaming tabs (Components / Stack / Prefs / Network).
//
// Live events flow over IPC: main emits 'inspectorEvent' for every parsed
// EventLog entry; we append to `events` here. The buffer is bounded so a
// busy device doesn't grow the renderer's heap unboundedly.

import { action, makeObservable, observable, runInAction } from 'mobx'
import {
  IActivityStackEntry,
  IComponents,
  IInspectorEvent,
  INetConnection,
  ISharedPrefs,
  InspectorEventType,
} from 'common/types'

const RENDERER_RING = 5000

export type InspectorTab =
  | 'events'
  | 'intents'
  | 'components'
  | 'stack'
  | 'prefs'
  | 'network'

export class Inspector {
  /** Active session id from main, or '' when not inspecting. */
  sessionId = ''
  /** Package being inspected, or '' for "all packages". */
  pkg = ''
  /** Currently visible sub-tab. */
  tab: InspectorTab = 'events'
  /** Free-form filter string applied to events / components / connections. */
  filter = ''
  /** Ring buffer of events streamed from main. */
  events: IInspectorEvent[] = []
  /** Subset of event types to keep; empty == all. */
  eventTypes: InspectorEventType[] = []

  // Snapshot data — refreshed on tab switch / pkg change / refresh button.
  components: IComponents | null = null
  stack: IActivityStackEntry[] = []
  prefs: ISharedPrefs | null = null
  network: INetConnection[] = []

  // §7 — third view of the Components sub-tab: an invocation graph
  // aggregated from the running session's event ring buffer. We keep this
  // alongside the manifest components data so the user can toggle without
  // a refetch.
  componentsView: 'manifest' | 'graph' = 'manifest'
  invocationGraph: {
    nodes: Array<{ id: string; type: string; package: string }>
    edges: Array<{
      from: string
      to: string
      via: { action?: string; kind: string }
      count: number
      tsFirst: number
      tsLast: number
    }>
  } | null = null

  loading = false

  /**
   * Package list shown in the picker. Owned here (not borrowed from the
   * Application panel) so the Inspector works even if the user never opens
   * the Application tab. Keyed implicitly by the last (deviceId, system)
   * pair we loaded for; we just refetch on any change.
   */
  packages: string[] = []
  /** True while a getPackages call is in-flight. */
  loadingPackages = false

  constructor() {
    makeObservable(this, {
      sessionId: observable,
      pkg: observable,
      tab: observable,
      filter: observable,
      events: observable.shallow,
      eventTypes: observable,
      components: observable.ref,
      stack: observable.ref,
      prefs: observable.ref,
      network: observable.ref,
      componentsView: observable,
      invocationGraph: observable.ref,
      loading: observable,
      packages: observable.shallow,
      loadingPackages: observable,
      setTab: action,
      setPkg: action,
      setFilter: action,
      clearEvents: action,
    })

    this.bindEvents()
  }

  /**
   * Fetch the installed-package list for the picker. Cheap — main caches via
   * licia/singleton, so repeated calls for the same (deviceId, system) tuple
   * are no-ops on the device side. Errors are swallowed so a transient ADB
   * hiccup doesn't permanently empty the dropdown.
   */
  loadPackages = async (deviceId: string, includeSystem = true) => {
    if (!deviceId) return
    runInAction(() => (this.loadingPackages = true))
    try {
      const list = await main.getPackages(deviceId, includeSystem)
      runInAction(() => {
        // Sort for predictable picker order; small list (~hundreds), cheap.
        this.packages = list.slice().sort()
      })
    } catch {
      runInAction(() => (this.packages = []))
    } finally {
      runInAction(() => (this.loadingPackages = false))
    }
  }

  /**
   * If no package is currently selected, pick the foreground (top-resumed)
   * one as a sensible default. This is what users almost always want — the
   * app they just launched on the device. Without this, every snapshot tab
   * shows "Pick a package" on first open, which is confusing.
   *
   * Silently no-ops if a package is already selected, no resumed activity
   * is found, or the call fails.
   */
  ensureForegroundPkg = async (deviceId: string) => {
    if (!deviceId || this.pkg) return
    try {
      const stack = await main.getActivityStack(deviceId)
      // First entry is the topmost resumed activity (parser sorts by
      // visibility/state). Skip system shells the user didn't intend to
      // inspect — the launcher and SystemUI are rarely the target.
      const SKIP = new Set([
        'com.google.android.apps.nexuslauncher',
        'com.android.launcher3',
        'com.android.systemui',
      ])
      const top = stack.find(
        (e) => e.pkg && !SKIP.has(e.pkg) && e.state === 'RESUMED' && e.visible
      )
      if (top?.pkg) {
        runInAction(() => {
          this.pkg = top.pkg
          // Wipe any stale per-pkg snapshot from a previous session.
          this.components = null
          this.prefs = null
          this.stack = []
          this.network = []
        })
      }
    } catch {
      // ignore
    }
  }

  setTab = (tab: InspectorTab) => {
    this.tab = tab
  }
  setPkg = (pkg: string) => {
    this.pkg = pkg
    // Snapshots are pkg-scoped — wipe stale data.
    this.components = null
    this.prefs = null
    this.stack = []
    this.network = []
  }
  setFilter = (s: string) => {
    this.filter = s
  }
  clearEvents = () => {
    this.events = []
  }

  setComponentsView = (v: 'manifest' | 'graph') => {
    this.componentsView = v
  }

  /**
   * Pull the latest invocation graph from the running session and stash
   * it. Silent no-op if no session is running — the user gets the
   * "session needed" message in the UI instead.
   */
  refreshInvocationGraph = async () => {
    if (!this.sessionId) return
    try {
      const g = await main.getInvocationGraph(this.sessionId)
      runInAction(() => (this.invocationGraph = g))
    } catch {
      runInAction(() => (this.invocationGraph = null))
    }
  }

  async start(deviceId: string, pkg?: string) {
    if (this.sessionId) await this.stop()
    const id = await main.startInspector(deviceId, pkg || undefined)
    runInAction(() => {
      this.sessionId = id
      if (pkg) this.pkg = pkg
    })
  }

  async stop() {
    if (!this.sessionId) return
    const id = this.sessionId
    runInAction(() => (this.sessionId = ''))
    try {
      await main.stopInspector(id)
    } catch {
      // ignore
    }
  }

  async refreshSnapshot(deviceId: string) {
    runInAction(() => (this.loading = true))
    try {
      switch (this.tab) {
        case 'components': {
          // Components are intrinsically per-package — no useful "all" view.
          if (!this.pkg) break
          const c = await main.getAppComponents(deviceId, this.pkg)
          runInAction(() => (this.components = c))
          break
        }
        case 'stack': {
          // Stack works device-wide too — show every running activity when
          // no package is selected, otherwise filter to the chosen one.
          const s = await main.getActivityStack(deviceId)
          runInAction(
            () =>
              (this.stack = this.pkg ? s.filter((e) => e.pkg === this.pkg) : s)
          )
          break
        }
        case 'prefs': {
          // Like components, SharedPreferences are per-package.
          if (!this.pkg) break
          const p = await main.getSharedPrefs(deviceId, this.pkg)
          runInAction(() => (this.prefs = p))
          break
        }
        case 'network': {
          // /proc/net is global; the main-side handler will skip the
          // per-pkg filter when pkg is undefined.
          const n = await main.getNetworkConnections(
            deviceId,
            this.pkg || undefined
          )
          runInAction(() => (this.network = n))
          break
        }
      }
    } finally {
      runInAction(() => (this.loading = false))
    }
  }

  private bindEvents() {
    main.on('inspectorEvent', (sid: string, ev: IInspectorEvent) => {
      if (sid !== this.sessionId) return
      runInAction(() => {
        this.events.push(ev)
        if (this.events.length > RENDERER_RING) {
          this.events.splice(0, this.events.length - RENDERER_RING)
        }
      })
    })
  }
}
