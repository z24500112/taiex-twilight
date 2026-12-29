// Which of an intraday chart's bars a script runs on. TradingView gives a script the last
// 10,000 bars and what comes ahead of them in the same week (1 to 10 minutes), month (15)
// or year (30 and 60): 56 charts of 12 symbols, 2026-12-29 (docs/pine-chart-engine.md). The
// candles ahead of them stay on the chart, without what the script draws.
import type {ExecutionRequest} from '@luxalgo/vela/plugin'

type Bars = ExecutionRequest['bars']
const least = 10_000, taipei = 8*3_600_000, day = 86_400_000

/** When the week, month or year of a bar begins, for a chart of so many minutes. */
function periodStart(time:number,minutes:number) {
  const at = new Date(time+taipei), year = at.getUTCFullYear()
  const start = minutes > 15 ? Date.UTC(year,0,1) : minutes > 10 ? Date.UTC(year,at.getUTCMonth(),1)
    : Math.floor((time+taipei)/day)*day-(at.getUTCDay()+6)%7*day
  return start-taipei
}

/** The window of one run: it begins where the first bars put it, and grows with the chart. */
export function scriptWindow(timeframe:string) {
  const minutes = /^\d+$/.test(timeframe) ? Number(timeframe) : 0
  let first:number|undefined
  return {
    bars(source:Bars):Bars {
      if (!minutes || !source.length) return source
      first ??= source.length > least ? periodStart(source[source.length-least].time,minutes) : -Infinity
      let lo = 0, hi = source.length
      while (lo < hi) {
        const mid = (lo+hi)>>>1
        if (source[mid].time < first) lo = mid+1
        else hi = mid
      }
      return lo ? source.slice(lo) : source
    },
    /** The chart has other bars now: its history is complete, or its replay begins or ends. */
    reset() {first = undefined},
  }
}
