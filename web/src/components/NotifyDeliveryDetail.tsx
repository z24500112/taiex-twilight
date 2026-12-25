import {fmt,timeText,type Row} from '../api'
import {formatConditionValue,operandText} from '../conditions'
import {deliverySource,resultLabel,type NotifyDelivery} from '../notifications'
import {useResource} from './DataHooks'

/** One notification: its words, its stocks and how each device took it, in
 *  通知紀錄 and for an administrator in 通知管理. */
export function NotifyDeliveryDetail({detail,openStock}:{detail:NotifyDelivery;openStock:(symbol:string,date:string)=>void}) {
  const catalog=useResource<Row>(detail.symbols?.some(hit=>hit.operands?.length)?'/rule-fields':null)
  const fields=(catalog.data?.items||[]) as never
  return <div className="notify-detail" aria-label="通知內容">
    <h3>{detail.title}</h3>
    <p>{detail.body}</p>
    <p className="small-note">{deliverySource(detail)} · 送出 {timeText(detail.created_at)}{detail.data_at&&` · 報價時間 ${timeText(detail.data_at)}`}</p>
    {!!detail.symbols?.length&&<div className="table-scroll"><table className="notify-listed"><thead><tr><th>代號</th><th>名稱</th><th>價格</th><th>漲跌幅</th><th>觸發時的數值</th></tr></thead><tbody>
      {detail.symbols.map(hit=><tr key={hit.symbol}>
        <td><button className="link" onClick={()=>openStock(hit.symbol,detail.date)}>{hit.symbol}</button></td><td>{hit.name}</td>
        <td className="num">{fmt(hit.close,2)}</td>
        <td className={'num '+((hit.change_rate??0)>0?'up':(hit.change_rate??0)<0?'down':'')}>{hit.change_rate==null?'—':fmt(hit.change_rate*100,2)+'%'}</td>
        <td className="notify-values">{(hit.operands||[]).map((o,i)=><span key={i}>{operandText(o.operand,fields)}：{formatConditionValue(o.value,o.unit)}</span>)}</td>
      </tr>)}</tbody></table></div>}
    {!!detail.results?.length&&<details><summary>各裝置送出結果（{detail.results.length}）</summary><ul className="notify-tips">
      {detail.results.map(r=><li key={(r.kind??'browser')+':'+(r.subscription??r.channel)}>{resultLabel(r)}：{r.ok?(r.kind&&r.kind!=='browser'?'已送出':'已送達推播服務')+(r.file?'，附上 Excel':r.file_error?`，Excel 沒有附上（${r.file_error}）`:''):r.error||'失敗'}</li>)}</ul></details>}
  </div>
}
