import type { ContextSelect, EngineContextSnapshot, ExecutionRequest, ExecutionHandlers, ExecutionSession, PreparedScript, ScriptingEngine, SymbolInfo } from '@luxalgo/vela/plugin'
import type { FootprintSource } from '@luxalgo/vela-pinets'
import type {SessionDate} from './pine-periods'
import type { PineEventPoint } from './pine-events'
import type { WatchPineSeries } from './pine-feed'
import { scriptInputs, styleInputs, withStyleSettings } from './pine-style-settings'
import { withLegendPricescale } from './pine-legend-args'

export type LibraryLookup = (author:string,name:string,version:number)=>Promise<string|null>
export type PineEventSample = PineEventPoint
export type EventLookup = (kind:string,symbol:string,field:string,period?:string,asOf?:number)=>Promise<PineEventSample[]|{unit:string;items:PineEventSample[];forecast?:Record<string,number>}>
export type SeedBar = {openTime:number;closeTime:number;open:number;high:number;low:number;close:number;volume:number;availableAt:number}
export type SeedLookup = (source:string,symbol:string)=>Promise<SeedBar[]>
export type PineRequestLimit = 40|64
export type PineLog = {level:'log'|'warn'|'error';text:string}
/** A script's new Pine Logs: `replace` when they start a new calculation of
 *  that script (instance), which TradingView's Pine Logs then show alone. */
export type PineLogListener = (logs:PineLog[], replace:boolean, instance:string)=>void
export type PineBarChangeReason = Parameters<ExecutionSession['notifyBars']>[0] | 'secondary'
type EventData = {kind:string; [key:string]:any}
// The script's own calculation time. A multi-timeframe script on a stock with
// minute candles from March 2026 (about 50,000 one-minute bars, the history
// TradingView itself requests) needs about a minute in this engine.
const executionLimit = 120_000
const scriptCurrency = '依腳本設定'
let runtime: Promise<Blob> | undefined
function workerSource() {
  if (!runtime) runtime = fetch('/pine-runtime.js', {credentials:'omit'}).then(async r => {
    if (!r.ok || !r.headers.get('content-type')?.includes('javascript')) throw Error('無法取得 Pine 執行引擎')
    return new Blob([await r.arrayBuffer()], {type:'application/javascript'})
  }).catch(error => { runtime = undefined; throw error })
  return runtime
}

/** One opaque frame and terminable worker per compilation/execution. No account credentials
 * cross the bridge. Data callbacks, including nested library imports, run in the host. */
function channel(onEvent:(message:EventData)=>void, onFailure:(error:Error)=>void) {
  const iframe = document.createElement('iframe')
  iframe.hidden = true
  iframe.setAttribute('sandbox','allow-scripts')
  iframe.title = 'Pine 執行環境'
  const wire = new MessageChannel()
  let alive = true, connected = false
  const queue: EventData[] = []
  const pending = new Map<number,(value:any,error?:string)=>void>()
  // The limit counts the script's own work. While the worker waits for the
  // host to answer a data request (candles, symbols, events, libraries) the
  // clock stops, as TradingView does not count loading its data against a
  // script: a multi-timeframe script reads its minute candles one request
  // after another, and the first run on a page fetches them over the network.
  let sequence = 0, timer:ReturnType<typeof setTimeout>|undefined, budget:number|undefined, started = 0, reads = 0
  function run() {
    if (budget === undefined || reads || timer) return
    started = Date.now()
    timer = setTimeout(()=>fail(Error('Pine 執行逾時，已停止該腳本')),budget)
  }
  function pause() {
    if (!timer || budget === undefined) return
    clearTimeout(timer); timer = undefined
    budget = Math.max(0, budget-(Date.now()-started))
  }
  function arm() {if (budget === undefined) {budget = executionLimit; run()}}
  function settleTimer() {clearTimeout(timer);timer=undefined;budget=undefined}
  function stop(message='Pine 執行已停止') {
    if (!alive) return
    alive = false; settleTimer()
    wire.port1.postMessage({kind:'dispose'})
    wire.port1.close(); wire.port2.close(); iframe.remove()
    for (const settle of pending.values()) settle(null,message)
    pending.clear(); queue.length = 0
  }
  function fail(error:Error) {if (alive) {stop(error.message);onFailure(error)}}
  function send(msg:EventData) {
    if (!alive) return
    if (connected) wire.port1.postMessage(msg)
    else queue.push(msg)
    if (msg.kind === 'data') {reads = Math.max(0, reads-1); run()}
  }
  function call<T>(msg:EventData) {
    if (!alive) return Promise.reject<T>(Error('Pine 執行已停止'))
    const id = ++sequence
    return new Promise<T>((resolve,reject)=>{
      pending.set(id,(value,error)=>error?reject(Error(error)):resolve(value))
      send({...msg,id})
    })
  }
  wire.port1.onmessage = ({data:message}) => {
    if (!alive) return
    if (message.kind === 'connected') {
      connected = true
      for (const request of queue.splice(0)) send(request)
    } else if (message.kind === 'fatal') fail(Error(message.message))
    else if (message.kind === 'reply') {
      const resolve = pending.get(message.id); pending.delete(message.id)
      resolve?.(message.value,message.error)
    } else {
      if (['model','error','done','deferred'].includes(message.kind)) settleTimer()
      if (message.kind === 'read') {reads++; pause()}
      onEvent(message)
    }
  }
  iframe.onload = () => {
    void workerSource().then(blob=>{
      if (alive) iframe.contentWindow?.postMessage(blob,'*',[wire.port2])
    }).catch(fail)
  }
  iframe.onerror=()=>fail(Error('無法載入 Pine 隔離環境'))
  arm()
  iframe.src = '/pine-sandbox.html'
  document.body.appendChild(iframe)
  return {send,call,arm,stop}
}

