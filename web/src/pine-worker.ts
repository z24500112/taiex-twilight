import {PineEngine} from '@luxalgo/vela-pinets'
import {detectVersion} from 'openpinescript'
import type {ExecutionHandlers,ExecutionRequest,ExecutionSession,IndicatorModel,PreparedScript,SymbolInfo} from '@luxalgo/vela/plugin'
import {prepareLegacy,runLegacy} from './pine-legacy'
import {installPineRequests,runDirectSecurity} from './pine-requests'
import {validatePineRequestScopes} from './pine-request-rules'
import {deferPineRequestExpressions,pineRequestSite,projectChartRequestExpressions,recordPineRequestHoist,transformPineRequestExpression} from './pine-request-expressions'
import {validatePineOrderTypes} from './pine-order-types'
import {resolvePineBooleans} from './pine-booleans'
import {validatePineCalls} from './pine-calls'
import {lowerPineValueBlocks} from './pine-value-blocks'
import {markPineLibrary,resolvePineShadows} from './pine-shadows'
import {resolvePineOverloads} from './pine-overloads'
import {requestExpressionPlans,removeUnusedPineCode,projectPineRequestCapture,projectTimeTupleRequest,countFixedPineRequests,bindStrategyRateArguments} from './pine-unused'
import {pineRequestSlices} from './pine-request-slices'
import {prunePineLoopWrites} from './pine-loop-writes'
import {addCalculatedBarsInput,bindDeclaration,calculationWindow,requireCalculatedBars} from './pine-declaration'
import {fetchStudyBars,studyOutputIndexes,studyPlotAlignment,studyTimeframeInputs,studyTimeframeSettings,validateStudyTimeframe,type StudyBar,type StudyExecutionRequest,type StudyTimeframeInputs} from './pine-study-timeframe'
import {parsePineTimeframe,type SessionDate} from './pine-periods'
import {createPineClock} from './pine-clock'
import {parsePineTimestampString,pineTimestampComponents} from './pine-timestamp'
import {internalPineTickerID,kagiTicker,linebreakTicker,nativePineTickerID,nestedHeikinAshiError,pineTickerContext,pnfTicker,renkoTicker} from './pine-tickers'
import {lowerPineSeeds,parseSeedTicker} from './pine-seed'
import {finitePineNumber,pineLog,pineMultiply,pinePlotNumber,pineSumResidual} from './pine-numbers'
import {requirePinePlotLimit} from './pine-plot-budget'
import type {PineBarChangeReason,PineLog,PineRequestLimit,SeedBar} from './pine-engine'
import {clearKeptRequests,keepRequest,keptRequest} from './pine-request-reuse'

