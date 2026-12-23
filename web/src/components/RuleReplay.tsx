import {useEffect,useMemo,useRef,useState} from 'react'
import {dateText,fmt,post,type Row} from '../api'
import {formatSigned} from '../chart'
import {clean,type Condition} from '../conditions'
import {render,wire,type NotifyDraft} from '../notifications'
import {checks,crossing,firedAt,replaySummary,type ReplayDay,type ReplayDetail,type ReplayResult} from '../rule-replay'
import {tone,toneTheme} from '../theme-colors'
import {useResource} from './DataHooks'
import {EChart} from './EChart'
import './RuleReplay.css'

const speeds:[number,string][] = [[600,'慢'],[250,'中'],[80,'快']]
const change = (v:number|null|undefined) => v==null?'—':formatSigned(v*100)+'%'
const direction = (v:number|null|undefined) => (v??0)>0?'up':(v??0)<0?'down':''

/** 回放測試 (user, 2026-12-23: 「類似tradingview回放功能 讓使用者填入一隻個股
 *  …確定他的通知是設定對的」): the rule as it is in the editor, saved or not,
 *  on one stock's last days. The days it would have told are marked on the
 *  daily chart; a day plays scan by scan, with every condition as it stood.
 *  The server judges as the live scans do; nothing is sent. */
export function RuleReplay({draft,problem,fields}:{draft:NotifyDraft;problem:string;fields:Row[]}) {
  const [text,setText]=useState(''),[stock,setStock]=useState<{symbol:string;name:string}|null>(null),[days,setDays]=useState(20)
  const [result,setResult]=useState<ReplayResult|null>(null),[tested,setTested]=useState<{key:string;body:Row}|null>(null),[day,setDay]=useState('')
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const query=text.trim()
  const found=useResource<{items:Row[]}>(query&&!(stock&&query===stock.symbol+' '+stock.name)?'/instruments?'+new URLSearchParams({q:query,page:'1',page_size:'6'}):null)
  const saved=wire(draft,clean)
  const rule={definition:saved.definition,interval_minutes:saved.interval_minutes,start_time:saved.start_time,end_time:saved.end_time}
  const key=JSON.stringify(rule), stale=!!tested&&tested.key!==key
  const run=async(pick=stock)=>{
    const symbol=pick?.symbol??found.data?.items?.[0]?.symbol??query.split(/\s/)[0]
    if (!symbol) {setError('請先填一檔股票的代號或名稱');return}
    setBusy(true);setError('')
    try {
      const body={...rule,symbol}
      const r:ReplayResult=await post('/notify/rules/replay',{...body,days})
      setResult(r);setTested({key,body});setStock({symbol:r.symbol,name:r.name});setText(r.symbol+' '+r.name)
      setDay((r.days.filter(d=>d.fired).at(-1)??r.days.filter(d=>d.source!=='none').at(-1))?.date??'')
    } catch(e) {setError((e as Error).message)} finally {setBusy(false)}
  }
  const choose=(item:Row)=>{const pick={symbol:String(item.symbol),name:String(item.name)};setStock(pick);setText(pick.symbol+' '+pick.name)}
  return <section className="rule-replay" aria-label="回放測試">
    <h3>回放測試</h3>
    <p className="small-note">填一檔股票，看這條規則過去會在哪幾天、幾點幾分通知，確認設定和你想的一樣。直接用上面目前的設定，不用先儲存，也不會真的送出通知。</p>
    <div className="replay-form">
      <div className="replay-stock"><input aria-label="回放的股票" placeholder="股票代號或名稱，例如 2330" value={text} onChange={e=>{setText(e.target.value);setStock(null)}} onKeyDown={e=>{if(e.key==='Enter'&&!problem&&!busy){e.preventDefault();void run()}}}/>
        {!!query&&!stock&&!!found.data?.items?.length&&<ul>{found.data.items.map(i=><li key={i.symbol}><button type="button" onClick={()=>choose(i)}>{i.symbol} {i.name}</button></li>)}</ul>}</div>
      <label className="notify-inline">最近<select aria-label="回放天數" value={days} onChange={e=>setDays(Number(e.target.value))}>{[5,10,20,30].map(n=><option key={n} value={n}>{n} 個交易日</option>)}</select></label>
      <button type="button" className="primary" disabled={busy||!!problem} onClick={()=>void run()}>{busy?'回放中…':result?'重新測試':'開始測試'}</button>
      {problem&&<small className="notify-warn">先把規則修好才能測試：{problem}</small>}
    </div>
    {error&&<p className="notice error" role="alert">{error}</p>}
    {result&&<div className={stale?'replay-stale':''}>
      {stale&&<p className="notice" role="status">規則改過了，下面還是改之前的結果。<button type="button" className="link-button" disabled={busy||!!problem} onClick={()=>void run()}>用新設定重新測試</button></p>}
      <p className="replay-summary" role="status"><b>{result.symbol} {result.name}</b>：{replaySummary(result)}</p>
      {!result.in_scope&&<p className="notify-warn small-note">這檔不在規則的市場範圍（或自選股）內，實際上不會掃描它；這裡只測條件。</p>}
      {!result.days.some(d=>d.fired)&&<p className="small-note">換一檔你記得有出現這個訊號的股票試試，或點下面任一天，看是哪個條件沒有成立。{crossing(draft.definition.condition)&&'「向上／向下交叉」要前一天還在另一側、今天才穿越，只有穿越的那一天才成立。'}</p>}
      <DailyChart result={result} day={day} onDay={setDay}/>
      <div className="replay-days" role="group" aria-label="選擇回放的日期">{[...result.days].reverse().map(d=><button key={d.date} type="button" aria-pressed={day===d.date} disabled={d.source==='none'||!!d.error}
        className={(day===d.date?'active ':'')+(d.fired?'fired':'')} onClick={()=>setDay(d.date)}><b>{dateText(d.date).slice(5)}</b><small>{dayText(d)}</small></button>)}</div>
      {day&&tested&&<DayReplay key={day+tested.key+result.symbol} body={{...tested.body,date:day}} condition={(tested.body.definition as {condition:Condition}).condition} draft={draft} fields={fields}/>}
    </div>}
  </section>
}
const dayText = (d:ReplayDay) => d.error?'讀取失敗':d.source==='none'?'沒有分鐘資料':d.fired?`${d.fired.time} 通知`:'不通知'

