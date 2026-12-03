import {parsePineTimeframe,type PineUnit} from './pine-periods.ts'

const day=86_400
// TradingView uses 31-day months when converting the declaration's window
// to a request's bar count. This is independent of Pine's timeframe.in_seconds().
const depthSeconds:Record<Exclude<PineUnit,'T'>,number>={'':60,S:1,D:day,W:7*day,M:31*day}

export function requestHistoryDepth(value:unknown,limit:number,calculatedBars:number,chartFrame:string,sourceFrame:string,includeErrorCode=false) {
  if(typeof value==='number'&&!Number.isNaN(value)){
    if(value<=0)throw Error("Invalid value of the 'calc_bars_count' argument ("+value+") in the 'request.security' function. It must be > 0."+
      (includeErrorCode?' (RE10001)':''))
    return Math.min(value,limit)
  }
  if(!calculatedBars)return undefined
  const chart=parsePineTimeframe(chartFrame), source=parsePineTimeframe(sourceFrame)
  if(chart.unit==='T'||source.unit==='T')return undefined
  return Math.min(limit,Math.floor(calculatedBars*chart.multiplier*depthSeconds[chart.unit]/
    (source.multiplier*depthSeconds[source.unit])))
}

export function createRequestHistory() {
  const windows=new Map<string,number|undefined>()
  let replay=false
  let chartDepth=0
  return {
    chartBars:(declared:number)=>declared?Math.max(declared,chartDepth):0,
    includeChartBars(declared:number,requested:number|undefined) {
      if(declared && requested!==undefined && requested>Math.max(declared,chartDepth)){
        chartDepth=requested
        replay=true
      }
    },
    depth(symbol:string,timeframe:string,requested:number|undefined) {
      const key=JSON.stringify([symbol,parsePineTimeframe(timeframe).name])
      if(windows.has(key)){
        const previous=windows.get(key)
        if(previous===undefined||requested!==undefined&&requested<=previous)return previous
        // A later call can expand the shared dataset. Re-run the earlier
        // calls against the same window before publishing their output.
        replay=true
      }
      windows.set(key,requested)
      return requested
    },
    pending:()=>replay,
    acknowledge(){replay=false},
    reset(){windows.clear();chartDepth=0;replay=false},
  }
}
