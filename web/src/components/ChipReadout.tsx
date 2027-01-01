import { AdminOnly } from './AdminOnly'
import { useIsAdministrator } from './AuthContext'
import type {InstitutionRounding} from '../chip-history'
import { useState } from 'react'
import { useResource } from './DataHooks'
import { dateText, pct, fmt } from '../api'
import { formatInstitutionLots, formatNetLots } from '../chart'
import { chipReason, type ChipPoint } from '../chip-history'
import { Term } from './Glossary'
import {sourceLabel} from '../display'

export function ChipReadout({point,participant,provisional,loading,error,kind,symbol,method,onMethod,rounding='exact',onRounding}:{rounding?:InstitutionRounding;onRounding?:(mode:InstitutionRounding)=>void;symbol?:string;method?:'daily'|'interval';onMethod?:(m:'daily'|'interval')=>void;point?:ChipPoint;participant:'foreign'|'trust'|'broker';provisional?:boolean;loading?:boolean;error?:string;kind?:string}) {
  const administrator=useIsAdministrator(),windows=point?.[participant]
  const whole=rounding==='daily_lots',interval=participant==='broker'&&method==='interval'
  const precisionNote=interval
    ?rankingNote(whole)
    :participant==='broker'?'每日前15名累計保留原始股數精度。'
    :whole?'每天的買進、賣出各自捨去不足一張後相減，再累計期間；此為本站計算口徑，未與其他軟體逐項驗證。':'依原始股數加總，換算成張後四捨五入顯示。'
  const capitalNote=(administrator?precisionNote+' ':'')+'占股本以期間淨額換回股數，除以截止日有效發行股數，不加總或平均每日比例。'+(administrator?'單日柱狀圖、既有選股與策略維持原始精度；滑鼠移上去的單日張數依這裡的口徑，與近 1 日相同。':'')
  const [evidence,setEvidence]=useState<{period:number;date:string}|null>(null)
  return <div className="chip-history-readout" data-testid={'chip-history-'+participant}>
    {participant==='broker'&&onMethod&&<div className="segmented small" aria-label="主力期間算法"><button className={method==='interval'?'selected':''} onClick={()=>onMethod('interval')}>區間重新排名</button><button className={method==='daily'?'selected':''} onClick={()=>onMethod('daily')}>每日排名累加</button></div>}
    {onRounding&&<div className="segmented small" aria-label={(participant==='foreign'?'外資':participant==='trust'?'投信':'主力')+'期間計算口徑'}><button className={rounding==='exact'?'selected':''} onClick={()=>onRounding('exact')}>原始股數精算</button><button className={rounding==='daily_lots'?'selected':''} onClick={()=>onRounding('daily_lots')}>每日整張累計</button></div>}
    <AdminOnly><p className="small-note chip-rounding-note">{precisionNote} 單日柱狀圖、既有選股與策略維持原始精度；滑鼠移上去的單日張數依這裡的口徑，與近 1 日相同。</p></AdminOnly>
    <div className="chip-window-grid">{[1,5,10,20,30].map(n=>{
      const w=windows?.find(v=>v.period===n), net=provisional?null:w?.net_shares,ratio=provisional?null:w?.ratio
      const reason=error?'籌碼載入失敗':loading&&!point?'載入籌碼中…':chipReason(w,provisional)
      const unavailable=kind==='etf'||w?.status==='not_applicable'
      return <div className="chip-window" key={n} data-period={n}>
        <span>近 {n} 日</span><small>{w?.from?`${dateText(w.from)} — ${dateText(point?.date)}`:'—'}</small><strong className={net==null||net===0?'muted':net>0?'up':'down'}>{participant==='broker'?formatNetLots(net):formatInstitutionLots(net)}<small> 張</small></strong>
        <span>占股本 <b className={ratio==null||ratio===0?'muted':ratio>0?'up':'down'}>{unavailable?'不適用':pct(ratio)}</b></span>
        <small className="chip-window-status">{reason||'資料完整'}{w?.missing_dates.length? <Term term="查看缺日" description={w.missing_dates.map(d=>dateText(d)).join('、')}/>:null}</small>{participant==='broker'&&method==='interval'&&<button type="button" onClick={()=>point&&setEvidence(evidence?.period===n&&evidence.date===point.date?null:{period:n,date:point.date})}>{evidence?.period===n&&evidence.date===point?.date?'收合排名':'前15名證據'}</button>}
      </div>
    })}</div>
    <div className="chip-capital-note"><Term term="占股本計算說明" description={capitalNote}/>
      <span>{point?.shares_date?`股數基準 ${dateText(point.shares_date)} · ${fmt(point.issued_shares)} 股 · ${sourceLabel(point.shares_source)}`:'股數基準 —'}</span>
      <span>{participant==='foreign'?'外資包含外資自營部分':participant==='broker'?(method==='interval'?'期間彙總後重新選取買超／賣超前15名':'每日前15名累計'):'正式投信買賣資料'}</span>
    </div>
    {participant==='broker'&&method==='interval'&&evidence&&symbol&&<BrokerRanking symbol={symbol} date={evidence.date} period={evidence.period} rounding={rounding}/>}
  </div>
}
const rankingNote=(whole:boolean)=>whole?'每分點每日先彙總全部價位，買進、賣出各自捨去不足一張，再累計區間並選前15名。':'每分點保留原始股數，累計區間後重新選取買超、賣超前15名。'
/** 前15名證據: who bought and sold the most over the last days. */
export function BrokerRanking({symbol,date,period,rounding}:{symbol:string;date:string;period:number;rounding:InstitutionRounding}) {
  const whole=rounding==='daily_lots',modeLabel=whole?'每日整張累計':'原始股數精算'
  const ranking=useResource(`/indicators/${symbol}/broker/ranking?end=${date}&period=${period}&broker_rounding=${rounding}`,30000)
  return <div className="broker-ranking-evidence"><h4>{dateText(date)} · 近{period}日區間排名 · {modeLabel}</h4>{ranking.loading?<p>載入排名證據…</p>:ranking.error?<p>{ranking.error}</p>:ranking.data&&<><p>{ranking.data.from} — {ranking.data.to} · 集中度 {pct(ranking.data.concentration)} · 區間成交 {formatNetLots(ranking.data.volume)} 張</p>{ranking.data.missing_dates?.length>0&&<p>缺少完整分點日明細：{ranking.data.missing_dates.join('、')}</p>}<div className="table-scroll"><table><thead><tr><th>排名</th><th>買超分點</th><th>淨買超（張）</th><th>賣超分點</th><th>淨賣超（張）</th></tr></thead><tbody>{Array.from({length:Math.max(ranking.data.buyers?.length||0,ranking.data.sellers?.length||0)},(_,i)=>{const buy=ranking.data.buyers[i],sell=ranking.data.sellers[i];return <tr key={i}><td>{i+1}</td><td>{buy?.id} {buy?.name}</td><td>{formatNetLots(buy?.net)}</td><td>{sell?.id} {sell?.name}</td><td>{formatNetLots(sell?.net)}</td></tr>})}</tbody></table></div><p>{rankingNote(whole)} 分點同額按代號排序。</p><p>集中度分母：{whole?'每日成交量各自捨去不足一張後累計':'期間原始成交股數合計'}；股本分母保持原始精度。股數基準 {dateText(ranking.data.shares_date)} · {fmt(ranking.data.issued_shares)} 股 · {sourceLabel(ranking.data.shares_source)}</p></>}</div>
}