type Message={kind:string;[key:string]:any}
type PineExecutionSession=Omit<ExecutionSession,'notifyBars'> & {notifyBars(reason?:PineBarChangeReason):void}
const respond=(data:Message)=>self.postMessage(data)
const messageOf=(error:unknown)=>error instanceof Error?error.message:String(error)
const pineLogs:PineLog[]=[]
// A run that has been stopped may still come to the end of a bar: its logs, and
// those it left behind, are of nothing the chart shows.
Object.assign(globalThis,{
  stockBufferPineLog:(context:{stockRun?:{stockStopped?:boolean}},level:PineLog['level'],text:string)=>{
    if(!context.stockRun?.stockStopped)pineLogs.push({level,text})
  },
  stockDropPineLogs:()=>{pineLogs.length=0},
})
// TradingView's Pine Logs hold the latest calculation of a script: a run
// over the history replaces them, while new realtime ticks add to them. The
// first logs a full calculation publishes, even none, say so.
let freshLogs=true
function publishPineLogs(){
  if(freshLogs){freshLogs=false;respond({kind:'logs',value:pineLogs.splice(0),replace:true})}
  else if(pineLogs.length)respond({kind:'logs',value:pineLogs.splice(0)})
}
// What TradingView's Pine Screener reads from the script (pine-screener-build.ts):
// each plot's display option, and each alertcondition() on its last two bars.
type ScreenerAlert={title:string;bar:number;value:boolean;previous?:boolean}
const screenerPlots=new Map<string,{title:string;display:unknown}>()
const screenerAlerts=new Map<string,ScreenerAlert>()
Object.assign(globalThis,{
  stockScreenerPlot:(id:string,title:string,display:unknown)=>{screenerPlots.set(id,{title,display})},
  stockAlertCondition:(id:string,title:string,condition:unknown,bar:number)=>{
    const value=!!condition&&!(typeof condition==='number'&&Number.isNaN(condition)), kept=screenerAlerts.get(id)
    // A bar calculated again (the forming bar) replaces its value; a new pass
    // over the history starts again.
    if(kept&&bar===kept.bar)kept.value=value
    else screenerAlerts.set(id,{title,bar,value,...(kept&&kept.bar===bar-1?{previous:kept.value}:{})})
  },
})
// Plots show in the screener by default unless display leaves it out.
const inScreener=(display:unknown)=>typeof display!=='string'||display==='all'||display.includes('pine_screener')
function screenerView(){
  return {plots:[...screenerPlots].map(([id,{title,display}])=>({id,title,screener:inScreener(display)})),
    alerts:[...screenerAlerts].map(([id,alert])=>({id,...alert}))}
}
let sequence=0
const reads=new Map<number,{resolve:(value:any)=>void,reject:(error:Error)=>void}>()
let waitingSince:number|undefined, readWait=0
// This worker runs one chart script. Host data delivery uses the overall
// worker timeout and is excluded from a loop's execution allowance.
Object.assign(globalThis,{stockLoopClock:()=>(waitingSince??performance.now())-readWait})
Object.assign(globalThis,{stockFinitePineNumber:finitePineNumber,stockPineLog:pineLog,stockPineMultiply:pineMultiply,stockPinePlotNumber:pinePlotNumber})
Object.assign(globalThis,{stockPineSumResidual:pineSumResidual})
Object.assign(globalThis,{stockParseTimestampString:parsePineTimestampString,stockTimestampComponents:pineTimestampComponents})
function read<T>(resource:string,args:unknown[]):Promise<T> {
  const id=++sequence
  if(!reads.size)waitingSince=performance.now()
  return new Promise((resolve,reject)=>{reads.set(id,{resolve,reject});respond({kind:'read',id,resource,args})})
}

const clock=createPineClock(year=>read('calendar',[year]))
// Plotting into chart slots can continue without a certified future schedule.
// The separate clock leaves Pine's analytical time() diagnostics intact.
const plotClock=createPineClock(year=>read<SessionDate[]>('calendar',[year]).catch(()=>[]),{forecastFromWeeklySession:false})
function placeFuturePlots(model:IndicatorModel,chart:StudyBar[],market:ExecutionRequest['market'],timeframe:string) {
  const last=chart.at(-1)
  if(!last || !model.series.some(series=>'points' in series))return
  const anchor=model.anchorTime===undefined ? 0 : chart.findIndex(bar=>bar.time===model.anchorTime)
  if(anchor<0)return
  const chartLength=chart.length-anchor
  if(!model.series.some(series=>'points' in series && series.points.length>chartLength))return
  const nextTime=[last.time]
  const info=market.symbolInfo, tf=parsePineTimeframe(timeframe)
  const regular=String(info?.session??''), extended=String(info?.session_extended??regular)
  const exchangeHours=market.session==='extended'?extended:regular
  const canProject=info?.timezone==='Asia/Taipei' && tf.unit!=='T' && !('syntheticIndex' in last) && !('firstTrade' in last)
  const spacing=tf.multiplier*({'':60000,S:1000,D:86400000,W:604800000,M:2628003000,T:1})[tf.unit]
  const marketData=[{openTime:last.time,closeTime:last.closeTime??last.time}]
  const context={idx:0,timeframe,marketData,pine:{syminfo:{timezone:info?.timezone,type:info?.type,exchangeHours}}}
  function slot(distance:number) {
    while(nextTime.length<=distance){
      const previous=nextTime.at(-1)!
      marketData[0]={openTime:previous,closeTime:previous}
      let projected:number|undefined
      if(canProject){try{projected=plotClock.project(context,'openTime',{bars_back:-1})}catch{/* Calendar is only for render timestamps. */}}
      nextTime.push(projected!==undefined && projected>previous ? projected : previous+spacing)
    }
    return nextTime[distance]
  }
  for(const series of model.series)if('points' in series){
    for(let i=chartLength;i<series.points.length;i++)series.points[i].time=slot(i-chartLength+1)
  }
}
Object.assign(globalThis,{stockRenkoTicker:renkoTicker,stockKagiTicker:kagiTicker,stockPnfTicker:pnfTicker,stockLinebreakTicker:linebreakTicker})
Object.assign(globalThis,{stockInternalTickerID:internalPineTickerID,stockNativeTickerID:nativePineTickerID,
  stockNestedHeikinAshiError:nestedHeikinAshiError})
