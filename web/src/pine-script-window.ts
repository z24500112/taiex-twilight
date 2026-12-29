// Which bars of a chart of one minute a script runs on. TradingView gives a script the last
// 10,000 bars and what comes ahead of them in the same week: measured on 19 symbols,
// 2026-12-29 (docs/pine-chart-engine.md). The candles ahead of them stay on the chart,
// without what the script draws.
import type {ExecutionRequest} from '@luxalgo/vela/plugin'

type Bars = ExecutionRequest['bars']
const least = 10_000, taipei = 8*3_600_000, day = 86_400_000

/** When the week of a bar begins. */
function weekStart(time:number) {
  const local = time+taipei
  return Math.floor(local/day)*day-(new Date(local).getUTCDay()+6)%7*day-taipei
}

/** The window of one run: it begins where the first bars put it, and grows with the chart. */
export function scriptWindow(timeframe:string) {
  let first:number|undefined
  return {
    bars(source:Bars):Bars {
      if (timeframe !== '1' || !source.length) return source
      first ??= source.length > least ? weekStart(source[source.length-least].time) : -Infinity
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
