import { observer } from 'mobx-react-lite'
import contain from 'licia/contain'
import { t } from 'common/util'
import store from '../../store'
import Style from './Inspector.module.scss'

export default observer(function Network() {
  const { inspector } = store
  const conns = inspector.network

  if (!conns.length) {
    return (
      <div className={Style.empty}>
        {inspector.pkg
          ? 'No active sockets attributed to this app, or /proc/net is restricted on this device. Try a rooted device or pick "*" to see device-wide sockets.'
          : 'No active sockets visible. /proc/net may be restricted by SELinux on this device.'}
      </div>
    )
  }

  const filter = inspector.filter.trim().toLowerCase()
  const filtered = filter
    ? conns.filter((c) =>
        contain(
          `${c.proto} ${c.localAddr}:${c.localPort} ${c.remoteAddr}:${c.remotePort} ${c.state || ''} ${c.pkg || ''}`.toLowerCase(),
          filter
        )
      )
    : conns

  // When showing device-wide sockets, surface the attributed package so rows
  // are interpretable.
  const showPkgCol = !inspector.pkg

  return (
    <table className={Style.kvTable}>
      <thead>
        <tr>
          <th>{t('inspectorNetProto')}</th>
          <th>{t('inspectorNetLocal')}</th>
          <th>{t('inspectorNetRemote')}</th>
          <th>{t('inspectorNetState')}</th>
          {showPkgCol && <th>Package</th>}
          <th>UID</th>
        </tr>
      </thead>
      <tbody>
        {filtered.map((c, i) => (
          <tr key={i}>
            <td>{c.proto}</td>
            <td>
              {c.localAddr}:{c.localPort}
            </td>
            <td>
              {c.remoteAddr}:{c.remotePort}
            </td>
            <td>{c.state || ''}</td>
            {showPkgCol && <td>{c.pkg || ''}</td>}
            <td>{c.uid}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
})