/** The days before and in the replay, those that told marked under their candle. */
function DailyChart({result,day,onDay}:{result:ReplayResult;day:string;onDay:(date:string)=>void}) {
  const theme=toneTheme()
  const option=useMemo(()=>{
    const bars=result.daily,at=new Map(result.days.map(d=>[d.date,d])),dates=bars.map(b=>b.date)
    const up=tone('#e0525c'),down=tone('#2fa673')
    return {animation:false,grid:{left:8,right:56,top:14,bottom:24},tooltip:{trigger:'axis',axisPointer:{type:'cross'},confine:true,backgroundColor:tone('#111c2b'),borderColor:tone('#3a4b63'),textStyle:{color:tone('#e6edf7'),fontSize:12},
      formatter:(p:any)=>{const b=bars[p[0]?.dataIndex];if(!b)return '';const d=at.get(b.date);return `${dateText(b.date)}<br/>收盤 ${fmt(b.close,2)}（${change(b.change==null?null:b.change/(b.close-b.change))}）${d?'<br/>'+dayText(d):''}`}},
      xAxis:{type:'category',data:dates,axisLabel:{color:tone('#8fa0b5'),fontSize:11,formatter:(v:string)=>v.slice(5).replace('-','/')},axisLine:{lineStyle:{color:tone('#2f3e53')}},axisTick:{show:false}},
      yAxis:{scale:true,position:'right',axisLabel:{color:tone('#8fa0b5'),fontSize:11},splitLine:{lineStyle:{color:tone('#1c2838')}}},
      series:[{type:'candlestick',data:bars.map(b=>[b.open,b.close,b.low,b.high]),itemStyle:{color:up,color0:down,borderColor:up,borderColor0:down}},
        {type:'line',name:'通知',data:bars.map(b=>at.get(b.date)?.fired?b.low*0.985:null),lineStyle:{width:0},symbol:'triangle',symbolSize:11,showAllSymbol:true,itemStyle:{color:tone('#f3c969')},connectNulls:false,z:5},
        {type:'line',name:'選取',data:bars.map(b=>b.date===day?b.high*1.012:null),lineStyle:{width:0},symbol:'circle',symbolSize:7,showAllSymbol:true,itemStyle:{color:tone('#8cc4ff')},z:5}]}
  },[result,day,theme])
  return <EChart option={option} height={220} label={`${result.symbol} 日 K，三角形是會發通知的日子`} events={{click:p=>{const date=result.daily[p.dataIndex]?.date;if(date&&result.days.some(d=>d.date===date&&d.source!=='none'))onDay(date)}}}/>
}

