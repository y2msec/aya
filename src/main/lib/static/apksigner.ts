// `apksigner verify --print-certs --verbose <apk>` emits a stable per-scheme
// report we can parse for the signing chain:
//
//   Verified using v1 scheme (JAR signing): true
//   Verified using v2 scheme (APK Signature Scheme v2): true
//   Verified using v3 scheme (APK Signature Scheme v3): true
//   ...
//   Signer #1 certificate DN: CN=Foo, O=Bar
//   Signer #1 certificate SHA-256 digest: aabbcc...
//   Signer #1 certificate SHA-1 digest: ddeeff...
//   Signer #1 key algorithm: RSA
//   Signer #1 key size (bits): 2048
//
// Different apksigner versions vary in field order and minor wording. We
// parse defensively and surface one `IApkSigner` per (scheme, signer) pair
// we can ascertain. Missing fields default to empty strings / `NaN` rather
// than throwing; the UI shows them as "unknown".

import { runTool } from './toolchain'
import { assertValidApkPath } from './apkPull'
import type { IApkSigner } from 'common/types'

interface RawSigner {
  index: number
  subject?: string
  issuer?: string
  notBefore?: number
  notAfter?: number
  sha1?: string
  sha256?: string
  keyAlgorithm?: string
  keySize?: number
}

function normHex(s: string): string {
  return s.replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

function parseDate(s: string): number | undefined {
  // apksigner usually prints `Friday, March 1, 2024 4:00:00 PM GMT` or ISO
  // depending on locale. We try Date.parse and bail if it returns NaN.
  const n = Date.parse(s)
  return Number.isFinite(n) ? n : undefined
}

/** Parse the verbose output into per-scheme + per-signer rows. */
export function parseApksignerOutput(text: string): IApkSigner[] {
  const lines = text.split(/\r?\n/)
  const schemes: Array<{ scheme: IApkSigner['scheme']; verified: boolean }> = []
  const signers = new Map<number, RawSigner>()

  const schemeRe = /^Verified using (v[1-4]) scheme[^:]*:\s*(true|false)/i
  const signerRe =
    /^Signer #(\d+)\s+certificate\s+(DN|SHA-1 digest|SHA-256 digest|notBefore|notAfter)\s*:\s*(.+)$/i
  const keyAlgoRe = /^Signer #(\d+)\s+key algorithm:\s*(.+)$/i
  const keySizeRe = /^Signer #(\d+)\s+key size \(bits\):\s*(\d+)/i
  const issuerRe = /^Signer #(\d+)\s+certificate\s+issuer\s*:\s*(.+)$/i

  function getSigner(i: number): RawSigner {
    let s = signers.get(i)
    if (!s) {
      s = { index: i }
      signers.set(i, s)
    }
    return s
  }

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const sm = schemeRe.exec(line)
    if (sm) {
      schemes.push({
        scheme: sm[1].toLowerCase() as IApkSigner['scheme'],
        verified: sm[2].toLowerCase() === 'true',
      })
      continue
    }
    const sg = signerRe.exec(line)
    if (sg) {
      const idx = Number(sg[1])
      const s = getSigner(idx)
      const field = sg[2].toLowerCase()
      const val = sg[3].trim()
      if (field === 'dn') s.subject = val
      else if (field === 'sha-1 digest') s.sha1 = normHex(val)
      else if (field === 'sha-256 digest') s.sha256 = normHex(val)
      else if (field === 'notbefore') s.notBefore = parseDate(val)
      else if (field === 'notafter') s.notAfter = parseDate(val)
      continue
    }
    const ir = issuerRe.exec(line)
    if (ir) {
      const s = getSigner(Number(ir[1]))
      s.issuer = ir[2].trim()
      continue
    }
    const ka = keyAlgoRe.exec(line)
    if (ka) {
      const s = getSigner(Number(ka[1]))
      s.keyAlgorithm = ka[2].trim()
      continue
    }
    const ks = keySizeRe.exec(line)
    if (ks) {
      const s = getSigner(Number(ks[1]))
      s.keySize = Number(ks[2])
      continue
    }
  }

  const verifiedSchemes = schemes.filter((s) => s.verified).map((s) => s.scheme)
  if (verifiedSchemes.length === 0 && schemes.length > 0) {
    // None verified — surface every scheme we saw so the UI can flag it.
    verifiedSchemes.push(...schemes.map((s) => s.scheme))
  }
  if (verifiedSchemes.length === 0) {
    verifiedSchemes.push('v1')
  }

  const out: IApkSigner[] = []
  for (const scheme of verifiedSchemes) {
    for (const [, s] of signers) {
      out.push({
        scheme,
        subject: s.subject ?? '',
        issuer: s.issuer ?? '',
        notBefore: s.notBefore ?? 0,
        notAfter: s.notAfter ?? 0,
        fingerprintSha1: s.sha1 ?? '',
        fingerprintSha256: s.sha256 ?? '',
        keyAlgorithm: s.keyAlgorithm ?? '',
        keySize: s.keySize ?? 0,
      })
    }
  }
  return out
}

export async function apkSigningInfo(apkPath: string): Promise<IApkSigner[]> {
  assertValidApkPath(apkPath)
  // apksigner sometimes exits non-zero when a scheme is missing but still
  // prints useful output. Capture both stdout and any error stdout/stderr.
  let stdout = ''
  try {
    const r = await runTool('apksigner', [
      'verify',
      '--print-certs',
      '--verbose',
      apkPath,
    ])
    stdout = r.stdout
  } catch (e: any) {
    stdout = String(e?.stdout ?? '') + '\n' + String(e?.stderr ?? '')
    if (!stdout.trim()) throw e
  }
  return parseApksignerOutput(stdout)
}
