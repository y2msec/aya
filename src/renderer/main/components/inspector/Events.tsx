import { observer } from 'mobx-react-lite'
import { useEffect, useRef } from 'react'
import contain from 'licia/contain'
import store from '../../store'
import Style from './Inspector.module.scss'
import { IInspectorEvent, InspectorEventType } from 'common/types'

const KIND_BY_TYPE: Record<InspectorEventType, string> = {
  activity_create: 'activity',
  activity_resume: 'activity',
  activity_pause: 'activity',
  activity_stop: 'activity',
  activity_destroy: 'activity',
  activity_finish: 'activity',
  service_create: 'service',
  service_start: 'service',
  service_bind: 'service',
  service_unbind: 'service',
  service_destroy: 'service',
  broadcast_send: 'broadcast',
  broadcast_receive: 'broadcast',
  provider_access: 'provider',
  intent_started: 'activity',
  intent_dispatched: 'intent',
  dynamic_receiver_registered: 'dynamic',
  process_start: 'activity',
  process_died: 'activity',
  notification_posted: 'broadcast',
  crash: 'crash',
  anr: 'anr',
  // Phase 3 side streams. They share a single 'stream' kind so the
  // existing Inspector.module.scss palette doesn't need new colors; the
  // event type itself is still rendered in the row, so power users can
  // tell `dns_resolved` from `clipboard_changed` at a glance.
  file_changed: 'stream',
  shared_pref_changed: 'stream',
  sqlite_changed: 'stream',
  dns_resolved: 'stream',
  clipboard_changed: 'stream',
  permission_used: 'stream',
  notification_cancelled: 'broadcast',
  // Phase 4 (proxy) and Phase 5 (diagnostics) reuse the 'stream' kind for
  // the same palette-reuse reason as Phase 3 streams.
  http_flow: 'stream',
  crash_dump_saved: 'crash',
}

function fmtTime(ts: number) {
  const d = new Date(ts)
  return d.toLocaleTimeString(undefined, { hour12: false }) +
    '.' +
    String(d.getMilliseconds()).padStart(3, '0')
}

export default observer(function Events() {
  const { inspector } = store
  const bottomRef = useRef<HTMLDivElement | null>(null)

  // Auto-scroll to bottom on new events. We bind to events.length because
  // mobx-react-lite re-renders on observable mutation.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [inspector.events.length])

  const filter = inspector.filter.trim().toLowerCase()
  const filtered: IInspectorEvent[] = filter
    ? inspector.events.filter((e) =>
        contain(
          `${e.type} ${e.component || ''} ${e.action || ''} ${e.pkg || ''}`.toLowerCase(),
          filter
        )
      )
    : inspector.events

  if (!inspector.sessionId && filtered.length === 0) {
    return (
      <div className={Style.empty}>
        Click ▶ in the toolbar to start observing runtime events. Pick a
        package first to scope to a single app, or leave blank to see
        everything happening on the device.
      </div>
    )
  }

  return (
    <div>
      {filtered.map((e) => (
        <div
          key={e.id}
          className={`${Style.eventRow} ${(Style as any)[KIND_BY_TYPE[e.type]] || ''}`}
        >
          <span className={Style.eventTs}>{fmtTime(e.ts)}</span>
          <span className={Style.eventType}>{e.type}</span>
          <span title={e.component}>{e.component || e.pkg || '-'}</span>
          <span title={e.action}>{e.action || ''}</span>
        </div>
      ))}
      <div ref={bottomRef} />
    </div>
  )
})
