import type { ContextSelect, EngineContextSnapshot, ExecutionRequest, ExecutionHandlers, ExecutionSession, PreparedScript, ScriptingEngine, SymbolInfo } from '@luxalgo/vela/plugin'
import type { FootprintSource } from '@luxalgo/vela-pinets'
import type {SessionDate} from './pine-periods'
import type { PineEventPoint } from './pine-events'
import type { WatchPineSeries } from './pine-feed'
import { scriptInputs, styleInputs, withStyleSettings } from './pine-style-settings'
import { withLegendPricescale } from './pine-legend-args'
import { canSuspend, UNSUPPORTED } from './pine-wasm'
import { scriptWindow } from './pine-script-window'
import { handedOut, patched, unpacked } from './pine-model-patch'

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
/** `stockReplay`, `stockReset`: bar replay has begun or moved its start, and has ended
 *  (web/pine-vela-replay-build.ts). Both calculate afresh. */
export type PineBarChangeReason = Parameters<ExecutionSession['notifyBars']>[0] | 'secondary' | 'stockReplay' | 'stockReset'
type EventData = {kind:string; [key:string]:any}
// The script's own calculation time. A multi-timeframe script on a stock with
// minute candles from March 2026 (about 50,000 one-minute bars, the history
// TradingView itself requests) needs about a minute in this engine.
const executionLimit = 120_000
// Behind a result the chart shows already, of a script that comes to an end.
const patientLimit = 3*executionLimit
/** Vela's request, of a session that starts while the chart is replayed (web/pine-vela-replay-build.ts). */
type ReplayedRequest = ExecutionRequest & {stockReplay?:boolean}
type KeptModel = Parameters<ExecutionHandlers['onModel']>[0]
type KeptWarning = Parameters<NonNullable<ExecutionHandlers['onWarning']>>[0]
type KeptResult = {key:string; bars:string; model:KeptModel; warnings:KeptWarning[]; logs:PineLog[]
  contexts:Map<string,EngineContextSnapshot|null>; at:number; owner:KeptOwner}
// The calculation behind a kept result. When its chart study is removed (the
// script applied again in its place) its worker stays parked, with the
// secondary contexts it kept, until a replayed result needs to calculate.
type KeptOwner = {parked:boolean; adopt:(handlers:ExecutionHandlers,instanceId:string,bars:()=>Bars)=>ExecutionSession; release:()=>void}
// The last results of three scripts, for a quarter of an hour: requested
// data the chart's bars do not show (a later import) is read again after it.
const keptResultLimit = 3, keptResultTtl = 15*60_000, keptLogLimit = 10_000
// The Rust engine's workers that keep the script they compiled for its next run.
// A module's memory never shrinks, and a large script takes over 100 MB.
const idleLimit = 3, idleTtl = 60_000, idleMemory = 150*1024*1024
const barFields = ['time','open','high','low','close','volume','closeTime','forming'] as const
/** Two FNV-1a hashes of every bar, with the count and the edges. */
function barsKey(bars:ExecutionRequest['bars']) {
  let a = 0x811c9dc5, b = 0x01000193
  for (const bar of bars) for (const field of barFields) {
    const text = String((bar as unknown as Record<string,unknown>)[field])
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      a = Math.imul(a ^ code, 0x01000193)
      b = Math.imul(b + code, 0x5bd1e995) ^ (b >>> 15)
    }
  }
  return [bars.length, bars[0]?.time, bars.at(-1)?.time, (a >>> 0).toString(16), (b >>> 0).toString(16)].join(':')
}
const scriptCurrency = '依腳本設定'
let runtime: Promise<Blob> | undefined
function workerSource() {
  if (!runtime) runtime = fetch('/pine-runtime.js', {credentials:'omit'}).then(async r => {
    if (!r.ok || !r.headers.get('content-type')?.includes('javascript')) throw Error('無法取得 Pine 執行引擎')
    return new Blob([await r.arrayBuffer()], {type:'application/javascript'})
  }).catch(error => { runtime = undefined; throw error })
  return runtime
}

/** The engine that calculates a script: the Rust one (pine-rust-worker.ts), in
 *  a browser that has what it needs, or the JavaScript one (pine-worker.ts). */
export type PineEngineKind = 'rust'|'js'
type RustFiles = {worker:Blob;module:Blob}
type Bars = ExecutionRequest['bars']
/** The messages an engine calculates for. */
const calculates = (msg:EventData) => ['execute','update','bars','range'].includes(msg.kind)
/** The bars as they are now, the last one a copy: the chart changes that one in place. */
const barsOf = (bars:Bars):Bars => bars.map((bar,i) => i === bars.length-1 ? {...bar} : bar)
/** Every bar as it is now: the chart changes some in place. */
const barsAsTheyAre = (bars:Bars) => {
  const values = new Float64Array(bars.length*barFields.length)
  bars.forEach((bar,i) => barFields.forEach((field,k) => {values[i*barFields.length+k] = Number((bar as unknown as Record<string,unknown>)[field] ?? NaN)}))
  return values
}
/** Whether `bars` are those and more behind them. */
function goOnFrom(before:Float64Array,bars:Bars) {
  if (bars.length*barFields.length <= before.length || !before.length) return false
  const now = barsAsTheyAre(bars.slice(0,before.length/barFields.length))
  return before.every((value,i) => Object.is(value,now[i]))
}
const rustPatience = 5_000
let rustFiles: RustFiles|undefined, rustAbsent = false, loadingRust: Promise<void>|undefined
/** Its worker and module. A site that does not deliver them is not asked
 *  again; after a failed read the next script asks. */
