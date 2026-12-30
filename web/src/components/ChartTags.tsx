import {createContext,lazy,Suspense,useCallback,useContext,useEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {api,post,today} from '../api'
import {candleFinder,scriptKey,tagColors,tagMarks,tagTimeframes,type ChartTag,type TagMark,type TagText} from '../chart-tags'
import {TAG_FONT,tagTextY,type PlacedTag} from '../chart-tag-layout'
import {EXTREMA_STYLE} from '../chart-extrema'
import {pinePreviewEnabled} from '../pine-release'
import './ChartTags.css'

// The settings, with the Pine editor, and the engine come once they are needed.
const ChartTagDialog = lazy(() => import('./ChartTagDialog'))

export type TagSettings = {items:ChartTag[]|null;limit:number;error:string;reload():Promise<void>
  /** Changes a tag at once; when the server refuses, it is as before and the page says why. */
  turn(tag:ChartTag,enabled:boolean):Promise<void>
  /** A script being set up: the charts calculate it ahead of saving, for its texts. */
  trial:string;setTrial(source:string):void
  live:boolean;paused:boolean}
const none:TagSettings = {items:null,limit:5,error:'',reload:async()=>{},turn:async()=>{},trial:'',setTrial(){},live:false,paused:false}
const Settings = createContext(none)

/** The member's K線標籤, for the charts of one stock page (user, 2026-12-30). `live`: the
 *  market is open and the page follows the newest data. `paused`: 進階分析 covers the page. */
export function ChartTagScope({live,paused,children}:{live:boolean;paused:boolean;children:ReactNode}) {
  const [list,setList]=useState<{items:ChartTag[];limit:number}|null>(null),[error,setError]=useState(''),[trial,setTrial]=useState('')
  const reload=useCallback(async()=>{
    if(!pinePreviewEnabled)return
    try{setList(await api<{items:ChartTag[];limit:number}>('/chart-tags'));setError('')}
    catch(e){setError('K線標籤讀取失敗：'+(e as Error).message)}
  },[])
  useEffect(()=>{void reload()},[reload])
  const turn=useCallback(async(tag:ChartTag,enabled:boolean)=>{
    const put=(on:boolean)=>setList(old=>old&&{...old,items:old.items.map(item=>item.id===tag.id?{...item,enabled:on}:item)})
    put(enabled)
    try{
      const {name,script_id,match,phrases,color,timeframes}=tag
      await post('/chart-tags/'+tag.id,{name,script_id,match,phrases,color,timeframes,enabled},'PUT')
      setError('')
    }catch(e){put(!enabled);setError('標籤開關沒有存成功：'+(e as Error).message)}
  },[])
  const value=useMemo(()=>({items:list?.items??null,limit:list?.limit??5,error,reload,turn,trial,setTrial,live,paused}),[list,error,reload,turn,trial,live,paused])
  return <Settings.Provider value={value}>{children}</Settings.Provider>
}

// What the scripts wrote on the stocks looked at last: shown at once when one is opened
// again, while it is calculated anew.
type Kept = {texts:TagText[]}
const kept = new Map<string,Kept>()
const mostKept = 30
const chartOf = (symbol:string|undefined,timeframe:string,date:string) => [symbol,timeframe,date].join('/')
const keyOf = (chart:string,source:string) => chart+'/'+scriptKey(source)
function keep(key:string,texts:TagText[]) {
  kept.delete(key); kept.set(key,{texts})
  while (kept.size > mostKept) kept.delete(kept.keys().next().value!)
}

export type TagRun = {timeframe:string;marks:TagMark[]
  /** The marks on a candle of the chart. */
  on(index:number):TagMark[]
  texts(source:string):readonly TagText[]|undefined
  errors:ReadonlyMap<string,string>
  /** Not calculated to the end yet, of the candles on screen. */
  busy(source:string):boolean}
type Work = {key:string;chart:string;texts:Map<string,TagText[]>;errors:Map<string,string>;done:Set<string>}
const idle:Work = {key:'',chart:'',texts:new Map(),errors:new Map(),done:new Set()}
// Whoever goes through a list of stocks does not have each one calculated.
const settle = 350

/** What the member's scripts say of a chart's candles. `starts` and `days`: when each
 *  candle opens, and its trading day. `revision`: changes when the candles were corrected. */
export function useChartTags({symbol,timeframe,date,starts,days,revision}:{symbol?:string;timeframe:string;date:string
  starts:readonly number[];days:readonly string[];revision:string}):TagRun {
  const {items,trial,live:open,paused}=useContext(Settings)
  const live=open&&date===today(),ready=starts.length>0
  const used=useMemo(()=>(items??[]).filter(tag=>tag.enabled&&!tag.problem&&tag.timeframes.includes(timeframe)),[items,timeframe])
  const sources=useMemo(()=>[...new Set([...used.map(tag=>tag.source),...trial?[trial]:[]])],[used,trial])
  const chart=chartOf(symbol,timeframe,date),scripts=useMemo(()=>sources.map(scriptKey).join(','),[sources])
  const wanted=[chart,live?'live':revision,scripts].join('|')
  const [work,setWork]=useState<Work>(idle)
  useEffect(()=>{
    if(!symbol||!sources.length||!ready)return
    let run:{stop():void}|undefined,over=false
    setWork(old=>{
      // The candles as they were are shown until they are calculated anew: of the same chart.
      const same=old.chart===chart
      const texts=new Map<string,TagText[]>()
      for(const source of sources){
        const before=same?old.texts.get(source):undefined,known=before??kept.get(keyOf(chart,source))?.texts
        if(known)texts.set(source,known)
      }
      return {key:wanted,chart,texts,errors:new Map(),done:new Set()}
    })
    if(paused)return
    const change=(of:(work:Work)=>void)=>{if(!over)setWork(old=>{
      if(old.key!==wanted)return old
      const next={...old,texts:new Map(old.texts),errors:new Map(old.errors),done:new Set(old.done)}
      of(next)
      return next
    })}
    const fail=(source:string,message:string)=>change(next=>{next.texts.delete(source);next.errors.set(source,message);next.done.add(source)})
    const timer=setTimeout(()=>void import('../chart-tag-engine').then(({runChartTags})=>{
      if(over)return
      run=runChartTags({symbol,timeframe,date,live,sources},{
        onTexts(source,texts){
          keep(keyOf(chart,source),texts)
          change(next=>{next.texts.set(source,texts);next.errors.delete(source);next.done.add(source)})
        },
        onError:fail,
      })
    }).catch(error=>{for(const source of sources)fail(source,(error as Error).message)}),settle)
    return()=>{over=true;clearTimeout(timer);run?.stop()}
  },[wanted,ready,paused]) // eslint-disable-line react-hooks/exhaustive-deps
  const now=work.key===wanted?work:idle
  const finder=useMemo(()=>candleFinder(starts,days),[starts,days])
  const marks=useMemo(()=>tagMarks(used,source=>now.texts.get(source),finder),[used,now,finder])
  const byCandle=useMemo(()=>{const map=new Map<number,TagMark[]>();for(const mark of marks){const on=map.get(mark.index);if(on)on.push(mark);else map.set(mark.index,[mark])}return map},[marks])
  return useMemo(()=>({timeframe,marks,on:index=>byCandle.get(index)??[],texts:source=>now.texts.get(source),errors:now.errors,
    busy:source=>sources.includes(source)&&!now.done.has(source)}),[timeframe,marks,byCandle,now,sources])
}

/** The button of the settings and the tags of the chart on screen, each with how many of
 *  its candles have it; pressing one shows or hides it. */
export function ChartTagBar({run}:{run:TagRun}) {
  const {items,error,turn}=useContext(Settings),[open,setOpen]=useState(false)
  const button=useRef<HTMLButtonElement>(null)
  if(!pinePreviewEnabled)return null
  const here=(items??[]).filter(tag=>tag.timeframes.includes(run.timeframe))
  const failures=[...new Set(here.filter(tag=>tag.enabled).flatMap(tag=>{const message=tag.problem??run.errors.get(tag.source);return message?[`${tag.name}：${message}`]:[]}))]
  return <section className="chart-tags" aria-label="K線標籤">
    <div className="chart-tags-bar">
      <button ref={button} type="button" className="chart-tags-open" aria-haspopup="dialog" onClick={()=>setOpen(true)}>K線標籤</button>
      {here.map(tag=>{
        const wrong=tag.enabled&&(!!tag.problem||run.errors.has(tag.source)),busy=tag.enabled&&!tag.problem&&run.busy(tag.source)
        const count=run.marks.filter(mark=>mark.tag===tag.id).length
        return <button key={tag.id} type="button" className={'chart-tag-chip'+(tag.enabled?' is-enabled':'')} aria-pressed={tag.enabled} data-tag={tag.id}
          title={(tag.enabled?'按一下隱藏':'按一下顯示')+'「'+tag.name+'」'} onClick={()=>void turn(tag,!tag.enabled)}>
          <i style={{backgroundColor:tagColors[tag.color]}}/><span>{tag.name}</span>
          {tag.enabled&&<strong>{wrong?'錯誤':busy?count?`${count}・更新中`:'計算中…':count}</strong>}</button>
      })}
      {items&&!items.length&&<small>用 Pine 腳本把你要的標籤標在 K 線上</small>}
      {!!items?.length&&!here.length&&<small>這個週期沒有設定標籤</small>}
    </div>
    {error&&<p className="notice error" role="alert">{error}</p>}
    {failures.map(message=><p key={message} className="notice error" role="alert">{message}</p>)}
    {open&&<Suspense fallback={null}><ChartTagDialog run={run} onClose={()=>{setOpen(false);button.current?.focus({preventScroll:true})}}/></Suspense>}
  </section>
}
export const useTagSettings = () => useContext(Settings)
export const timeframeName = (timeframe:string) => tagTimeframes.find(([value])=>value===timeframe)?.[1]??timeframe

/** The tags on the daily chart. */
export function TagShapes({placed,keys}:{placed:readonly PlacedTag[];keys:(index:number)=>string}) {
  return <g pointerEvents="none" data-testid="chart-tags">{placed.map(({mark,lines,box,leader,dot})=>{
    const color=tagColors[mark.color],dash=mark.forming?'3 3':undefined
    return <g key={mark.tag+'/'+mark.index+mark.side} data-tag={mark.tag} data-date={keys(mark.index)} data-side={mark.side} data-shown={box?'text':'dot'} data-forming={mark.forming||undefined}
      aria-label={`${keys(mark.index)} ${mark.name}：${mark.lines.join('、')}`}>
      {box?<><polyline points={leader!.map(point=>point.join(',')).join(' ')} fill="none" stroke={color} strokeWidth="1.2" strokeDasharray={dash}/>
        <rect {...box} rx="4" fill={EXTREMA_STYLE.background} stroke={color} strokeWidth="1.2" strokeDasharray={dash}/>
        {lines.map((line,i)=><text key={i} x={box.x+7} y={tagTextY(box,i)} fill={EXTREMA_STYLE.text} fontSize="12" fontFamily={TAG_FONT}>{line}</text>)}</>
        :<circle cx={dot.x} cy={dot.y} r="3" fill={color}/>}
    </g>
  })}</g>
}

/** All that the scripts wrote on one candle, in a tooltip or, of a day that is held, under the chart. */
export function TagTexts({marks,title}:{marks:readonly TagMark[];title?:string}) {
  if(!marks.length)return null
  return <div className="chart-tag-texts" data-testid={title?'chart-tag-held':undefined}>{title&&<h4>{title}</h4>}{marks.map(mark=><div key={mark.tag+mark.side}>
    <b><i style={{backgroundColor:tagColors[mark.color]}}/>{mark.name}{mark.forming&&<em>尚未定案</em>}</b>
    {mark.full.map(text=><p key={text}>{text}</p>)}</div>)}</div>
}
/** The same as plain text, for the minute charts' tooltip. */
export const tagTooltip = (marks:readonly TagMark[]) => marks.map(mark=>`\n〔${mark.name}${mark.forming?'・尚未定案':''}〕\n${mark.full.join('\n')}`).join('')