/** One day, scan by scan. */
function DayReplay({body,condition,draft,fields}:{body:Row;condition:Condition;draft:NotifyDraft;fields:Row[]}) {
  const [detail,setDetail]=useState<ReplayDetail|null>(null),[error,setError]=useState(''),[at,setAt]=useState(0),[playing,setPlaying]=useState(false),[speed,setSpeed]=useState(250)
  const first=useRef(true)
  useEffect(()=>{
    let gone=false
    post('/notify/rules/replay/day',body).then((d:ReplayDetail)=>{if(!gone){setDetail(d);setAt(Math.max(0,firedAt(d.scans)))}}).catch(e=>{if(!gone)setError((e as Error).message)})
    return ()=>{gone=true}
  },[]) // eslint-disable-line react-hooks/exhaustive-deps
  const scans=detail?.scans??[], fired=firedAt(scans), last=scans.length-1
  useEffect(()=>{
    if (!playing) return
    if (at>=last) {setPlaying(false);return}
    // It stops where the rule tells, once.
    if (at===fired&&!first.current) {setPlaying(false);return}
    first.current=false
    const timer=window.setTimeout(()=>setAt(n=>Math.min(last,n+1)),speed)
    return ()=>clearTimeout(timer)
  },[playing,at,speed,last,fired])
  if (error) return <p className="notice error" role="alert">{error}</p>
  if (!detail) return <p className="loading-row" role="status">讀取這一天的分鐘資料…</p>
  if (!scans.length) return <p className="small-note">這一天沒有分鐘資料。</p>
  const scan=scans[at], list=checks(condition,scan.conditions,fields as never)
  const go=(n:number)=>{setPlaying(false);setAt(Math.max(0,Math.min(last,n)))}
  const play=()=>{if(playing){setPlaying(false);return}first.current=true;if(at>=last)setAt(0);setPlaying(true)}
  const hit={symbol:detail.symbol,name:detail.name,close:scan.close??undefined,change_rate:scan.change_rate??undefined}
  return <div className="replay-day" aria-label={`${dateText(detail.date)} 逐次回放`} role="group">
    <div className="replay-head"><h4>{dateText(detail.date)}</h4><span>{fired<0?'整天都不會通知':<>會在 <b>{scans[fired].time}</b> 發通知</>}</span>{fired>=0&&at!==fired&&<button type="button" onClick={()=>go(fired)}>跳到通知的時刻</button>}</div>
    <div className="replay-body">
      <div className="replay-price">
        <div className="replay-now"><b>{scan.time}</b><strong className={direction(scan.change_rate)}>{fmt(scan.close,2)}</strong><span className={direction(scan.change_rate)}>{change(scan.change_rate)}</span><small>最高 {fmt(scan.high,2)}　最低 {fmt(scan.low,2)}　累計 {scan.volume==null?'—':fmt(scan.volume/1000)} 張</small></div>
        <MinuteChart detail={detail} until={scan.time} fired={fired>=0?scans[fired].time:''}/>
        <div className="replay-controls" role="group" aria-label="回放控制">
          <button type="button" aria-label="回到開盤" onClick={()=>go(0)}>⏮</button><button type="button" aria-label="上一次掃描" disabled={at===0} onClick={()=>go(at-1)}>◀</button>
          <button type="button" className="primary" onClick={play}>{playing?'暫停':'播放'}</button><button type="button" aria-label="下一次掃描" disabled={at===last} onClick={()=>go(at+1)}>▶</button>
          <input type="range" aria-label="掃描時間" min={0} max={last} value={at} aria-valuetext={scan.time} onChange={e=>go(Number(e.target.value))}/>
          <select aria-label="播放速度" value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{speeds.map(([ms,label])=><option key={ms} value={ms}>{label}</option>)}</select>
        </div>
      </div>
      <div className="replay-checks">
        <p className={'replay-verdict '+(scan.status==='matched'?'yes':'no')} role="status">{scan.status==='matched'?at===fired?'全部符合，這時發出通知':at>fired?'仍然符合；同一天已通知過，不再通知':'符合':scan.status==='unknown'?scan.conditions.reason||'有條件還沒有資料，不通知':'還不符合，不通知'}</p>
        <ul>{list.map((c,i)=><li key={i} data-result={String(c.result)} style={{paddingLeft:c.depth*14}}><span aria-hidden>{c.result===true?'✓':c.result===false?'✗':'？'}</span><div>{c.group?<b>{c.text}</b>:c.text}{c.found&&<small>{c.found}</small>}</div>
          <span className="sr-only">{c.result===true?'成立':c.result===false?'不成立':'沒有資料'}</span></li>)}</ul>
        {at===fired&&<div className="notify-preview" aria-label="這時收到的通知"><b>{render(draft.title_template,{rule:draft.name,time:scan.time,hits:[hit]})}</b><span>{render(draft.body_template,{rule:draft.name,time:scan.time,hits:[hit]})}</span><small>這時會收到的通知（實際會和同時符合的其他股票合併成一則）</small></div>}
      </div>
    </div>
    <p className="small-note">{detail.source==='sampled'?'行情取自當天盤中的即時報價，和實際掃描看到的相同。':'行情取自官方一分鐘 K，和盤中即時報價可能差一兩分鐘。'}法人、主力等籌碼欄位和實際掃描一樣，用前一個交易日的資料。</p>
  </div>
}

