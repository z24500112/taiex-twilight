import { useEffect, useRef, useState } from 'react'
import type { Row } from '../api'
import type { Condition } from '../conditions'
import { publicText } from '../display'
import { AdminOnly } from './AdminOnly'
import { useResource } from './DataHooks'
import { ExplanationTree } from './Strategies'

export type ScreeningSelection = { symbol: string; name: string; date: string; trigger: HTMLButtonElement }

export function ScreeningDetailDialog({ run, selection, condition, fields, onClose, openStock }: {
  run: number; selection: ScreeningSelection; condition?: Condition; fields: Row[]
  onClose: () => void; openStock: (symbol: string, date: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [showSources, setShowSources] = useState(false)
  const { symbol, name, date, trigger } = selection
  const path = `/screening-runs/${run}/results/${encodeURIComponent(symbol)}?${new URLSearchParams({date})}`
  const { data, error } = useResource<Row>(path, 0, String(attempt))

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => {
      el.close()
      if (trigger.isConnected) trigger.focus({preventScroll: true})
    }
  }, [trigger])

  return <dialog ref={dialog} className="screening-detail" aria-labelledby="screening-detail-title"
    onCancel={e => { e.preventDefault(); onClose() }} onClick={e => { if (e.target === e.currentTarget) onClose() }}>
    <header>
      <div><h2 id="screening-detail-title">{symbol} {name} · 逐條判斷</h2><time dateTime={date}>{date}</time></div>
      <button type="button" autoFocus onClick={onClose}>關閉明細</button>
    </header>
    <div className="screening-detail-body">
      {error ? <div role="alert"><p>無法載入逐條判斷。{publicText(error)}</p>
        <button type="button" onClick={() => setAttempt(n => n + 1)}>重新載入</button></div>
        : !data ? <p role="status">載入逐條判斷中…</p> : <div className="screening-explanation">
          {data.explanation ? <ExplanationTree value={data.explanation} condition={condition} fields={fields}/>
            : <p>這筆結果未保存逐條判斷明細。</p>}
          {!!data.missing?.length && <p>{publicText(data.missing.join('；'))}</p>}
          <AdminOnly><small>算法 {data.engine_version} · 計算於 {data.evaluated_at}</small>
            <details onToggle={e => setShowSources(e.currentTarget.open)}><summary>來源與資料版本</summary>
              {showSources && <pre className="condition-preview">{publicText(JSON.stringify({sources:data.sources,revisions:data.revisions}, null, 2))}</pre>}
            </details>
          </AdminOnly>
        </div>}
    </div>
    <footer><button type="button" onClick={() => { onClose(); openStock(symbol, date) }}>開啟個股研究</button></footer>
  </dialog>
}
