import assert from 'node:assert/strict'
import { parseWebviewSockets } from '../webview/parsers'

// Sample /proc/net/unix output covering:
//   - a modern WebView socket with PID suffix
//   - the same PID listed twice (must dedupe)
//   - a legacy Chromium WebView socket with the package prefixed in
//   - unrelated DevTools-protocol sockets (Stetho, React Native, plain Chrome)
//     that must NOT be classified as WebViews
//   - non-DevTools sockets that must be ignored entirely
const SAMPLE = `Num       RefCount Protocol Flags    Type St Inode Path
0000000000000000: 00000002 00000000 00010000 0001 01 12345 @webview_devtools_remote_8421
0000000000000000: 00000002 00000000 00010000 0001 01 12346 @webview_devtools_remote_8421
0000000000000000: 00000002 00000000 00010000 0001 01 12347 @webview_devtools_remote_19234
0000000000000000: 00000002 00000000 00010000 0001 01 12348 @com.example.app_webview_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 12349 @stetho_com.google.android.apps.messaging:rcs_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 12350 @chrome_devtools_remote
0000000000000000: 00000002 00000000 00010000 0001 01 12351 /dev/socket/installd
0000000000000000: 00000002 00000000 00010000 0001 01 12352 @random_unrelated_socket
`

const sockets = parseWebviewSockets(SAMPLE)

const names = sockets.map((s) => s.socketName).sort()
assert.deepEqual(
  names,
  [
    'com.example.app_webview_devtools_remote',
    'webview_devtools_remote_19234',
    'webview_devtools_remote_8421',
  ],
  'should dedupe, accept legacy <pname>webview_devtools_remote, and reject ' +
    'unrelated DevTools sockets like Stetho or chrome_devtools_remote'
)

const byName = new Map(sockets.map((s) => [s.socketName, s]))
assert.equal(byName.get('webview_devtools_remote_8421')!.pid, 8421)
assert.equal(byName.get('webview_devtools_remote_19234')!.pid, 19234)
assert.equal(
  byName.get('com.example.app_webview_devtools_remote')!.pid,
  null,
  'legacy form must report null pid (no numeric suffix)'
)

// Edge case: a real-world line with extra padding and tabs must still parse.
const PAD = '\t\t  ' + SAMPLE.split('\n')[1] + '   '
assert.equal(
  parseWebviewSockets(PAD)[0]?.socketName,
  'webview_devtools_remote_8421',
  'must tolerate surrounding whitespace'
)

console.log(`parseWebviewSockets: ${sockets.length} sockets parsed`)
console.log('Webview parser tests passed ✓')