function loadRust() {
  if (rustFiles || rustAbsent || !wantsRust()) return Promise.resolve()
  const load = async (path:string,type:string) => {
    const r = await fetch(path,{credentials:'omit'})
    if (r.status >= 500) throw Error('無法取得 Pine 執行引擎')
    return r.ok && r.headers.get('content-type')?.includes(type) ? r.blob() : undefined
  }
  return loadingRust ??= Promise.all([load('/pine-rust-worker.js','javascript'),load('/pine-engine.wasm','wasm')])
    .then(([worker,module]) => {if (worker && module) rustFiles = {worker,module}; else rustAbsent = true},() => {})
    .finally(() => {loadingRust = undefined})
}
/** Whether this browser can run it, and the member has not turned it off. */
function wantsRust() {
  try { return canSuspend() && localStorage.getItem('pine-engine') !== 'js' } catch { return canSuspend() }
}
const engineNow = ():PineEngineKind => rustFiles && wantsRust() ? 'rust' : 'js'

/** One opaque frame and terminable worker per compilation/execution. No account credentials
 * cross the bridge. Data callbacks, including nested library imports, run in the host.
 * What the Rust engine cannot run goes to the JavaScript engine, as it is by then. */
function channel(onEvent:(message:EventData)=>void, onFailure:(error:Error)=>void, engine:PineEngineKind, refusal:{takesOver:()=>boolean;onRefused:()=>void}, limit=executionLimit) {
  let iframe!:HTMLIFrameElement, wire!:MessageChannel
  let alive = true, connected = false
  const queue: EventData[] = []
  const pending = new Map<number,(value:any,error?:string)=>void>()
  // The Rust engine is given one calculation at a time. `run`: the last one, a message
  // `execute` with all of its settings and bars; `busy`: it has not come to its end;
  // `before`: the one it goes on from. `wanted`: what the messages since have made of it,
  // and whether that is to be calculated from the first bar on (`anew`).
  let run:EventData|undefined, before:EventData|undefined, busy = false, memory = 0
  let wanted:{run:EventData;anew:boolean}|undefined
  // The bars of the run, on a chart that does not go on by itself (bar replay), and
  // whether the engine can go on from them (`anew`: it ended with an error).
  let ran:Float64Array|undefined, goesOn:boolean|'anew' = false
  // What is asked about the chart ahead of the calculation that is wanted.
  const held:EventData[] = []
  // The JavaScript engine in its place begins with the run ahead of the bars under way
  // and goes on with them as it would have. What it says of the first the page has heard:
  // `behind` it come the bars.
  let behind:EventData|undefined
  // It takes messages while it calculates: which of them a result is of nobody knows
  // (`mixed`), but where they were the same bars once more. `of`: the key of its bars.
  let running = false, mixed = false, still = false, of = ''
  // The Rust engine's last model, which it says the changes of.
  let base:KeptModel|undefined
  const asked = new Map<number,EventData>()
  // The limit counts the script's own work. While the worker waits for the
  // host to answer a data request (candles, symbols, events, libraries) the
  // clock stops, as TradingView does not count loading its data against a
  // script: a multi-timeframe script reads its minute candles one request
  // after another, and the first run on a page fetches them over the network.
  let sequence = 0, timer:ReturnType<typeof setTimeout>|undefined, budget:number|undefined, started = 0, reads = 0
  function tick() {
    if (budget === undefined || reads || timer) return
    started = performance.now()
    timer = setTimeout(()=>fail(Error('Pine 執行逾時，已停止該腳本')),budget)
  }
  function pause() {
    if (!timer || budget === undefined) return
    clearTimeout(timer); timer = undefined
    budget = Math.max(0, budget-(performance.now()-started))
  }
  function arm() {if (budget === undefined) {budget = limit; tick()}}
  function settleTimer() {clearTimeout(timer);timer=undefined;budget=undefined}
  function stop(message='Pine 執行已停止') {
    if (!alive) return
    alive = false; settleTimer()
    close()
    for (const settle of pending.values()) settle(null,message)
    pending.clear(); queue.length = 0
  }
  function fail(error:Error) {if (alive) {stop(error.message);onFailure(error)}}
  function close() {
    wire.port1.postMessage({kind:'dispose'})
    wire.port1.close(); wire.port2.close(); iframe.remove()
  }
  function useJavaScript() {
    if (!alive || engine === 'js') return
    if (refusal.takesOver()) return stop()
    close(); connected = false; settleTimer(); reads = 0
    engine = 'js'
    base = undefined
    const first = wanted?.anew ? wanted.run : before ?? run, now = (wanted ?? {run}).run
    behind = first && first !== now ? {kind:'bars',bars:now!.request.bars} : undefined
    run = before = wanted = undefined; busy = false; held.length = 0
    queue.length = 0
    if (first) calculate(first)
    queue.push(...asked.values())
    arm(); open()
    refusal.onRefused()
  }
  function post(msg:EventData) {
    if (connected) wire.port1.postMessage(msg)
    else queue.push(msg)
  }
  /** Gives the JavaScript engine what it calculates for. */
  function calculate(msg:EventData) {
    if (msg.kind === 'execute') still = msg.request.mode === 'static'
    const bars = msg.kind === 'execute' ? msg.request.bars : msg.bars, key = still && bars ? barsKey(bars) : of
    if (running && (msg.kind !== 'bars' || key !== of)) mixed = true
    running = true; of = key
    // New settings have all of the limit, whatever is under way took of it.
    if (msg.kind !== 'bars') settleTimer()
    arm()
    post(msg)
  }
  /** What the run becomes with a message. */
  function want(msg:EventData) {
    if (msg.kind === 'execute') {wanted = {run:{...msg,request:{...msg.request,bars:barsOf(msg.request.bars)}},anew:true}; return}
    const from = wanted?.run ?? run
    if (!from) return
    const request = {...from.request}
    let anew = wanted?.anew === true || msg.kind !== 'bars'
    if (msg.kind === 'update') {request.inputs = {...request.inputs,...msg.inputs}; request.props = {...request.props,...msg.props}}
    else if (msg.kind === 'range') request.visibleRange = msg.range
    else {
      request.bars = barsOf(msg.bars)
      if (msg.reason === 'complete') request.historyState = 'complete'
      if (msg.replay !== undefined) request.replay = msg.replay
      anew ||= msg.reason === 'complete' || msg.reason === 'stockReset' || request.historyState === 'backfill'
    }
    wanted = {run:{...from,request},anew}
  }
  /** Has the Rust engine calculate what is wanted, once it is done with the run before. */
  function goOn() {
    if (busy || !wanted) return
    let next = wanted.run, told = next
    before = undefined
    if (!wanted.anew) {
      // Bar replay goes on from the calculation before, where it has only more bars; an
      // engine that does not go on leaves the script to the JavaScript one. A chart nobody
      // replays is not kept to go on from, for the memory that takes: from here on it is.
      if (!goesOn && run!.request.replay) return useJavaScript()
      const bars:Bars = next.request.bars
      if (goesOn === true && goOnFrom(ran!,bars)) {
        const from = bars[ran!.length/barFields.length-1].time
        told = {kind:'bars',tail:true,bars:bars.filter(bar => bar.time >= from)}
      } else if (!next.request.replay) told = next = {...next,request:{...next.request,replay:true}}
      before = run
    }
    run = next; wanted = undefined
    ran = next.request.mode === 'static' ? barsAsTheyAre(next.request.bars) : undefined
    busy = true; arm(); post(told)
    for (const msg of held.splice(0)) post(msg)
  }
  function send(msg:EventData) {
    if (!alive) return
    // The answer to a read the engine before asked for.
    if (msg.kind === 'data') {
      if (msg.id?.wire !== wire) return
      post({...msg,id:msg.id.read})
      reads = Math.max(0, reads-1); tick()
    } else if (engine === 'js') {
      if (behind && msg.kind === 'bars') behind = behind.reason && behind.reason !== 'secondary' && msg.reason !== 'complete' ? {...msg,reason:behind.reason} : msg
      else if (calculates(msg)) calculate(msg)
      else post(msg)
    } else if (msg.tail) {
      // The next bars of a live chart, which waits for the end of those before (relay).
      busy = true; arm(); post(msg)
    } else if (calculates(msg)) {want(msg); goOn()}
    else if (wanted) held.push(msg)
    else post(msg)
  }
  function call<T>(msg:EventData) {
    if (!alive) return Promise.reject<T>(Error('Pine 執行已停止'))
    const id = ++sequence
    return new Promise<T>((resolve,reject)=>{
      pending.set(id,(value,error)=>{asked.delete(id);if(error)reject(Error(error));else resolve(value)})
      asked.set(id,{...msg,id})
      send({...msg,id})
    })
  }
  function receive(message:EventData) {
    if (!alive) return
    if (message.memory) memory = message.memory
    if (engine === 'rust' && (message.kind === 'fatal' || message.kind === 'error' && String(message.message).startsWith(UNSUPPORTED) ||
      message.kind === 'reply' && String(message.error??'').startsWith(UNSUPPORTED))) return useJavaScript()
    if (message.kind === 'model' && engine === 'rust') {
      base = 'patch' in message ? patched(base,unpacked(message.patch)) : unpacked(message.value as KeptModel)
      message = {kind:'model',value:handedOut(base)}
    }
    if (behind && !['connected','read','reply','fatal'].includes(message.kind)) {
      if (message.kind === 'done' || message.kind === 'error') {const bars = behind; behind = undefined; running = false; settleTimer(); arm(); send(bars)}
      return
    }
    if (message.kind === 'connected') {
      connected = true
      for (const msg of queue.splice(0)) post(msg)
    } else if (message.kind === 'fatal') fail(Error(message.message))
    else if (message.kind === 'reply') {
      const resolve = pending.get(message.id); pending.delete(message.id)
      resolve?.(message.value,message.error)
    } else {
      const ends = ['error','done','deferred'].includes(message.kind)
      if (engine === 'js') {
        if (ends || message.kind === 'model') settleTimer()
        if (ends) running = false
      } else if (ends) {
        settleTimer(); busy = false; before = undefined
        goesOn = message.kind === 'error' ? 'anew' : message.goesOn === true
        if (!goesOn) base = undefined
      }
      if (message.kind === 'read') {reads++; pause(); message = {...message,id:{wire,read:message.id}}}
      // What a run comes to that another has taken the place of is not shown: its bars or
      // its settings are no longer the chart's. A live chart still raised its alerts.
      const gone = engine === 'rust' && wanted?.anew === true && message.kind !== 'read' &&
        (message.kind !== 'alert' || run?.request.mode !== 'live')
      if (!gone) onEvent(message)
      if (ends && alive && engine === 'rust') goOn()
    }
  }
  function open() {
    const frame = iframe = document.createElement('iframe'), own = wire = new MessageChannel()
    frame.hidden = true
    frame.setAttribute('sandbox','allow-scripts')
    frame.title = 'Pine 執行環境'
    own.port1.onmessage = ({data:message}) => {if (own === wire) receive(message)}
    const start = (source:Blob) => {if (alive && own === wire) frame.contentWindow?.postMessage(source,'*',[own.port2])}
    frame.onload = () => {
      if (engine === 'js') {void workerSource().then(start).catch(fail); return}
      queue.unshift({kind:'module',bytes:rustFiles!.module})
      start(rustFiles!.worker)
    }
    frame.onerror=()=>fail(Error('無法載入 Pine 隔離環境'))
    frame.src = '/pine-sandbox.html'
    document.body.appendChild(frame)
  }
  arm()
  open()
  /** Whether it may take another run: the Rust engine, with nothing under way. */
  function quiet() {
    if (!alive || engine !== 'rust' || busy || wanted || reads || pending.size) return false
    settleTimer(); run = before = ran = undefined; base = undefined; goesOn = false
    return true
  }
  /** The key of the bars of what it has shown last, unless more has come since. */
  function shownBars():string|undefined {
    if (engine === 'js') return running || mixed || behind ? undefined : of
    return busy || wanted || !run ? undefined : barsKey(run.request.bars)
  }
  return {send,call,arm,stop,quiet,shownBars,memory:()=>memory,engine:()=>engine,alive:()=>alive}
}

