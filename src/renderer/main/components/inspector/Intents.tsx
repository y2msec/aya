// Intents sub-tab — chronological feed of explicit/implicit intents observed
// flowing through the framework. Sourced from `intent_dispatched` events that
// arrive over the same `inspectorEvent` IPC stream as the rest of the live
// data, so it stays in lockstep with the Events tab without an extra fetch.
//
// We render a denser, intent-specific layout (kind / explicit-or-implicit /
// action / component / data) instead of the generic 4-column event row so
// the user can scan intent flow quickly. Filter is shared with the rest of
// the inspector toolbar.

import { observer } from 'mobx-react-lite'
import { useEffect, useRef } from 'react'
import contain from 'licia/contain'
import { t } from 'common/util'
import store from '../../store'
import Style from './Inspector.module.scss'
import { IInspectorEvent, IIntentDispatch } from 'common/types'

function fmtTime(ts: number) {
  const d = new Date(ts)
  return (
    d.toLocaleTimeString(undefined, { hour12: false }) +
    '.' +
    String(d.getMilliseconds()).padStart(3, '0')
  )
}

/**
 * Reconstruct an `IIntentDispatch` from an `intent_dispatched` event.
 * IInspectorEvent.data is intentionally a flat primitive bag (it has to cross
 * the IPC boundary as `Record<string, string|number|boolean>`), so the
 * categories array round-trips as a comma-joined string and we explode it
 * back here.
 */
function dispatchOf(ev: IInspectorEvent): IIntentDispatch | null {
  if (ev.type !== 'intent_dispatched') return null
  const raw = ev.data || {}
  const kind = raw.kind as IIntentDispatch['kind'] | undefined
  const categories =
    typeof raw.categories === 'string' && raw.categories
      ? raw.categories.split(',').filter(Boolean)
      : undefined
  return {
    action: ev.action,
    component: ev.component,
    categories,
    flags: typeof raw.flags === 'string' ? raw.flags : undefined,
    data: typeof raw.data === 'string' ? raw.data : undefined,
    fromUid: typeof raw.fromUid === 'number' ? raw.fromUid : undefined,
    implicit:
      typeof raw.implicit === 'boolean' ? raw.implicit : !ev.component,
    kind,
  }
}

export default observer(function Intents() {
  const { inspector } = store
  const bottomRef = useRef<HTMLDivElement | null>(null)

  // Show only the intent stream, in arrival order. We don't deduplicate —
  // the same action firing multiple times is meaningful (every START / every
  // broadcast counts).
  const intents = inspector.events.filter(
    (e) => e.type === 'intent_dispatched'
  )

  // Auto-scroll on growth, matching the Events tab UX.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [intents.length])

  const filter = inspector.filter.trim().toLowerCase()
  const filtered = filter
    ? intents.filter((ev) => {
        const d = dispatchOf(ev)
        const haystack = `${ev.type} ${ev.action || ''} ${ev.component || ''} ${
          d?.data || ''
        } ${(d?.categories || []).join(' ')}`.toLowerCase()
        return contain(haystack, filter)
      })
    : intents

  if (!inspector.sessionId && filtered.length === 0) {
    return (
      <div className={Style.empty}>
        Click ▶ in the toolbar to start observing intent dispatches. Every
        Activity start, broadcast, and explicit service intent appears here in
        order, with action / component / categories / flags / data so you can
        trace component-to-component flow.
      </div>
    )
  }

  if (filtered.length === 0) {
    return (
      <div className={Style.empty}>
        No intents observed yet. Trigger the app on the device — open a screen,
        send a broadcast, start a service — and they'll appear here in real
        time.
      </div>
    )
  }

  return (
    <div>
      {filtered.map((ev) => {
        const d = dispatchOf(ev) || ({} as IIntentDispatch)
        const kindClass =
          d.kind === 'broadcast-enqueue'
            ? 'broadcast'
            : d.kind === 'service-start'
              ? 'service'
              : ''
        const implicitClass = d.implicit ? 'implicit' : ''
        return (
          <div
            key={ev.id}
            className={`${Style.intentRow} ${
              (Style as any)[kindClass] || ''
            } ${(Style as any)[implicitClass] || ''}`}
            title={JSON.stringify(d, null, 2)}
          >
            <span className={Style.eventTs}>{fmtTime(ev.ts)}</span>
            <span className={Style.eventType}>
              {d.kind === 'broadcast-enqueue'
                ? 'broadcast'
                : d.kind === 'service-start'
                  ? 'service'
                  : 'activity'}
            </span>
            <span className={Style.chip}>
              {d.implicit
                ? t('inspectorIntentImplicit')
                : t('inspectorIntentExplicit')}
            </span>
            <span title={d.action}>{d.action || '-'}</span>
            <span title={d.component}>{d.component || ev.pkg || '-'}</span>
            {(d.data ||
              (d.categories && d.categories.length) ||
              d.flags !== undefined ||
              d.fromUid !== undefined) && (
              <div className={Style.intentMeta} style={{ gridColumn: '1 / -1' }}>
                {d.categories && d.categories.length > 0 && (
                  <span>
                    {t('inspectorIntentCategories')}: {d.categories.join(', ')}{' '}
                  </span>
                )}
                {d.data && (
                  <span>
                    {t('inspectorIntentData')}: {d.data}{' '}
                  </span>
                )}
                {d.flags && (
                  <span>
                    {t('inspectorIntentFlags')}: {d.flags}{' '}
                  </span>
                )}
                {d.fromUid !== undefined && (
                  <span>
                    {t('inspectorIntentFromUid')}: {d.fromUid}{' '}
                  </span>
                )}
              </div>
            )}
          </div>
        )
      })}
      <div ref={bottomRef} />
    </div>
  )
})
