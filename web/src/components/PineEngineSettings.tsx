// The administrators' choice of the engine that calculates the Pine script
// notifications: the original one, or the faster one written in Rust.
import {useEffect, useState} from 'react'
import {api, post, fmt, timeText, type Row} from '../api'
import './PineEngineSettings.css'

const engines: [string, string, string][] = [
  ['javascript', '原本的引擎', '與個股頁相同的引擎，速度較慢。'],
  ['rust', 'Rust 引擎', '速度快約 5～8 倍；還不支援的寫法會自動改用原本的引擎計算。'],
]
const span = (from: string, to: string) => {
  const minutes = Math.round((Date.parse(to)-Date.parse(from))/60_000)
  return minutes < 60 ? `${minutes} 分鐘` : `${Math.floor(minutes/60)} 小時 ${minutes%60} 分鐘`
}

export function PineEngineSettings({notify}: {notify?: (s: string) => void}) {
  const [data, setData] = useState<Row | null>(null), [engine, setEngine] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const apply = (r: Row) => { setData(r); setEngine(r.engine) }
  useEffect(() => { api('/admin/pine-engine').then(apply).catch(e => setError(e.message)) }, [])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      apply(await post('/admin/pine-engine', {engine}, 'PUT'))
      notify?.('腳本通知引擎已儲存，從下一檔股票開始生效')
    } catch (e) { setError('沒有儲存：'+(e as Error).message) } finally { setBusy(false) }
  }
  const last = data?.last
  return <section className="panel pine-engine">
    <div className="panel-header"><div><h2>腳本通知引擎</h2><p>選擇「腳本通知」用哪一個引擎計算，變更從下一檔股票開始生效</p></div></div>
    <form className="panel-body" onSubmit={save}>
      {data && !data.alive && <p className="notice"><span>腳本通知服務目前沒有回應，恢復後會照這裡的設定執行。</span></p>}
      {data?.alive && !data.installed && <p className="notice"><span>目前的腳本通知服務沒有安裝 Rust 引擎，一律用原本的引擎。</span></p>}
      <fieldset disabled={!data || busy}><legend>腳本通知引擎</legend>
        {engines.map(([id, name, text]) => <label key={id} className={engine === id ? 'selected' : ''}>
          <input type="radio" name="pine-engine" value={id} checked={engine === id} onChange={() => setEngine(id)}/>
          <span><b>{name}{data?.engine === id && <em>目前使用</em>}</b><small>{text}</small></span>
        </label>)}
      </fieldset>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="form-actions"><button className="primary" disabled={busy || !data || engine === data.engine}>{busy ? '儲存中…' : '儲存設定'}</button></div>
      {last && <p className="small-note">最近一次全市場執行 {last.date}：{fmt(last.done)} 檔，{last.rust > 0 ? `${fmt(last.rust)} 檔用 Rust 引擎` : '都用原本的引擎'}，共 {span(last.started_at, last.completed_at)}</p>}
      {data?.updated_at && <p className="small-note">上次變更 {timeText(data.updated_at)}</p>}
    </form>
  </section>
}
