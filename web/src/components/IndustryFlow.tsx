import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {fmt,timeText,today as todayIs} from '../api'
import {advance,flowMeasures,flowNumber,flowScale,frameLabel,measured,playFrames,ranked,streak,withToday,type Flow,type FlowMeasure,type FlowPoint,type FlowToday,type FlowUnit,type PlayFrame} from '../industry-flow'
import {useResource} from './DataHooks'
import {FlowGrid,FlowMap,FlowRank,FlowTiles,digits,direction,type Paint} from './IndustryFlowStage'
import {useStoredChoice,type Tabs} from './TabList'
import {usePhone} from '../phone'
import {PhoneChoices} from './PhoneChart'
import {PhoneFind,PhonePick,StockCard} from './PhoneList'
import './IndustryFlow.css'

const units:Tabs<FlowUnit> = [['week','天（近 5 天合計）'],['day','天（只看當天）'],['month','月']]
const dayRanges:Tabs<'20'|'60'|'120'|'250'> = [['20','20 天'],['60','60 天'],['120','120 天'],['250','1 年']]
const monthRanges:Tabs<'12'|'36'|'240'> = [['12','1 年'],['36','3 年'],['240','全部']]
const measures:Tabs<FlowMeasure> = [['share','成交占比'],['inst','法人'],['foreign','外資'],['trust','投信'],['broker','主力']]
const views:Tabs<'map'|'blocks'> = [['map','輪動圖'],['blocks','產業方塊圖']]
const speeds:Tabs<'0.5'|'1'|'2'|'4'> = [['0.5','慢'],['1','一般'],['2','快'],['4','很快']]

function Choice<T extends string>({label,tabs,value,onChange}:{label:string;tabs:Tabs<T>;value:T;onChange:(next:T)=>void}) {
  return <div className="flow-choice" role="group" aria-label={label}><span>{label}</span><div>
    {tabs.map(([id,text])=><button key={id} type="button" aria-pressed={value===id} className={value===id?'active':''} onClick={()=>onChange(id)}>{text}</button>)}</div></div>
}

/** 資金流向 (user, 2026-12-24): where the trading of the listed and OTC stocks
 *  gathers and leaves, industry by industry, who is buying, and for how long;
 *  played by day or by month like an animation, stopped anywhere for the
 *  stocks behind it. */
