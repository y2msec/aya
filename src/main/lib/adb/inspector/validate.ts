// Input validators for the Inspector subsystem.
//
// Every value that ends up in an `adb shell` command line passes through here.
// We refuse anything outside the documented Android character classes so a
// caller (renderer IPC, MCP HTTP bridge, or a future API surface) cannot
// inject shell metacharacters even if upstream auth is breached.

// Android package names must contain at least one dot, segments must start
// with a letter, and only [A-Za-z0-9_] is allowed in segments. Reject
// anything that smells of shell metacharacters even if the device might
// otherwise accept it. We intentionally do NOT support the looser charset
// some legacy parsers allow ($, /, etc.) — package names with those
// characters are not installable on modern Android anyway.
const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/

export function isValidPackage(pkg: unknown): pkg is string {
  return typeof pkg === 'string' && pkg.length <= 255 && PKG_RE.test(pkg)
}

export function assertValidPackage(pkg: unknown): asserts pkg is string {
  if (!isValidPackage(pkg)) {
    throw new Error(
      `invalid package name: ${typeof pkg === 'string' ? JSON.stringify(pkg) : typeof pkg}`
    )
  }
}

// Device IDs as reported by adbkit are either:
//   - emulator-NNNN
//   - serials like RZ8R210ABCD or 192.168.1.5:5555
// Allow [A-Za-z0-9._:-]. Cap length to avoid logspam attacks.
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export function isValidDeviceId(id: unknown): id is string {
  return typeof id === 'string' && DEVICE_ID_RE.test(id)
}

export function assertValidDeviceId(id: unknown): asserts id is string {
  if (!isValidDeviceId(id)) {
    throw new Error('invalid device id')
  }
}
