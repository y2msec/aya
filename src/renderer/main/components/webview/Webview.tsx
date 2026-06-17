import { observer } from 'mobx-react-lite'
import Style from './Webview.module.scss'
import LunaToolbar, {
  LunaToolbarCheckbox,
  LunaToolbarInput,
  LunaToolbarSeparator,
  LunaToolbarSpace,
  LunaToolbarText,
} from 'luna-toolbar/react'
import { useEffect, useRef, useState } from 'react'
import { t } from 'common/util'
import toEl from 'licia/toEl'
import LunaDataGrid from 'luna-data-grid/react'
import map from 'licia/map'
import store from '../../store'
import ToolbarIcon from 'share/renderer/components/ToolbarIcon'
import DataGrid from 'luna-data-grid'
import { useWindowResize } from 'share/renderer/lib/hooks'
import { IWebview } from 'common/types'

export default observer(function Webview() {
  const [webviews, setWebviews] = useState<IWebview[]>([])
  const [selected, setSelected] = useState<IWebview | null>(null)
  const [topPackage, setTopPackage] = useState({
    name: '',
    label: '',
    pid: 0,
  })
  // Track whether we polled successfully at least once. This lets the empty
  // state distinguish "still loading" from "device returned 0 WebViews".
  const [polled, setPolled] = useState(false)
  const dataGridRef = useRef<DataGrid>(null)
  const [filter, setFilter] = useState('')

  const { device } = store

  useEffect(() => {
    let destroyed = false

    async function getWebviews() {
      if (device) {
        if (store.panel === 'webview') {
          try {
            const topPackage = await main.getTopPackage(device.id)
            if (topPackage.name) {
              const packageInfos = await main.getPackageInfos(device.id, [
                topPackage.name,
              ])
              setTopPackage({
                ...topPackage,
                label: packageInfos[0].label,
              })
            }
            if (topPackage.pid) {
              const webviews = await main.getWebviews(device.id, topPackage.pid)
              setWebviews(
                map(webviews, (webview: any) => {
                  const title = webview.faviconUrl
                    ? toEl(
                        `<span><img src="${webview.faviconUrl}" />${webview.title}</span>`
                      )
                    : webview.title

                  // Render the attribution as a hover-explained pill so the
                  // user can see *why* this socket exists without reading
                  // docs. Each cause has its own colour and tooltip.
                  return {
                    ...webview,
                    title,
                    exposedBy: renderExposedBy(webview.exposedBy),
                  }
                })
              )
            } else {
              setWebviews([])
            }
            setPolled(true)
          } catch {
            // ignore
          }
        }
      }
      if (!destroyed) {
        setTimeout(getWebviews, 2000)
      }
    }

    getWebviews()

    return () => {
      destroyed = true
    }
  }, [])

  useWindowResize(() => dataGridRef.current?.fit())

  return (
    <div className="panel-with-toolbar">
      <LunaToolbar className="panel-toolbar">
        <LunaToolbarInput
          keyName="filter"
          value={filter}
          placeholder={t('filter')}
          onChange={(val) => setFilter(val)}
        />
        <LunaToolbarText text={topPackage ? topPackage.label : ''} />
        <LunaToolbarSpace />
        <LunaToolbarCheckbox
          keyName="useLocalInspector"
          value={store.webview.useLocalInspector}
          label={t('useLocalInspector')}
          onChange={(val) => {
            store.webview.set('useLocalInspector', val)
          }}
        />
        <ToolbarIcon
          disabled={selected === null}
          icon="debug"
          title={t('inspect')}
          onClick={() => {
            let url = selected!.devtoolsFrontendUrl
            if (store.webview.useLocalInspector) {
              url = 'devtools://devtools/bundled/inspector.html'
              url += `?ws=${selected!.webSocketDebuggerUrl.replace(
                'ws://',
                ''
              )}`
            }
            main.openWindow(url, 'devtools')
          }}
        />
        <LunaToolbarSeparator />
        <ToolbarIcon
          disabled={selected === null}
          icon="browser"
          title={t('openWithBrowser')}
          onClick={() => main.openExternal(selected!.url)}
        />
      </LunaToolbar>
      <LunaDataGrid
        onSelect={async (node) => setSelected(node.data as any)}
        onDeselect={() => setSelected(null)}
        className={Style.webviews}
        filter={filter}
        columns={columns}
        data={webviews}
        selectable={true}
        uniqueId="id"
        onCreate={(dataGrid) => {
          dataGridRef.current = dataGrid
          dataGrid.fit()
        }}
      />
      {polled && webviews.length === 0 && (
        // Empty-state hint. WebView debugging is opt-in: an app must call
        // `WebView.setWebContentsDebuggingEnabled(true)`, and most release
        // builds ship with it disabled. Without that, no
        // `webview_devtools_remote_<pid>` socket is exposed and we have
        // nothing to enumerate — surfacing this avoids the "blank tab"
        // confusion the user reported.
        <div className={Style.empty}>
          <div className={Style.strong}>
            {topPackage.label || topPackage.name || t('noTopPackage')}
          </div>
          <div>{t('noWebviewsFound')}</div>
          <div style={{ marginTop: 8 }}>
            {t('noWebviewsHint')}{' '}
            <code>WebView.setWebContentsDebuggingEnabled(true)</code>
          </div>
        </div>
      )}
    </div>
  )
})

const columns = [
  {
    id: 'title',
    title: t('title'),
    sortable: true,
    weight: 20,
  },
  {
    id: 'url',
    title: 'URL',
    sortable: true,
  },
  {
    id: 'type',
    title: t('type'),
    sortable: true,
    weight: 10,
  },
  // WebViews often live in a sub-process (`<pkg>:sandboxed_process0`,
  // `<pkg>:webview_service`, etc.). Surfacing the host process makes it
  // obvious to the user *which* renderer they're looking at.
  {
    id: 'processName',
    title: t('process'),
    sortable: true,
    weight: 12,
  },
  // "Why does this WebView appear at all?" — answers manifest vs system
  // image vs runtime call vs unknown. See IWebview.exposedBy in
  // src/common/types.ts for the full contract.
  {
    id: 'exposedBy',
    title: t('exposedBy'),
    sortable: true,
    weight: 12,
  },
]

// HTML escape helper — we feed this into innerHTML via licia's `toEl`, so
// any user-supplied process name needs to be neutralised. Process names
// from `top` shouldn't ever contain HTML, but defensive coding here costs
// nothing and prevents a malicious package name (e.g. crafted via
// `setprocname`) from injecting into the table.
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderExposedBy(value?: string) {
  let label: string
  let hint: string
  let cls: string
  switch (value) {
    case 'manifest':
      label = t('exposedByManifest')
      hint = t('exposedByManifestHint')
      cls = Style.exposedByManifest
      break
    case 'system':
      label = t('exposedBySystem')
      hint = t('exposedBySystemHint')
      cls = Style.exposedBySystem
      break
    case 'runtime':
      label = t('exposedByRuntime')
      hint = t('exposedByRuntimeHint')
      cls = Style.exposedByRuntime
      break
    default:
      label = t('exposedByUnknown')
      hint = t('exposedByUnknownHint')
      cls = Style.exposedByUnknown
  }
  return toEl(
    `<span class="${cls}" title="${escapeHtml(hint)}">${escapeHtml(label)}</span>`
  )
}