Object.assign(globalThis,{stockValidateOrderTypes:validatePineOrderTypes})
Object.assign(globalThis,{stockRequirePinePlotLimit:requirePinePlotLimit})
Object.assign(globalThis,{stockResolvePineBooleans:resolvePineBooleans,stockMarkPineLibrary:markPineLibrary,stockValidatePineCalls:validatePineCalls,stockResolvePineShadows:resolvePineShadows,stockLowerPineValueBlocks:lowerPineValueBlocks})
Object.assign(globalThis,{stockResolvePineOverloads:resolvePineOverloads})
Object.assign(globalThis,{stockRemoveUnusedPineCode:removeUnusedPineCode})
Object.assign(globalThis,{stockPrunePineLoopWrites:prunePineLoopWrites})
Object.assign(globalThis,{stockBindStrategyRateArguments:bindStrategyRateArguments})
Object.assign(globalThis,{stockCountFixedPineRequests:countFixedPineRequests})
Object.assign(globalThis,{stockProjectPineRequestCapture:projectPineRequestCapture})
Object.assign(globalThis,{stockPineRequestSlices:pineRequestSlices})
Object.assign(globalThis,{stockProjectTimeTupleRequest:projectTimeTupleRequest})
Object.assign(globalThis,{stockRequestExpressionPlans:requestExpressionPlans})
Object.assign(globalThis,{stockRunDirectSecurity:runDirectSecurity})
Object.assign(globalThis,{stockKeptRequest:keptRequest,stockKeepRequest:keepRequest})
// Whether the chart's bars only gained bars at the end since the last
// calculation (bar replay revealing the next one): every earlier bar is the
// same, so that calculation can continue instead of starting over.
const chartBarFields=['time','closeTime','open','high','low','close','volume','forming'] as const
Object.assign(globalThis,{stockExtendsChartBars:(previous:StudyBar[]|null,next:StudyBar[])=>
  !!previous && previous.length>0 && next.length>=previous.length &&
  previous.every((bar,i)=>chartBarFields.every(field=>Object.is((bar as unknown as Record<string,unknown>)[field],(next[i] as unknown as Record<string,unknown>)[field])))})
Object.assign(globalThis,{stockValidateRequestScopes:validatePineRequestScopes})
Object.assign(globalThis,{
  stockTransformRequestExpression:transformPineRequestExpression,stockRecordRequestHoist:recordPineRequestHoist,
  stockDeferRequestExpressions:deferPineRequestExpressions,stockPineRequestSite:pineRequestSite,
  stockProjectChartRequestExpressions:projectChartRequestExpressions,
})
Object.assign(globalThis,{stockBindDeclaration:bindDeclaration,stockRequireCalculatedBars:requireCalculatedBars,stockAddCalculatedBarsInput:addCalculatedBarsInput})
Object.assign(globalThis,{stockStudyTimeframeInputs:studyTimeframeInputs,stockParseTimeframe:parsePineTimeframe,stockValidateStudyTimeframe:validateStudyTimeframe})
const data=installPineRequests((...args)=>read('events',args),clock)
const modern=new PineEngine({
  importResolver:async(_path,lib)=>{
    const source=await read<string|null>('library',[lib.user,lib.name,lib.version])
    return source==null?null:lowerPineSeeds(source)
  },
  footprints:(symbol,timeframe,range)=>read('footprints',[symbol,timeframe,range])
})
const symbolInfo=new Map<string,Promise<SymbolInfo>>()
let legacy:ReturnType<typeof prepareLegacy>|undefined, execution:PineExecutionSession|undefined
let bars:StudyBar[]=[], prepared:PreparedScript
async function prepare(source:string,instanceId:string,version:number) {
  if(version<5) {
    legacy=prepareLegacy(source,instanceId); return legacy.prepared
  }
  legacy=undefined
  return modern.prepare(lowerPineSeeds(source),instanceId)
}

