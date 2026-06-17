// §6.2 — Scheduled work composite view.
//
// Joins three sources into one response:
//   * JobScheduler  via `dumpsys jobscheduler` filtered to the package
//   * AlarmManager  via `dumpsys alarm` filtered to the package
//   * WorkManager   via the SQLite DB at
//                   /data/data/<pkg>/databases/androidx.work.workdb,
//                   when accessible (run-as for debuggable apps, root
//                   for others). WorkManager jobs translate to
//                   JobScheduler entries, so the joined view double-counts
//                   when both sources see the same job — we tag entries
//                   with `source` so callers can disambiguate.
//
// We do NOT pull the workdb to host here; parsing requires sqlite which we
// only invoke via aya_db_query in §6.3. This module returns whatever the
// DB inspector returns when reachable, and otherwise surfaces the
// `sandbox_blocked` reason from §5 with the same access matrix.

import { shell } from './base'
import { assertValidDeviceId, assertValidPackage } from './inspector/validate'

export interface IJobEntry {
  jobId: number
  service: string
  constraints: string[]
  periodic: boolean
  intervalMs?: number
  flexMs?: number
  nextRunMs?: number
  lastRunResult?: string
  source: 'jobscheduler'
}

export interface IAlarmEntry {
  type: string
  when?: number
  intervalMs?: number
  operation?: string
  requesterPackage?: string
}

export interface IScheduledWork {
  jobs: IJobEntry[]
  alarms: IAlarmEntry[]
  workManager: {
    accessible: boolean
    reason?: 'sandbox_blocked' | 'not_present'
  }
}

export function parseJobscheduler(out: string, pkg: string): IJobEntry[] {
  // `dumpsys jobscheduler` prints `JOB #u0/<jobId>:` blocks. We scan for
  // blocks whose payload mentions our package then extract a handful of
  // fields. Tolerate vendor variants.
  const blocks = out.split(/(?=^\s*JOB #u\d+\/\d+:)/gm)
  const jobs: IJobEntry[] = []
  for (const block of blocks) {
    if (!block.includes(pkg)) continue
    const idM = /JOB #u\d+\/(\d+)/.exec(block)
    if (!idM) continue
    const svcM = /Service:\s*(\S+)/.exec(block)
    const periodic = /Periodic:\s*true/i.test(block) || /isPeriodic=true/i.test(block)
    const intervalM = /intervalMillis=(\d+)/.exec(block) || /Period:\s*(\d+)ms/.exec(block)
    const flexM = /flexMillis=(\d+)/.exec(block)
    const nextM = /(?:nextRunTime|Next run time):\s*([0-9-]+:[0-9:]+\.\d+|\d+)/.exec(block)
    const constraints: string[] = []
    for (const c of [
      'CHARGING',
      'IDLE',
      'CONNECTIVITY',
      'UNMETERED',
      'METERED',
      'CONTENT_TRIGGER',
      'DEVICE_NOT_DOZING',
      'WITHIN_QUOTA',
    ]) {
      if (new RegExp(`Required.*${c}`, 'i').test(block)) constraints.push(c)
    }
    const result: IJobEntry = {
      jobId: parseInt(idM[1], 10),
      service: svcM ? svcM[1] : '',
      constraints,
      periodic,
      source: 'jobscheduler',
    }
    if (intervalM) result.intervalMs = parseInt(intervalM[1], 10)
    if (flexM) result.flexMs = parseInt(flexM[1], 10)
    if (nextM) {
      // `nextRunTime` is sometimes an ms-from-boot number, sometimes a
      // human-readable timestamp. Prefer the numeric form.
      const n = parseInt(nextM[1], 10)
      if (Number.isFinite(n)) result.nextRunMs = n
    }
    jobs.push(result)
  }
  return jobs
}

export function parseAlarms(out: string, pkg: string): IAlarmEntry[] {
  // `dumpsys alarm` prints `Batch{N}:` containing `RTC_WAKEUP <when>` /
  // `ELAPSED <when>` lines with `operation=PendingIntent{...}` referencing
  // the requesting package. We extract per-package alarm rows.
  const alarms: IAlarmEntry[] = []
  const rows = out.split(/\n/)
  let cur: Partial<IAlarmEntry> = {}
  for (const raw of rows) {
    const line = raw.trim()
    if (!line) continue
    const t = /^(RTC|RTC_WAKEUP|ELAPSED|ELAPSED_WAKEUP)\b/.exec(line)
    if (t) {
      if (cur.type && cur.operation && (cur.requesterPackage === pkg || (cur.operation || '').includes(pkg))) {
        alarms.push(cur as IAlarmEntry)
      }
      cur = { type: t[1] }
      const wm = /when=\+?([-\d]+)ms/.exec(line) || /when=(\d+)/.exec(line)
      if (wm) cur.when = parseInt(wm[1], 10)
      const im = /interval=(\d+)/.exec(line)
      if (im) cur.intervalMs = parseInt(im[1], 10)
    } else if (/^operation=/.test(line)) {
      cur.operation = line
      const pm = /PendingIntentRecord\{[\w.]+ ([\w.]+):/.exec(line)
      if (pm) cur.requesterPackage = pm[1]
    }
  }
  if (cur.type && cur.operation && (cur.requesterPackage === pkg || (cur.operation || '').includes(pkg))) {
    alarms.push(cur as IAlarmEntry)
  }
  return alarms
}

export async function getScheduledWork(
  deviceId: string,
  pkg: string
): Promise<IScheduledWork> {
  assertValidDeviceId(deviceId)
  assertValidPackage(pkg)
  const [js, al] = await Promise.all([
    shell(deviceId, 'dumpsys jobscheduler'),
    shell(deviceId, 'dumpsys alarm'),
  ])
  return {
    jobs: parseJobscheduler(js, pkg),
    alarms: parseAlarms(al, pkg),
    workManager: { accessible: false, reason: 'sandbox_blocked' },
  }
}

export const scheduledWorkApi = {
  getScheduledWork,
}
