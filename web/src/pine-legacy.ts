import {Session,buildRenderModel,detectVersion,type Context,type Drawing,type EngineError,type RenderSeries,type SimResult,type Trade} from 'openpinescript'
import type {PreparedScript, ExecutionRequest, InputSchema, IndicatorModel, EngineContextSnapshot, StrategyTrade, OHLCV, DrawingLabel, CandleBarColor} from '@luxalgo/vela/plugin'
import { pineTickerContext } from './pine-tickers'
import { createLegacyData } from './pine-legacy-data'
import type {installPineRequests} from './pine-requests'
import {studyTimeframeInputs,type StudyBar} from './pine-study-timeframe'
import {parsePineTimeframe} from './pine-periods'
import {pinePlotNumber} from './pine-numbers'

function check(errors:EngineError[]) {
  const failures=errors.filter(error=>error.severity==='error')
  if(!failures.length)return
  const visible=failures.every(error=>error.phase==='transpile')?failures:failures.slice(0,1)
  throw Error(visible.map(error=>(error.line===undefined?'':'第 '+error.line+' 行，第 '+((error.col??0)+1)+' 欄：')+error.message).join('\n'))
}
function legacySyntaxDiagnostic(source:string,errors:EngineError[]) {
  const first=errors.find(error=>error.severity==='error')
  if(!first?.line)return
  const raw=source.split('\n')[first.line-1]
  if(!raw)return
  const version=detectVersion(source)
  if(version<=3){
    const assignment=/^([ \t]*)[A-Za-z_]\w*[ \t]*([+*/%-])=/.exec(raw)
    if(assignment&&assignment[0].length-1===first.col){
      const [,indent,operator]=assignment
      if(!indent&&version===1){
        // The v1 translator includes spaces before a trailing comment.
        const statement=raw.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$/g,token=>token.startsWith('//')?'':token)
        return '第 1 行，第 1 欄：Script could not be translated from: |B|'+statement+'|E|'
      }
      if(!indent&&version===2)return "第 "+first.line+" 行，第 1 欄：no viable alternative at input '"+operator+"'"
      if(version===3)return "第 "+first.line+" 行，第 1 欄：syntax error at input '"+(indent?'=':operator)+"'"
    }
  }
  const line=raw.trim()
  if(version===4 && first.col!==undefined && /^\s*[A-Za-z_]\w*\s*\([^()]*\)\s*=>/.test(raw)){
    const before=raw.slice(0,first.col), name=/^[A-Za-z_]\w*/.exec(raw.slice(first.col))?.[0]
    if(name && /[(,]\s*(?:int|float|bool|string|color)\s+$/.test(before) &&
      first.message==="extraneous input '"+name+"' expecting ')'")return `第 ${first.line} 行，第 1 欄：Syntax error at input '${name}'.`
  }
  const whileHeader=/^while[ \t]+([A-Za-z_]\w*)\b/.exec(line)
  if(whileHeader){
    const name=whileHeader[1]
    const messages:Record<number,string>={
      1:'Script could not be translated from: |B|'+line,
      2:`no viable alternative at input '${name}'`,
      3:`syntax error at input '${name}'`,
      4:"'while' is not a valid type keyword in variable declaration",
    }
    if(messages[version])return `第 ${version===1?1:first.line} 行，第 1 欄：${messages[version]}`
  }
  const forEach=version===4&&/^for[ \t]+([A-Za-z_]\w*)[ \t]+in\b/.exec(line)
  if(forEach)return `第 ${first.line} 行，第 1 欄：'${forEach[1]}' is not a valid type keyword in variable declaration`
}
export function prepareLegacy(source:string,instanceId:string) {
  source=source.replace(/\r\n?/g,'\n')
  const session=new Session(), compiled=session.compile(source) as ReturnType<Session['compile']> & {stockPlotCount?:number}
  const syntaxError=legacySyntaxDiagnostic(source,compiled.errors)
  if(syntaxError)throw Error(syntaxError)
  check(compiled.errors)
  if (!compiled.meta) throw Error('Pine 腳本缺少 study 或 strategy 宣告')
  const inputs:InputSchema[]=compiled.inputs.map(input=>({
    key:input.id,title:input.title,type:({integer:'int',boolean:'bool',resolution:'timeframe'}[input.type]??input.type) as InputSchema['type'],
    defval:input.default,min:input.minval,max:input.maxval,step:input.step,options:input.options,tooltip:input.tooltip
  }))
  const {stockResolution,stockResolutionGaps,...meta}=compiled.meta as typeof compiled.meta & {stockResolution?:unknown;stockResolutionGaps?:unknown}
  if(stockResolution!==undefined && typeof stockResolution!=='string')throw Error('study() 的 resolution 必須是字串')
  if(stockResolutionGaps!==undefined && typeof stockResolutionGaps!=='boolean')throw Error('study() 的 resolution_gaps 必須是布林值')
  if(stockResolution)parsePineTimeframe(stockResolution)
  const studyTimeframe=studyTimeframeInputs(inputs,stockResolution,stockResolutionGaps)
  const prepared: PreparedScript={language:'pine',meta, inputs, reactsToViewport:false,token:instanceId}
  return {session,prepared,studyTimeframe,plotCount:compiled.stockPlotCount}
}
type LegacyPlot=RenderSeries & {stockKind?:string;stockDefaultStroke?:boolean;display?:number;histbase?:number;join?:boolean}
function convertSeries(plot:LegacyPlot,bars:OHLCV[],model:IndicatorModel) {
  const display=plot.display===undefined?undefined:{
    pane:!!(plot.display&2),dataWindow:!!(plot.display&1),priceScale:!!(plot.display&4),legend:!!(plot.display&8),
  }
  const base={id:model.id+'-'+plot.id,title:plot.title,paneId:'',display},color=plot.color??'#638dff'
  if (plot.type==='line'||plot.type==='marker'||plot.type==='arrow') {
    const points=Array.from({length:Math.max(bars.length,plot.data.length)},(_,i)=>{
      const p=plot.data[i], time=bars[i]?.time??(bars.at(-1)?.time??0)+i-bars.length+1
      return {time,value:pinePlotNumber(p&&'value'in p?p.value:undefined),color:p?.color}
    })
    if(plot.stockKind==='hline') {
      // Fills need indexed points. The price line itself spans the whole pane.
      model.series.push({...base,kind:'line',points,visible:false,display:undefined,style:{color,width:1,lineStyle:'solid'}})
      const price=points.find(p=>p.value!=null)?.value
      if(price!=null&&display?.pane!==false)model.priceLines.push({...base,id:base.id+'-level',price,color:plot.color,
        width:plot.linewidth??1,lineStyle:plot.style==='solid'?'solid':plot.style==='dotted'?'dotted':'dashed'})
    } else if(plot.type==='line') {
      const kinds={line:'line',linebr:'line',stepline:'step',area:'area',areabr:'area',histogram:'histogram',columns:'columns',cross:'cross',circles:'circles'} as const
      const pinePlotStyle=Object.hasOwn(kinds,String(plot.style))?String(plot.style) as keyof typeof kinds:'line'
      const style={color,width:plot.linewidth??1,lineStyle:'solid' as const,pinePlotStyle,
        ...(plot.stockDefaultStroke&&['line','linebr','stepline'].includes(pinePlotStyle)?{pineLegacyStroke:true}:{}),
        ...(plot.histbase!==undefined?{base:plot.histbase}:{}),...(plot.join?{pineJoin:true}:{})}
      model.series.push({...base,kind:kinds[pinePlotStyle],points,style})
    } else {
      // plotchar(series, char="") still reports each numeric value in the Data Window.
      model.series.push({...base,kind:'line',points,style:{color,width:1,lineStyle:'solid'},
        display:{...display,pane:false,priceScale:false}})
      if(display?.pane===false)return
      const isChar=plot.stockKind==='char', arrow=plot.type==='arrow'
      const glyph=isChar?String(plot.style??'★'):''
      const text=isChar?[glyph,plot.text].filter(Boolean).join('\n'):plot.text
      const markerStyle=typeof plot.style==='string'?plot.style.replace(/^shape_/,'').replace(/_/g,''):undefined
      const shape=markerStyle==='labelup'?'label_up':markerStyle==='labeldown'?'label_down':markerStyle
      const location=plot.location?.toLowerCase()??'abovebar'
      for(const [i,p] of points.entries()) {
        if(p.value==null || (p.value===0 && location!=='absolute') || (isChar && !text))continue
        const style:DrawingLabel['style']=isChar?'none':arrow?(p.value>0?'arrowup':'arrowdown'):(shape??'xcross') as DrawingLabel['style']
        const yloc:DrawingLabel['yloc']=arrow?(p.value>0?'belowbar':'abovebar'):
          location==='absolute'?'price':location as DrawingLabel['yloc']
        const pointColor=p.color??color, raw=plot.data[i] as {textColor?:string}
        const position=i<bars.length?{xloc:'bar_time' as const,x:p.time}:{xloc:'bar_index' as const,x:i}
        ;(model.labels??=[]).push({...base,id:base.id+'-'+i,...position,y:p.value,yloc,text,style,
          ...(!arrow&&!isChar&&(style==='arrowup'||style==='arrowdown')?{pineShapeArrowSize:plot.size??'auto'}:{}),
          color:pointColor,textColor:raw.textColor??(isChar?pointColor:plot.textcolor),
          size:(plot.size??'auto') as DrawingLabel['size'],textAlign:'center',fontFamily:'default'})
      }
    }
  } else if (plot.type==='candle') {
    model.series.push({...base,kind:plot.stockKind==='bar'?'bar':'candle',bars:bars.map((b,i)=>{
      const p=plot.data[i];return p&&'open'in p?{time:b.time,open:p.open,high:p.high,low:p.low,close:p.close}:{time:b.time,open:NaN,high:NaN,low:NaN,close:NaN}
    }),barColors:plot.data.map(p=>{
      if(!p)return null
      const {color,wickColor,borderColor}=p as CandleBarColor
      return {color,wickColor,borderColor}
    })})
  } else {
    for(let i=0;i<bars.length;i++){
      const color=plot.data[i]?.color
      if(!color) continue
      if(plot.type==='barcolor') (model.barColors??=[]).push({time:bars[i].time,color})
      else model.backgrounds.push({id:base.id+'-'+i,paneId:'',from:bars[i].time,to:bars[i+1]?.time??bars[i].time+1,color})
    }
  }
}
function tradesFrom(result:SimResult):StrategyTrade[] {
  const trades:StrategyTrade[]=(result.trades as Trade[]).map((t,i)=>({
    id:'closed-'+i,side:t.direction,qty:Math.abs(t.qty),open:false,pnl:t.pnl,commission:t.commission,
    entry:{id:t.entryId??'',time:t.entryTime,price:t.entryPrice},exit:{id:t.exitId??t.id,time:t.exitTime,price:t.exitPrice}
  }))
  for(const e of result.position.entries??[]) trades.push({id:'open-'+trades.length,side:result.position.size>0?'long':'short',qty:Math.abs(e.qty),
    open:true,pnl:(e as typeof e & {pnl:number}).pnl,commission:e.commission,entry:{id:e.id,time:e.time,price:e.price}})
  return trades
}

