import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useResource } from './DataHooks'

export interface PineDraft {
  name: string
  source: string
  import_path: string
}

type SavedScript = PineDraft & { id: number; revision: number }
export const initialPineDraft: PineDraft = {
  name: '20 期均線',
  source: '//@version=6\nindicator("20 期均線", overlay=true)\nlength = input.int(20, "期數", minval=1)\nplot(ta.sma(close, length), color=color.orange, linewidth=2)',
  import_path: '',
}

export function PineLibrary({ draft, setDraft, onDirty }: {
  draft: PineDraft
  setDraft: (draft: PineDraft) => void
  onDirty: (dirty: boolean) => void
}) {
  const [saved, setSaved] = useState<SavedScript | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const library = useResource<{ items: Omit<SavedScript, 'source'>[] }>('/pine-scripts')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const original = saved || initialPineDraft
  const dirty = draft.name !== original.name || draft.source !== original.source || draft.import_path !== original.import_path
  useEffect(() => onDirty(dirty), [dirty, onDirty])

  async function action(work: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setMessage('')
    try { await work(controller.signal) }
    catch (e) { if (!controller.signal.aborted) setMessage((e as Error).message) }
    finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  function open(id: number) {
    if (dirty && !window.confirm('捨棄尚未儲存的編輯？')) return
    void action(async signal => {
      const script = id ? await api<SavedScript>('/pine-scripts/' + id, { signal }) : null
      setSaved(script)
      setDraft(script || { ...initialPineDraft })
    })
  }

  function save(copy: boolean) {
    const update = !copy && saved
    void action(async signal => {
      const value = await api<SavedScript>(update ? '/pine-scripts/' + update.id : '/pine-scripts', {
        method: update ? 'PUT' : 'POST', signal,
        body: JSON.stringify({ name: draft.name, source: draft.source, import_path: draft.import_path,
          ...(update && { revision: update.revision }) }),
      })
      // Keep edits made in the source editor while the save was in flight.
      setSaved(value)
      setMessage('已儲存到我的腳本庫')
      void library.reload()
    })
  }

  function remove() {
    if (!saved || !window.confirm('刪除「' + saved.name + '」？')) return
    void action(async signal => {
      await api('/pine-scripts/' + saved.id, { method: 'DELETE', signal })
      setSaved(null)
      setMessage('腳本已刪除，原始碼仍保留在編輯器。')
      void library.reload()
    })
  }

  return <fieldset className="pine-library" disabled={busy}>
    <legend>我的腳本庫</legend>
    <select aria-label="開啟已儲存的腳本" value={saved?.id || ''} onChange={e => open(Number(e.target.value))}>
      <option value="">新草稿</option>
      {library.data?.items.map(item => <option key={item.id} value={item.id}>{item.name}{item.import_path && ' · ' + item.import_path}</option>)}
    </select>
    <label>腳本名稱<input value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}/></label>
    <details open={draft.import_path ? true : undefined}><summary>存為可匯入的函式庫</summary>
      <label>匯入路徑<input value={draft.import_path} placeholder="作者/函式庫/版本" onChange={e => setDraft({ ...draft, import_path: e.target.value })}/></label>
    </details>
    <div className="pine-actions"><button disabled={!draft.name.trim() || !draft.source.trim()} onClick={() => save(false)}>儲存腳本</button>
      {saved && <><button onClick={() => save(true)}>另存新檔</button><button onClick={remove}>刪除</button></>}
    </div>
    {(message || library.error) && <p role="status">{message || library.error}</p>}
  </fieldset>
}
