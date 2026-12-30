import {createContext,lazy,Suspense,useCallback,useContext,useEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {api,post,today} from '../api'
import {screenTexts} from '../chart-tag-screens'
import {candleFinder,listedMarks,scriptKey,tagColors,tagMarks,tagOrigin,tagTimeframes,type ChartTag,type TagMark,type TagOrigin,type TagText} from '../chart-tags'
import {TAG_FONT,tagTextY,type PlacedTag} from '../chart-tag-layout'
import {EXTREMA_STYLE} from '../chart-extrema'
import {pinePreviewEnabled} from '../pine-release'
import './ChartTags.css'

// The settings, with the Pine editor, and the engine come once they are needed.
const ChartTagDialog = lazy(() => import('./ChartTagDialog'))

export type TagSettings = {items:ChartTag[]|null;limit:number;error:string;reload():Promise<void>
  /** Changes a tag at once; when the server refuses, it is as before and the page says why. */
  turn(tag:ChartTag,enabled:boolean):Promise<void>
  /** One being set up: the charts work it out ahead of saving, to show what it says. */
  trial:TagOrigin|null;setTrial(origin:TagOrigin|null):void
  /** Whether the dialog that lists every tag is open (user, 2026-12-31). */
  listed:boolean;setListed(on:boolean):void
  live:boolean;paused:boolean}
const none:TagSettings = {items:null,limit:5,error:'',reload:async()=>{},turn:async()=>{},trial:null,setTrial(){},listed:false,setListed(){},live:false,paused:false}
const Settings = createContext(none)

/** The member's K線標籤, for the charts of one stock page (user, 2026-12-30). `live`: the
 *  market is open and the page follows the newest data. `paused`: 進階分析 covers the page. */
export function ChartTagScope({live,paused,children}:{live:boolean;paused:boolean;children:ReactNode}) {
  const [list,setList]=useState<{items:ChartTag[];limit:number}|null>(null),[error,setError]=useState(''),[trial,setTrial]=useState<TagOrigin|null>(null)
  const [listed,setListed]=useState(false)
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
      const {kind,name,screener_id,script_id,match,phrases,color,timeframes}=tag
      await post('/chart-tags/'+tag.id,{kind,name,screener_id,script_id,match,phrases,color,timeframes,enabled},'PUT')
      setError('')
    }catch(e){put(!enabled);setError('標籤開關沒有存成功：'+(e as Error).message)}
  },[])
  const value=useMemo(()=>({items:list?.items??null,limit:list?.limit??5,error,reload,turn,trial,setTrial,listed,setListed,live,paused}),[list,error,reload,turn,trial,listed,live,paused])
  return <Settings.Provider value={value}>{children}</Settings.Provider>
}

// What the scripts wrote on the stocks looked at last: shown at once when one is opened
// again, while it is calculated anew.
type Kept = {texts:TagText[]}
const kept = new Map<string,Kept>()
const mostKept = 30
const chartOf = (symbol:string|undefined,timeframe:string,date:string) => [symbol,timeframe,date].join('/')
const keyOf = (chart:string,origin:string) => chart+'/'+scriptKey(origin)
function keep(key:string,texts:TagText[]) {
  kept.delete(key); kept.set(key,{texts})
  while (kept.size > mostKept) kept.delete(kept.keys().next().value!)
}

export type TagRun = {timeframe:string;marks:TagMark[]
  /** The marks on a candle of the chart. */
  on(index:number):TagMark[]
  /** By a tag's origin (tagOrigin). */
  texts(origin:string):readonly TagText[]|undefined
  errors:ReadonlyMap<string,string>
  /** Not calculated to the end yet, of the candles on screen. */
  busy(origin:string):boolean}
type Work = {key:string;chart:string;texts:Map<string,TagText[]>;errors:Map<string,string>;done:Set<string>}
const idle:Work = {key:'',chart:'',texts:new Map(),errors:new Map(),done:new Set()}
// Whoever goes through a list of stocks does not have each one calculated.
const settle = 350
// Of today, whose chips come in through the evening.
const screenedAgain = 10*60_000