// How long the chart waits for the last of the updates a script is given behind it.
const handOver = 3_000
// The updates kept for an engine that takes over from one that went on with them.
const keptUpdates = 20
/** An update with all the bars there were by then. */
const whole = ({tail:_,from:__,...update}:EventData) => update

export function createPineEngine(resolveLibrary:LibraryLookup, events?:EventLookup, lookupSymbol?:(symbol:string)=>Promise<SymbolInfo>,
  footprints?:FootprintSource, seeds?:SeedLookup, seriesLookup?:ExecutionRequest['fetchSeries'], calendar?:(year:number)=>Promise<SessionDate[]>,
  getRequestLimit?:()=>PineRequestLimit, watchSeries?:WatchPineSeries, onLogs?:PineLogListener,
  getTheme?:()=>'dark'|'light'): ScriptingEngine & {terminate():void} {
  type Endpoint = ReturnType<typeof channel>
  type Client = {handlers:ExecutionHandlers; fetchSeries?:ExecutionRequest['fetchSeries']; forecastAsOf?:()=>number
    logInstance?:()=>string; tapLogs?:(logs:PineLog[],replace:boolean)=>void
    /** The Rust engine left the script to the other one. */
    onRefused?:()=>void
    /** It cannot go on: whether another takes over behind what it showed. */
    takesOver?:()=>boolean
    /** It has come to the end of a calculation, and goes on from there. */
    onEnd?:(goesOn:boolean,everyUpdate:boolean)=>void
    /** Takes the logs in the page's place. */
    holdLogs?:(logs:PineLog[],replace:boolean)=>void
    limit?:number}
  const workers = new Set<Endpoint>(), clients = new WeakMap<Endpoint,Client>()
  // The Rust engine's workers of the scripts just stopped, with the program each
  // has compiled: for the next stock, timeframe or application of the script.
  const idle:{endpoint:Endpoint;source:string;timer:ReturnType<typeof setTimeout>}[] = []
  const keptResults:KeptResult[] = []
  let disposed = false
  // Its files are there by the time a script is applied.
  void loadRust()
  function spawn(client:Client, engine:PineEngineKind, source:string) {
    if (disposed) throw Error('進階分析已關閉')
    const kept = engine==='rust' ? idle.findIndex(entry=>entry.source===source) : -1
    if (kept>=0) {
      const [{endpoint,timer}] = idle.splice(kept,1)
      clearTimeout(timer); clients.set(endpoint,client); endpoint.arm()
      return endpoint
    }
    const endpoint:Endpoint = channel(message=>{
      const {handlers,fetchSeries,forecastAsOf,holdLogs} = clients.get(endpoint)!
      switch (message.kind) {
        case 'model':
          for(const level of message.value.priceLines??[])level.pineLevel=true
          handlers.onModel(message.value)
          break
        case 'done': clients.get(endpoint)!.onEnd?.(message.goesOn===true,message.everyUpdate===true); handlers.onDone?.(); break
        case 'warning': handlers.onWarning?.(message.value); break
        case 'alert': handlers.onAlert?.(message.value); break
        case 'logs': {
          const logs = message.value as PineLog[]
          if (holdLogs) holdLogs(logs,message.replace===true)
          else {
            for(const {level,text} of logs)console[level](text)
            tellLogs(clients.get(endpoint)!,logs,message.replace===true)
          }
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
    },error=>{workers.delete(endpoint); clients.get(endpoint)!.handlers.onError?.(error)},engine,{takesOver:()=>clients.get(endpoint)!.takesOver?.()===true,onRefused:()=>clients.get(endpoint)!.onRefused?.()},client.limit)
    clients.set(endpoint,client)
    workers.add(endpoint)
    return endpoint
  }
  function tellLogs({tapLogs,logInstance}:Client,logs:PineLog[],replace:boolean) {
    tapLogs?.(logs,replace)
    onLogs?.(logs,replace,logInstance?.()??'')
  }
  function close(worker:Endpoint) {workers.delete(worker);worker.stop()}
  /** Done with a worker: another run of the script may have it. */
  function give(worker:Endpoint,source:string) {
    if (disposed || !worker.quiet()) return close(worker)
    clients.set(worker,{handlers:{onModel(){}}})
    const drop = () => {const at=idle.findIndex(entry=>entry.endpoint===worker);if(at>=0){idle.splice(at,1);close(worker)}}
    idle.push({endpoint:worker,source,timer:setTimeout(drop,idleTtl)})
    // The last one stays whatever it takes: its program is the longest to compile.
    const used = () => idle.reduce((sum,entry)=>sum+entry.endpoint.memory(),0)
    while (idle.length>idleLimit || idle.length>1 && used()>idleMemory) {const [oldest]=idle.splice(0,1);clearTimeout(oldest.timer);close(oldest.endpoint)}
  }
  /** A script on a chart that goes on from bar to bar. The Rust engine shows what the
   *  bars so far come to, with every new setting again, and goes on with them, one update
   *  at a time: of those that come while it calculates, the last one of each bar, but for a
   *  strategy, whose orders meet each price, every one (`everyUpdate` of its answer). What
   *  it does not go on with (`goesOn`) it leaves at the first bar
   *  that changes: the JavaScript engine calculates the same behind it, and takes its
   *  place when it has caught up with the chart. */
  function relay(client:Client, source:string, barsNow:()=>Bars): Endpoint {
    const {handlers} = client
    // The calculation the chart shows, with its bars as they were then, and what these
    // have become since: the first `sent` of these updates it was given, and the first
    // `told` the chart shows.
    let run!:EventData, since:EventData[] = [], sent = 0, told = 0, last = ''
    // The Rust engine has shown it, and goes on with it; it ended with an error; it left
    // the script to the other engine, which goes on with it as ever.
    let shown = false, goes = false, every = false, over = false, refused = false, model:KeptModel|undefined
    let front:Endpoint = start(), back:Endpoint|undefined, timer:ReturnType<typeof setTimeout>|undefined
    // The models the one behind has given: its first is what the chart shows.
    let models = 0
    // The bars came once more as they were ahead of it.
    let repeated = false

    function start() {
      return spawn({...client,handlers:{...handlers,
        onModel(next) {model = next; handlers.onModel(next)},
        onDone:undefined,
        onError(error) {over = true; handlers.onError?.(error)},
      },onEnd(goesOn,everyUpdate) {
        if (shown) {told++; forget(); goOn(); return}
        shown = true; goes = goesOn; every = everyUpdate
        if (repeated && model) handlers.onModel(model)
        goOn()
      },takesOver() {
        // The chart shows what it came to so far.
        if (!shown || !goes) return false
        goes = false
        takeOver()
        return true
      },onRefused() {
        refused = true
        drop()
        for (const update of since.splice(0)) front.send(whole(update))
      }},'rust',source)
    }
    function drop() {clearTimeout(timer); if (back) close(back); back = undefined}
    /** Only the last updates are kept, for an engine that takes over. */
    function forget() {
      while (goes && told > 0 && since.length > keptUpdates) {
        run = {...run,request:{...run.request,bars:since.shift()!.bars}}
        sent--; told--
      }
    }
    function restart(changes:Partial<ExecutionRequest>) {
      run = {...run,request:{...run.request,...changes,bars:barsOf(barsNow())}}
      since = []; sent = told = 0; shown = goes = every = over = repeated = false; model = undefined
      drop()
      if (front.engine() === 'js' || !front.alive()) {close(front); front = start()}
      begin()
    }
    function begin() {
      last = JSON.stringify(run.request.bars.at(-1))
      front.arm(); front.send(run)
    }
    /** Gives it the next update, once the bars before are on the chart. */
    function goOn() {
      if (!shown || over || back || sent > told || sent === since.length) return
      if (!goes) return takeOver()
      // The ones that waited come to nothing the chart would show for long: but where a new
      // bar has opened, the one before ends as it stood.
      while (!every && sent+1 < since.length && since[sent+1].bars.at(-1).time === since[sent+1].from) {
        const [first,next] = since.splice(sent,2) as [EventData,EventData]
        since.splice(sent,0,{...next,reason:first.reason && next.reason,from:first.from,tail:next.bars.filter((b:Bars[number]) => b.time >= first.from)})
      }
      const {tail,reason} = since[sent++]
      front.send({kind:'bars',tail:true,bars:tail,...reason === 'secondary' && {reason}})
    }
    function takeOver() {
      if (back) return
      models = 0
      let latest:KeptModel|undefined, logs:PineLog[] = []
      // By the update they came with.
      const alerts:{at:number;value:Parameters<NonNullable<ExecutionHandlers['onAlert']>>[0]}[] = [], warnings:{at:number;value:KeptWarning}[] = []
      const hand = () => {
        clearTimeout(timer)
        const before = front
        front = back!; back = undefined
        clients.set(front,client)
        give(before,source)
        tellLogs(client,logs,true)
        handlers.onModel(latest!)
        for (const {at,value} of warnings) if (at > told) handlers.onWarning?.(value)
        for (const {at,value} of alerts) if (at > told) handlers.onAlert?.(value)
      }
      back = spawn({...client,handlers:{
        onModel(next) {
          latest = next
          // The updates come behind the history, when all its data is there.
          if (!models++) for (const update of since) back!.send(whole(update))
          clearTimeout(timer)
          // Its alerts come behind the model.
          timer = setTimeout(hand,models > since.length ? 0 : handOver)
        },
        onWarning(value) {warnings.push({at:models-1,value})},
        onAlert(value) {alerts.push({at:models-1,value})},
        onError(error) {over = true; drop(); handlers.onError?.(error)},
      },holdLogs(more,replace) {logs = replace ? more.slice() : logs.concat(more)},limit:patientLimit},'js',source)
      back.send(run)
    }
    function send(message:EventData) {
      if (message.kind === 'execute') {
        run = {...message,request:{...message.request,bars:barsOf(message.request.bars)}}
        begin()
      } else if (refused) {front.arm(); front.send(message)}
      else if (message.kind === 'update')
        restart({inputs:{...run.request.inputs,...message.inputs},props:{...run.request.props,...message.props}})
      else if (message.kind === 'range') run = {...run,request:{...run.request,visibleRange:message.range}}
      else if (message.kind === 'bars') {
        if (message.reason === 'complete' || run.request.historyState === 'backfill') return restart({historyState:'complete'})
        if (front.engine() === 'js') {front.arm(); front.send(message); return}
        if (over) return
        const bars = barsOf(barsNow()), before = (since.at(-1) ?? run.request).bars as Bars, bar = JSON.stringify(bars.at(-1))
        const same = bars.length === before.length && bar === last
        last = bar
        // The chart gives its last bar once more when it opens, and tells of the script's
        // run with the model that comes of it.
        if (same && !(bars.at(-1) as {forming?:boolean}|undefined)?.forming) {
          if (back) return
          if (shown && model) handlers.onModel(model)
          else repeated = true
          return
        }
        // An engine that goes on hears of the bars from the last one it has.
        const from = before.at(-1)?.time ?? -Infinity
        const update = {...message,bars,from,tail:bars.filter(b => b.time >= from)}
        if (!update.tail.length) return
        since.push(update)
        if (!back) goOn()
        else if (models) back.send(whole(update))
      }
    }
    const relayed:Endpoint = {send,call:message=>front.call(message),arm(){},quiet:()=>false,shownBars:()=>undefined,memory:()=>front.memory(),engine:()=>front.engine(),alive:()=>front.alive(),
      stop() {drop(); give(front,source)}}
    return relayed
  }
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
      // On a slow line the script does not wait for it: the next one has it.
      await Promise.race([loadRust(),new Promise(resolve=>setTimeout(resolve,rustPatience))])
      const worker = spawn({handlers:{onModel(){}}},engineNow(),source)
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
      } finally {give(worker,source)}
    },
    execute(asked,handlers): ExecutionSession {
      const {source} = asked.prepared.token as {source:string,instanceId:string}
      // Where it begins is known once the chart has all of its history.
      const window=scriptWindow(asked.market.timeframe), {getBars}=asked
      let settled=asked.historyState!=='backfill'
      const cut=(bars:Bars)=>{if(!settled)window.reset();return window.bars(bars)}
      const request:ExecutionRequest={...asked,bars:cut(asked.bars),...getBars&&{getBars:()=>cut(getBars())}}
      const hit=request.mode==='static'&&request.historyState!=='backfill'
        ? keptResult(resultKey(source,request,request.inputs,request.props),barsKey(request.getBars?.()??request.bars)) : undefined
      const session=hit?replayKept(request,handlers,hit):calculate(request,handlers)
      return {...session,notifyBars(reason?:PineBarChangeReason){
        if(reason==='complete'||reason==='stockReplay'||reason==='stockReset'||!settled&&reason!=='backfill'){settled=true;window.reset()}
        session.notifyBars(reason as Parameters<ExecutionSession['notifyBars']>[0])
      }}
    },
    terminate() {disposed=true; keptResults.length=0; for (const {timer} of idle.splice(0)) clearTimeout(timer); for (const worker of workers) close(worker)}
  }

  // Bar replay goes on from bar to bar (channel's follow), and so does a live chart (relay).
  function engineOf(request:ExecutionRequest): PineEngineKind {return request.mode==='static'?engineNow():'js'}

  // The script's result on this chart, as calculated before: the chart, its
  // bars, the source, its inputs and properties and the request limit all
  // match. Applying the same script again shows it at once.
  function resultKey(source:string,request:ExecutionRequest,inputs:ExecutionRequest['inputs'],props:ExecutionRequest['props']) {
    const {market}=request
    return JSON.stringify([source,scriptInputs(inputs)??{},props??{},market.symbol,market.timeframe,
      market.chartStyle??null,market.session??null,getRequestLimit?.()??null,getTheme?.()??'dark',engineOf(request)])
  }
  function keptResult(key:string,bars:string) {
    const now=Date.now()
    for(let i=keptResults.length-1;i>=0;i--)if(now-keptResults[i].at>keptResultTtl)keptResults.splice(i,1)[0].owner.release()
    return keptResults.find(kept=>kept.key===key&&kept.bars===bars)
  }
  function keepResult(kept:KeptResult) {
    const same=keptResults.findIndex(entry=>entry.key===kept.key)
    if(same>=0){const [previous]=keptResults.splice(same,1);if(previous.owner!==kept.owner)previous.owner.release()}
    keptResults.push(kept)
    while(keptResults.length>keptResultLimit)keptResults.shift()!.owner.release()
    // One parked worker at most: each holds a script's whole requested history.
    for(const entry of keptResults.slice(0,-1))if(entry.owner.parked&&entry.owner!==kept.owner)entry.owner.release()
  }

  // A session that shows a kept result and hands over to a calculation when
  // the bars, the script's own inputs or properties, or a viewport the script
  // reads change, or when a context it never answered is asked for.
  function replayKept(request:ExecutionRequest,handlers:ExecutionHandlers,kept:KeptResult): ExecutionSession {
    const {instanceId} = request.prepared.token as {source:string,instanceId:string}
    let real:ExecutionSession|undefined, stopped=false, stockReplay=(request as ReplayedRequest).stockReplay
    let inputs=request.inputs, props=request.props, range=request.visibleRange, styles=styleInputs(inputs)
    const ownInputs=JSON.stringify(scriptInputs(inputs)??{}), ownProps=JSON.stringify(props??{})
    const dress=(model:KeptModel)=>withLegendPricescale(withStyleSettings(structuredClone(model),styles,request.market.timeframe),
      Number(request.market.symbolInfo?.pricescale) || undefined)
    const barsNow=()=>request.getBars?.()??request.bars
    const sameBars=()=>barsKey(barsNow())===kept.bars
    // Older bars may have come that nobody was told of yet (`backfill`): a new calculation
    // reads those of the chart, an adopted one has to hear about them.
    const takeOver=(reason?:PineBarChangeReason)=>{
      if(real)return real
      if(kept.owner.parked){
        real=kept.owner.adopt(handlers,instanceId,barsNow)
        if(JSON.stringify(scriptInputs(inputs)??{})!==ownInputs||JSON.stringify(props??{})!==ownProps)real.update(inputs??{},props)
        if(range!==request.visibleRange&&range)real.setVisibleRange(range)
        if(!sameBars())real.notifyBars(reason as Parameters<ExecutionSession['notifyBars']>[0])
        return real
      }
      return real=calculate({...request,inputs,props,visibleRange:range,stockReplay} as ReplayedRequest,handlers)
    }
    queueMicrotask(()=>{
      if(real||stopped)return
      for(const warning of kept.warnings)handlers.onWarning?.(structuredClone(warning))
      handlers.onModel(dress(kept.model))
      handlers.onDone?.()
      onLogs?.(kept.logs.slice(),true,instanceId)
    })
    return {
      stop:()=>{stopped=true;if(real)real.stop();else onLogs?.([],true,instanceId)},
      getContext:(select?:ContextSelect)=>{
        if(real)return real.getContext!(select)
        const key=JSON.stringify(select??null)
        return kept.contexts.has(key)?Promise.resolve(structuredClone(kept.contexts.get(key)??null)):takeOver().getContext!(select)
      },
      update:(next,nextProps)=>{
        if(real)return real.update(next,nextProps)
        styles=styleInputs(next)
        if(JSON.stringify(scriptInputs(next)??{})===ownInputs&&JSON.stringify(nextProps??{})===ownProps){handlers.onModel(dress(kept.model));return}
        inputs=next;props=nextProps
        takeOver()
      },
      setVisibleRange:next=>{
        range=next
        if(real)real.setVisibleRange(next)
        else if(request.prepared.reactsToViewport)takeOver()
      },
      notifyBars:(reason?:PineBarChangeReason)=>{
        if(real)return real.notifyBars(reason as Parameters<ExecutionSession['notifyBars']>[0])
        if(reason==='backfill'||sameBars())return
        if(reason==='stockReplay')stockReplay=true
        if(reason==='stockReset')stockReplay=false
        takeOver(reason)
      },
    }
  }

  function calculate(request:ExecutionRequest,handlers:ExecutionHandlers): ExecutionSession {
      const {source,instanceId} = request.prepared.token as {source:string,instanceId:string}
      let initialCalculation=Date.now()
      const {getBars,fetchSeries,prepared,stockReplay,...execution} = request as ReplayedRequest
      let barsNow=()=>getBars?.()??request.bars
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
        if (reason==='backfill'||released)return
        worker.arm()
        const replay = reason==='stockReplay' || (reason==='stockReset' ? false : undefined)
        worker.send({kind:'bars',bars:barsNow(),...replay===undefined ? {reason} : {reason:'stockReset',replay}})
      }
      const tracked = request.mode==='live'?watchSeries?.(request.market,()=>notifyBars('secondary')):undefined
      // The Style and Visibility settings apply to the model the script yields;
      // changing only them re-dresses the last model instead of a new run.
      let styles=styleInputs(execution.inputs), lastModel:Parameters<ExecutionHandlers['onModel']>[0]|undefined
      let ownInputs=JSON.stringify(scriptInputs(execution.inputs)??{}), ownProps=JSON.stringify(execution.props??{})
      const dress=(model:Parameters<ExecutionHandlers['onModel']>[0])=>withLegendPricescale(withStyleSettings(model,styles,execution.market.timeframe),Number(execution.market.symbolInfo?.pricescale) || undefined)
      // A finished static calculation is kept with what it answered, for the
      // next time the same script is applied to the same bars. One that read
      // the clock (timenow, or forecasts as published when it started) is
      // not: applied again, it reads what has been published since.
      let currentInputs=execution.inputs, currentProps=execution.props, readsClock=/\btimenow\b/.test(source)
      let warnings:KeptWarning[]=[], logs:PineLog[]=[], contexts=new Map<string,EngineContextSnapshot|null>()
      let target=handlers, logInstance=instanceId, parked=false, released=false
      const owner:KeptOwner={
        get parked(){return parked&&!released},
        adopt:(next,instance,bars)=>{
          // The replayed session already shows this result.
          parked=false;target=next;logInstance=instance;barsNow=bars
          onLogs?.(logs.slice(),true,instance)
          return session
        },
        release:()=>{if(parked&&!released){released=true;tracked?.stop();close(worker)}},
      }
      const styled:ExecutionHandlers={
        onModel(model){lastModel=model;contexts=new Map();if(!parked)target.onModel(dress(model))},
        onWarning(warning){warnings.push(warning);if(!parked)target.onWarning?.(warning)},
        onAlert(alert){if(!parked)target.onAlert?.(alert)},
        onError(error){if(!parked)target.onError?.(error)},
        onDone(){
          // Of the bars it was calculated on: more may have come since.
          const bars=worker.shownBars()
          if(request.mode==='static'&&bars&&lastModel&&!readsClock)keepResult({key:resultKey(source,request,currentInputs,currentProps),
            bars,model:structuredClone(lastModel),warnings:structuredClone(warnings),
            logs:logs.slice(-keptLogLimit),contexts,at:Date.now(),owner})
          warnings=[]
          if(!parked)target.onDone?.()
        }}
      const client:Client = {handlers:styled,fetchSeries:tracked?.fetch??seriesLookup??fetchSeries,
        forecastAsOf:()=>{readsClock=true;return initialCalculation},logInstance:()=>logInstance,
        tapLogs:(batch,replace)=>{logs=replace?batch.slice():logs.concat(batch)}}
      const worker = request.mode==='live'&&engineNow()==='rust' ? relay(client,source,()=>barsNow()) : spawn(client,engineOf(request),source)
      // The stock page opens a chart by its local code (e.g. 2330). Pine
      // identifies that same chart by the exchange ID returned by the feed.
      const {market}=execution
      const info=market.symbolInfo
      const chartMarket=info?.ticker===market.symbol && typeof info.tickerid==='string' && /^(?:TWSE|TPEX):/.test(info.tickerid)
        ? {...market,symbol:info.tickerid} : market
      // The bars of a chart that is replayed go on, and those of a live one, where the script
      // reads what the chart shows of them.
      const grows=request.mode==='static'&&(stockReplay===true||(market as {live?:boolean}).live===true)
      worker.send({kind:'execute',source,instanceId,request:{...execution,bars:barsNow(),inputs:scriptInputs(execution.inputs),market:chartMarket,props:scriptProps(execution.props),requestLimit:getRequestLimit?.(),chartTheme:getTheme?.()??'dark',...grows&&{replay:true}}})
      const session:ExecutionSession={
        stop:()=>{
          onLogs?.([],true,logInstance)
          // Its result is kept: park the worker for the next application. The
          // Rust engine has only the program to keep, for any run of the script.
          if(worker.quiet()){released=true;tracked?.stop();give(worker,source);return}
          if(keptResults.some(entry=>entry.owner===owner)&&!released){parked=true;return}
          released=true;tracked?.stop();close(worker)
        },
        getContext:(select?:ContextSelect)=>{
          // Its worker may have another run by now.
          if(released)return Promise.reject<EngineContextSnapshot|null>(Error('Pine 執行已停止'))
          const answers=contexts,key=JSON.stringify(select??null)
          const answer=worker.call<EngineContextSnapshot|null>({kind:'context',select})
          answer.then(value=>{answers.set(key,structuredClone(value))},()=>{})
          return answer
        },
        update:(inputs,props)=>{
          if(released)return
          styles=styleInputs(inputs);currentInputs=inputs;currentProps=props
          const own=JSON.stringify(scriptInputs(inputs)??{}), declared=JSON.stringify(props??{})
          if(own===ownInputs&&declared===ownProps){if(lastModel)target.onModel(dress(lastModel));return}
          ownInputs=own;ownProps=declared
          initialCalculation=Date.now();worker.arm();worker.send({kind:'update',inputs:scriptInputs(inputs),props:scriptProps(props)})
        },
        setVisibleRange:range=>{if (prepared.reactsToViewport&&!released) {worker.arm();worker.send({kind:'range',range})}},
        notifyBars,
      }
      return session
  }
}
