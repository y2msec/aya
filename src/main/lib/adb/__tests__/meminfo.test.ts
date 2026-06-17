// §6.1 — dumpsys meminfo parser.

import assert from 'node:assert/strict'
import { parseDumpsysMeminfo } from '../_meminfoParser'

// Synthetic Android 12+ "App Summary" output, structurally identical to
// what `adb shell dumpsys meminfo com.example` emits.
const A12 = `
Applications Memory Usage (in Kilobytes):
Uptime: 12345 Realtime: 12345

** MEMINFO in pid 4242 [com.example] **
                   Pss  Private  Private  SwapPss     Rss     Heap     Heap     Heap
                 Total    Dirty    Clean    Dirty   Total     Size    Alloc     Free
                ------   ------   ------   ------   ------   ------   ------   ------
  Native Heap     2000     1900       50       10     2200    10000     8000     2000
  Dalvik Heap     3000     2900       40       20     3300    15000    12000     3000
        Stack      400      400        0        0      400
        Total     8000     5400      120       40     9000

 App Summary
                       Pss(KB)                        Rss(KB)
                        ------                         ------
           Java Heap:     3000                           3300
         Native Heap:     2000                           2200
                Code:      900                            950
               Stack:      400                            400
            Graphics:      500                            550
       Private Other:      200                            220
              System:      300                            330

                 TOTAL PSS:  7300  TOTAL RSS:  7950   TOTAL SWAP PSS:   42
`

{
  const m = parseDumpsysMeminfo(A12, 'com.example')
  assert.equal(m.pid, 4242, 'pid should parse')
  assert.equal(m.pkg, 'com.example')
  assert.equal(m.javaHeap.pss, 3000 * 1024, 'java heap PSS')
  assert.equal(m.javaHeap.rss, 3300 * 1024, 'java heap RSS')
  assert.equal(m.nativeHeap.pss, 2000 * 1024)
  assert.equal(m.code.pss, 900 * 1024)
  assert.equal(m.totalPss, 7300 * 1024, 'total PSS in bytes')
  assert.equal(m.totalRss, 7950 * 1024)
  assert.equal(m.totalSwapPss, 42 * 1024)
  // Dalvik Heap detail row populates alloc/free on javaHeap.
  assert.equal(m.javaHeap.used, 12000 * 1024)
  assert.equal(m.javaHeap.total, 15000 * 1024)
  // Native Heap detail row populates alloc/free on nativeHeap.
  assert.equal(m.nativeHeap.used, 8000 * 1024)
  // USS is derived: privateDirty + privateClean across buckets.
  // For Native Heap: 1900 + 50 = 1950; Dalvik Heap: 2900 + 40 = 2940. The
  // summary buckets don't have private columns in this fixture so they
  // contribute 0. Sum = 4890 KB.
  assert.equal(m.totalUss, (1900 + 50 + 2900 + 40) * 1024)
}

// Older Android (5–7) — no App Summary block, just per-category rows.
const A6 = `
Applications Memory Usage (in Kilobytes):
** MEMINFO in pid 999 [com.legacy] **
                   Pss  Private  Private  SwapPss     Rss
                 Total    Dirty    Clean    Dirty   Total
                ------   ------   ------   ------   ------
  Native Heap     1000      900       10        0
        Total     2500     1400       40        0
`

{
  const m = parseDumpsysMeminfo(A6, 'com.legacy')
  assert.equal(m.pid, 999)
  // No App Summary; bucket-level PSS not set, but Native Heap detail row
  // does populate nativeHeap.pss.
  assert.equal(m.nativeHeap.pss, 1000 * 1024)
}

// Empty input returns a sane object (no NaN, no crash).
{
  const m = parseDumpsysMeminfo('', 'com.empty')
  assert.equal(m.pid, 0)
  assert.equal(m.totalPss, 0)
}

console.log('meminfo parser: 3 cases passed ✓')
