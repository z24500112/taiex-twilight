// Calculates the scripts of the K線標籤 in the browser, with the engine and
// the data of 進階分析 (PineWorkspace.tsx) and no chart of its own: the same
// script on the same stock and timeframe writes the same texts in both. Read
// only by a page that has tags.
import type {ExecutionRequest,ExecutionSession} from '@luxalgo/vela/plugin'
import {api} from './api'
import {tagTexts,type TagText} from './chart-tags'
import {createPineEngine} from './pine-engine'
import {loadPineEventDataset,loadPineSeedBars} from './pine-events'
import {createPineFeed} from './pine-feed'
import {footprintSource} from './pine-footprints'
import {indexSymbolInfo} from './pine-index-symbols'
import type {SessionDate} from './pine-periods'
import {shareReads} from './pine-shared-read'
import {toneTheme} from './theme-colors'

export type TagRequest = {symbol:string;timeframe:string
  /** The analysis date: nothing after it is read. */
  date:string
  /** Goes on with the candle under way, as its price changes. */
  live:boolean;sources:readonly string[]}
export type TagHandlers = {
  onTexts(source:string,texts:TagText[]):void
  onError(source:string,message:string):void
}
type Bars = ExecutionRequest['bars']
type Feed = ReturnType<typeof createPineFeed>
type Reading = {date:string;feed:Feed;signal:AbortSignal;footprints:ReturnType<typeof footprintSource>}

// As many candles as 進階分析 asks for: how far back a script begins changes what it says.
const chartBars = 32_000
// TradingView's most. A script that asks for fewer (50, unless it says) would leave the
// older candles without theirs, where the page shows only some of its texts.
const mostLabels = 500

// One engine for the page: it keeps the scripts it has compiled for the next stock.
// Its reads are those of the stock on screen (`reading`).
let reading:Reading|undefined
let engine:ReturnType<typeof createPineEngine>|undefined
function theEngine() {
  const now = () => {if (!reading) throw Error('已換到別的股票'); return reading}
  return engine ??= createPineEngine(
    async (author,name,version) => (await api<{source:string}>('/pine-libraries/'+[author,name,String(version)].map(encodeURIComponent).join('/'),{signal:now().signal})).source,
    async (kind,ticker,field,period,asOf) => loadPineEventDataset(kind,ticker,field,period,now().date,api,now().signal,asOf),
    async ticker => indexSymbolInfo(ticker) ?? now().feed.lookupSymbolInfo(ticker),
    async (...asked) => now().footprints(...asked),
    async (source,ticker) => loadPineSeedBars(source,ticker,now().date,api,now().signal),
    async (ticker,timeframe,range) => now().feed.loadRange!({symbol:ticker,timeframe},range),
    async year => (await api<{items:SessionDate[]}>('/pine-calendar?from='+year+'-01-01&to='+year+'-12-31',{signal:now().signal})).items,
    () => 40,(market,notify) => reading?.feed.watchSeries(market,notify),undefined,() => toneTheme())
}

/** Calculates each script, one after another, and goes on with a live chart until stopped. */
export function runChartTags({symbol,timeframe,date,live,sources}:TagRequest,{onTexts,onError}:TagHandlers):{stop():void} {
  const scope = new AbortController()
  // `turn`: which reading of the candles is the one that counts.
  let bars:Bars = [], unsubscribe = () => {}, turn = 0
  const sessions:ExecutionSession[] = [], waiting = new Set<() => void>()
  const messageOf = (error:unknown) => error instanceof Error ? error.message : String(error)
  const feed = createPineFeed(date,shareReads(api),scope.signal,undefined,() => {
    // A candle of the past was corrected: all of it anew.
    if (scope.signal.aborted) return
    end()
    void begin()
  })
  const own:Reading = {date,feed,signal:scope.signal,footprints:footprintSource(date,feed,api,scope.signal)}
  function end() {
    unsubscribe(); unsubscribe = () => {}
    for (const session of sessions.splice(0)) session.stop()
    for (const go of [...waiting]) go()
  }
  // A page in the background shows nobody anything: it catches up once it is seen.
  let missed = false
  const notify = () => {if (document.hidden) missed = true; else for (const session of sessions) session.notifyBars()}
  const seen = () => {if (missed && !document.hidden) {missed = false; notify()}}
  const visible = () => new Promise<void>(resolve => {
    if (!document.hidden) return resolve()
    const look = () => {if (!document.hidden || scope.signal.aborted) {document.removeEventListener('visibilitychange',look); scope.signal.removeEventListener('abort',look); resolve()}}
    document.addEventListener('visibilitychange',look)
    scope.signal.addEventListener('abort',look)
  })

  async function calculate(source:string,index:number,over:() => boolean) {
    const engine = theEngine()
    const prepared = await engine.prepare(source,'chart-tag-'+index)
    if (over()) return
    const market = {symbol,timeframe,symbolInfo:feed.symbolInfo?.({symbol} as never)}
    const overlay = (prepared.meta as {overlay?:boolean}|undefined)?.overlay !== false
    await new Promise<void>(resolve => {
      const done = () => {waiting.delete(done); resolve()}
      waiting.add(done)
      const session = engine.execute({prepared,market,bars,getBars:() => bars,inputs:{},
        fetchSeries:(ticker:string,frame:string,range:never) => feed.loadRange!({symbol:ticker,timeframe:frame},range),
        props:prepared.props?.some(prop => prop.key === 'max_labels_count') ? {max_labels_count:mostLabels} : {},
        visibleRange:bars.length ? {left:bars[0].time,right:bars[bars.length-1].time} : undefined,
        mode:live && !prepared.reactsToViewport ? 'live' : 'static',historyState:'complete'} as unknown as ExecutionRequest,{
        onModel(model) {
          if (!sessions.includes(session)) return
          onTexts(source,tagTexts(model as never,bars as never,overlay))
          done()
        },
        onDone:done,
        onError(error) {
          if (sessions.includes(session)) onError(source,error.message)
          done()
        },
      })
      sessions.push(session)
    })
  }

  async function begin() {
    const mine = ++turn, over = () => scope.signal.aborted || mine !== turn
    await visible()
    if (over()) return
    try {
      const loaded = await feed.load!({symbol,timeframe,bars:chartBars} as never) as Bars
      if (over()) return
      if (!loaded.length) throw Error('這個週期還沒有行情')
      bars = loaded
    } catch (error) {
      if (!over()) for (const source of sources) onError(source,messageOf(error))
      return
    }
    // Ahead of the scripts: a candle that ends while a large one calculates is not missed.
    if (live) unsubscribe = feed.subscribe!({symbol,timeframe} as never,bar => {
      const last = bars[bars.length-1]
      if (bar.time < last.time || bar.time === last.time && JSON.stringify(bar) === JSON.stringify(last)) return
      bars = bar.time === last.time ? [...bars.slice(0,-1),bar] : [...bars,bar]
      notify()
    })
    for (const [index,source] of sources.entries()) {
      await visible()
      if (over()) return
      try { await calculate(source,index,over) }
      catch (error) { if (!over()) onError(source,messageOf(error)) }
    }
  }

  // The scripts of the stock before are stopped by now: the page stops one run ahead of the next.
  reading = own
  document.addEventListener('visibilitychange',seen)
  void begin()
  return {stop() {
    scope.abort()
    document.removeEventListener('visibilitychange',seen)
    end()
    feed.destroy?.()
    if (reading === own) reading = undefined
  }}
}
