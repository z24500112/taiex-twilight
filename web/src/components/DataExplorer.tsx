import '../stock-data.css'
import {OwnershipView,HoldersView} from './OwnershipViews'
import {useState} from 'react'
import {fmt,post,type Row} from '../api'
import {publicText,type DisplayDataset} from '../display'
import {datasetSection,defaultDataset,defaultRange,rangeStart} from '../stock-data'
import {useManageData} from './Membership'
import {useResource} from './DataHooks'
import {DataRows,InstitutionsView,FinanceView,BranchesView,GenericTrend,EventCards} from './StockDataViews'
export {DatasetCenter} from './DatasetCenter'
export interface Dataset extends DisplayDataset {id:string;name:string;group:string;tier:string;frequency:string;units:string;note:string;since?:string;columns?:string;update_schedule?:string;on_demand:boolean;stock_only:boolean;etf_only:boolean;keys?:string[];market_wide?:boolean}
type ViewState={anchor:string;range:string;start:string;end:string;page:number;broker:string;reverse:boolean;metric:string;category:string;search:string;all:boolean;details:boolean;expanded:string}
export function DataExplorer({symbol,date,kind,section='datasets',active=true}:{symbol:string;date:string;kind?:string;section?:string;active?:boolean}){
 const canManage=useManageData(),catalog=useResource<{items:Dataset[];sponsor_verified:boolean}>('/datasets')
 const [choices,setChoices]=useState<Record<string,string>>({}),[states,setStates]=useState<Record<string,ViewState>>({}),[message,setMessage]=useState(''),[busy,setBusy]=useState(false)
 const options=catalog.data?.items.filter(d=>datasetSection(d)===section)||[],dataset=choices[section]||defaultDataset[section]||defaultDataset.datasets,d=options.find(d=>d.id===dataset)
 const special=dataset==='ownership'||dataset==='TaiwanStockHoldingSharesPer'
 const defaultPeriod=dataset==='TaiwanStockHoldingSharesPer'?'52w':d?defaultRange(d):section==='finance'?'5y':section==='events'?'1y':'3m'
 const saved=states[dataset],range=saved?.range||defaultPeriod
 const state:ViewState={...(saved||{anchor:date,range,start:rangeStart(date,range),end:date,page:1,broker:'',reverse:dataset==='TaiwanStockActiveETFHolding'&&kind!=='etf',metric:'',category:'',search:'',all:false,details:false,expanded:''})}
 if(state.anchor!==date){state.anchor=date;state.end=date;state.start=range==='custom'?(state.start>date?date:state.start):rangeStart(date,range);state.page=1;state.expanded=''}
 function change(patch:Partial<ViewState>){setStates(s=>({...s,[dataset]:{...state,...patch}}))}
 const query=new URLSearchParams({start:state.start,end:state.end,broker:state.broker,held_by:state.reverse?'1':''}),path=`/stock-data/${symbol}/${dataset}?${query}`
 const summary=useResource<Row>(active&&d&&!special?path+'&view=summary':null,30000)
 const isInstitutions=dataset==='TaiwanStockInstitutionalInvestorsBuySell',isFinance=d?.group==='財務與營收',isEvents=d?.group==='股利與事件',isBranches=dataset==='TaiwanStockTradingDailyReport'
 const detail=useResource<Row>(active&&d&&state.details&&!isInstitutions?path+`&page=${state.page}&page_size=50`:null,30000)
 const data=summary.data,rows:Row[]=data?.items||[],available=data?.status==='available'
 const duplicatePrice=['TaiwanStockPrice','TaiwanStockPriceAdj','TaiwanStockWeekPrice','TaiwanStockMonthPrice'].includes(dataset)
 const cardView=isEvents||d?.group==='ETF'||d?.frequency==='master'||dataset==='TaiwanStockNews'
 async function download(){setBusy(true);try{const r=await post('/jobs',{kind:'datasets',params:{start:state.start,end:state.end,symbols:state.reverse?[]:[symbol],datasets:[dataset],broker:state.broker}});setMessage(`已建立更新工作 #${r.job_id}`)}catch(e){setMessage((e as Error).message)}finally{setBusy(false)}}
 return <section className="stock-data-section" aria-label="個股分類資料" hidden={!active}>
 <div className="data-controls" data-range={state.range} data-section={section}><label>{isEvents?'事件種類':'資料項目'}<select aria-label="個股資料集" value={dataset} onChange={e=>{setChoices(s=>({...s,[section]:e.target.value}));setMessage('')}}>{section==='datasets'&&<option value="ownership">籌碼分布</option>}{options.map(o=><option key={o.id} value={o.id}>{section==='more'?`${o.group==='大盤資料'?'市場整體參考':o.group==='ETF'?'指數股票型基金':o.group} · `:''}{o.name.replace(/ETF/g,'指數股票型基金')}</option>)}</select></label><label>期間<select aria-label="資料期間" value={state.range} onChange={e=>change({range:e.target.value,start:e.target.value==='custom'?state.start:rangeStart(state.end,e.target.value),page:1})}>{dataset==='TaiwanStockHoldingSharesPer'&&<option value="52w">近52週</option>}<option value="day">分析當日</option><option value="3m">近三個月</option><option value="1y">近一年</option><option value="5y">近五年</option><option value="custom">自訂區間</option></select></label><label>從<input aria-label="資料起日" type="date" max={state.end} value={state.start} onChange={e=>change({start:e.target.value,range:'custom',page:1})}/></label><label>至<input aria-label="資料迄日" type="date" min={state.start} max={date} value={state.end} onChange={e=>change({end:e.target.value,range:'custom',page:1})}/></label></div>
 {d?.group==='券商分點'&&<label className="data-broker-field">指定分點代號<input aria-label="券商分點代號" placeholder="保留代號大小寫" value={state.broker} onChange={e=>change({broker:e.target.value,page:1})}/></label>}
 {dataset==='TaiwanStockActiveETFHolding'&&kind!=='etf'&&<label className="checkbox"><input type="checkbox" checked={state.reverse} onChange={e=>change({reverse:e.target.checked,page:1})}/>查看持有本股的主動式指數股票型基金</label>}
 <div className="data-status-line"><span>{state.start} — {state.end}</span>{!special&&<><span>正式來源資料 · {fmt(data?.total||0)} {isInstitutions?'日':'筆'}</span><span>版本 {data?.data_version||'—'}</span></>}{d?.market_wide&&<b>市場整體資訊，非此個股</b>}</div>
 {(message||summary.error)&&<p className={'notice '+(summary.error?'error':'')} role="status">{publicText(summary.error||message)}</p>}
 {dataset==='ownership'?<OwnershipView symbol={symbol} start={state.start} end={state.end} active={active}/>:dataset==='TaiwanStockHoldingSharesPer'?<HoldersView symbol={symbol} start={state.start} end={state.end} active={active}/>:summary.loading&&!data?<div className="loading-row">載入完整區間資料…</div>:!available?<div className="empty compact"><h3>{data?.status==='not_applicable'?'此標的不適用此項資料':'這個區間尚無資料'}</h3><p>{data?.status==='not_applicable'?'公司財務與指數股票型基金項目分開處理。':'已取得資料會自動顯示；缺漏不以零值替代。'}</p></div>:<>
 {isInstitutions&&d?<InstitutionsView summary={data!} d={d} symbol={symbol} end={state.end} details={state.details} page={state.page} onPage={page=>change({page})} expanded={state.expanded} onExpand={expanded=>change({expanded})}/>:isFinance&&d?<FinanceView d={d} rows={rows} search={state.search} onSearch={search=>change({search})} all={state.all} onAll={all=>change({all})}/>:<>
 {isBranches&&<BranchesView search={state.search} onSearch={search=>change({search})} ranks={data?.ranking||[]} broker={state.broker} onBroker={broker=>change({broker,page:1})}/>}
 {cardView&&d?<EventCards rows={rows} d={d} page={state.page} onPage={page=>change({page})} search={state.search} onSearch={search=>change({search,page:1})} expanded={state.expanded} onExpand={expanded=>change({expanded})} snapshot={state.category} onSnapshot={category=>change({category,page:1,expanded:''})}/>:duplicatePrice?<p className="data-caption">價格走勢請使用上方 K 線；此處保留{d?.name}的中文數值明細。</p>:data?.mode==='detail_only'?<p className="data-caption">逐筆／分鐘明細於下方展開查閱；價格圖請使用上方分時與分鐘 K 線。</p>:d&&<GenericTrend rows={rows} d={d} metric={state.metric} onMetric={metric=>change({metric})} category={state.category} onCategory={category=>change({category})}/>}
 </>}
 </>}
 {dataset!=='ownership'&&<div className="data-detail-actions"><button aria-expanded={state.details} onClick={()=>change({details:!state.details})}>{state.details?'收合':'展開'}{isInstitutions?'每日法人明細':'中文資料明細'}</button>{canManage&&<button disabled={busy||(!catalog.data?.sponsor_verified&&d?.tier!=='free')||data?.status==='not_applicable'} onClick={download}>{busy?'建立工作…':'補抓／更新此區間'}</button>}</div>}
 {state.details&&!isInstitutions&&d&&<div className="data-evidence"><h3>中文資料明細</h3>{detail.error&&<p className="notice error">{publicText(detail.error)}</p>}{detail.loading?<p>載入明細…</p>:<DataRows rows={detail.data?.items||[]} d={d}/>}<div className="pagination"><button disabled={state.page<=1} onClick={()=>change({page:state.page-1})}>上一頁</button><span>{detail.data?.page||state.page}／{detail.data?.total_pages||1} · {fmt(detail.data?.total||0)} 筆</span><button disabled={state.page>=(detail.data?.total_pages||1)} onClick={()=>change({page:state.page+1})}>下一頁</button></div></div>}
 <details className="data-definitions"><summary>資料口徑、來源與欄位定義</summary>{d?.note&&<p>{publicText(d.note)}</p>}<p>來源起始：{d?.since||'依實際保存資料'} · 更新：{publicText(d?.update_schedule)}</p>{d?.group==='財務與營收'&&<p>報表期別不是公告日期；此區為資料研究，是否可用於策略以公告證據判定。</p>}<dl className="dataset-definitions">{Object.entries(d?.display?.fields||{}).map(([key,f])=><div key={key}><dt>{f.label}{f.unit&&`（${f.unit}）`}</dt><dd>{f.description||'依來源欄位定義顯示，不跨項目混加。'}</dd></div>)}</dl></details>
 </section>
}
