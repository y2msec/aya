import { observer } from 'mobx-react-lite'
import { useEffect } from 'react'
import { t } from 'common/util'
import store from '../../store'
import Style from './Inspector.module.scss'
import { IComponentInfo, IDynamicReceiver } from 'common/types'

export default observer(function Components() {
  const { inspector } = store
  const c = inspector.components

  // §7 — auto-refresh the invocation graph when switching INTO the graph
  // view and once on mount if it's the default view. Subsequent refreshes
  // are explicit (button).
  useEffect(() => {
    if (inspector.componentsView === 'graph') {
      void inspector.refreshInvocationGraph()
    }
  }, [inspector.componentsView, inspector.sessionId])

  if (!inspector.pkg) {
    return <div className={Style.empty}>{t('inspectorPickPackage')}</div>
  }
  if (!c) {
    return <div className={Style.empty}>Loading…</div>
  }

  return (
    <div>
      <div className={Style.section} style={{ display: 'flex', gap: 6 }}>
        <button
          onClick={() => inspector.setComponentsView('manifest')}
          disabled={inspector.componentsView === 'manifest'}
        >
          Manifest
        </button>
        <button
          onClick={() => inspector.setComponentsView('graph')}
          disabled={inspector.componentsView === 'graph'}
        >
          Live graph
        </button>
        {inspector.componentsView === 'graph' && (
          <button onClick={() => inspector.refreshInvocationGraph()}>
            Refresh
          </button>
        )}
      </div>
      {inspector.componentsView === 'manifest' ? (
        <>
          <Section title={t('inspectorActivities')} list={c.activities} />
          <Section title={t('inspectorServices')} list={c.services} />
          <Section title={t('inspectorReceivers')} list={c.receivers} />
          <Section title={t('inspectorProviders')} list={c.providers} />
          <DynamicReceiversSection
            title={t('inspectorDynamicReceivers')}
            list={c.dynamicReceivers || []}
          />
          <PermSection
            title={t('inspectorPermissionsGranted')}
            items={c.grantedPermissions}
          />
          <PermSection
            title={t('inspectorPermissionsRequested')}
            items={c.requestedPermissions.filter(
              (p) => !c.grantedPermissions.includes(p)
            )}
          />
        </>
      ) : (
        <GraphView />
      )}
    </div>
  )
})

const GraphView = observer(function GraphView() {
  const { inspector } = store
  if (!inspector.sessionId) {
    return (
      <div className={Style.empty}>
        Start an inspector session (▶ in the toolbar) to capture component
        invocations. The graph renders edges from each observed
        am_resume_activity / am_create_service / am_broadcast event.
      </div>
    )
  }
  const g = inspector.invocationGraph
  if (!g) {
    return <div className={Style.empty}>Loading…</div>
  }
  if (g.edges.length === 0) {
    return (
      <div className={Style.empty}>
        No invocations captured yet. Interact with the app on the device,
        then click Refresh.
      </div>
    )
  }
  // We render edges as a table rather than an SVG graph — the existing
  // panel scaffolding has no force-directed layout dep, and a sortable
  // edge list answers most "what just invoked what" questions directly.
  // Honest limitation footer per CLAUDE.md §7.5.
  return (
    <div>
      <div className={Style.section}>
        <h3>
          Edges <span className={Style.chip}>{g.edges.length}</span>
        </h3>
        <table className={Style.kvTable}>
          <thead>
            <tr>
              <th>From</th>
              <th>To</th>
              <th>Kind</th>
              <th>Action</th>
              <th>Count</th>
            </tr>
          </thead>
          <tbody>
            {g.edges.slice(0, 500).map((e, i) => (
              <tr key={i}>
                <td style={{ fontFamily: 'monospace', fontSize: 11 }}>{e.from}</td>
                <td style={{ fontFamily: 'monospace', fontSize: 11 }}>{e.to}</td>
                <td>{e.via.kind}</td>
                <td>{e.via.action ?? ''}</td>
                <td>{e.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={Style.empty}>
        Intent extras and in-process calls are not captured (framework
        strips them from public dumps).
      </div>
    </div>
  )
})

function Section({
  title,
  list,
}: {
  title: string
  list: IComponentInfo[]
}) {
  if (!list.length) return null
  return (
    <div className={Style.section}>
      <h3>
        {title} <span className={Style.chip}>{list.length}</span>
      </h3>
      <table className={Style.kvTable}>
        <thead>
          <tr>
            <th style={{ width: '45%' }}>{t('name')}</th>
            <th>Flags</th>
            <th>Intent Filters / Authorities</th>
          </tr>
        </thead>
        <tbody>
          {list.map((c) => (
            <tr key={c.name}>
              <td>{c.name}</td>
              <td>
                {c.exported === true && (
                  <span className={`${Style.chip} ${Style.exported}`}>
                    {t('inspectorExported')}
                  </span>
                )}
                {c.exported === false && (
                  <span className={Style.chip}>
                    !{t('inspectorExported').toLowerCase()}
                  </span>
                )}
                {c.enabled === false && (
                  <span className={`${Style.chip} ${Style.disabled}`}>
                    !{t('inspectorEnabled').toLowerCase()}
                  </span>
                )}
                {c.launchMode && (
                  <span className={Style.chip}>{c.launchMode}</span>
                )}
                {c.permission && (
                  <span className={Style.chip} title={c.permission}>
                    🔒
                  </span>
                )}
                {c.source === 'provider-list' && (
                  <span
                    className={Style.chip}
                    title="Discovered via ContentProvider Authorities (no intent filter)"
                  >
                    provider
                  </span>
                )}
              </td>
              <td>
                {(c.intentActions || []).map((a) => (
                  <span key={a} className={Style.chip}>
                    {a}
                  </span>
                ))}
                {(c.authorities || []).map((a) => (
                  <span key={a} className={Style.chip}>
                    @{a}
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function DynamicReceiversSection({
  title,
  list,
}: {
  title: string
  list: IDynamicReceiver[]
}) {
  if (!list.length) return null
  return (
    <div className={Style.section}>
      <h3>
        {title} <span className={Style.chip}>{list.length}</span>
      </h3>
      <table className={Style.kvTable}>
        <thead>
          <tr>
            <th style={{ width: '30%' }}>Process (pid · uid)</th>
            <th>Flags</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {list.map((r) => (
            <tr key={`${r.pid}-${r.receiverListId || r.actions.join(',')}`}>
              <td title={r.processName}>
                {r.processName}{' '}
                <span className={Style.chip}>pid {r.pid}</span>
                {r.uid !== undefined && (
                  <span className={Style.chip}>uid {r.uid}</span>
                )}
              </td>
              <td>
                {r.exported === true && (
                  <span className={`${Style.chip} ${Style.exported}`}>
                    {t('inspectorExported')}
                  </span>
                )}
                {r.exported === false && (
                  <span className={Style.chip}>
                    !{t('inspectorExported').toLowerCase()}
                  </span>
                )}
              </td>
              <td>
                {r.actions.map((a) => (
                  <span key={a} className={Style.chip}>
                    {a}
                  </span>
                ))}
                {(r.categories || []).map((cat) => (
                  <span key={cat} className={Style.chip} title="category">
                    #{cat}
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PermSection({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null
  return (
    <div className={Style.section}>
      <h3>
        {title} <span className={Style.chip}>{items.length}</span>
      </h3>
      <div>
        {items.map((p) => (
          <span key={p} className={Style.chip} title={p}>
            {p.replace(/^android\.permission\./, '')}
          </span>
        ))}
      </div>
    </div>
  )
}
