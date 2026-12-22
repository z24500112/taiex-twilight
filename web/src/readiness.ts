// What /screening-check and /backtests/check answer before a run (user,
// 2026-12-22): which data its conditions read is not in yet for its last days.
export type BehindDay = {date: string; have: number; expected: number; state: 'waiting' | 'importing' | 'finished' | 'unknown'; due_at?: string}
export type BehindSource = {id: string; name: string; fields: string[] | null; days: BehindDay[] | null; note?: string}
export type Readiness = {start: string; end: string; wanted: string; complete: string; items: BehindSource[]}

export const shortDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
const clock = (at: string) => new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false}).format(new Date(at))

/** One day of a source in words: 12/22 匯入中，目前 965／2,742 檔. */
export function behindText(day: BehindDay): string {
  const n = (v: number) => v.toLocaleString('zh-TW')
  // The two market indices are counted by index, not by stock.
  const have = day.have === 0 ? '還沒有資料' : `目前 ${n(day.have)}／${n(day.expected)} ${day.expected <= 2 ? '項' : '檔'}`
  switch (day.state) {
    case 'waiting': return `${shortDay(day.date)} ${have}，預計 ${day.due_at ? clock(day.due_at) : '稍後'} 開始匯入`
    case 'importing': return `${shortDay(day.date)} 匯入中，${have}`
    case 'finished': return `${shortDay(day.date)} 匯入已結束但不完整，${have}`
    default: return `${shortDay(day.date)} ${have}`
  }
}

export const isReady = (r: Readiness) => !r.wanted && r.items.length === 0

/** The days a run can move to: the last one everything is in for, when the
 *  run's own start is not after it. */
export function earlierDay(r: Readiness, ranged: boolean): string {
  return r.complete && r.complete < r.end && (!ranged || r.complete >= r.start) ? r.complete : ''
}

/** A condition's name without the notes a list of names has no room for. */
export const fieldNames = (source: BehindSource) => [...new Set((source.fields ?? []).map(name => name.replace(/ · 精算$/, '')))]
