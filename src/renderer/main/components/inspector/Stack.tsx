import { observer } from 'mobx-react-lite'
import { t } from 'common/util'
import store from '../../store'
import Style from './Inspector.module.scss'

export default observer(function Stack() {
  const { inspector } = store

  if (!inspector.stack.length) {
    return (
      <div className={Style.empty}>
        {inspector.pkg
          ? 'No activities currently on stack for this package.'
          : 'No activities on stack.'}
      </div>
    )
  }

  // When viewing all packages, also show which package each activity belongs
  // to — otherwise the rows are ambiguous.
  const showPkgCol = !inspector.pkg

  return (
    <table className={Style.kvTable}>
      <thead>
        <tr>
          <th style={{ width: showPkgCol ? '40%' : '50%' }}>{t('name')}</th>
          {showPkgCol && <th>Package</th>}
          <th>{t('inspectorState')}</th>
          <th>{t('inspectorTaskId')}</th>
          <th>PID</th>
          <th>{t('inspectorVisible')}</th>
        </tr>
      </thead>
      <tbody>
        {inspector.stack.map((e, i) => (
          <tr key={i}>
            <td>{e.component}</td>
            {showPkgCol && <td>{e.pkg}</td>}
            <td>{e.state}</td>
            <td>{e.taskId}</td>
            <td>{e.pid}</td>
            <td>{e.visible ? '✓' : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
})
