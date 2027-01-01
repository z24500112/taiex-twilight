import {useEffect,useLayoutEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {dateText,fmt,pct,today,type Row} from '../api'
import {changeTone,formatChangePercent,formatInstitutionLots,formatNetLots,formatSigned} from '../chart'
import {chipReason,type ChipHistory,type InstitutionRounding,type InstitutionRoundingModes} from '../chip-history'
import {PhoneContext,keptInterval,phonePanels,useBackCloses,type PhoneChart,type PhoneMode,type PhonePanel,type PhoneView} from '../phone'
import {AnalysisDateStatus} from './AnalysisDateStatus'
import {BrokerChips} from './BrokerChips'
import {BrokerRanking} from './ChipReadout'
import {CapitalValue} from './Capital'
import {PhoneChoices,PhoneDays,PhoneSheet,PhoneTools} from './PhoneChart'
import type {PickChartDate} from './StrategyChartDate'
import {TabList,useStoredChoice,type Tabs} from './TabList'
import {Valuation} from './Valuation'
import {ChipTables} from './WorkbenchChips'
import {StockList} from './WorkbenchTools'
import './StockPhone.css'

// The stock page on a phone (user, 2027-01-02): one bar above, four pages below
// it that the thumb turns, and on its side the chart alone. It has all that the
// computer's page has, of which StockDetail keeps the data. docs/stock-phone.md.

const pages=[['chart','走勢'],['chips','籌碼'],['strategy','策略'],['data','資料']] as const
type Page=typeof pages[number][0]
const chipPages=[['flow','法人主力'],['branches','主力分點'],['holders','籌碼分布'],['margin','融資']] as const
type ChipPage=typeof chipPages[number][0]
const ranges=[[21,'1月'],[63,'3月'],[126,'半年'],[252,'1年'],[1260,'5年']] as const

const Glyph=({d,size=24}:{d:string;size?:number})=><svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d}/></svg>
const glyphs:Record<Page,string>={chart:'M4 19V5M4 19h16M8 15l3.5-4 3 2.5L20 8',chips:'M12 4a8 8 0 1 0 8 8h-8zM15 3.6A8 8 0 0 1 20.4 9H15z',strategy:'M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2',data:'M5 20V10M12 20V4M19 20v-7M3 20h18'}