function MinuteChart({detail,until,fired}:{detail:ReplayDetail;until:string;fired:string}) {
  const theme=toneTheme()
  const option=useMemo(()=>{
    const minutes=Array.from({length:271},(_,i)=>`${String(9+Math.floor(i/60)).padStart(2,'0')}:${String(i%60).padStart(2,'0')}`)
    const price=new Map(detail.minutes.map(m=>[m.time,m]))
    let last:number|null=null
    const line=minutes.map(t=>{if(t>=until)return null;last=price.get(t)?.close??last;return last})
    const all=detail.minutes.flatMap(m=>[m.high,m.low]),ref=detail.reference, low=Math.min(...all,ref||Infinity),high=Math.max(...all,ref||-Infinity),pad=(high-low)*0.06||high*0.01
    const mark=fired&&fired<=until?minutes.map((t,i)=>t===fired?line[i]??line[i-1]??price.get(t)?.close??null:null):[]
    return {animation:false,grid:{left:8,right:56,top:12,bottom:22},tooltip:{show:false},
      xAxis:{type:'category',data:minutes,axisLabel:{color:tone('#8fa0b5'),fontSize:11,interval:59},axisLine:{lineStyle:{color:tone('#2f3e53')}},axisTick:{show:false}},
      yAxis:{min:Number((low-pad).toFixed(2)),max:Number((high+pad).toFixed(2)),position:'right',axisLabel:{color:tone('#8fa0b5'),fontSize:11,showMinLabel:false,showMaxLabel:false,formatter:(v:number)=>fmt(v,v<100?2:1)},splitLine:{lineStyle:{color:tone('#1c2838')}}},
      series:[{type:'line',data:line,showSymbol:false,lineStyle:{color:tone('#8cc4ff'),width:1.6},markLine:ref?{silent:true,symbol:'none',label:{show:false},lineStyle:{color:tone('#6d7f97'),type:'dashed'},data:[{yAxis:ref}]}:undefined},
        {type:'line',data:mark,lineStyle:{width:0},symbol:'pin',symbolSize:30,symbolOffset:[0,-2],showAllSymbol:true,itemStyle:{color:tone('#f3c969')},z:5}]}
  },[detail,until,fired,theme])
  return <EChart option={option} height={230} label={`${detail.symbol} ${detail.date} 到 ${until} 的分時走勢`}/>
}