function execute(request:ExecutionRequest & {requestLimit?:PineRequestLimit},version:number) {
  if(legacy)requirePinePlotLimit(legacy.plotCount)
  data.setRequestLimit(version>=6 && request.requestLimit===64?64:40)
  data.resetRequestHistory()
  bars=request.bars
  freshLogs=true
  const market=Object.assign({},request.market,{async lookupSymbol(symbol:string) {
    const seed=parseSeedTicker(symbol)
    if(seed)return {ticker:seed.symbol,tickerid:symbol,prefix:seed.source,timezone:'Etc/UTC',session:'24x7',type:'economic'}
    if(!symbolInfo.has(symbol))symbolInfo.set(symbol,read<SymbolInfo>('symbol',[symbol]))
    return symbolInfo.get(symbol)
  }})
  const seedFeeds=new Map<string,Promise<SeedBar[]>>()
  const req:StudyExecutionRequest={...request,market,prepared,getBars:()=>bars,fetchSeries:async(symbol,timeframe,range)=>{
    const seed=parseSeedTicker(symbol)
    if(!seed)return read<StudyBar[]>('bars',[symbol,timeframe,range])
      .catch((error:Error & {status?:number})=>{
        if(error.status===404) {
          const nested=symbol.startsWith('={')&&pineTickerContext(symbol).symbol.startsWith('={')
          error.message=(nested?'Symbol resolve error: ':'Invalid symbol: ')+symbol
        }
        throw error
      })
    if(!seedFeeds.has(symbol))seedFeeds.set(symbol,read<SeedBar[]>('seed',[seed.source,seed.symbol]).catch(error=>{
      if(seed.ignore&&error.status===404)return []
      throw error
    }))
    const series=await seedFeeds.get(symbol)!
    return series.map(b=>({...b,time:b.openTime}))
  }}
  const onError=(error:Error)=>respond({kind:'error',message:messageOf(error)})
  if (legacy) {
    const engine=legacy
    let snapshot:Awaited<ReturnType<typeof runLegacy>>['snapshot']|null=null
    let revision=0, session=engine.session, work=Promise.resolve(), needsReset=false
    const run=(reset=false)=>{
      const generation=++revision
      needsReset ||= reset
      work=work.then(async()=>{
      if(generation!==revision)return
      try {
        if(needsReset){session=prepareLegacy(engineSource,instance).session;needsReset=false}
        const chart=bars, chartTimeframe=market.timeframe
        const settings=engine.studyTimeframe&&studyTimeframeSettings(engine.studyTimeframe,req,chartTimeframe)
        let legacyRequest:ExecutionRequest={...req,bars:chart}
        let projection:Parameters<typeof runLegacy>[4]
        if(settings && settings.frame!==chartTimeframe){
          const selected=await fetchStudyBars(req,chart,settings.frame)
          if(generation!==revision)return
          const indexes=studyOutputIndexes(chart,selected,chartTimeframe,settings.frame,settings.gaps,req.mode==='live')
          projection={bars:chart,indexes}
          legacyRequest={...legacyRequest,market:{...market,timeframe:settings.frame},bars:selected,getBars:()=>selected}
        }
        const result=await runLegacy(session,engine.prepared,legacyRequest,data,projection)
        placeFuturePlots(result.model,chart,market,chartTimeframe)
        while(plotClock.pending()){
          await plotClock.hydrate()
          if(generation!==revision)return
          placeFuturePlots(result.model,chart,market,chartTimeframe)
        }
        if(generation!==revision)return
        snapshot=result.snapshot
        for(const warning of snapshot.warnings)respond({kind:'warning',value:warning})
        respond({kind:'model',value:result.model}); respond({kind:'done'})
      } catch(error){if(generation===revision)onError(Error(messageOf(error)))}
      })
    }
    execution={stop:()=>{revision++},getContext:async()=>snapshot,update:(inputs,props)=>{
      Object.assign(req.inputs??={},inputs);Object.assign(req.props??={},props);run(true)
    },notifyBars:r=>{if(r!=='backfill')void run()},setVisibleRange:()=>{}}
    if(req.historyState!=='backfill')void run()
    return
  }
  let stopped=false, resolving=false, run:PineExecutionSession|undefined
  const window=calculationWindow()
  const {calculationKey:key,studyTimeframe}=prepared.token as {calculationKey?:string;studyTimeframe?:StudyTimeframeInputs}
  const chartTimeframe=market.timeframe
  let selectedFrame=chartTimeframe, waitForClose=true, selectedBars:StudyBar[]|undefined
  let loadRevision=0, loading=false
  const declared=key?prepared.inputs.find(input=>input.key===key)?.defval??0:0
  const effectiveCount=(inputs:typeof req.inputs,props:typeof req.props)=>
    requireCalculatedBars(props?.calc_bars_count??req.props?.calc_bars_count??(key?(inputs?.[key]??req.inputs?.[key]):undefined)??declared)
  data.setCalculatedBars(effectiveCount(req.inputs,req.props))
  req.getBars=()=>window.bars(selectedBars??bars,data.chartBars())
  // Requests can require another history pass. Only the pass whose model or
  // diagnostic reaches the chart should publish the script's Pine Logs.
  function publish(result:()=>void){
    if(discover())return
    publishPineLogs()
    result()
  }
  const handlers:ExecutionHandlers={
    onModel:value=>{
      if(req.alignPlots)value.anchorTime=bars[0]?.time
      placeFuturePlots(value,bars,market,chartTimeframe)
      publish(()=>respond({kind:'model',value}))
    },
    onAlert:value=>{if(!data.hasPending()&&!clock.pending()&&!resolving)respond({kind:'alert',value})},
    onWarning:value=>{if(!data.hasPending()&&!clock.pending()&&!resolving)respond({kind:'warning',value})},
    onError:error=>publish(()=>{onError(error);ended()}),
    onDone:()=>publish(()=>{respond({kind:'done'});ended()})
  }
  // What a static session calculates next has logs of its own, also where the
  // message that asked for it came before this end.
  function ended(){if(req.mode!=='live')freshLogs=true}
  function start(){if(!stopped&&!loading&&!resolving){freshLogs=true;run=modern.execute(req,handlers) as PineExecutionSession}}
  // A static run always recalculates the whole history; a live stream only
  // when its history completes.
  function rerun(reason?:string){if(req.mode==='live'?reason==='complete':reason!=='backfill')freshLogs=true}
  function selectFrame(){
    if(!studyTimeframe)return
    const settings=studyTimeframeSettings(studyTimeframe,req,chartTimeframe)
    selectedFrame=settings.frame
    waitForClose=settings.gaps
  }
  function refreshFrame(restart:boolean,secondary=false){
    if(req.historyState==='backfill')return
    const generation=++loadRevision
    if(restart){run?.stop();run=undefined}
    if(selectedFrame===chartTimeframe){
      loading=false;selectedBars=undefined;req.alignPlots=undefined;market.timeframe=chartTimeframe
      if(run){rerun(secondary?'secondary':undefined);run.notifyBars(secondary?'secondary':undefined)}
      else start()
      return
    }
    const chart=bars
    loading=true
    void fetchStudyBars(req,chart,selectedFrame).then(result=>{
      if(stopped||generation!==loadRevision)return
      loading=false
      selectedBars=result
      market.timeframe=selectedFrame
      const project=studyPlotAlignment(chart,result,chartTimeframe,selectedFrame,waitForClose,req.mode==='live')
      projectCurrent=project
      req.alignPlots=alignCurrent
      if(run&&!resolving){rerun(secondary?'secondary':undefined);run.notifyBars(secondary?'secondary':undefined)}
      else start()
    }).catch(error=>{
      if(stopped||generation!==loadRevision)return
      loading=false
      onError(Error(messageOf(error)))
    })
  }
  let projectCurrent:NonNullable<StudyExecutionRequest['alignPlots']>
  const alignCurrent:typeof projectCurrent=plots=>projectCurrent(plots)
  function discover(){
    if (resolving||stopped)return true
    if(!data.hasPending()&&!clock.pending()&&!plotClock.pending())return false
    resolving=true
    pineLogs.length=0
    run?.stop()
    void Promise.all([data.hydrate(),clock.hydrate(),plotClock.hydrate()]).then(()=>{resolving=false;start()},onError)
    return true
  }
  execution={
    stop:()=>{stopped=true;run?.stop()},
    getContext:async select=>(await run?.getContext?.(select))??null,
    update:(inputs,props)=>{
      data.setCalculatedBars(effectiveCount(inputs,props))
      window.reset()
      data.resetForecasts();data.resetRequestHistory()
      Object.assign(req.inputs??={},inputs);Object.assign(req.props??={},props)
      if(studyTimeframe){selectFrame();refreshFrame(true)}
      else if(!resolving){freshLogs=true;run?.update(inputs,props)}
    },
    setVisibleRange:range=>{req.visibleRange=range;rerun();run?.setVisibleRange(range)},
    notifyBars:reason=>{
      if(reason==='complete')req.historyState='complete'
      if(studyTimeframe)refreshFrame(false,reason==='secondary')
      else if(!resolving){rerun(reason);run?.notifyBars(reason)}
    }
  }
  if(studyTimeframe){selectFrame();refreshFrame(true)}
  else start()
}

