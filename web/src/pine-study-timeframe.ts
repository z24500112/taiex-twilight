import type {ExecutionRequest,OHLCV,PreparedScript} from '@luxalgo/vela/plugin'
import {parsePineTimeframe} from './pine-periods'

export function studyTimeframeInputs(inputs:PreparedScript['inputs'],timeframe:string|undefined,gaps:boolean|undefined){
  if(timeframe===undefined)return
  const add=(name:string,input:Omit<PreparedScript['inputs'][number],'group'|'key'>)=>{
    let key='@pine/'+name
    while(inputs.some(item=>item.key===key))key='@'+key
    inputs.push({key,group:'計算',...input})
    return key
  }
  return {timeframe, timeframeKey:add('timeframe',{title:'週期',type:'timeframe',defval:timeframe}),
    gaps:gaps??true, gapsKey:gaps===undefined?undefined:add('timeframe_gaps',{title:'等待週期收棒',type:'bool',defval:gaps})}
}

export type StudyTimeframeInputs=ReturnType<typeof studyTimeframeInputs>
export type StudyBar=OHLCV & {closeTime?:number;forming?:boolean}
type PlotPoint={time:number;value?:unknown}
type Plot={data:PlotPoint[];style?:string}

export function studyTimeframeSettings(settings:NonNullable<StudyTimeframeInputs>,req:ExecutionRequest,chartTimeframe:string){
  const value=req.inputs?.[settings.timeframeKey]??req.props?.timeframe??settings.timeframe
  if(typeof value!=='string')throw Error('timeframe 週期無效')
  const frame=value && parsePineTimeframe(value).name!==parsePineTimeframe(chartTimeframe).name?value:chartTimeframe
  const gaps=(settings.gapsKey?req.inputs?.[settings.gapsKey]:undefined)??req.props?.timeframe_gaps??settings.gaps
  if(typeof gaps!=='boolean')throw Error('timeframe_gaps 必須是布林值')
  return {frame,gaps}
}

export function fetchStudyBars(req:ExecutionRequest,chart:StudyBar[],frame:string):Promise<StudyBar[]>{
  const {market}=req, last=chart.at(-1)
  if(!last)return Promise.resolve([])
  const symbol=market.chartStyle==='heikinashi'?market.symbol+';heikinashi':market.symbol
  const to=last.closeTime==null?last.time:last.closeTime-1
  return req.fetchSeries!(symbol,frame,{to,limit:32000,session:market.session})
}

function duration(timeframe:string){
  const {unit,multiplier}=parsePineTimeframe(timeframe)
  return multiplier*({'':60,S:1,D:86400,W:604800,M:2628003,T:0})[unit]*1000
}

// Select the source bar once for all plot kinds. The selected source close is
// authoritative, including session-shortened bars and monthly calendars.
export function studyOutputIndexes(chart:StudyBar[],source:StudyBar[],chartTimeframe:string,sourceTimeframe:string,gaps:boolean,live:boolean){
  const chartDuration=duration(chartTimeframe), sourceDuration=duration(sourceTimeframe)
  const lower=sourceDuration<chartDuration
  const match=new Int32Array(chart.length).fill(-1)
  let cursor=0, confirmed:StudyBar|undefined
  for(const [i,bar] of chart.entries()){
    const end=bar.closeTime??bar.time+chartDuration
    while(cursor<source.length){
      const next=source[cursor]
      if(next.forming || (next.closeTime??next.time+sourceDuration)>end)break
      confirmed=next
      cursor++
    }
    if(confirmed && (!(lower||gaps) || (confirmed.closeTime??confirmed.time+sourceDuration)>bar.time))match[i]=cursor-1
    const developing=source[cursor]
    if(live && (!gaps||lower) && i===chart.length-1 && developing?.forming && developing.time<end){
      match[i]=cursor
    }
  }
  return match
}

export function studyPlotAlignment(chart:StudyBar[],source:StudyBar[],chartTimeframe:string,sourceTimeframe:string,gaps:boolean,live:boolean){
  const match=studyOutputIndexes(chart,source,chartTimeframe,sourceTimeframe,gaps,live)
  return (plots:Plot[])=>plots.map(plot=>{
    // These objects have no per-bar render values.
    if(plot.style==='hline' || plot.style==='drawing_line' || plot.style==='drawing_box' ||
      plot.style==='label' || plot.style==='drawing_polyline' || plot.style==='linefill' || plot.style==='table')return plot
    const points=new Map(plot.data.map(point=>[point.time,point]))
    const data=chart.map((bar,i)=>{
      const selected=source[match[i]], point=selected?points.get(selected.time):undefined
      return point?{...point,time:bar.time}:{time:bar.time,value:null}
    })
    return {...plot,data}
  })
}

export type StudyExecutionRequest=ExecutionRequest & {alignPlots?:(plots:Plot[])=>Plot[]}

type PineNode={type?:string;[name:string]:any}
const drawingNamespaces=new Set(['line','linefill','box','label','polyline','table'])

export function validateStudyTimeframe(ast:PineNode,version:number){
  let declaresTimeframe=false, sideEffect:string|undefined
  function visit(node:PineNode){
    if(Array.isArray(node)){for(const item of node)visit(item);return}
    if(node.type==='CallExpression'){
      const callee=node.callee
      if(callee?.type==='Identifier' && callee.name==='indicator'){
        const args=node.arguments??[], named=args.at(-1)?.type==='ObjectExpression'?args.at(-1).properties:[]
        const timeframe=named.some((argument:PineNode)=>argument.key?.name==='timeframe') ||
          args.length-(args.at(-1)?.type==='ObjectExpression'?1:0)>7
        declaresTimeframe ||= timeframe
        const gaps=named.find((argument:PineNode)=>argument.key?.name==='timeframe_gaps')
        if(gaps&&!timeframe){
          const [line,column]=gaps.value?._stockArgumentStart?.split(':')??[]
          const location=line&&column?`第 ${line} 行，第 ${column} 欄：`:''
          const message=version>=6?'"timeframe_gaps" has no effect because the "indicator()" call has no "timeframe" argument (CE10063)':
            "'timeframe_gaps' has no effect because the 'indicator()' call has no 'timeframe' argument"
          throw Object.assign(Error(location+message),{name:'PineTypeError'})
        }
      }
      if(callee?.type==='Identifier' && callee.name==='alert')sideEffect='alert()'
      if(callee?.type==='MemberExpression' && callee.object?.type==='Identifier' && drawingNamespaces.has(callee.object.name) &&
        callee.property?.name==='new')sideEffect=callee.object.name+'.new()'
    }
    for(const [name,child] of Object.entries(node)){
      if(!name.startsWith('_') && child && typeof child==='object')visit(child)
    }
  }
  visit(ast)
  if(declaresTimeframe && sideEffect)throw Error('indicator() 指定 timeframe 時不可呼叫 '+sideEffect)
}
