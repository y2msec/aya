import LunaModal from 'luna-modal/react'
import LunaSetting, {
  LunaSettingButton,
  LunaSettingCheckbox,
  LunaSettingSelect,
  LunaSettingSeparator,
  LunaSettingTitle,
} from 'luna-setting/react'
import { notify } from 'share/renderer/lib/util'
import { t } from 'common/util'
import Style from './SettingsModal.module.scss'
import { createPortal } from 'react-dom'
import { observer } from 'mobx-react-lite'
import contain from 'licia/contain'
import debounce from 'licia/debounce'
import SettingPath from 'share/renderer/components/SettingPath'
import store from '../../store'
import { IModalProps } from 'share/common/types'
import { useEffect, useState } from 'react'

const notifyRequireReload = debounce(() => {
  notify(t('requireReload'), { icon: 'info' })
}, 1000)

interface IBridgeStatus {
  enabled: boolean
  port: number
  token: string
}

export default observer(function SettingsModal(props: IModalProps) {
  const [bridge, setBridge] = useState<IBridgeStatus>({
    enabled: false,
    port: 17319,
    token: '',
  })

  useEffect(() => {
    if (!props.visible) return
    let cancelled = false
    main
      .getMcpBridgeStatus()
      .then((s) => {
        if (!cancelled) setBridge(s)
      })
      .catch(() => {
        // Backend not ready (e.g. early launch); leave defaults.
      })
    return () => {
      cancelled = true
    }
  }, [props.visible])

  function onChange(key: string, val: any) {
    if (key === 'mcpBridgeEnabled') {
      // Bridge toggling is async + side-effectful; do it here and don't
      // touch the regular settings store.
      main
        .setMcpBridgeEnabled(val)
        .then((s) => {
          setBridge(s)
          notify(
            val ? t('mcpBridgeRunning', { port: s.port }) : t('mcpBridge'),
            { icon: 'info' }
          )
        })
        .catch((e: Error) => {
          notify(`MCP bridge: ${e.message}`, { icon: 'error' })
        })
      return
    }
    if (contain(['language', 'useNativeTitlebar'], key)) {
      notifyRequireReload()
    }
    store.settings.set(key, val)
  }

  function copyConfig() {
    const cfg = {
      mcpServers: {
        'aya-inspector': {
          command: 'node',
          args: ['<ABS_PATH_TO_AYA>/mcp/aya-inspector.mjs'],
          env: {
            AYA_BRIDGE_URL: `http://127.0.0.1:${bridge.port}`,
            AYA_BRIDGE_TOKEN: bridge.token,
          },
        },
      },
    }
    navigator.clipboard
      .writeText(JSON.stringify(cfg, null, 2))
      .then(() => notify(t('mcpBridgeCopyConfig'), { icon: 'success' }))
      .catch((e: Error) => notify(e.message, { icon: 'error' }))
  }

  function copyToken() {
    if (!bridge.token) return
    navigator.clipboard
      .writeText(bridge.token)
      .then(() => notify(t('mcpBridgeToken'), { icon: 'success' }))
      .catch((e: Error) => notify(e.message, { icon: 'error' }))
  }

  return createPortal(
    <LunaModal
      title={t('settings')}
      width={400}
      visible={props.visible}
      onClose={props.onClose}
    >
      <LunaSetting className={Style.settings} onChange={onChange}>
        <LunaSettingTitle title={t('appearance')} />
        <LunaSettingSelect
          keyName="theme"
          value={store.settings.theme}
          title={t('theme')}
          options={{
            [t('sysPreference')]: 'system',
            [t('light')]: 'light',
            [t('dark')]: 'dark',
          }}
        />
        <LunaSettingSelect
          keyName="language"
          value={store.settings.language}
          title={t('language')}
          options={{
            [t('sysPreference')]: 'system',
            ['العربية']: 'ar',
            English: 'en-US',
            ['Français']: 'fr',
            ['Português']: 'pt',
            ['Español']: 'es',
            ['Русский']: 'ru',
            ['Türkçe']: 'tr',
            ['中文']: 'zh-CN',
            ['繁體中文']: 'zh-TW',
          }}
        />
        <LunaSettingCheckbox
          keyName="useNativeTitlebar"
          value={store.settings.useNativeTitlebar}
          description={t('useNativeTitlebar')}
        />
        <LunaSettingSeparator />
        <LunaSettingTitle title="ADB" />
        <SettingPath
          title={t('adbPath')}
          value={store.settings.adbPath}
          onChange={(val) => {
            notifyRequireReload()
            store.settings.set('adbPath', val)
          }}
          options={{
            properties: ['openFile'],
          }}
        />
        <LunaSettingCheckbox
          keyName="killAdbWhenExit"
          value={store.settings.killAdbWhenExit}
          description={t('killAdbWhenExit')}
        />
        <LunaSettingButton
          description={t('restartAya')}
          onClick={() => main.relaunch()}
        />
        <LunaSettingSeparator />
        <LunaSettingTitle title={t('mcpBridge')} />
        <LunaSettingCheckbox
          keyName="mcpBridgeEnabled"
          value={bridge.enabled}
          description={t('mcpBridgeEnable')}
        />
        {bridge.enabled && bridge.token ? (
          <>
            <p className={Style.mcpHint}>{t('mcpBridgePasteHint')}</p>
            <LunaSettingButton
              title={t('mcpBridgeToken')}
              description={`${bridge.token.slice(0, 8)}…${bridge.token.slice(-4)}`}
              onClick={copyToken}
            />
            <LunaSettingButton
              description={t('mcpBridgeCopyConfig')}
              onClick={copyConfig}
            />
          </>
        ) : null}
      </LunaSetting>
    </LunaModal>,
    document.body
  )
})
