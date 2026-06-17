import { app } from 'electron'
import * as menu from './lib/menu'
import * as main from './window/main'
import * as adb from './lib/adb'
import * as staticApi from './lib/static'
import * as proxyApi from './lib/proxy/proxy'
import * as diagApi from './lib/diag'
import * as mcpBridge from './lib/mcpBridge'
import * as terminal from 'share/main/window/terminal'
import * as window from 'share/main/lib/window'
import log from 'share/common/log'
import { getSettingsStore } from './lib/store'
import { loadShellEnv } from './lib/shellEnv'
import 'share/main'

const logger = log('main')
logger.info('start')

const settingsStore = getSettingsStore()
window.setDefaultOptions({
  customTitlebar: !settingsStore.get('useNativeTitlebar'),
})

app.on('ready', async () => {
  logger.info('app ready')

  // Backfill `process.env` from the user's shell BEFORE any toolchain
  // resolver runs. On macOS/Linux, an AYA launched from Finder/Dock/
  // Spotlight inherits its env from launchd, not the user's shell — so
  // `ANDROID_HOME`, custom `PATH` entries (Homebrew, asdf, …), and
  // `JAVA_HOME` are otherwise invisible to the tool resolver. The loader
  // is a no-op when AYA was launched from a terminal or on Windows.
  // 3-second timeout so a pathological rc file can't block startup.
  await loadShellEnv()

  terminal.init()
  adb.init()
  staticApi.init()
  proxyApi.init()
  diagApi.init()
  mcpBridge.init()
  main.showWin()
  menu.init()
})