function drawObject(drawing:Drawing,model:IndicatorModel) {
  const p=drawing.props,id=model.id+'-'+drawing.id,paneId=''
  if(drawing.kind==='line') {
    (model.lines??=[]).push({id,paneId,x1:p.x1,y1:p.y1,x2:p.x2,y2:p.y2,xloc:p.xloc,extend:p.extend,
      width:p.width,style:['solid','dashed','dotted'].includes(p.style)?p.style:'solid',color:p.color,
      invisible:p.color==null,arrowLeft:['arrow_left','arrow_both'].includes(p.style),arrowRight:['arrow_right','arrow_both'].includes(p.style)})
  } else if(drawing.kind==='box') {
    (model.boxes??=[]).push({id,paneId,left:p.left,right:p.right,top:p.top,bottom:p.bottom,xloc:p.xloc,extend:p.extend,
      borderWidth:p.border_width,borderColor:p.border_color,borderStyle:p.border_style,bgColor:p.bgcolor,
      text:p.text,textColor:p.text_color,textSize:p.text_size,hAlign:p.text_halign,vAlign:p.text_valign,wrap:p.text_wrap==='auto',
      fontFamily:p.text_font_family??'default',bold:false,italic:false})
  } else if(drawing.kind==='label') {
    (model.labels??=[]).push({id,paneId,x:p.x,y:p.y,xloc:p.xloc,yloc:p.yloc,text:p.text,style:p.style,
      color:p.color,textColor:p.textcolor,size:p.size,textAlign:p.textalign,tooltip:p.tooltip,fontFamily:p.text_font_family??'default',
      noFill:p.color==null,bold:false,italic:false})
  } else if(drawing.kind==='table'){
    const cells=Array.from({length:p.rows},(_,row)=>Array.from({length:p.columns},(_,column)=>{
      const c=p.cells.get(column+','+row)
      if(!c)return null
      return {text:c.text,bgColor:c.bgcolor,textColor:c.text_color,hAlign:c.text_halign,vAlign:c.text_valign,
        textSize:c.text_size,fontFamily:c.text_font_family,tooltip:c.tooltip,width:c.width,height:c.height,bold:false,italic:false}
    }))
    ;(model.tables??=[]).push({id,paneId,position:p.position,columns:p.columns,rows:p.rows,cells,merges:[],
      frameColor:p.frame_color,frameWidth:p.frame_width,borderColor:p.border_color,borderWidth:p.border_width,bgColor:p.bgcolor})
  } else throw Error('相容性缺口：此版本的 '+drawing.kind+' 圖形尚未對照')
}
type SnapshotBar=OHLCV & {forming?:boolean}
const previousPass=new WeakMap<Session,{bars:SnapshotBar[],result:SimResult}>()
function equalBar(a:SnapshotBar,b:SnapshotBar) {
  return a.time===b.time&&Object.is(a.close,b.close)&&Object.is(a.volume,b.volume)&&Object.is(a.open,b.open)&&Object.is(a.low,b.low)&&Object.is(a.high,b.high)
}
function legacyPass(session:Session, bars:SnapshotBar[], live:boolean) {
  const candles=bars.map(b=>({...b,volume:b.volume??NaN}))
  if(!live||!bars.length)return session.runHistory(candles)
  const prev=previousPass.get(session), prior=prev?.bars.at(-1), tail=bars.at(-1)!
  const canContinue=prev && prior?.forming && (bars.length===prev.bars.length || bars.length===prev.bars.length+1) &&
    bars[prev.bars.length-1].time===prior.time && prev.bars.slice(0,-1).every((b,i)=>equalBar(b,bars[i]))
  const openingHistory=!canContinue&&tail.forming===true
  let result:SimResult
  if(canContinue){
    result=prev.result
    if(tail.time!==prior.time || !tail.forming)session.commit(candles[prev.bars.length-1])
    if(tail.time!==prior.time && !tail.forming){session.tick(candles.at(-1)!);session.commit(candles.at(-1)!)}
  }else {
    const options:NonNullable<Parameters<Session['runHistory']>[1]>&{stockOpeningTailTime?:number}=openingHistory?
      {stockOpeningTailTime:tail.time}:{}
    result=session.runHistory(tail.forming?candles.slice(0,-1):candles,options)
    // The v4 manual specifies a confirmed closing tick. OpenPineScript enables
    // its close replay only for >=v5 by default.
    if(session.pineVersion===4) Object.defineProperty((session as unknown as {ctx:Context}).ctx,'realtimeBarStates',{value:true})
  }
  if(tail.forming){
    const candle={...candles.at(-1)!,stockOpeningHistory:openingHistory}
    session.tick(candle)
  }
  // Session.tick returns only changed plots; the chart also needs drawings and
  // fills from this very tick. 0.2 exposes their model builder and holds its
  // authoritative Context in Session.ctx.
  if(tail.forming||canContinue) result={...result,...buildRenderModel((session as unknown as {ctx:Context}).ctx)}
  previousPass.set(session,{bars,result})
  return result
}
export async function runLegacy(session:Session,prepared:PreparedScript,req:ExecutionRequest,data:ReturnType<typeof installPineRequests>,
  projection?:{bars:StudyBar[];indexes:Int32Array}) {
  const {market,bars}=req
  const info=market.symbolInfo
  session.setChart({symbol:typeof info?.tickerid==='string'?info.tickerid:market.symbol,timeframe:market.timeframe,timezone:info?.timezone??'Asia/Taipei',
    session:pineTickerContext(market.symbol).session??market.session??'regular',currency:typeof info?.currency==='string'?info.currency:undefined,
    mintick:typeof info?.mintick==='number'?info.mintick:undefined,type:typeof info?.type==='string'?info.type:undefined,
    mincontract:typeof info?.mincontract==='number'?info.mincontract:undefined,
    description:typeof info?.description==='string'?info.description:undefined,
    pointvalue:typeof info?.pointvalue==='number'?info.pointvalue:undefined})
  session.setInputs(req.inputs??{})
  session.setProperties(req.props??{})
  const host=createLegacyData(session,req,data)
  if(host.hasPending()) await host.hydrate()
  const evaluate=()=>host.withContext(()=>legacyPass(session,bars,req.mode==='live'))
  let result=evaluate()
  while(host.hasPending()) {
    await host.hydrate()
    previousPass.delete(session)
    result=evaluate()
  }
  check(result.errors)
  if(result.droppedArguments.length || result.fills.some(f=>f.gradient))
    throw Error('相容性缺口：舊版圖形或參數 '+(result.droppedArguments.join('、')||'漸層填色'))
  const resultMeta=result.meta??prepared.meta
  const {stockResolution,stockResolutionGaps,...meta}=resultMeta as typeof resultMeta & {stockResolution?:unknown;stockResolutionGaps?:unknown}
  const trades=tradesFrom(result)
  const plotBars=projection?.bars??bars
  const project=<T,>(values:T[])=>projection?Array.from(projection.indexes,i=>values[i]??null):values
  const model:IndicatorModel={id:String(prepared.token),...meta,paneHint:meta.overlay?'price':'new',series:[],backgrounds:[],priceLines:[],
    fills:result.fills.map((f,i)=>({id:'fill-'+i,paneId:'',fromSeriesId:prepared.token+'-'+f.plotId1,toSeriesId:prepared.token+'-'+f.plotId2,color:f.color,colors:f.colors&&project(f.colors)})),
    inputs:prepared.inputs,inputValues:{...Object.fromEntries(prepared.inputs.map(i=>[i.key,i.defval])),...req.inputs}}
  for(const plot of result.series as LegacyPlot[]){
    const level=projection && plot.stockKind==='hline'?plot.data.find(Boolean):undefined
    const aligned=level?plotBars.map(()=>level):project(plot.data)
    const offset=plot.offset??0
    const points=offset?Array.from({length:plotBars.length+Math.max(0,offset)},(_,i)=>aligned[i-offset]??null):aligned
    convertSeries({...plot,data:points},plotBars,model)
  }
  for(const drawing of result.drawings)drawObject(drawing,model)
  model.trades=trades.flatMap(t=>{
    const side=t.side==='long'?'buy':'sell'
    const markers:NonNullable<IndicatorModel['trades']>=[{...t.entry,tradeId:t.id,label:t.entry.id,side,kind:'entry',qty:t.qty}]
    if(t.exit)markers.push({...t.exit,tradeId:t.id,label:t.exit.id,side:side==='buy'?'sell':'buy',kind:'exit',qty:t.qty})
    return markers
  })
  const snapshot:EngineContextSnapshot={language:'pine',phase:'idle',barIndex:bars.length-1,meta,plots:{},variables:{},trades,
    warnings:result.warnings.map(message=>({bar:-1,message}))}
  for(const s of model.series) if('points' in s)snapshot.plots[s.id]=s.points
  return {model,snapshot}
}
