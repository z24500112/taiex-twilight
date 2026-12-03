export function timestampMs(value: string | null | undefined): number | null {
  if (!value?.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}
export function retryTimeText(value: string | null | undefined): string {
  const ms = timestampMs(value)
  if (ms == null) return '—'
  const parts = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? ''
  return part('year') + '/' + part('month') + '/' + part('day') + ' ' +
    part('hour') + ':' + part('minute') + ':' + part('second')
}
export function retrySeconds(nextRun: string | null | undefined, nowMs: number): number | null {
  const deadline = timestampMs(nextRun)
  if (deadline == null || !Number.isFinite(nowMs)) return null
  return Math.max(0, Math.ceil((deadline - nowMs) / 1000))
}
export function countdownText(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—'
  const total = Math.max(0, Math.ceil(seconds))
  const days = Math.floor(total / 86400)
  const hh = String(Math.floor(total % 86400 / 3600)).padStart(2, '0')
  const mm = String(Math.floor(total % 3600 / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return (days ? days + ' 天 ' : '') + hh + ':' + mm + ':' + ss
}
export interface RetryClockAnchor { serverMs: number; monotonicMs: number }
export function retryClockAnchor(serverTime: string | null | undefined, wallNow: number, monotonicNow: number): RetryClockAnchor {
  return { serverMs: timestampMs(serverTime) ?? wallNow, monotonicMs: monotonicNow }
}
export function retryClockNow(anchor: RetryClockAnchor, monotonicNow: number): number {
  return anchor.serverMs + Math.max(0, monotonicNow - anchor.monotonicMs)
}

