import { observer } from 'mobx-react-lite'
import contain from 'licia/contain'
import { t } from 'common/util'
import store from '../../store'
import Style from './Inspector.module.scss'

// §5.2 — render the access matrix above the prefs result so the user sees
// the debuggable/rooted/allowBackup/sdk state at a glance whether or not
// access succeeded. The structured `reason: "sandbox_blocked"` payload
// from §5.1 surfaces here as a bulleted remediation list.
const AccessMatrix = observer(function AccessMatrix({ p }: { p: any }) {
  if (!p) return null
  return (
    <div className={Style.section}>
      <table className={Style.kvTable}>
        <tbody>
          <tr>
            <td>debuggable</td>
            <td>{String(p.debuggable)}</td>
          </tr>
          <tr>
            <td>rooted</td>
            <td>{String(p.rooted)}</td>
          </tr>
          {p.allowBackup !== undefined && (
            <tr>
              <td>allowBackup</td>
              <td>{String(p.allowBackup)}</td>
            </tr>
          )}
          {p.sdkInt !== undefined && (
            <tr>
              <td>Android API</td>
              <td>{p.sdkInt}</td>
            </tr>
          )}
          {p.accessPath && (
            <tr>
              <td>access path</td>
              <td>{p.accessPath}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
})

export default observer(function Prefs() {
  const { inspector } = store
  const p = inspector.prefs

  if (!inspector.pkg) {
    return <div className={Style.empty}>{t('inspectorPickPackage')}</div>
  }
  if (!p) {
    return <div className={Style.empty}>Loading…</div>
  }

  if (!p.files.length) {
    return (
      <div>
        <AccessMatrix p={p} />
        <div className={Style.error}>
          {p.error || t('inspectorPrefsUnavailable')}
        </div>
        {Array.isArray(p.remediation) && p.remediation.length > 0 && (
          <div className={Style.section}>
            <h3>{t('inspectorPrefsRemediation') || 'Suggested actions'}</h3>
            <ul>
              {p.remediation.map((r: string, i: number) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    )
  }

  const filter = inspector.filter.trim().toLowerCase()
  const matches = (s: string) =>
    !filter || contain(s.toLowerCase(), filter)

  return (
    <div>
      <AccessMatrix p={p} />
      {p.error && <div className={Style.error}>{p.error}</div>}
      {p.files.map((f) => {
        const entries = f.entries.filter(
          (e) => matches(e.key) || matches(e.value)
        )
        if (!entries.length) return null
        return (
          <div className={Style.section} key={f.name}>
            <h3>
              {t('inspectorPrefsFile')}: {f.name}{' '}
              <span className={Style.chip}>{entries.length}</span>
            </h3>
            <table className={Style.kvTable}>
              <thead>
                <tr>
                  <th style={{ width: '30%' }}>{t('inspectorPrefsKey')}</th>
                  <th style={{ width: '15%' }}>
                    {t('inspectorPrefsType')}
                  </th>
                  <th>{t('inspectorPrefsValue')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e, i) => (
                  <tr key={i}>
                    <td>{e.key}</td>
                    <td>{e.type}</td>
                    <td>{e.value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      })}
    </div>
  )
})
