import {useManageData} from './Membership'
import {useResource} from './DataHooks'
import {useState} from 'react'
import {post,labels,yearsAgo,today} from '../api'
import {publicText} from '../display'
import type {Dataset} from './DataExplorer'
export function DatasetCenter() {
 const canManage=useManageData()
  const catalog = useResource('/datasets'), coverage = useResource('/realtime/status', 15000)
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false)
  async function backfill() { setBusy(true); try { const result = await post('/jobs', { kind: 'datasets', params: { start: yearsAgo(), end: today(), datasets: catalog.data.items.filter((d: Dataset) => !d.on_demand).map((d: Dataset) => d.id) } }); setMessage(`五年擴充資料補抓工作 #${result.job_id} 已建立。`) } catch (e) { setMessage((e as Error).message) } finally { setBusy(false) } }
  return <section className="panel sponsor-center"><div className="panel-header"><div><h2>資料集目錄</h2><p>{catalog.data?.items?.length || '—'} 種台股與 ETF 資料集 · 明細按需 · 分時採樣保存 90 天</p></div><span className="badge">{catalog.data?.sponsor_verified ? '資料連線已驗證' : '待付費連線驗證'}</span></div><div className="panel-body"><p>{publicText(coverage.data?.message) || '等待收集服務'}</p>{canManage&&<button disabled={busy || !catalog.data?.sponsor_verified} onClick={backfill}>{busy ? '建立工作…' : '補抓近五年擴充資料'}</button>}{message && <p className="notice">{publicText(message)}</p>}<details><summary>檢視資料集與實際驗證狀態</summary><div className="table-scroll"><table><thead><tr><th>資料集</th><th>類別</th><th>權限</th><th>方式</th><th>驗證</th></tr></thead><tbody>{catalog.data?.items?.map((d: Dataset) => <tr key={d.id}><td>{d.name.replace(/ETF/g,'指數股票型基金')}</td><td>{d.group}</td><td>{d.tier==='free'?'一般資料':'訂閱資料'}</td><td>{d.on_demand ? '按需' : '歷史＋排程'}</td><td>{catalog.data?.capabilities?.[d.id]?.status === 'verified' ? '已實測' : labels[catalog.data?.capabilities?.[d.id]?.status] || '待實際下載驗證'}</td></tr>)}</tbody></table></div></details></div></section>
}
