// The administrators' choices of the engine that calculates Pine scripts: the
// original one, or the faster one written in Rust. The notifications run it on
// the server, the stock page in the browser; each has its own choice.
import {useEffect, useState, type ReactNode} from 'react'
import {api, post, fmt, timeText, type Row} from '../api'
import {canSuspend} from '../pine-wasm'
import './PineEngineSettings.css'

type Choice = [engine: string, name: string, text: string]
const span = (from: string, to: string) => {
  const minutes = Math.round((Date.parse(to)-Date.parse(from))/60_000)
  return minutes < 60 ? `${minutes} 分鐘` : `${Math.floor(minutes/60)} 小時 ${minutes%60} 分鐘`
}

function EngineChoice({path, title, about, choices, saved, notify, notice, note}: {path: string; title: string; about: string; choices: Choice[]
  saved: string; notify?: (s: string) => void; notice(data: Row): ReactNode; note?(data: Row): ReactNode}) {
  const [data, setData] = useState<Row | null>(null), [engine, setEngine] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const apply = (r: Row) => { setData(r); setEngine(r.engine) }
  useEffect(() => { api(path).then(apply).catch(e => setError(e.message)) }, [path])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      apply(await post(path, {engine}, 'PUT'))
      notify?.(saved)
    } catch (e) { setError('沒有儲存：'+(e as Error).message) } finally { setBusy(false) }
  }
  return <section className="panel pine-engine">
    <div className="panel-header"><div><h2>{title}</h2><p>{about}</p></div></div>
    <form className="panel-body" onSubmit={save}>
      {data && notice(data)}
      <fieldset disabled={!data || busy}><legend>{title}</legend>
        {choices.map(([id, name, text]) => <label key={id} className={engine === id ? 'selected' : ''}>
          <input type="radio" name={path} value={id} checked={engine === id} onChange={() => setEngine(id)}/>
          <span><b>{name}{data?.engine === id && <em>目前使用</em>}</b><small>{text}</small></span>
        </label>)}
      </fieldset>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="form-actions"><button className="primary" disabled={busy || !data || engine === data.engine}>{busy ? '儲存中…' : '儲存設定'}</button></div>
      {data && note?.(data)}
      {data?.updated_at && <p className="small-note">上次變更 {timeText(data.updated_at)}</p>}
    </form>
  </section>
}

export function PineEngineSettings({notify}: {notify?: (s: string) => void}) {
  return <EngineChoice path="/admin/pine-engine" title="腳本通知引擎" notify={notify}
    about="選擇「腳本通知」用哪一個引擎計算，變更從下一檔股票開始生效"
    choices={[
      ['javascript', '原本的引擎', '速度較慢。'],
      ['rust', 'Rust 引擎', '速度快很多；還不支援的寫法會自動改用原本的引擎計算。'],
    ]}
    saved="腳本通知引擎已儲存，從下一檔股票開始生效"
    notice={data => <>
      {!data.alive && <p className="notice"><span>腳本通知服務目前沒有回應，恢復後會照這裡的設定執行。</span></p>}
      {data.alive && !data.installed && <p className="notice"><span>目前的腳本通知服務沒有安裝 Rust 引擎，一律用原本的引擎。</span></p>}
    </>}
    note={({last}) => last && <p className="small-note">最近一次全市場執行 {last.date}：{fmt(last.done)} 檔，{last.rust > 0 ? `${fmt(last.rust)} 檔用 Rust 引擎` : '都用原本的引擎'}，共 {span(last.started_at, last.completed_at)}</p>}/>
}

export function PineChartEngineSettings({notify}: {notify?: (s: string) => void}) {
  return <EngineChoice path="/admin/pine-chart-engine" title="進階分析引擎" notify={notify}
    about="選擇個股頁「進階分析」用哪一個引擎計算腳本，所有會員重新整理網頁後生效"
    choices={[
      ['javascript', '原本的引擎', '所有瀏覽器都能用，大型腳本要等比較久。'],
      ['rust', 'Rust 引擎', '大型腳本快約 10 倍；還不支援的寫法與較舊的瀏覽器會自動改用原本的引擎。'],
    ]}
    saved="進階分析引擎已儲存，重新整理網頁後生效"
    notice={data => <>
      {!data.installed && <p className="notice"><span>這個版本的網站沒有附上 Rust 引擎，一律用原本的引擎。</span></p>}
      {data.installed && !canSuspend() && <p className="notice"><span>你現在用的瀏覽器太舊，會一律用原本的引擎。Chrome 與 Edge 要 137 版、Firefox 153 版、Safari 27 版以上。</span></p>}
    </>}/>
}
