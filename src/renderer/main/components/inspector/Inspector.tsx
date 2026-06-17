import { observer } from 'mobx-react-lite'
import { useEffect } from 'react'
import LunaToolbar, {
  LunaToolbarInput,
  LunaToolbarSelect,
  LunaToolbarSeparator,
  LunaToolbarSpace,
  LunaToolbarText,
} from 'luna-toolbar/react'
import LunaTab, { LunaTabItem } from 'luna-tab/react'
import map from 'licia/map'
import { t } from 'common/util'
import ToolbarIcon from 'share/renderer/components/ToolbarIcon'
import store from '../../store'
import Style from './Inspector.module.scss'
import Events from './Events'
import Intents from './Intents'
import Components from './Components'
import Stack from './Stack'
import Prefs from './Prefs'
import Network from './Network'
import { InspectorTab } from '../../store/inspector'

export default observer(function Inspector() {
  const { device, inspector } = store

  // Populate the package picker. We deliberately own this list here rather
  // than borrowing from the Application panel (which only fills its list when
  // the user opens that tab) so the Inspector is usable on its own.
  // We mirror the Application panel's `sysPackage` toggle so toggling there
  // is reflected here as well.
  useEffect(() => {
    if (!device) return
    inspector.loadPackages(device.id, store.application.sysPackage)
  }, [device?.id, store.application.sysPackage])

  // First-open default: pick the foreground app and auto-start a streaming
  // session so every tab has content immediately. Users can always change
  // the package via the dropdown or stop the session from the toolbar.
  // We intentionally only do this once per device — if the user explicitly
  // clears the pkg back to '*' or stops the session, we respect that.
  useEffect(() => {
    if (!device) return
    let cancelled = false
    void (async () => {
      await inspector.ensureForegroundPkg(device.id)
      if (cancelled) return
      if (!inspector.sessionId) {
        try {
          await inspector.start(device.id, inspector.pkg)
        } catch {
          // Surfaced via toolbar play button if it fails; don't block UI.
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [device?.id])

  // Refresh the snapshot when the user changes tab or package and we're on a
  // non-streaming view. Components and Prefs need a package; Stack and
  // Network can show device-wide data when none is selected. Live events
  // (`tab === 'events'`) flow over IPC so no pull is needed.
  useEffect(() => {
    if (!device) return
    // events + intents are pure streams — no pull needed.
    if (inspector.tab === 'events' || inspector.tab === 'intents') return
    const needsPkg =
      inspector.tab === 'components' || inspector.tab === 'prefs'
    if (needsPkg && !inspector.pkg) return
    inspector.refreshSnapshot(device.id)
  }, [device?.id, inspector.pkg, inspector.tab])

  // Restart the streaming session when the picker package changes mid-flight,
  // so the Events tab always reflects the currently selected scope.
  // No-op on first mount: the auto-start effect above handles initial start.
  // Intentionally only depends on `inspector.pkg` — we don't want to also
  // restart on device.id changes (handled by the auto-start effect) or on
  // sessionId churn (would loop).
  useEffect(() => {
    if (!device || !inspector.sessionId) return
    void inspector.start(device.id, inspector.pkg)
  }, [inspector.pkg])

  // Stop the session when the panel unmounts (e.g. user switches off the
  // Inspector panel altogether). The store keeps the buffer so the user can
  // revisit without losing context within the session lifetime.
  useEffect(() => {
    return () => {
      // Intentionally do not stop on unmount — we want the inspector to keep
      // collecting in the background. The user stops it explicitly via the
      // toolbar button.
    }
  }, [])

  if (!device) {
    return <div className={Style.empty}>{t('deviceNotConnected')}</div>
  }

  return (
    <div className={`panel-with-toolbar ${Style.container}`}>
      <LunaToolbar className="panel-toolbar">
        <PackagePicker />
        <LunaToolbarSeparator />
        <ToolbarIcon
          icon={inspector.sessionId ? 'pause' : 'play'}
          title={
            inspector.sessionId
              ? t('inspectorStop')
              : t('inspectorStart')
          }
          disabled={!device}
          onClick={async () => {
            if (inspector.sessionId) {
              await inspector.stop()
            } else {
              await inspector.start(device.id, inspector.pkg)
            }
          }}
        />
        <ToolbarIcon
          icon="delete"
          title={t('inspectorClearEvents')}
          onClick={() => inspector.clearEvents()}
        />
        <ToolbarIcon
          icon="reset"
          title={t('refresh') || 'Refresh'}
          disabled={!inspector.pkg || inspector.tab === 'events'}
          onClick={() => inspector.refreshSnapshot(device.id)}
        />
        <LunaToolbarSeparator />
        <LunaToolbarInput
          keyName="filter"
          value={inspector.filter}
          placeholder={t('filter')}
          onChange={(val) => inspector.setFilter(val)}
        />
        <LunaToolbarSpace />
        <LunaToolbarText
          text={
            inspector.sessionId
              ? `events: ${inspector.events.length}`
              : ''
          }
        />
      </LunaToolbar>

      <LunaTab
        className={Style.subtabs}
        height={28}
        onSelect={(id) => inspector.setTab(id as InspectorTab)}
      >
        {map(
          [
            ['events', t('inspectorEvents')],
            ['intents', t('inspectorIntents')],
            ['components', t('inspectorComponents')],
            ['stack', t('inspectorStack')],
            ['prefs', t('inspectorPrefs')],
            ['network', t('inspectorNetwork')],
          ] as const,
          ([id, title]) => (
            <LunaTabItem
              key={id}
              id={id}
              title={title}
              selected={inspector.tab === id}
            />
          )
        )}
      </LunaTab>

      <div className={Style.body}>
        {inspector.tab === 'events' && <Events />}
        {inspector.tab === 'intents' && <Intents />}
        {inspector.tab === 'components' && <Components />}
        {inspector.tab === 'stack' && <Stack />}
        {inspector.tab === 'prefs' && <Prefs />}
        {inspector.tab === 'network' && <Network />}
      </div>
    </div>
  )
})

const PackagePicker = observer(function PackagePicker() {
  const { inspector } = store

  const pkgs = inspector.packages
  // '*' is the "all packages" sentinel (empty pkg means scope to all). We
  // also keep the currently-selected pkg in the option set even if it's not
  // in the loaded list (e.g. just-uninstalled or filtered out by sysPackage).
  const options: Record<string, string> = { '': '*' }
  if (inspector.pkg && !pkgs.includes(inspector.pkg)) {
    options[inspector.pkg] = inspector.pkg
  }
  for (const p of pkgs) {
    options[p] = p
  }

  return (
    <LunaToolbarSelect
      keyName="pkg"
      value={inspector.pkg}
      title={t('inspectorPickPackage')}
      onChange={(val) => inspector.setPkg(val)}
      options={options}
    />
  )
})
