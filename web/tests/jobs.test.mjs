import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countdownText, retryClockAnchor, retryClockNow, retrySeconds, retryTimeText } from '../src/jobs.ts'

test('retry timestamp is explicit Taipei time, including midnight and dates across UTC days', () => {
  assert.equal(retryTimeText('2026-10-28T16:00:00Z'), '2026/10/29 00:00:00')
  assert.equal(retryTimeText('2026-10-29T04:58:21.218414+08:00'), '2026/10/29 04:58:21')
  assert.equal(retryTimeText(null), '—')
  assert.equal(retryTimeText('not-a-date'), '—')
})
test('countdown preserves positive partial seconds and stops at zero when eligible', () => {
  const deadline = '2026-10-29T05:00:00+08:00'
  const ms = Date.parse(deadline)
  assert.equal(retrySeconds(deadline, ms - 3661000), 3661)
  assert.equal(retrySeconds(deadline, ms - 1), 1)
  assert.equal(retrySeconds(deadline, ms), 0)
  assert.equal(retrySeconds(deadline, ms + 60000), 0)
  assert.equal(retrySeconds(undefined, ms), null)
  assert.equal(retrySeconds('bad', ms), null)
  assert.equal(retrySeconds(deadline, NaN), null)
  assert.equal(countdownText(3661), '01:01:01')
  assert.equal(countdownText(59), '00:00:59')
  assert.equal(countdownText(60), '00:01:00')
  assert.equal(countdownText(90061), '1 天 01:01:01')
  assert.equal(countdownText(0), '00:00:00')
  assert.equal(countdownText(-10), '00:00:00')
  assert.equal(countdownText(null), '—')
})
test('server anchored countdown is independent of a wrongly set browser wall clock', () => {
  const server = '2026-10-29T04:00:00+08:00'
  const anchor = retryClockAnchor(server, Date.parse('2030-01-01T00:00:00Z'), 500)
  assert.equal(retryClockNow(anchor, 1500), Date.parse(server) + 1000)
  // A throttled timer advances by actual elapsed time when the tab becomes visible again.
  assert.equal(retryClockNow(anchor, 120500), Date.parse(server) + 120000)
  assert.equal(retryClockNow(anchor, 400), Date.parse(server))
  const fallback = retryClockAnchor(null, 123456, 200)
  assert.equal(retryClockNow(fallback, 700), 123956)
  const refreshed = retryClockAnchor('2026-10-29T04:00:08+08:00', 0, 8500)
  assert.equal(retrySeconds('2026-10-29T04:00:10+08:00', retryClockNow(refreshed, 9500)), 1)
})