let engineSource='',instance=''
// Earlier workspaces saved the engine's enum spellings in strategy settings.
function restoreStrategyProperties(props:ExecutionRequest['props']) {
  if(!props)return props
  switch(props.default_qty_type){
    case 'strategy.fixed': props.default_qty_type='fixed';break
    case 'cash': case 'strategy.cash': props.default_qty_type='cash_per_order';break
    case 'strategy.percent_of_equity': props.default_qty_type='percent_of_equity';break
  }
  const fee=props.commission_type
  if(typeof fee==='string'&&['commission.percent','commission.cash_per_contract','commission.cash_per_order'].includes(fee))
    props.commission_type=fee.slice('commission.'.length)
  return props
}
async function dispatch(m:Message) {
  try {
    switch(m.kind) {
      case 'prepare':
      case 'execute': {
        engineSource=m.source;instance=m.instanceId
        screenerPlots.clear();screenerAlerts.clear()
        const version=detectVersion(engineSource)
        prepared=await prepare(engineSource,instance,version)
        if(m.kind==='prepare') respond({kind:'reply',id:m.id,value:{...prepared,token:null}})
        else {
          // The chart's theme: chart.bg_color and chart.fg_color follow it.
          ;(globalThis as {stockChartTheme?:string}).stockChartTheme=m.request.chartTheme==='light'?'light':'dark'
          restoreStrategyProperties(m.request.props)
          clearKeptRequests()
          execute(m.request,version)
          if(m.request.historyState==='backfill') respond({kind:'deferred'})
        }
        break
      }
      case 'context': respond({kind:'reply',id:m.id,value:(await execution?.getContext?.(m.select))??null}); break
      case 'screener': respond({kind:'reply',id:m.id,value:screenerView()}); break
      case 'update': clearKeptRequests(); screenerPlots.clear();screenerAlerts.clear(); execution?.update(m.inputs,restoreStrategyProperties(m.props)); break
      // Kept secondary contexts serve a history cut short (bar replay); a
      // backfilled or completed history may have revised its bars.
      case 'bars': if(m.reason==='backfill'||m.reason==='complete')clearKeptRequests(); bars=m.bars;execution?.notifyBars(m.reason);break
      case 'range': execution?.setVisibleRange(m.range);break
    }
  } catch(error){
    if(m.id)respond({kind:'reply',id:m.id,error:messageOf(error)})
    else respond({kind:'error',message:messageOf(error)})
  }
}
let commands=Promise.resolve()
self.onmessage=({data:m}:MessageEvent<Message>)=>{
  // Replies bypass the command queue because a queued prepare can await imports.
  if(m.kind==='data'){
    const slot=reads.get(m.id);reads.delete(m.id)
    if(!reads.size&&waitingSince!==undefined){
      readWait+=performance.now()-waitingSince
      waitingSince=undefined
    }
    if(m.error)slot?.reject(Object.assign(Error(m.error),{status:m.status}));else slot?.resolve(m.value)
  } else commands=commands.then(()=>dispatch(m))
}
