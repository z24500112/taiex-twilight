import {useState} from 'react'
import {dateText,fmt,post,timeText} from '../api'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'

type Check = {symbol:string;name:string;market:string;date:string;status:'recorded'|'review'|'dismissed';previous_date:string;close:number;reference:number
  counted?:string;issued_before:number|null;issued_after:number|null;reason:string;found_at:string;resolved_at?:string;resolved_by?:string}
type Checks = {items:Check[];stocks:number;looked:number;through?:string}

const status = {recorded:['completed','已自動補登'],review:['waiting','需要確認'],dismissed:['','已略過']} as const

/** 企業行動檢查 (user, 2026-12-27: 「要修正到程式裡避免以後再發生一樣的問題」), for
 *  administrators: the capital reductions that the exchanges' lists left out. */
export function ShareActionChecks({openStock,notify}:{openStock:(symbol:string,date:string)=>void;notify:(message:string)=>void}) {
  const {data,error,reload} = useResource<Checks>('/admin/share-actions',60_000)
  const [confirm,confirmDialog] = useConfirm()
  const [busy,setBusy] = useState('')
  async function decide(check:Check,action:'dismiss'|'reopen') {
    if (action==='dismiss' && !await confirm({title:`略過 ${check.symbol} ${check.name}？`,message:'確認過這不是減資時才略過。略過後圖表維持現在的樣子，之後可以再改回來。',confirm:'略過'})) return
    setBusy(check.symbol+check.date)
    try {await post(`/admin/share-actions/${check.symbol}/${check.date}/${action}`); notify(action==='dismiss'?'已略過這一筆。':'已改回需要確認。'); reload()}
    catch (e) {notify((e as Error).message)}
    finally {setBusy('')}
  }
  const waiting = data?.items.filter(c=>c.status==='review').length ?? 0
  return <section className="panel share-actions" aria-labelledby="share-actions-title">
    {confirmDialog}
    <div className="panel-header"><div><h2 id="share-actions-title">減資漏登檢查{waiting>0&&<span className="badge waiting">{waiting} 筆需要確認</span>}</h2>
      <p>交易所的減資清單偶爾會漏掉股票，股價圖就會出現假的跳空。每天用恢復買賣的參考價、停牌前收盤價與發行股數核對，三者吻合就自動補登。</p></div></div>
    <div className="panel-body">
      {error&&<p className="notice error">{error}</p>}
      {data&&<p className="small-note">{data.looked<data.stocks?`正在檢查歷史資料：已完成 ${fmt(data.looked)}／${fmt(data.stocks)} 檔`:`${fmt(data.stocks)} 檔都已檢查到 ${dateText(data.through)}`}</p>}
      {data&&!data.items.length&&<div className="empty compact"><h3>目前沒有漏登的減資</h3></div>}
    </div>
    {!!data?.items.length&&<div className="table-scroll"><table><thead><tr><th>股票</th><th>狀態</th><th>停牌前收盤</th><th>恢復買賣參考價</th><th>發行股數</th><th/></tr></thead><tbody>
      {data.items.map(c=><tr key={c.symbol+c.date}>
        <td><button className="link-button" onClick={()=>openStock(c.symbol,c.date)}>{c.symbol} {c.name}</button></td>
        <td><span className={'badge '+status[c.status][0]}>{status[c.status][1]}</span>{c.reason&&<small className="muted"> {c.reason}</small>}
          {c.resolved_by&&<small className="muted"> {c.resolved_by} · {timeText(c.resolved_at)}</small>}</td>
        <td>{fmt(c.close,2)}<small className="muted"> {dateText(c.previous_date)}</small></td>
        <td>{fmt(c.reference,2)}<small className="muted"> {dateText(c.date)}</small></td>
        <td>{fmt(c.issued_before)} → {fmt(c.issued_after)}<small className="muted"> {dateText(c.counted)}</small></td>
        <td>{c.status!=='recorded'&&<button disabled={busy===c.symbol+c.date} onClick={()=>void decide(c,c.status==='review'?'dismiss':'reopen')}>{c.status==='review'?'略過':'改回需要確認'}</button>}</td>
      </tr>)}</tbody></table></div>}
  </section>
}