export function createPineEngine(resolveLibrary:LibraryLookup, events?:EventLookup, lookupSymbol?:(symbol:string)=>Promise<SymbolInfo>,
  footprints?:FootprintSource, seeds?:SeedLookup, seriesLookup?:ExecutionRequest['fetchSeries'], calendar?:(year:number)=>Promise<SessionDate[]>,
  getRequestLimit?:()=>PineRequestLimit, watchSeries?:WatchPineSeries, onLogs?:PineLogListener): ScriptingEngine & {terminate():void} {
  const workers = new Set<ReturnType<typeof channel>>()
  let disposed = false
  function spawn(handlers:ExecutionHandlers, fetchSeries?:ExecutionRequest['fetchSeries'], forecastAsOf?:()=>number, logInstance='') {
    if (disposed) throw Error('進階分析已關閉')
    const endpoint = channel(message=>{
      switch (message.kind) {
        case 'model':
          for(const level of message.value.priceLines??[])level.pineLevel=true
          handlers.onModel(message.value)
          break
        case 'done': handlers.onDone?.(); break
        case 'warning': handlers.onWarning?.(message.value); break
        case 'alert': handlers.onAlert?.(message.value); break
        case 'logs': {
          const logs = message.value as PineLog[]
          for(const {level,text} of logs)console[level](text)
          onLogs?.(logs,message.replace===true,logInstance)
          break
        }
        case 'error': handlers.onError?.(Error(message.message)); break
        case 'read': {
          const answer = async () => {
            const [a,b,c,d] = message.args
            if (message.resource==='calendar' && calendar && Number.isInteger(a) && a>=1 && a<=9999) return calendar(a)
            if (message.resource === 'library' && typeof a === 'string' && typeof b === 'string' && Number.isSafeInteger(c)) return resolveLibrary(a,b,c)
            if (message.resource === 'bars' && fetchSeries && typeof a === 'string' && typeof b === 'string') return fetchSeries(a,b,c)
            if (message.resource === 'events' && events && [a,b,c].every(v=>typeof v === 'string')) return events(a,b,c,d,a==='forecast'?forecastAsOf?.():undefined)
            if (message.resource === 'symbol' && lookupSymbol && typeof a==='string') return lookupSymbol(a)
            if (message.resource === 'footprints' && typeof a==='string' && typeof b==='string') return footprints?footprints(a,b,c):[]
            if (message.resource === 'seed' && seeds && typeof a==='string' && typeof b==='string') return seeds(a,b)
            throw Error('本站尚未提供這項 Pine 資料請求')
          }
          void answer().then(value=>endpoint.send({kind:'data',id:message.id,value}),error=>
            endpoint.send({kind:'data',id:message.id,error:String(error?.message??error),status:error?.status}))
          break
        }
      }
    },error=>{workers.delete(endpoint); handlers.onError?.(error)})
    workers.add(endpoint)
    return endpoint
  }
  function close(worker:ReturnType<typeof channel>) {workers.delete(worker);worker.stop()}
  return {
    language:'pine', capabilities:{streaming:true,visibleRange:true,inputs:true,props:true},
    async prepare(source,instanceId) {
      // The preview and the release share the measured worker and chart bundles.
      // The published HTML declares which source language the chart accepts.
      if (document.querySelector('meta[name="pine-chart-version"][content="6"]')) {
        const {detectVersion} = await import('openpinescript')
        const version = detectVersion(source)
        if (version !== 6) throw Error('這份圖表腳本是 Pine v'+version+'。目前支援 Pine Script v6。')
      }
      const worker = spawn({onModel(){}})
      try {
        const prepared = await worker.call<PreparedScript>({kind:'prepare',source,instanceId})
        // Vela populates every property before applying a study. Selecting the
        // script default lets Pine resolve its declaration (or chart currency),
        // while every explicit currency remains selectable, including USD.
        const currency=prepared.props?.find(prop=>prop.key==='currency')
        if(currency?.options){
          currency.options=[scriptCurrency,...currency.options]
          currency.defval=scriptCurrency
        }
        return {...prepared,token:{source,instanceId}}
      } finally {close(worker)}
    },
    execute(request,handlers): ExecutionSession {
      const {source,instanceId} = request.prepared.token as {source:string,instanceId:string}
      let initialCalculation=Date.now()
      const {getBars,fetchSeries,prepared,...execution} = request
      // With no override, the worker takes precision and account currency
      // from the original declaration and the chart's instrument metadata.
      const precisionProperty=prepared.props?.find(prop=>prop.key==='precision')
      const scriptProps=(props:ExecutionRequest['props'])=>{
        if(!props)return props
        const overrides={...props}
        if(precisionProperty && overrides.precision===precisionProperty.defval)delete overrides.precision
        if(overrides.currency===scriptCurrency)delete overrides.currency
        return overrides
      }
      const notifyBars = (reason?: PineBarChangeReason) => {
        if (reason==='backfill')return
        worker.arm()
        worker.send({kind:'bars',bars:getBars?.()??request.bars,reason})
      }
      const tracked = request.mode==='live'?watchSeries?.(request.market,()=>notifyBars('secondary')):undefined
      // The Style and Visibility settings apply to the model the script yields;
      // changing only them re-dresses the last model instead of a new run.
      let styles=styleInputs(execution.inputs), lastModel:Parameters<ExecutionHandlers['onModel']>[0]|undefined
      let ownInputs=JSON.stringify(scriptInputs(execution.inputs)??{}), ownProps=JSON.stringify(execution.props??{})
      const dress=(model:Parameters<ExecutionHandlers['onModel']>[0])=>withLegendPricescale(withStyleSettings(model,styles,execution.market.timeframe),Number(execution.market.symbolInfo?.pricescale) || undefined)
      const styled:ExecutionHandlers={...handlers,onModel(model){lastModel=model;handlers.onModel(dress(model))}}
      const worker = spawn(styled,tracked?.fetch??seriesLookup??fetchSeries,()=>initialCalculation,instanceId)
      // The stock page opens a chart by its local code (e.g. 2330). Pine
      // identifies that same chart by the exchange ID returned by the feed.
      const {market}=execution
      const info=market.symbolInfo
      const chartMarket=info?.ticker===market.symbol && typeof info.tickerid==='string' && /^(?:TWSE|TPEX):/.test(info.tickerid)
        ? {...market,symbol:info.tickerid} : market
      worker.send({kind:'execute',source,instanceId,request:{...execution,inputs:scriptInputs(execution.inputs),market:chartMarket,props:scriptProps(execution.props),requestLimit:getRequestLimit?.()}})
      return {
        stop:()=>{tracked?.stop();close(worker);onLogs?.([],true,instanceId)},
        getContext:(select?:ContextSelect)=>worker.call<EngineContextSnapshot|null>({kind:'context',select}),
        update:(inputs,props)=>{
          styles=styleInputs(inputs)
          const own=JSON.stringify(scriptInputs(inputs)??{}), declared=JSON.stringify(props??{})
          if(own===ownInputs&&declared===ownProps){if(lastModel)handlers.onModel(dress(lastModel));return}
          ownInputs=own;ownProps=declared
          initialCalculation=Date.now();worker.arm();worker.send({kind:'update',inputs:scriptInputs(inputs),props:scriptProps(props)})
        },
        setVisibleRange:range=>{if (prepared.reactsToViewport) {worker.arm();worker.send({kind:'range',range})}},
        notifyBars,
      }
    },
    terminate() {disposed=true; for (const worker of workers) close(worker)}
  }
}