export function IndustryFlowPage({openStock,openHeatmap}:{openStock:(symbol:string,date:string)=>void;openHeatmap:()=>void}) {
  const [unit,setUnit]=useStoredChoice('twstock:flow-unit',units,'week'),[measure,setMeasure]=useStoredChoice('twstock:flow-measure',measures,'share')
  const [dayRange,setDayRange]=useStoredChoice('twstock:flow-days',dayRanges,'60'),[monthRange,setMonthRange]=useStoredChoice('twstock:flow-months',monthRanges,'240')
  const [view,setView]=useStoredChoice('twstock:flow-view',views,'map'),[speed,setSpeed]=useStoredChoice('twstock:flow-speed',speeds,'1')
  const [loop,setLoop]=useState(false),[playing,setPlaying]=useState(false),[chosen,setChosen]=useState('')
  const phone=usePhone()
  const month=unit==='month', range=Number(month?monthRange:dayRange)
  const data=useResource<Flow>('/industry-flow?unit='+(month?'month':'day'),600000)
  const [pace,setPace]=useState(300000)
  const today=useResource<{frame:FlowToday|null;today:string}>(month?null:'/industry-flow/today',pace)
  useEffect(()=>{if(today.data)setPace(today.data.frame?.live?20000:300000)},[today.data])
  const flow=useMemo(()=>data.data&&withToday(data.data,today.data?.frame),[data.data,today.data])
  const frames=useMemo(()=>flow?playFrames(flow,unit,range,today.data?.frame?.live?today.data.frame.date:''):[],[flow,unit,range,today.data])
  const scale=useMemo(()=>flowScale(frames,measure),[frames,measure])

  // The play head: a place between frames while it plays, kept out of React
  // so that sixty places a second only move what is drawn. `k` is the frame
  // it is at, for the words.
  const stage=useRef(new Set<Paint>()), at=useRef(0), seek=useRef<HTMLInputElement>(null), follow=useRef(true)
  const [k,setK]=useState(0)
  const show=useCallback((place:number,snap:boolean)=>{
    at.current=place
    if (seek.current) seek.current.value=String(place)
    for (const paint of stage.current) paint(place,snap)
    setK(Math.round(place))
  },[])
  // The newest frame, unless the member is at another; today's figures come
  // in where it stands.
  const count=frames.length, kept=useRef('')
  useLayoutEffect(()=>{
    if (!count) return
    const same=kept.current===unit+range, place=same&&!follow.current?Math.min(at.current,count-1):count-1
    kept.current=unit+range
    if (!same) {follow.current=true;setPlaying(false)}
    show(place,true)
  },[count,unit,range,frames,show])
  const go=useCallback((place:number)=>{
    const to=Math.max(0,Math.min(count-1,place))
    setPlaying(false);follow.current=to>=count-1;show(to,true)
  },[count,show])
  useEffect(()=>{
    if (!playing||count<2) return
    const still=matchMedia('(prefers-reduced-motion: reduce)').matches, rate=Number(speed)*(month?1.1:2)
    let last=performance.now(), place=at.current>=count-1?0:at.current, frame=0
    follow.current=false
    const tick=(now:number)=>{
      const next=advance(place,(now-last)/1000,rate,count,loop)
      last=now;place=next.at
      // Without motion, a frame at a time.
      show(still?Math.floor(place):place,still)
      if (next.on) frame=requestAnimationFrame(tick)
      else {follow.current=true;setPlaying(false)}
    }
    frame=requestAnimationFrame(tick)
    return ()=>{cancelAnimationFrame(frame);show(Math.round(at.current),true)}
  },[playing,count,speed,loop,month,show])
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if (e.ctrlKey||e.metaKey||e.altKey||(e.target as HTMLElement)?.closest?.('input,select,textarea,button,a,[contenteditable]')||document.querySelector('dialog[open],[role="dialog"]')) return
      if (e.key===' ') {e.preventDefault();setPlaying(on=>!on)}
      else if (e.key==='ArrowLeft') go(Math.round(at.current)-1)
      else if (e.key==='ArrowRight') go(Math.round(at.current)+1)
    }
    window.addEventListener('keydown',key)
    return ()=>window.removeEventListener('keydown',key)
  },[go])

  if (!flow||!count) return <section className="panel flow-panel" aria-label="產業資金流向"><p className={data.error?'notice error':'loading-row'} role="status">{data.error||(data.loading?'載入資金流向…':'還沒有可以播放的資料：每日彙總正在計算，請稍後再看。')}</p></section>
  const now=Math.min(k,count-1), frame=frames[now], names=flow.industries, order=ranked(frame.points,measure), picked=names.indexOf(chosen)
  const word=([i,v]:[number,number])=>`${names[i]} ${flowNumber(v,digits(measure))}`
  const pick=(i:number)=>setChosen(names[i]===chosen?'':names[i])
  const drawn={stage,at,frames,names,measure,scale,picked,onPick:pick}
  const exporting=<FlowExport query={{unit,range:String(range),measure,date:frame.date,...(picked>=0&&{industry:chosen})}} label={frameLabel(frame.date)} playing={playing}/>
  const say=<p className="flow-say">{measure!=='share'&&!order.length?<>{frameLabel(frame.date)}的{measure==='broker'?'主力':'法人'}資料還沒有公布：法人約 20:12、主力約 20:33 到齊。</>:<>
      <b>{frameLabel(frame.date)}{frame.live?' 盤中':''}</b>　流入最多：<b className="up">{order.slice(0,3).filter(x=>x[1]>0).map(word).join('、')||'無'}</b>　流出最多：<b className="down">{order.slice(-3).reverse().filter(x=>x[1]<0).map(word).join('、')||'無'}</b> {flowMeasures[measure].unit}
      {frame.partial&&measure!=='share'&&<small>（最後一天的法人或主力還沒有公布，先算已公布的日子）</small>}</>}</p>
  const keys=<div className="flow-keys"><button type="button" aria-label="上一格" disabled={now<=0} onClick={()=>go(now-1)}>‹</button>
        <button type="button" className="primary" aria-pressed={playing} onClick={()=>setPlaying(!playing)}>{playing?'❚❚ 暫停':'▶ 播放'}</button>
        <button type="button" aria-label="下一格" disabled={now>=count-1} onClick={()=>go(now+1)}>›</button></div>
  const timeline=<div className="flow-time"><div><span>{frames[0].date.replaceAll('-','/')}</span><b>{frameLabel(frame.date)}{frame.live?' 盤中':''}</b><span>{frames[count-1].date.replaceAll('-','/')}</span></div>
        <input ref={seek} type="range" aria-label="時間軸" aria-valuetext={frameLabel(frame.date)} min={0} max={count-1} step="any" defaultValue={count-1}
          onInput={e=>{setPlaying(false);follow.current=false;show(Number(e.currentTarget.value),true)}}
          onKeyDown={e=>{const by=({ArrowLeft:-1,ArrowDown:-1,ArrowRight:1,ArrowUp:1} as Record<string,number>)[e.key];if(by){e.preventDefault();go(now+by)}}}
          onPointerUp={()=>go(Math.round(at.current))}/></div>
  const grid=<FlowGrid {...drawn} onGo={(n,i)=>{go(n);setChosen(names[i])}}/>
  const note=<p className="source-note">成交占比變化是這個產業占全市場成交金額的比例，減去前{month?' 3 個月':' 20 天'}的平均；它說明交易往哪裡集中，不是淨流入的現金，每筆成交都有買方和賣方。法人與主力金額是買賣超股數乘以當日均價的估算，和交易所公布的金額會有出入；法人是外資、投信、自營商合計，主力是買賣超前 15 大分點。漲跌以市值加權。產業用目前的分類回推過去。</p>
  const how=<p>{view==='map'?`橫軸是${flowMeasures[measure].name}（${measure==='share'?'和前'+(month?' 3 個月':' 20 天')+'平均比，百分點':'億'}），越右邊流入越多；縱軸是漲跌。泡泡越大成交越多，尾巴是最近 3 ${month?'個月':'天'}的路徑。`:'面積是平均每天的成交金額，顏色是漲跌，最下面的數字是'+flowMeasures[measure].name+'。'}點一下看是哪些股票。</p>
  const stocks=picked>=0&&<FlowStocks key={chosen} industry={chosen} frame={frame} unit={unit} playing={playing} point={frame.points[picked]} days={streak(frames,now,picked,measure)} measure={measure} openStock={openStock} openHeatmap={openHeatmap} onClose={()=>setChosen('')}/>
  if (phone) {
    const set=[unit!=='week',month?monthRange!=='240':dayRange!=='60',speed!=='1',loop].filter(Boolean).length
    return <section className="flow-panel phone-money" aria-label="產業資金流向">
      <div className="phone-money-top"><div className="phone-scroll"><PhoneChoices label="看什麼" items={measures} value={measure} onPick={setMeasure}/></div>
        <PhoneFind title="設定" count={set} onReset={()=>{setUnit('week');setDayRange('60');setMonthRange('240');setSpeed('1');setLoop(false)}} filters={<>
          <PhonePick label="每一格" tabs={units} value={unit} onPick={setUnit}/>
          {month?<PhonePick label="範圍" tabs={monthRanges} value={monthRange} onPick={setMonthRange}/>:<PhonePick label="範圍" tabs={dayRanges} value={dayRange} onPick={setDayRange}/>}
          <PhonePick label="播放速度" tabs={speeds} value={speed} onPick={setSpeed}/>
          <label className="checkbox"><input type="checkbox" checked={loop} onChange={e=>setLoop(e.target.checked)}/>播完從頭再播</label>{exporting}</>}/></div>
      {say}
      <PhoneChoices label="畫面" items={views} value={view} onPick={setView}/>
      {view==='map'?<FlowMap {...drawn}/>:<FlowTiles {...drawn}/>}
      <div className="flow-player" role="group" aria-label="播放">{keys}{timeline}</div>
      {stocks}<FlowRank {...drawn}/>{grid}
      <details className="phone-note"><summary>這張圖怎麼看</summary>{how}{note}</details>
    </section>
  }
  return <section className="panel flow-panel" aria-label="產業資金流向">
    <div className="flow-top"><h2>產業資金流向</h2>{exporting}
      <p>上市＋上櫃股票，依交易所產業分類。{unit==='week'?'每一格是到那一天為止的 5 個交易日。':month?'每一格是一個月。':'每一格是一個交易日。'}{frame.live&&`今天盤中，行情時間 ${timeText(today.data?.frame?.time??undefined)}。`}</p></div>
    <div className="flow-controls">
      <Choice label="播放單位" tabs={units} value={unit} onChange={setUnit}/>
      {month?<Choice label="範圍" tabs={monthRanges} value={monthRange} onChange={setMonthRange}/>:<Choice label="範圍" tabs={dayRanges} value={dayRange} onChange={setDayRange}/>}
      <Choice label="看什麼" tabs={measures} value={measure} onChange={setMeasure}/>
      <Choice label="畫面" tabs={views} value={view} onChange={setView}/>
    </div>
    {say}
    <div className="flow-stage">
      <div className="flow-main"><h3>{view==='map'?'輪動圖':'產業方塊圖'}</h3>
        {how}
        {view==='map'?<FlowMap {...drawn}/>:<FlowTiles {...drawn}/>}
      </div>
      <FlowRank {...drawn}/>
    </div>
    <div className="flow-player" role="group" aria-label="播放">
      {keys}
      {timeline}
      <div className="flow-more"><Choice label="速度" tabs={speeds} value={speed} onChange={setSpeed}/><label><input type="checkbox" checked={loop} onChange={e=>setLoop(e.target.checked)}/>循環</label></div>
    </div>
    {stocks}
    {grid}
    {note}
  </section>
}