/** What the member's scripts say of a chart's candles. `starts` and `days`: when each
 *  candle opens, and its trading day. `revision`: changes when the candles were corrected. */
export function useChartTags({symbol,timeframe,date,starts,days,revision}:{symbol?:string;timeframe:string;date:string
  starts:readonly number[];days:readonly string[];revision:string}):TagRun {
  const {items,trial,live:open,paused}=useContext(Settings)
  const live=open&&date===today(),ready=starts.length>0
  const used=useMemo(()=>(items??[]).filter(tag=>tag.enabled&&!tag.problem&&tag.timeframes.includes(timeframe)),[items,timeframe])
  // A template has days, and no minutes.
  const origins=useMemo(()=>[...new Map([...used.map(tagOrigin),...trial&&(trial.script||timeframe==='1D')?[trial]:[]].map(origin=>[origin.key,origin])).values()],[used,trial,timeframe])
  const chart=chartOf(symbol,timeframe,date),names=useMemo(()=>origins.map(origin=>scriptKey(origin.key)).join(','),[origins])
  const wanted=[chart,live?'live':revision,names].join('|')
  const [work,setWork]=useState<Work>(idle)
  useEffect(()=>{
    if(!symbol||!origins.length||!ready)return
    let run:{stop():void}|undefined,over=false
    setWork(old=>{
      // The candles as they were are shown until they are calculated anew: of the same chart.
      const same=old.chart===chart
      const texts=new Map<string,TagText[]>()
      for(const {key} of origins){
        const before=same?old.texts.get(key):undefined,known=before??kept.get(keyOf(chart,key))?.texts
        if(known)texts.set(key,known)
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
    const fail=(key:string,message:string)=>change(next=>{next.texts.delete(key);next.errors.set(key,message);next.done.add(key)})
    const tell=(key:string,texts:TagText[],done:boolean)=>{
      if(done)keep(keyOf(chart,key),texts)
      // What is shown already is not taken back for a part of it.
      change(next=>{if(done||texts.length>=(next.texts.get(key)?.length??0))next.texts.set(key,texts);next.errors.delete(key);if(done)next.done.add(key)})
    }
    const sources=origins.flatMap(origin=>origin.script===undefined?[]:[origin.script]),asking=new AbortController()
    const calculate=()=>{if(sources.length)void import('../chart-tag-engine').then(({runChartTags})=>{
      if(!over)run=runChartTags({symbol,timeframe,date,live,sources},{onTexts:(source,texts)=>tell(source,texts,true),onError:fail})
    }).catch(error=>{for(const source of sources)fail(source,(error as Error).message)})}
    const screen=async()=>{for(const {key,screen} of origins)if(screen&&!over)try{
      let all:TagText[]=[]
      await screenTexts(screen,symbol,date,asking.signal,texts=>{all=texts;tell(key,texts,false)})
      tell(key,all,true)
    }catch(error){if(!asking.signal.aborted)fail(key,(error as Error).message)}}
    const timer=setTimeout(()=>{calculate();void screen()},settle)
    const again=date===today()&&origins.some(origin=>origin.screen)?setInterval(()=>{if(!document.hidden)void screen()},screenedAgain):undefined
    return()=>{over=true;clearTimeout(timer);clearInterval(again);asking.abort();run?.stop()}
  },[wanted,ready,paused]) // eslint-disable-line react-hooks/exhaustive-deps
  const now=work.key===wanted?work:idle
  const finder=useMemo(()=>candleFinder(starts,days),[starts,days])
  const marks=useMemo(()=>tagMarks(used,key=>now.texts.get(key),finder),[used,now,finder])
  const byCandle=useMemo(()=>{const map=new Map<number,TagMark[]>();for(const mark of marks){const on=map.get(mark.index);if(on)on.push(mark);else map.set(mark.index,[mark])}return map},[marks])
  return useMemo(()=>({timeframe,marks,on:index=>byCandle.get(index)??[],texts:key=>now.texts.get(key),errors:now.errors,
    busy:key=>origins.some(origin=>origin.key===key)&&!now.done.has(key)}),[timeframe,marks,byCandle,now,origins])
}

/** The button of the settings and the tags of the chart on screen, each with how many of
 *  its candles have it; pressing one shows or hides it. */
export function ChartTagBar({run}:{run:TagRun}) {
  const {items,error,turn,listed,setListed}=useContext(Settings),[open,setOpen]=useState(false)
  const button=useRef<HTMLButtonElement>(null),listButton=useRef<HTMLButtonElement>(null),wasListed=useRef(false)
  useEffect(()=>{if(wasListed.current&&!listed)listButton.current?.focus({preventScroll:true});wasListed.current=listed},[listed])
  if(!pinePreviewEnabled)return null
  const here=(items??[]).filter(tag=>tag.timeframes.includes(run.timeframe))
  const failures=[...new Set(here.filter(tag=>tag.enabled).flatMap(tag=>{const message=tag.problem??run.errors.get(tagOrigin(tag).key);return message?[`${tag.name}：${message}`]:[]}))]
  return <section className="chart-tags" aria-label="K線標籤">
    <div className="chart-tags-bar">
      <button ref={button} type="button" className="chart-tags-open" aria-haspopup="dialog" onClick={()=>setOpen(true)}>K線標籤</button>
      {here.length>0&&<button ref={listButton} type="button" className="chart-tags-open" aria-haspopup="dialog" onClick={()=>setListed(true)}>標籤清單</button>}
      {here.map(tag=>{
        const {key}=tagOrigin(tag),wrong=tag.enabled&&(!!tag.problem||run.errors.has(key)),busy=tag.enabled&&!tag.problem&&run.busy(key)
        const count=run.marks.filter(mark=>mark.tag===tag.id).length
        return <button key={tag.id} type="button" className={'chart-tag-chip'+(tag.enabled?' is-enabled':'')} aria-pressed={tag.enabled} data-tag={tag.id}
          title={(tag.enabled?'按一下隱藏':'按一下顯示')+'「'+tag.name+'」'} onClick={()=>void turn(tag,!tag.enabled)}>
          <i style={{backgroundColor:tagColors[tag.color]}}/><span>{tag.name}</span>
          {tag.enabled&&<strong>{wrong?'錯誤':busy?count?`${count}・更新中`:'計算中…':count}</strong>}</button>
      })}
      {items&&!items.length&&<small>用 Pine 腳本或快速選股，把你要的標籤標在 K 線上</small>}
      {!!items?.length&&!here.length&&<small>這個週期沒有設定標籤</small>}
    </div>
    {error&&<p className="notice error" role="alert">{error}</p>}
    {failures.map(message=><p key={message} className="notice error" role="alert">{message}</p>)}
    {open&&<Suspense fallback={null}><ChartTagDialog run={run} onClose={()=>{setOpen(false);button.current?.focus({preventScroll:true})}}/></Suspense>}
  </section>
}
const listPage = 100
type TagListProps = {run:TagRun
  /** What a row says of its candle. */
  candle:(index:number)=>{when:string;close?:string;change?:string;tone?:string}
  /** The candle held on the chart. */
  current?:number;onPick:(index:number)=>void}
/** Every tag of the chart in a dialog, for a chart with more of them than it has room for
 *  (user, 2026-12-31). What was looked for is kept, to go on from the row picked last. */
export function TagList(props:TagListProps) {
  const {listed}=useContext(Settings),[only,setOnly]=useState(0),[find,setFind]=useState(''),[most,setMost]=useState(listPage)
  return listed?<TagListDialog {...props} only={only} find={find} most={most} setOnly={id=>{setOnly(id);setMost(listPage)}} setFind={text=>{setFind(text);setMost(listPage)}} more={()=>setMost(most+listPage)}/>:null
}
function TagListDialog({run,candle,current,onPick,only,find,most,setOnly,setFind,more}:TagListProps&{only:number;find:string;most:number
  setOnly(id:number):void;setFind(text:string):void;more():void}) {
  const {items,setListed}=useContext(Settings),ref=useRef<HTMLDialogElement>(null),close=()=>setListed(false)
  useEffect(()=>{const dialog=ref.current!;dialog.showModal();dialog.querySelector('ol [aria-current]')?.scrollIntoView({block:'center'});return()=>dialog.close()},[])
  const counts=useMemo(()=>{const map=new Map<number,number>();for(const mark of run.marks)map.set(mark.tag,(map.get(mark.tag)??0)+1);return map},[run.marks])
  const shown=(items??[]).filter(tag=>tag.enabled&&!tag.problem&&tag.timeframes.includes(run.timeframe)),tag=shown.some(tag=>tag.id===only)?only:0
  const rows=useMemo(()=>listedMarks(run.marks,tag,find),[run.marks,tag,find])
  const working=shown.some(tag=>run.busy(tagOrigin(tag).key))
  return createPortal(<dialog ref={ref} className="chart-tag-dialog chart-tag-list" aria-labelledby="chart-tag-list-title"
    // The stock page behind closes on Esc too: it is this dialog's here.
    onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();if(!e.nativeEvent.isComposing)close()}}}
    onCancel={e=>{e.preventDefault();close()}} onClick={e=>{e.stopPropagation();if(e.target===ref.current)close()}}>
    <header><h2 id="chart-tag-list-title">標籤清單</h2><span role="status">{timeframeName(run.timeframe)}・共 {rows.length} 筆{working?'，還在計算…':''}</span><button type="button" onClick={close}>關閉</button></header>
    <div className="chart-tag-filter">
      <div role="group" aria-label="只看哪一組">{shown.length>1&&<button type="button" aria-pressed={!tag} className={!tag?'is-enabled':''} onClick={()=>setOnly(0)}>全部</button>}
        {shown.map(item=><button key={item.id} type="button" aria-pressed={tag===item.id} className={tag===item.id||shown.length===1?'is-enabled':''} onClick={()=>setOnly(item.id)}>
          <i style={{backgroundColor:tagColors[item.color]}}/><span>{item.name}</span><strong>{counts.get(item.id)??0}</strong></button>)}</div>
      <input type="search" aria-label="搜尋標籤文字" placeholder="搜尋標籤文字" value={find} onChange={e=>setFind(e.target.value)}/>
    </div>
    <div className="chart-tag-rows">
      {rows.length?<ol>{rows.slice(0,most).map(mark=>{
        const {when,close:price,change,tone}=candle(mark.index),said=mark.lines.join('、'),rest=mark.full.join('\n').split('\n').map(line=>line.trim()).filter(line=>line&&!mark.lines.includes(line)).join('　')
        return <li key={mark.tag+'/'+mark.index+mark.side}><button type="button" aria-current={current===mark.index||undefined} data-tag={mark.tag} title="在圖上看這一根" onClick={()=>{onPick(mark.index);close()}}>
          <time>{when}</time><b><i style={{backgroundColor:tagColors[mark.color]}}/><span>{mark.name}</span></b>
          <span className="chart-tag-words">{said}{mark.forming&&<em>尚未定案</em>}{rest&&<small>{rest}</small>}</span>
          <span className={'chart-tag-price '+(tone??'')}>{price}{change&&<small>{change}</small>}</span></button></li>})}</ol>
        :<p className="small-note">{working?'正在計算標籤…':find.trim()?'沒有符合的標籤，換個文字找找看。':'這檔股票在這個週期沒有標籤。'}</p>}
      {rows.length>most&&<button type="button" onClick={more}>再顯示 {Math.min(listPage,rows.length-most)} 筆</button>}
    </div>
    <footer>點一筆，圖會移到那一根 K 棒。</footer>
  </dialog>,document.body)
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
