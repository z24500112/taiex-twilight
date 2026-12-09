import {useResource} from './DataHooks'
import {r4Date,r4ExportPath,r4Factor,r4Factors,r4Missing,r4NoticeLine,r4Number,r4Path,r4Status,r4Tone,type R4Answer,type R4Response} from '../r4'

function Answer({title,answer}:{title:string;answer:R4Answer}){
 const tone=r4Tone(answer)
 return <span className={'r4-answer '+tone}><em>{title}</em><b>{answer.label}</b></span>
}

// The day's R4 reading beside the price. date is the page's chosen trading
// day ('' follows the latest).
export function R4Panel({date}:{date:string}){
 const res=useResource<R4Response>(r4Path(date),60000)
 const data=res.data,p=data?.reading,status=data?r4Status(data,date):''
 return <aside className="market-r4" aria-label="R4 崩盤破底反轉判讀">
  <div className="r4-head"><span>R4 崩盤破底反轉判讀</span>{p&&<span className="r4-head-side"><time>資料日 {r4Date(p.asOf)}</time><a className="r4-export" href={r4ExportPath(p.asOf)} download title="下載與原 R4 Excel 相同格式的全部指標，資料至此日">匯出 Excel</a></span>}</div>
  {res.error&&!data&&<p className="r4-status">{res.error}</p>}
  {!data&&!res.error&&<p className="r4-status">讀取判讀…</p>}
  {p&&<>
   <p className="r4-main">{p.r4.mainReading}</p>
   <div className="r4-answers"><Answer title="崩盤警報" answer={p.r4.crash}/><Answer title="再破底" answer={p.r4.rebreak}/><Answer title="反轉" answer={p.r4.reversal}/></div>
   <p className="r4-figures"><span>條件分數 <b>{p.risk.score==null?'—':p.risk.score}</b>／{p.risk.maxScore}（非機率）</span><span>有效鎖點 <b>{p.r4.activeLockedLow?r4Number(p.r4.activeLockedLow.value):'—'}</b>{p.r4.activeLockedLow&&<>（{p.r4.activeLockedLow.kind}，{r4Date(p.r4.activeLockedLow.issuedAt)}）</>}</span></p>
  </>}
  {status&&<p className={'r4-status'+(data?.pending?' waiting':'')}>{status}</p>}
  {p&&<details className="r4-details"><summary>詳情</summary>
   <dl>
    <dt>{p.legacyExcel.CHeader}</dt><dd>{p.legacyExcel.C}</dd>
    <dt>{p.legacyExcel.FHeader}</dt><dd>{p.legacyExcel.F}</dd>
    <dt>四項條件</dt><dd>{r4Factors.map(([k,name])=><span key={k} className="r4-factor">{name} {r4Factor(p.risk.factors[k])}</span>)}</dd>
    {p.history&&<>
     <dt>警報紀錄</dt><dd>{p.history.currentFirstWarningDate?<>本波首次警報 {r4Date(p.history.currentFirstWarningDate)}（有效中）</>:p.history.historicalFirstWarningDate?<>歷史首警 {r4Date(p.history.historicalFirstWarningDate)}</>:'無'}{p.history.lastCrashRelease&&<>；最近解除 {r4Date(p.history.lastCrashRelease.date)}（{p.history.lastCrashRelease.reason}）</>}</dd>
     {p.history.lastReversal&&<><dt>最近反轉</dt><dd>{r4NoticeLine(p.history.lastReversal)}</dd></>}
     {p.history.lastRebreak&&<><dt>最近再破底</dt><dd>{r4NoticeLine(p.history.lastRebreak)}</dd></>}
     {p.history.lastHoldClue&&<><dt>最近守底線索</dt><dd>{r4NoticeLine(p.history.lastHoldClue)}</dd></>}
     {(p.history.historicalLow.closing!=null||p.history.historicalLow.intraday!=null)&&<><dt>本波已知低點</dt><dd>收盤 {r4Number(p.history.historicalLow.closing)}（{r4Date(p.history.historicalLow.closingDate)}）、盤中 {r4Number(p.history.historicalLow.intraday)}（{r4Date(p.history.historicalLow.intradayDate)}）；歷史參考，不是有效鎖點</dd></>}
    </>}
    {p.data.qualityNotes.length>0&&<><dt>資料註記</dt><dd>{p.data.qualityNotes.join('；')}</dd></>}
   </dl>
   <p className="r4-note">無新有效預測不代表不會再破底；警報未啟動不等於安全；條件分數是成立條件的數量，不是發生機率。判讀依每日收盤後資料計算，不是交易建議。{data?.pending&&<> 待更新資料：{r4Missing(data.pending.missing)}。</>}</p>
  </details>}
 </aside>
}