/** 匯出 Excel (user, 2027-01-01): the frame shown, the open industry's stocks,
 *  and every frame of the range by each measure. The server works them out. */
function FlowExport({query,label,playing}:{query:Record<string,string>;label:string;playing:boolean}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const download=async()=>{
    setBusy(true);setError('')
    try {
      const response=await fetch('/api/v1/industry-flow/export?'+new URLSearchParams(query))
      if (!response.ok) {
        if (response.status===401) window.dispatchEvent(new Event('session-expired'))
        const body=await response.json().catch(()=>({}))
        throw new Error(body.error||'匯出失敗，請再試一次')
      }
      const file=URL.createObjectURL(await response.blob()), link=document.createElement('a'), name=response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/)?.[1]
      link.href=file;link.download=name?decodeURIComponent(name):'industry-flow.xlsx'
      link.click();window.setTimeout(()=>URL.revokeObjectURL(file),1000)
    } catch(e) {setError((e as Error).message)}
    finally {setBusy(false)}
  }
  return <div className="flow-export"><button type="button" disabled={busy||playing} title={playing?'暫停播放後才能匯出':`匯出 ${label} 的產業排行${query.industry?`、${query.industry}的股票`:''}，以及目前範圍內每一格的數字`} onClick={()=>void download()}>{busy?'匯出中…':'匯出 Excel'}</button>
    {error&&<small role="alert">{error}</small>}</div>
}

