// The Pine Screener's calculation on the server. Like TradingView's Pine
// Screener it runs one v6 indicator on one stock at a time over its last bars
// and reports each plot and alertcondition() on the last bar. It uses the
// stock page's worker (pine-runtime.js, next to this file) and the stock
// page's data reads; the screening worker answers each read from the site's
// own API. Messages are JSON lines on stdin and stdout:
//   in:  {kind:'run',id,source,symbol,timeframe,date,bars,inputs?,requestLimit?,labels?,limit?,now?}
//        {kind:'data',id,status,body}            (the answer to a read)
//   out: {kind:'ready',runtime}                 (sha256 of pine-runtime.js)
//        {kind:'read',id,path}
//        {kind:'result',id,...}                  (see ScreenResult)
// now (milliseconds) is what time it is for the script, to calculate a past
// run again; without it, the clock's.
// A run with labels:true is the Pine script notification's: it also reports
// the texts the chart shows on the last closed bar, and how many bars each
// request for other candles returned. The notification also asks, before any
// run, which texts a script can draw on candles:
//   in:  {kind:'analyze',id,source}
//   in:  {kind:'prepare',id,source}            (the script's inputs, for the screener's settings)
//   out: {kind:'analysis',id,...}                (see AnalysisResult)
// Started with the path of the Rust engine (pine-rs/pine-host) as its
// argument, the host runs every script in that process instead of the
// worker, and answers only runs: no script is evaluated here.
import {Worker} from 'node:worker_threads'
import {existsSync,readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import type {SymbolInfo} from '@luxalgo/vela'
import {createPineFeed} from './pine-feed.ts'
import type {PineRead} from './pine-data.ts'
import {loadPineEventDataset,loadPineSeedBars} from './pine-events.ts'
import {indexSymbolInfo} from './pine-index-symbols.ts'
import {footprintSource} from './pine-footprints.ts'
import type {SessionDate} from './pine-periods.ts'
import {lastBarLabels,type LastLabel} from './pine-last-labels.ts'
import {serverRuntime} from './pine-server-runtime.ts'
import {barColumns,rustEngines,type EngineWorker,type RustProcess} from './pine-rust-engine.ts'
import type {MarkerAnalysis} from './pine-markers.ts'

type Analyze = {kind:'analyze';id:number;source:string}
type Prepare = {kind:'prepare';id:number;source:string}
export type AnalysisResult = {kind:'analysis';id:number;ms:number;error?:string;title?:string} & Partial<MarkerAnalysis>
type Run ={kind:'run';id:number;source:string;symbol:string;timeframe:string;date:string;bars:number
  inputs?:Record<string,unknown>;requestLimit?:40|64;labels?:boolean;limit?:number;now?:number}
type Value = number|null
type Candle = {time:number;open:Value;high:Value;low:Value;close:Value;volume:Value}
export type ScreenPlot = {id:string;title:string;screener:boolean;precision?:number;format?:string;value:Value;previous:Value}
export type ScreenResult = {kind:'result';id:number;ms:number;error?:string;ticker?:string;time?:number;bars?:number
  format?:unknown;bar?:Candle;previous_bar?:Candle;plots?:ScreenPlot[];alerts?:{title:string;value:boolean;previous:boolean|null}[]
  labels?:LastLabel[];requests?:{symbol:string;timeframe:string;rows:number}[]}

// The stock page's limit on a script's own calculation; data reads count too
// here, as one stock's reads come from the same machine. A run may ask for
// longer (limit, in seconds): a notification calculates several stocks side
// by side, each slower for it, and a script reading months of minute candles
// then needs more than the page allows one chart.
const runLimit = 120_000
const limitOf = (job:Run) => job.limit ? Math.min(Math.max(job.limit,10),900)*1000 : runLimit
const rust = process.argv[2] || undefined
// The process of the stock before, with the script it compiled.
const engines = rust ? rustEngines(rust) : undefined
const engine = rust ? '' : readFileSync(join(__dirname,'pine-runtime.js'),'utf8')
// The server's engine keeps no history for variables a script never reads
// back (src/pine-server-runtime.ts); as it is when that cannot be applied.
const server = rust ? {code:'',optimized:true} as ReturnType<typeof serverRuntime> : serverRuntime(engine)
if (!server.optimized) process.stderr.write('Pine 引擎未套用伺服器優化：'+server.problem+'\n')
const runtime = server.code
// The reading of a script's texts (src/pine-markers-addon.ts), where installed.
const markersPath = join(__dirname,'pine-markers-addon.js')
const markersAddon = existsSync(markersPath) ? readFileSync(markersPath,'utf8') : undefined
const shim = `const {parentPort}=require('node:worker_threads');global.self=global;
self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`
/** The clock of a worker that calculates as of a past moment. */
const clock = (now?:number) => now===undefined ? '' : `{const Native=Date,now=${Number(now)};globalThis.Date=class extends Native{
constructor(...args){if(args.length)super(...args);else super(now)}static now(){return now}}}`
const send = (message:object) => process.stdout.write(JSON.stringify(message)+'\n')

let readSequence = 0
const reads = new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>()
/** The stock page's API reader: a path under /api/v1, answered by the host. */
const read: PineRead = <T>(path:string, options?:RequestInit) => new Promise<T>((resolve,reject) => {
  const signal = options?.signal
  if (signal?.aborted) return reject(signal.reason ?? Error('已停止'))
  const id = ++readSequence
  reads.set(id,{resolve,reject})
  send({kind:'read',id,path})
})
function answer(message:{id:number;status:number;body:any}) {
  const slot = reads.get(message.id); reads.delete(message.id)
  if (!slot) return
  if (message.status >= 200 && message.status < 300) slot.resolve(message.body)
  else slot.reject(Object.assign(Error(message.body?.error || '請求失敗'),{status:message.status}))
}

const finite = (value:unknown):Value => typeof value==='number' && Number.isFinite(value) ? value : typeof value==='boolean' ? Number(value) : null

async function screen(job:Run): Promise<ScreenResult> {
  const started = performance.now(), scope = new AbortController()
  // One stock's run reads each path once. A script requesting one timeframe
  // with different windows reads the same source pages (a 91-day page of
  // one-minute candles is about 5 MB); each reader gets its own copy, but of
  // those candles, of which every reader makes bars of its own (pine-data.ts).
  const pages = new Map<string,Promise<unknown>>()
  const once: PineRead = <T>(path:string, options?:RequestInit) => {
    let page = pages.get(path)
    if (!page) {
      const pending: Promise<unknown> = read<unknown>(path, options)
      pages.set(path, page = pending)
      pending.catch(() => { if (pages.get(path) === pending) pages.delete(path) })
    }
    return page.then(value => (path.startsWith('/realtime/candles/') ? value : structuredClone(value)) as T)
  }
  const feed = createPineFeed(job.date, once, scope.signal)
  let worker: EngineWorker | undefined, reusable = false, answered = false
  try {
    const info = indexSymbolInfo(job.symbol) ?? await feed.lookupSymbolInfo(job.symbol)
    let bars = await feed.load!({symbol:job.symbol,timeframe:job.timeframe,bars:job.bars} as never)
    // A notification reports closed bars only: today's bar of a stock whose
    // day is not imported yet would come from the live quote, still forming.
    if (job.labels) while ((bars.at(-1) as {forming?:boolean}|undefined)?.forming) bars = bars.slice(0,-1)
    if (!bars.length) throw Error('沒有 K 棒')
    const requests = new Map<string,{symbol:string;timeframe:string;rows:number}>()
    const requested = <T extends {length:number}>(symbol:string,timeframe:string,rows:T) => {
      const key = symbol+' '+timeframe, entry = requests.get(key) ?? {symbol,timeframe,rows:0}
      entry.rows += rows.length
      requests.set(key,entry)
      return rows
    }
    const symbolInfo = (feed.symbolInfo?.({symbol:job.symbol} as never) ?? info) as SymbolInfo
    const ticker = typeof symbolInfo.tickerid==='string' ? symbolInfo.tickerid : job.symbol
    const footprints = footprintSource(job.date, feed, once, scope.signal)
    const live: EngineWorker = engines ? engines.take() : new Worker(shim+clock(job.now)+runtime,{eval:true})
    worker = live
    let call = 0
    const replies = new Map<number,(value:any,error?:string)=>void>()
    const ask = <T>(message:object) => new Promise<T>((resolve,reject) => {
      const id = 1000 + ++call
      replies.set(id,(value,error)=>error?reject(Error(error)):resolve(value))
      live.postMessage({...message,id})
    })
    const calculated = new Promise<{model:any}>((resolve,reject) => {
      let model: any
      // An engine that ends after its model leaves the questions below unanswered.
      live.on('error',error => { reject(error); for (const reply of replies.values()) reply(undefined,error.message) })
      live.on('message',message => {
        switch (message.kind) {
          case 'model': model = message.value; break
          case 'done': reusable = message.reusable === true; resolve({model}); break
          case 'error': case 'fatal': reject(Error(message.message)); break
          case 'reply': replies.get(message.id)?.(message.value,message.error); replies.delete(message.id); break
          case 'read': {
            const [a,b,c,d] = message.args
            const data = async () => {
              switch (message.resource) {
                case 'calendar': return (await once<{items:SessionDate[]}>('/pine-calendar?from='+a+'-01-01&to='+a+'-12-31',{signal:scope.signal})).items
                case 'library': return (await read<{source:string}>('/pine-libraries/'+[a,b,String(c)].map(encodeURIComponent).join('/'),{signal:scope.signal})).source
                case 'bars': {
                  const rows = requested(a,b,await feed.loadRange!({symbol:a,timeframe:b},c))
                  return engines ? barColumns(rows as never) : rows
                }
                case 'events': return loadPineEventDataset(a,b,c,d,job.date,once,scope.signal,a==='forecast'?job.now??Date.now():undefined)
                case 'symbol': return indexSymbolInfo(a) ?? feed.lookupSymbolInfo(a)
                case 'footprints': return footprints(a,b,c)
                case 'seed': return loadPineSeedBars(a,b,job.date,once,scope.signal)
              }
              throw Error('本站尚未提供這項 Pine 資料請求')
            }
            void data().then(value=>live.postMessage({kind:'data',id:message.id,value}),
              error=>live.postMessage({kind:'data',id:message.id,error:String(error?.message??error),status:error?.status}))
            break
          }
        }
      })
    })
    live.postMessage({kind:'execute',source:job.source,instanceId:'screener',request:{
      mode:'static',bars:engines ? barColumns(bars as never) : bars,market:{symbol:ticker,timeframe:job.timeframe,symbolInfo},props:{},
      inputs:job.inputs??{},requestLimit:job.requestLimit??40,...(rust&&job.now!==undefined?{now:job.now}:{})}})
    let timer: ReturnType<typeof setTimeout> | undefined
    const {model} = await Promise.race([calculated,new Promise<never>((_,reject)=>{
      timer = setTimeout(()=>reject(Error('Pine 執行逾時，已停止該腳本')),limitOf(job))
    })]).finally(()=>clearTimeout(timer))
    if (!model) throw Error('腳本沒有輸出')
    const view = await ask<{plots:{id:string;title:string;screener:boolean}[];alerts:{title:string;bar:number;value:boolean;previous?:boolean}[]}>({kind:'screener'})
    const context = await ask<{plots?:Record<string,{time:number;value:unknown}[]>}>({kind:'context',select:['plots']})
    answered = true
    const last = bars.at(-1)!.time, before = bars.at(-2)?.time
    const titles = new Map<string,number>()
    for (const plot of view.plots) titles.set(plot.title,(titles.get(plot.title)??0)+1)
    const series = new Map<string,any>(model.series.map((s:any)=>[s.id,s]))
    const plots = view.plots.map(({id,title,screener}) => {
      const shown = series.get(id)
      // The plot's own values, before offset and show_last move them on the
      // chart; a repeated title falls back to the chart's points.
      const points = (titles.get(title)===1 ? context?.plots?.[title] : undefined) ?? shown?.points ?? []
      const at = (time:number|undefined) => time===undefined ? null : finite(points.find((p:any)=>p.time===time)?.value)
      return {id,title,screener,...(shown?.precision===undefined?{}:{precision:shown.precision}),
        ...(shown?.format===undefined?{}:{format:shown.format}),value:at(last),previous:at(before)}
    })
    const alerts = view.alerts.map(({title,value,previous}) => ({title,value,previous:previous??null}))
    // The screener compares outputs with the last bars' prices.
    const candle = (bar:typeof bars[number]|undefined):Candle|undefined => bar && {time:bar.time,open:finite(bar.open),
      high:finite(bar.high),low:finite(bar.low),close:finite(bar.close),volume:finite(bar.volume)}
    return {kind:'result',id:job.id,ms:Math.round(performance.now()-started),ticker,time:last,bars:bars.length,
      format:model.format,bar:candle(bars.at(-1)),previous_bar:candle(bars.at(-2)),plots,alerts,
      ...(job.labels?{labels:lastBarLabels(model,bars),requests:[...requests.values()]}:{})}
  } catch (error) {
    return {kind:'result',id:job.id,ms:Math.round(performance.now()-started),error:error instanceof Error?error.message:String(error)}
  } finally {
    scope.abort()
    feed.destroy?.()
    if (engines && worker) engines.give(worker as RustProcess,reusable && answered)
    else void worker?.terminate()
    for (const [id,slot] of reads) {reads.delete(id);slot.reject(Error('已停止'))}
  }
}

/** The texts a script can draw on candles, read from its syntax tree as the
 *  worker prepares it. Nothing is calculated and no candles are read. */
async function analyze(job:Analyze): Promise<AnalysisResult> {
  const started = performance.now(), scope = new AbortController()
  let worker: Worker | undefined
  try {
    if (!markersAddon) throw Error('這個版本沒有安裝 Pine 標記文字的剖析')
    const live = new Worker(shim+runtime+'\n'+markersAddon,{eval:true})
    worker = live
    const prepared = new Promise<{markers?:MarkerAnalysis;failed?:string;title?:string}>((resolve,reject) => {
      let markers: MarkerAnalysis | undefined, failed: string | undefined
      live.on('error',reject)
      live.on('message',message => {
        switch (message.kind) {
          // A script is parsed more than once; each tree is the same script.
          case 'markers': markers = message.value; failed = message.error; break
          case 'reply':
            if (message.error) reject(Error(message.error))
            else resolve({markers,failed,title:typeof message.value?.meta?.title==='string'?message.value.meta.title:undefined})
            break
          case 'error': case 'fatal': reject(Error(message.message)); break
          case 'read': {
            // Preparing reads only the libraries the script imports.
            const [a,b,c] = message.args
            const data = message.resource==='library'
              ? read<{source:string}>('/pine-libraries/'+[a,b,String(c)].map(encodeURIComponent).join('/'),{signal:scope.signal}).then(found=>found.source)
              : Promise.reject(Error('剖析腳本時不讀取行情資料'))
            void data.then(value=>live.postMessage({kind:'data',id:message.id,value}),
              error=>live.postMessage({kind:'data',id:message.id,error:String(error?.message??error),status:error?.status}))
            break
          }
        }
      })
    })
    live.postMessage({kind:'prepare',source:job.source,instanceId:'notify',id:1})
    let timer: ReturnType<typeof setTimeout> | undefined
    const {markers,failed,title} = await Promise.race([prepared,new Promise<never>((_,reject)=>{
      timer = setTimeout(()=>reject(Error('剖析腳本逾時')),runLimit)
    })]).finally(()=>clearTimeout(timer))
    if (!markers) throw Error(failed || '無法讀取這份腳本的語法樹')
    return {kind:'analysis',id:job.id,ms:Math.round(performance.now()-started),...(title===undefined?{}:{title}),...markers}
  } catch (error) {
    return {kind:'analysis',id:job.id,ms:Math.round(performance.now()-started),error:error instanceof Error?error.message:String(error)}
  } finally {
    scope.abort()
    void worker?.terminate()
    for (const [id,slot] of reads) {reads.delete(id);slot.reject(Error('已停止'))}
  }
}

/** A script's inputs as its settings list them. The worker prepares the
 *  script, reading only the libraries it imports; nothing is calculated. */
async function prepareInputs(job:Prepare) {
  const started = performance.now(), scope = new AbortController()
  let worker: Worker | undefined
  try {
    const live = new Worker(shim+runtime,{eval:true})
    worker = live
    const inputs = new Promise<unknown[]>((resolve,reject) => {
      live.on('error',reject)
      live.on('message',message => {
        switch (message.kind) {
          case 'reply': if (message.error) reject(Error(message.error)); else resolve(message.value?.inputs ?? []); break
          case 'error': case 'fatal': reject(Error(message.message)); break
          case 'read': {
            const [a,b,c] = message.args
            const data = message.resource==='library'
              ? read<{source:string}>('/pine-libraries/'+[a,b,String(c)].map(encodeURIComponent).join('/'),{signal:scope.signal}).then(found=>found.source)
              : Promise.reject(Error('讀取參數時不讀取行情資料'))
            void data.then(value=>live.postMessage({kind:'data',id:message.id,value}),
              error=>live.postMessage({kind:'data',id:message.id,error:String(error?.message??error),status:error?.status}))
            break
          }
        }
      })
    })
    live.postMessage({kind:'prepare',source:job.source,instanceId:'screener',id:1})
    let timer: ReturnType<typeof setTimeout> | undefined
    const found = await Promise.race([inputs,new Promise<never>((_,reject)=>{
      timer = setTimeout(()=>reject(Error('讀取腳本參數逾時')),runLimit)
    })]).finally(()=>clearTimeout(timer))
    return {kind:'prepared',id:job.id,ms:Math.round(performance.now()-started),inputs:found}
  } catch (error) {
    return {kind:'prepared',id:job.id,ms:Math.round(performance.now()-started),error:error instanceof Error?error.message:String(error)}
  } finally {
    scope.abort()
    void worker?.terminate()
    for (const [id,slot] of reads) {reads.delete(id);slot.reject(Error('已停止'))}
  }
}

// One stock at a time, in the order the runs arrive.
let queue = Promise.resolve()
createInterface({input:process.stdin}).on('line',line => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.kind === 'data') answer(message)
  else if (message.kind === 'run') queue = queue.then(async () => {send(await screen(message))})
  else if (rust) send({kind:message.kind==='analyze'?'analysis':'prepared',id:message.id,ms:0,error:'這個執行環境只計算腳本'})
  else if (message.kind === 'analyze') queue = queue.then(async () => {send(await analyze(message))})
  else if (message.kind === 'prepare') queue = queue.then(async () => {send(await prepareInputs(message))})
}).on('close',()=>process.exit(0))
send({kind:'ready',runtime:createHash('sha256').update(rust ? readFileSync(rust) : engine).digest('hex'),history_free:server.optimized})