export function StockPhone(p:{
  mode:PhoneMode;symbol:string;stock?:Row|null;company:boolean;quote?:Row;quoteNote:string;live:boolean
  days:readonly string[];date:string;latest?:string;dateMode?:'latest'|'fixed';onDate:(day:string)=>void;onLatest:()=>void
  rules:readonly Row[];rule:string;onRule:(rule:string)=>void
  chartMode:string;onChartMode:(mode:'intraday'|'daily')=>void;range?:number;onRange:(range:number)=>void
  /** The day the candles are on, and how another one is picked. */
  judged:string;pick:{current:PickChartDate|null}
  chips:{data?:ChipHistory|null;loading:boolean;error:string};method:'interval'|'daily';onMethod:(m:'interval'|'daily')=>void
  rounding:InstitutionRoundingModes;onRounding:(who:'foreign'|'trust',mode:InstitutionRounding)=>void;brokerRounding:InstitutionRounding;onBrokerRounding:(mode:InstitutionRounding)=>void
  tab:string;tabs:Tabs<string>;onTab:(tab:string)=>void
  chart:ReactNode;strategy:ReactNode;data:ReactNode;overlays:ReactNode
  pine:boolean;onPine:(button:HTMLButtonElement)=>void;onWatch:()=>void;onProfile:()=>void;onSelect:(symbol:string)=>void;onClose:()=>void
}) {
  const {symbol,mode,judged}=p
  const [page,setPage]=useState<Page>('chart'),[chipPage,setChipPage]=useStoredChoice<ChipPage>('twstock:phone-chips',chipPages,'flow')
  const [panel,setPanel]=useStoredChoice<PhonePanel>('twstock:phone-panel',phonePanels,'foreign_net')
  const [sheet,setSheet]=useState<''|'more'|'list'>(''),[settings,setSettings]=useState(false),[message,setMessage]=useState('')
  const body=useRef<HTMLDivElement>(null),[room,setRoom]=useState(600)
  useBackCloses(true,p.onClose)
  useLayoutEffect(()=>{
    const node=body.current!,measure=()=>setRoom(node.clientHeight)
    measure();const o=new ResizeObserver(measure);o.observe(node);return ()=>o.disconnect()
  },[])
  const shown=mode==='landscape'?'chart':page
  useLayoutEffect(()=>{if(body.current)body.current.scrollTop=0},[shown,symbol])
  function openChart(chart:PhoneChart) {
    // The minute charts read which one from the address, as a shared link has it.
    const q=new URLSearchParams(location.search)
    if (chart==='minute') q.set('interval',String(keptInterval()));else q.delete('interval')
    history.replaceState(history.state,'',location.pathname+'?'+q)
    p.onChartMode(chart==='day'?'daily':'intraday')
  }
  const view=useMemo<PhoneView>(()=>({mode,room,panel,setPanel,chart:openChart,days:p.days,settings,setSettings}),[mode,room,panel,p.days,settings,p.onChartMode])
  const asked=useRef<AbortController|null>(null)
  async function turn(day:string) {
    asked.current?.abort();const control=new AbortController();asked.current=control;setMessage('')
    try {const got=await p.pick.current?.(day,control.signal);if(!control.signal.aborted)setMessage(got?got.message:'K 線還沒有讀取完成，請稍後再試。')}
    catch (e) {if(!control.signal.aborted)setMessage((e as Error).message)}
  }
  const dayBar=<><PhoneDays date={judged} days={p.days} onPick={day=>void turn(day)}/>{message&&<p className="notice" role="status">{message}</p>}</>
  const change=p.live?p.quote?.change_rate==null?'—':formatSigned(p.quote.change_rate)+'%':formatChangePercent(p.quote?.close,p.quote?.change)
  const daily=p.chartMode==='daily'&&<PhoneTools chart="day"><PhoneChoices label="顯示多久" items={ranges} value={p.range as typeof ranges[number][0]|undefined} onPick={p.onRange}/></PhoneTools>
  return <PhoneContext.Provider value={view}><section className="stock-phone" data-mode={mode} data-page={shown} role="dialog" aria-modal="true" aria-label="個股研究工作台">
    {p.overlays}
    <header className="phone-top">
      <button type="button" className="phone-icon" aria-label="返回" onClick={p.onClose}><Glyph d="M15 5l-7 7 7 7"/></button>
      <button type="button" className="phone-name" aria-label={`${symbol} ${p.stock?.name??''}，換股票`} onClick={()=>setSheet('list')}><b>{p.stock?.name??symbol}</b><small>{symbol} <i aria-hidden="true">▾</i></small></button>
      <p className={'phone-price '+changeTone(p.quote?.change)}><strong>{fmt(p.quote?.close,2)}</strong><small>{change}</small><em>{p.quoteNote}</em></p>
      <button type="button" className="phone-icon" aria-label="加入自選" onClick={p.onWatch}><Glyph d="M12 4l2.5 5.1 5.5.8-4 3.9 1 5.5-5-2.6-5 2.6 1-5.5-4-3.9 5.5-.8z"/></button>
      <button type="button" className="phone-icon" aria-label="更多" aria-haspopup="dialog" onClick={()=>setSheet('more')}><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg></button>
    </header>
    <div className="phone-body" ref={body}>
      {p.dateMode==='fixed'&&mode==='portrait'&&<p className="phone-fixed">分析日期固定在 <b>{dateText(p.date)}</b><button type="button" onClick={p.onLatest}>回到最新</button></p>}
      {/* The chart stays as it is behind the other pages, which follow its day. */}
      <div className="phone-page" data-page="chart" hidden={shown!=='chart'}>{daily}{p.chart}</div>
      {shown==='chips'&&<div className="phone-page" data-page="chips">{dayBar}
        <TabList label="籌碼" className="phone-tabs" tabs={chipPages} value={chipPage} onChange={setChipPage} idPrefix="phone-chips-" panelId={()=>'phone-chips-panel'}/>
        <div id="phone-chips-panel" role="tabpanel" aria-labelledby={'phone-chips-'+chipPage} className="side-chips">
          {chipPage==='flow'?<ChipFlow {...p}/>:chipPage==='branches'?<BrokerChips symbol={symbol} date={judged} onHolders={()=>setChipPage('holders')}/>:<ChipTables symbol={symbol} date={judged} view={chipPage}/>}</div></div>}
      {shown==='strategy'&&<div className="phone-page" data-page="strategy">{dayBar}{p.strategy}</div>}
      {/* Kept while other pages are looked at: what was chosen and read is there again. */}
      <DataPage {...p} active={shown==='data'}/>
    </div>
    <nav className="phone-nav" role="tablist" aria-label="個股頁">{pages.map(([id,label])=><button key={id} type="button" role="tab" aria-selected={shown===id} onClick={()=>{setMessage('');setPage(id)}}><Glyph d={glyphs[id]} size={22}/><span>{label}</span></button>)}</nav>
    {sheet==='list'&&<PhoneSheet full title="換股票" onClose={()=>setSheet('')}><div className="phone-stocks"><StockList symbol={symbol} onSelect={s=>{setSheet('');p.onSelect(s)}}/></div></PhoneSheet>}
    {sheet==='more'&&<PhoneSheet title={`${symbol} ${p.stock?.name??''}`} onClose={()=>setSheet('')}>
      {p.stock&&<p className="phone-capital"><CapitalValue row={p.stock} showDate/></p>}
      <div className="phone-menu">
        <button type="button" onClick={()=>setSheet('list')}>換股票</button>
        {p.company&&<button type="button" onClick={()=>{setSheet('');p.onProfile()}}>公司基本資料</button>}
        <button type="button" disabled={!p.pine} onClick={e=>{const button=e.currentTarget;setSheet('');p.onPine(button)}}>進階分析</button>
        <button type="button" onClick={()=>{setSheet('');p.onWatch()}}>加入自選</button>
      </div>
      <label>分析日期<input type="date" aria-label="研究分析日期" value={p.date} max={today()} onChange={e=>{if(e.target.value)p.onDate(e.target.value)}}/></label>
      <AnalysisDateStatus selected={p.date} latest={p.latest} mode={p.dateMode} onLatest={p.onLatest}/>
      <label>Excel SOP 規則<select aria-label="個股 SOP 規則版本" value={p.rule} onChange={e=>p.onRule(e.target.value)}><option value="">最新版本</option>{p.rules.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
    </PhoneSheet>}
  </section></PhoneContext.Provider>
}

function DataPage({active,tab,tabs,onTab,symbol,judged,data}:{active:boolean;tab:string;tabs:Tabs<string>;onTab:(tab:string)=>void;symbol:string;judged:string;data:ReactNode}) {
  const row=useRef<HTMLDivElement>(null),opened=useRef(active)
  if (active) opened.current=true
  useEffect(()=>{const at=row.current?.querySelector<HTMLElement>('[aria-selected=true]');if(active&&at&&row.current)row.current.querySelector('.phone-tabs')!.scrollLeft=at.offsetLeft-90},[active,tab])
  return <div className="phone-page" data-page="data" hidden={!active} ref={row}>{opened.current&&<>
    <TabList label="資料分類" className="phone-tabs is-long" tabs={tabs} value={tab} onChange={onTab} idPrefix="phone-data-" panelId={()=>'phone-data-panel'}/>
    <div id="phone-data-panel" role="tabpanel" aria-labelledby={'phone-data-'+tab}>{tab==='estimate'&&<div className="side-chips"><Valuation symbol={symbol} date={judged}/></div>}{data}</div></>}</div>
}

const people=[['foreign','外資'],['trust','投信'],['broker','主力']] as const
/** What the three chip panels of the computer's page say in fifteen cards: the
 *  last 1 to 30 days of each, side by side. */
function ChipFlow({symbol,judged,chips,method,onMethod,rounding,onRounding,brokerRounding,onBrokerRounding,days,stock}:{symbol:string;judged:string;chips:{data?:ChipHistory|null;loading:boolean;error:string};method:'interval'|'daily';onMethod:(m:'interval'|'daily')=>void
  rounding:InstitutionRoundingModes;onRounding:(who:'foreign'|'trust',mode:InstitutionRounding)=>void;brokerRounding:InstitutionRounding;onBrokerRounding:(mode:InstitutionRounding)=>void;days:readonly string[];stock?:Row|null}) {
  const [evidence,setEvidence]=useState(0),point=chips.data?.items.find(i=>i.date===judged),fund=chips.data?.kind==='etf'||stock?.kind==='etf'
  const byDay=method==='daily'
  const reasons=[...new Set(people.flatMap(([who,name])=>point?point[who].filter(w=>w.status!=='complete'&&!(fund&&w.status==='not_applicable')).map(w=>`${name}近 ${w.period} 日：${chipReason(w)}`):[]))]
  if (!judged) return <p className="side-chips-note">等待 K 線判定日期</p>
  return <>
    {chips.error&&<p className="notice error">{chips.error}</p>}
    {!point?<p className="side-chips-note">{chips.loading?'載入籌碼中…':judged===days.at(-1)?'當日正式籌碼尚未公布，可以看前一個交易日。':'這一天沒有籌碼資料。'}</p>:<>
      <table className="phone-flow"><caption>買賣超張數，下方是占股本比例</caption><thead><tr><th scope="col">期間</th>{people.map(([who,name])=><th key={who} scope="col">{name}</th>)}</tr></thead>
        <tbody>{[1,5,10,20,30].map(n=><tr key={n} data-period={n}><th scope="row">近 {n} 日<small>{dateText(point.foreign.find(w=>w.period===n)?.from).slice(5)||'—'} 起</small></th>{people.map(([who])=>{
          const w=point[who].find(v=>v.period===n),net=w?.net_shares??null,tone=!net?'muted':net>0?'up':'down',lots=who==='broker'?formatNetLots(net):formatInstitutionLots(net),share=fund||w?.status==='not_applicable'?'不適用':pct(w?.ratio)
          const said=<><b className={tone}>{lots}</b><small className={tone}>{share}</small></>
          return <td key={who}>{who==='broker'&&!byDay&&net!=null?<button type="button" aria-label={`主力近 ${n} 日 ${lots} 張，看前 15 名`} onClick={()=>setEvidence(n)}>{said}</button>:said}</td>})}</tr>)}</tbody></table>
      {!byDay&&<p className="small-note">點主力的數字，看那段期間買超、賣超前 15 名的分點。</p>}
      {reasons.length>0&&<ul className="side-chips-notes">{reasons.map(r=><li key={r}>{r}</li>)}</ul>}
    </>}
    <details className="phone-how"><summary>計算方式</summary>
      <section><h3>主力期間</h3><PhoneChoices label="主力期間算法" items={[['interval','區間重新排名'],['daily','每日排名累加']]} value={method} onPick={onMethod}/></section>
      {([['外資',rounding.foreign,(m:InstitutionRounding)=>onRounding('foreign',m)],['投信',rounding.trust,(m:InstitutionRounding)=>onRounding('trust',m)],...(!byDay?[['主力',brokerRounding,onBrokerRounding] as const]:[])] as const).map(([name,value,set])=>
        <section key={name}><h3>{name}張數</h3><PhoneChoices label={name+'期間計算口徑'} items={[['exact','原始股數精算'],['daily_lots','每日整張累計']]} value={value} onPick={set}/></section>)}
      <p className="small-note">占股本以期間淨額換回股數，除以截止日的有效發行股數{point?.shares_date?`（${dateText(point.shares_date)} 起 ${fmt(point.issued_shares)} 股）`:''}。外資包含外資自營；主力為買超、賣超各前 15 名分點。自營商的每日買賣超與庫存在「走勢」的副圖。</p>
    </details>
    {evidence>0&&<PhoneSheet title={`主力近 ${evidence} 日前 15 名`} onClose={()=>setEvidence(0)}><BrokerRanking symbol={symbol} date={judged} period={evidence} rounding={brokerRounding}/></PhoneSheet>}
  </>
}
