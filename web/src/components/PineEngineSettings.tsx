// The administrators' choice of the engine that calculates the Pine script
// notifications: the original one, or the faster one written in Rust.
import {useEffect, useState} from 'react'
import {api, post, fmt, timeText, type Row} from '../api'
import './PineEngineSettings.css'

const modes: [string, string, string][] = [
  ['auto', '自動（建議）', '和原本引擎逐檔比對過、結果相同的腳本用 Rust；修改過或還沒比對的腳本用原本的引擎。'],
  ['javascript', '只用原本的引擎', '所有腳本都用原本的引擎。速度較慢，Rust 引擎有狀況時可以先切到這裡。'],
  ['rust', '全部優先用 Rust', '還沒比對過的腳本也先用 Rust。少數寫法的結果可能與原本的引擎不同。'],
]
const span = (from?: string, to?: string) => {
  const minutes = Math.round((Date.parse(to ?? '')-Date.parse(from ?? ''))/60_000)
  return !Number.isFinite(minutes) ? '' : minutes < 60 ? `${minutes} 分鐘` : `${Math.floor(minutes/60)} 小時 ${minutes%60} 分鐘`
}

export function PineEngineSettings({notify}: {notify?: (s: string) => void}) {
  const [data, setData] = useState<Row | null>(null), [mode, setMode] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const apply = (r: Row) => { setData(r); setMode(r.mode) }
  useEffect(() => { api('/admin/pine-engine').then(apply).catch(e => setError(e.message)) }, [])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      apply(await post('/admin/pine-engine', {mode}, 'PUT'))
      notify?.('腳本通知引擎已儲存，從下一檔股票開始生效')
    } catch (e) { setError('沒有儲存：'+(e as Error).message) } finally { setBusy(false) }
  }
  const last = data?.last, scripts = data?.scripts
  return <section className="panel pine-engine">
    <div className="panel-header"><div><h2>腳本通知引擎</h2><p>選擇「腳本通知」用哪一個引擎計算 Pine 腳本</p></div></div>
    <form className="panel-body" onSubmit={save}>
      {data && !data.alive && <p className="notice"><span>腳本通知服務目前沒有回應；儲存後，服務恢復時就會照新的設定執行。</span></p>}
      {data?.alive && !data.rust && <p className="notice"><span>目前的腳本通知服務沒有安裝 Rust 引擎，所有腳本都用原本的引擎。</span></p>}
      <fieldset disabled={!data || busy}><legend className="sr-only">腳本通知引擎</legend>
        {modes.map(([id, name, text]) => <label key={id} className={mode === id ? 'selected' : ''}>
          <input type="radio" name="pine-engine" value={id} checked={mode === id} onChange={() => setMode(id)}/>
          <span><b>{name}{data?.mode === id && <em>目前使用</em>}</b><small>{text}</small></span>
        </label>)}
      </fieldset>
      <p className="small-note">不論選哪一項，Rust 引擎不支援或計算失敗的股票，都會自動改用原本的引擎重算。變更從下一檔股票開始生效，不必重新啟動。</p>
      {data && <dl>
        <div><dt>啟用中的腳本</dt><dd>{fmt(scripts.enabled)} 支，其中 {fmt(scripts.enabled_compared)} 支已比對相同</dd></div>
        {last && <div><dt>最近一次執行</dt><dd>{last.date}：{fmt(last.done)} 檔，{fmt(last.rust)} 檔用 Rust、{fmt(last.done-last.rust)} 檔用原本的引擎，共 {span(last.started_at, last.completed_at)}</dd></div>}
        {data.rust && <div><dt>Rust 引擎版本</dt><dd>{data.rust}</dd></div>}
      </dl>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="form-actions"><button className="primary" disabled={busy || !data || mode === data.mode}>{busy ? '儲存中…' : '儲存設定'}</button></div>
      {data?.updated_at && <p className="small-note">上次變更 {timeText(data.updated_at)}</p>}
    </form>
  </section>
}
