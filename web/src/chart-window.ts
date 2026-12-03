export interface DatedRow { date: string }
export interface HistoryViewport {
  anchorDate: string | null
  count: number
  followLatest: boolean
}
export interface CandleWindow {
  start: number
  end: number
  count: number
  maxStart: number
}
function desiredCount(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 126
}
export function candleWindow(total: number, requested: number, start: number): CandleWindow {
  const count = Math.min(Math.max(0, total), desiredCount(requested))
  const maxStart = Math.max(0, total - count)
  const position = Number.isFinite(start) ? Math.round(start) : 0
  const first = Math.max(0, Math.min(maxStart, position))
  return { start: first, end: first + count, count, maxStart }
}
export function firstDateIndex(rows: DatedRow[], date: string): number {
  let low = 0, high = rows.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (rows[middle].date < date) low = middle + 1
    else high = middle
  }
  return low
}
export function latestViewport(rows: DatedRow[], count: number): HistoryViewport {
  const view = candleWindow(rows.length, count, rows.length)
  return { anchorDate: rows[view.start]?.date ?? null, count: desiredCount(count), followLatest: true }
}
export function resolveViewport(rows: DatedRow[], state: HistoryViewport, pinnedDate: string | null = null): CandleWindow {
  const start = state.followLatest ? rows.length : state.anchorDate == null ? rows.length : firstDateIndex(rows, state.anchorDate)
  let view = candleWindow(rows.length, state.count, start)
  if (pinnedDate && rows.length) {
    const index = firstDateIndex(rows, pinnedDate)
    if (rows[index]?.date === pinnedDate) {
      if (index < view.start) view = candleWindow(rows.length, state.count, index)
      else if (index >= view.end) view = candleWindow(rows.length, state.count, index - view.count + 1)
    }
  }
  return view
}
export function viewportAtStart(rows: DatedRow[], count: number, start: number, followLatest?: boolean): HistoryViewport {
  const view = candleWindow(rows.length, count, start)
  return {
    anchorDate: rows[view.start]?.date ?? null,
    count: desiredCount(count),
    followLatest: followLatest ?? view.end === rows.length,
  }
}
export function panViewport(rows: DatedRow[], state: HistoryViewport, direction: -1 | 1, pinnedDate: string | null = null): HistoryViewport {
  const view = resolveViewport(rows, state, pinnedDate)
  return viewportAtStart(rows, state.count, view.start + direction * Math.max(1, Math.floor(view.count / 2)))
}
export function resizeViewport(rows: DatedRow[], state: HistoryViewport, count: number, pinnedDate: string | null = null): HistoryViewport {
  const current = resolveViewport(rows, state, pinnedDate)
  return viewportAtStart(rows, count, current.end - desiredCount(count))
}
export function firstMonthIndex(rows: DatedRow[], month: string): number {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return -1
  const index = firstDateIndex(rows, month + '-01')
  return rows[index]?.date.startsWith(month + '-') ? index : -1
}
export function monthViewport(rows: DatedRow[], state: HistoryViewport, month: string): { viewport: HistoryViewport; date: string } | null {
  const index = firstMonthIndex(rows, month)
  if (index < 0) return null
  const view = candleWindow(rows.length, state.count, index - Math.floor(state.count / 2))
  return { viewport: viewportAtStart(rows, state.count, view.start, false), date: rows[index].date }
}
export function revealDate(rows: DatedRow[], state: HistoryViewport, date: string, pinnedDate: string | null = null): HistoryViewport {
  const current = resolveViewport(rows, state, pinnedDate)
  const index = firstDateIndex(rows, date)
  if (rows[index]?.date !== date) return state
  let start = current.start
  if (index < start) start = index
  else if (index >= current.end) start = index - current.count + 1
  return viewportAtStart(rows, state.count, start, false)
}
export function scrollbarStart(scrollLeft: number, maxScroll: number, maxStart: number): number {
  if (!Number.isFinite(scrollLeft) || maxScroll <= 0 || maxStart <= 0) return 0
  return Math.max(0, Math.min(maxStart, Math.round(scrollLeft / maxScroll * maxStart)))
}
export function scrollbarOffset(start: number, maxStart: number, maxScroll: number): number {
  if (maxStart <= 0 || maxScroll <= 0) return 0
  return Math.max(0, Math.min(maxScroll, start / maxStart * maxScroll))
}
/** Resize/content reflow can emit native scroll events before React has synchronized the thumb. */
export function scrollbarGeometryReady(clientWidth: number, scrollWidth: number, measuredWidth: number, total: number, visible: number): boolean {
  if (measuredWidth <= 0 || visible <= 0 || Math.abs(clientWidth - measuredWidth) > 1) return false
  const expected = Math.max(measuredWidth, measuredWidth * total / visible)
  return Math.abs(scrollWidth - expected) <= 2
}

