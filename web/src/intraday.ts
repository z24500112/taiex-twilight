export interface MinuteBar {
  start: string; end: string; date: string; session: string
  open: number; high: number; low: number; close: number; volume: number | null
  average?: number | null; source: 'sampled' | 'official'; missing: boolean; forming: boolean
  revision: number; change: number | null; change_rate: number | null
  gap_before?: boolean
}
export const intervals = [1, 5, 10, 15, 30, 60] as const
export interface MinuteViewport { start: string; end: string; follow: boolean; count?: number; interval?: number }
// Preserve exact gap timestamps as viewport edges rather than mapping a missing
// interval to its adjacent candle. A new interval preserves chronological bounds.
export function minuteViewport(points: {start:string;bar:MinuteBar|null}[], date:string, state:MinuteViewport|null, interval:number, pinned:boolean) {
  const total=points.length
  if(!total)return {start:0,count:0,total}
  let start=state?points.findIndex(p=>Date.parse(p.start)>=Date.parse(state.start)):points.findIndex(p=>p.bar?.date===date)
  if(start<0)start=state?total-1:0
  let end=total-1
  if(state&&(!state.follow||pinned)){
    const after=points.findIndex(p=>Date.parse(p.start)>Date.parse(state.end))
    if(after>=0)end=Math.max(0,after-1)
  }
  let count=Math.max(1,end-start+1)
  if(state?.follow&&!pinned&&state.interval===interval&&state.count)count=state.count
  count=Math.min(total,Math.max(1,count))
  start=Math.max(0,Math.min(total-count,state?.follow&&!pinned?total-count:end-count+1))
  return {start,count,total}
}
export function chartTimeline(rows: MinuteBar[]): {start: string; bar: MinuteBar | null; index: number}[] {
  return rows.flatMap((bar,index) => {
    const previous=rows[index-1], current={start:bar.start,bar,index}
    // One explicit gap marker interrupts lines without fabricating zero-volume
    // bars. Minutes the server certifies as quiet (no trade, by the snapshots'
    // cumulative volume or the exchange tape: gap_before false) are not a gap:
    // the line runs on from the last trade (6182 had none at 11:11 on 2026-12-10).
    return previous && (previous.date!==bar.date || previous.session!==bar.session || (bar.gap_before ?? Date.parse(bar.start)>Date.parse(previous.end)))
      ? [{start:previous.end,bar:null,index:-1},current] : [current]
  })
}
export const minuteLabel = (value: string) => new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value))
export function containingBar(rows: MinuteBar[], timestamp: string | null): number {
  if (!timestamp) return -1
  const t = new Date(timestamp).getTime()
  return rows.findIndex(b => new Date(b.start).getTime() <= t && t < new Date(b.end).getTime())
}
export function timeIndex(rows: MinuteBar[], timestamp: string, right = false): number {
  if (!rows.length) return 0
  const containing = containingBar(rows, timestamp)
  if (containing >= 0) return containing
  const t = new Date(timestamp).getTime()
  const i = rows.findIndex(b => new Date(b.start).getTime() >= t)
  if (i < 0) return rows.length - 1
  return right && new Date(rows[i].start).getTime() > t ? Math.max(0, i - 1) : i
}
// The tiles keep these colours in both themes: their labels are white, so a
// flat or unquoted stock stays a dark grey tile like the red and green ones,
// and the deepest green stays dark enough for white (4.5:1, as the red).
export function heatColor(change: unknown, range = 10): string {
  if (change == null || change === '' || !Number.isFinite(Number(change))) return '#39475b'
  const n = Number(change)
  if (n === 0) return '#4b5668'
  const intensity = Math.min(Math.abs(n) / range, 1)
  return n > 0 ? `rgb(${Math.round(105 + 115 * intensity)},${Math.round(55 - 17 * intensity)},${Math.round(62 - 15 * intensity)})` : `rgb(${Math.round(38 - 12 * intensity)},${Math.round(90 + 40 * intensity)},${Math.round(73 + 5 * intensity)})`
}

// Warm-up history must not be presented as today's quote before the first bar.
export function selectedMinuteBar(rows:MinuteBar[],date:string,end:number,selection:string|null):MinuteBar|undefined {
 if(!rows.some(b=>b.date===date))return undefined
 return selection?rows[containingBar(rows,selection)]:rows[end]
}
