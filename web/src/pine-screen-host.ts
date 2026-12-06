// The Pine Screener's calculation on the server. Like TradingView's Pine
// Screener it runs one v6 indicator on one stock at a time over its last bars
// and reports each plot and alertcondition() on the last bar. It uses the
// stock page's worker (pine-runtime.js, next to this file) and the stock
// page's data reads; the screening worker answers each read from the site's
// own API. Messages are JSON lines on stdin and stdout:
//   in:  {kind:'run',id,source,symbol,timeframe,date,bars,inputs?,requestLimit?,labels?}
//        {kind:'data',id,status,body}            (the answer to a read)
//   out: {kind:'ready',runtime}                 (sha256 of pine-runtime.js)
//        {kind:'read',id,path}
//        {kind:'result',id,...}                  (see ScreenResult)
// A run with labels:true is the Pine script notification's: it also reports
// the texts the chart shows on the last closed bar, and how many bars each
// request for other candles returned.
import {Worker} from 'node:worker_threads'
import {readFileSync} from 'node:fs'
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

type Run = {kind:'run';id:number;source:string;symbol:string;timeframe:string;date:string;bars:number
  inputs?:Record<string,unknown>;requestLimit?:40|64;labels?:boolean}
type Value = number|null
type Candle = {time:number;open:Value;high:Value;low:Value;close:Value;volume:Value}
export type ScreenPlot = {id:string;title:string;screener:boolean;precision?:number;format?:string;value:Value;previous:Value}
export type ScreenResult = {kind:'result';id:number;ms:number;error?:string;ticker?:string;time?:number;bars?:number
  format?:unknown;bar?:Candle;previous_bar?:Candle;plots?:ScreenPlot[];alerts?:{title:string;value:boolean;previous:boolean|null}[]
  labels?:LastLabel[];requests?:{symbol:string;timeframe:string;rows:number}[]}

// The stock page's limit on a script's own calculation; data reads count too
// here, as one stock's reads come from the same machine.
const runLimit = 120_000
const runtime = readFileSync(join(__dirname,'pine-runtime.js'),'utf8')
const shim = `const {parentPort}=require('node:worker_threads');global.self=global;
self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`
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
  const feed = createPineFeed(job.date, read, scope.signal)
  let worker: Worker | undefined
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
    const footprints = footprintSource(job.date, feed, read, scope.signal)
    const live = new Worker(shim+runtime,{eval:true})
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
      live.on('error',reject)
      live.on('message',message => {
        switch (message.kind) {
          case 'model': model = message.value; break
          case 'done': resolve({model}); break
          case 'error': case 'fatal': reject(Error(message.message)); break
          case 'reply': replies.get(message.id)?.(message.value,message.error); replies.delete(message.id); break
          case 'read': {
            const [a,b,c,d] = message.args
            const data = async () => {
              switch (message.resource) {
                case 'calendar': return (await read<{items:SessionDate[]}>('/pine-calendar?from='+a+'-01-01&to='+a+'-12-31',{signal:scope.signal})).items
                case 'library': return (await read<{source:string}>('/pine-libraries/'+[a,b,String(c)].map(encodeURIComponent).join('/'),{signal:scope.signal})).source
                case 'bars': return requested(a,b,await feed.loadRange!({symbol:a,timeframe:b},c))
                case 'events': return loadPineEventDataset(a,b,c,d,job.date,read,scope.signal,a==='forecast'?Date.now():undefined)
                case 'symbol': return indexSymbolInfo(a) ?? feed.lookupSymbolInfo(a)
                case 'footprints': return footprints(a,b,c)
                case 'seed': return loadPineSeedBars(a,b,job.date,read,scope.signal)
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
      mode:'static',bars,market:{symbol:ticker,timeframe:job.timeframe,symbolInfo},props:{},
      inputs:job.inputs??{},requestLimit:job.requestLimit??40}})
    let timer: ReturnType<typeof setTimeout> | undefined
    const {model} = await Promise.race([calculated,new Promise<never>((_,reject)=>{
      timer = setTimeout(()=>reject(Error('Pine 執行逾時，已停止該腳本')),runLimit)
    })]).finally(()=>clearTimeout(timer))
    if (!model) throw Error('腳本沒有輸出')
    const view = await ask<{plots:{id:string;title:string;screener:boolean}[];alerts:{title:string;bar:number;value:boolean;previous?:boolean}[]}>({kind:'screener'})
    const context = await ask<{plots?:Record<string,{time:number;value:unknown}[]>}>({kind:'context',select:['plots']})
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
}).on('close',()=>process.exit(0))
send({kind:'ready',runtime:createHash('sha256').update(runtime).digest('hex')})