type StockRow = {symbol:string;name:string;market:string;amount:number|null;base:number|null;close:number|null;move:number|null;foreign:number|null;trust:number|null;dealer:number|null;broker:number|null}
const dayOf = (date:string) => date.slice(5).replace('-','/')

/** The stocks that made a frame's figures of one industry, the biggest change first. */
function FlowStocks({industry,frame,unit,playing,point,days,measure,openStock,openHeatmap,onClose}:{industry:string;frame:PlayFrame;unit:FlowUnit;playing:boolean;point:FlowPoint|null;days:number;measure:FlowMeasure
  openStock:(symbol:string,date:string)=>void;openHeatmap:()=>void;onClose:()=>void}) {
  // While it plays the list stays at the frame it was at.
  const [asked,setAsked]=useState(frame),[more,setMore]=useState(false), section=useRef<HTMLElement>(null)
  useEffect(()=>{if(!playing)setAsked(frame)},[playing,frame])
  useEffect(()=>{section.current?.scrollIntoView({block:'nearest',behavior:'smooth'})},[])
  const phone=usePhone()
  const list=useResource<{stocks:StockRow[];live:boolean;watched:string[]}>('/industry-flow/stocks?'+new URLSearchParams({industry,from:asked.from,to:asked.to,before:unit==='month'?'60':'20'}),asked.live?20000:0)
  const rows=list.data?.stocks??[], shown=more?rows:rows.slice(0,15), way=measured(point,measure)
  const money=(v:number|null)=><td className={'num '+direction(v)}>{v===null?'—':flowNumber(v/100)}</td>
  let note:ReactNode=null
  if (way!==null&&days>1) note=`，已連續 ${days} ${unit==='month'?'個月':'天'}${way>0?'流入':'流出'}`
  return <section ref={section} className="flow-stocks" aria-label={industry+'的股票'}>
    <header><div><h3>{industry}：是哪些股票</h3>
      <p>{frameLabel(asked.date)}{asked.live?' 盤中':''}{unit==='week'?`（${dayOf(asked.from)}～${dayOf(asked.to)}）`:''}，{flowMeasures[measure].name} <b className={direction(way)}>{flowNumber(way,digits(measure))}</b> {flowMeasures[measure].unit}{note}。依成交金額和平常的差距排序。</p></div>
      <div className="flow-stocks-tools"><button type="button" onClick={openHeatmap}>看熱力圖</button><button type="button" onClick={onClose}>關閉</button></div></header>
    {list.error?<p className="notice error">{list.error}</p>:!list.data?<p className="loading-row" role="status">載入{industry}的股票…</p>:!rows.length?<p className="small-note">這一格沒有這個產業的成交。</p>:<>
      {phone?<div className="stock-cards">{shown.map(s=>{const gap=(s.amount??0)-(s.base??0),yi=(v:number|null)=>v===null?'—':flowNumber(v/100)
        return <StockCard key={s.symbol} symbol={s.symbol} name={s.name} note={list.data!.watched.includes(s.symbol)?<small className="flow-mine">自選</small>:undefined} price={fmt(s.close,2)} change={s.move===null?'—':flowNumber(s.move)+'%'} tone={direction(s.move)} onOpen={()=>openStock(s.symbol,asked.to>todayIs()?todayIs():asked.to)}
          facts={[{label:'日均成交（億）',value:fmt((s.amount??0)/100,2)},{label:'和平常比（億）',value:flowNumber(gap/100),tone:direction(gap)},{label:'外資（億）',value:yi(s.foreign),tone:direction(s.foreign)},{label:'投信（億）',value:yi(s.trust),tone:direction(s.trust)},{label:'主力（億）',value:yi(s.broker),tone:direction(s.broker)}]}/>})}</div>
      :<div className="table-scroll"><table><thead><tr><th>股票</th><th className="num">收盤</th><th className="num">漲跌</th><th className="num">日均成交（億）</th><th className="num">和平常比（億）</th><th className="num">外資（億）</th><th className="num">投信（億）</th><th className="num">主力（億）</th></tr></thead>
        <tbody>{shown.map(s=>{
          const gap=(s.amount??0)-(s.base??0), times=s.base?(s.amount??0)/s.base:null
          return <tr key={s.symbol}><td><button type="button" className="link" onClick={()=>openStock(s.symbol,asked.to>todayIs()?todayIs():asked.to)}>{s.symbol} {s.name}</button>{list.data!.watched.includes(s.symbol)&&<small className="flow-mine">自選</small>}</td>
            <td className="num">{fmt(s.close,2)}</td><td className={'num '+direction(s.move)}>{s.move===null?'—':flowNumber(s.move)+'%'}</td><td className="num">{fmt((s.amount??0)/100,2)}</td>
            <td className={'num '+direction(gap)}>{flowNumber(gap/100)}{times!==null&&<small>（{times.toFixed(1)} 倍）</small>}</td>{money(s.foreign)}{money(s.trust)}{money(s.broker)}</tr>
        })}</tbody></table></div>}
      {rows.length>15&&<button type="button" className="flow-stocks-more" onClick={()=>setMore(!more)}>{more?'只看前 15 檔':`看全部 ${rows.length} 檔`}</button>}</>}
  </section>
}
