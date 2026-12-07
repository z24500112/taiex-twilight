import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { useResource } from './DataHooks'
import type { ConfirmRequest } from './ConfirmDialog'

export interface PineDraft {
  name: string
  source: string
  import_path: string
}

type SavedScript = PineDraft & { id: number; revision: number }
export type ListedScript = Omit<SavedScript, 'source'> & { updated_at: string }
export const initialPineDraft: PineDraft = {
  name: '20 期均線',
  source: '//@version=6\nindicator("20 期均線", overlay=true)\nlength = input.int(20, "期數", minval=1)\nplot(ta.sma(close, length), color=color.orange, linewidth=2)',
  import_path: '',
}

/** The script library of the signed-in member: what the editor holds, and
 *  every saved script. Saving never renames a script by surprise: a script
 *  whose name was changed is saved as a new one unless renaming is asked. */
export function usePineLibrary(draft: PineDraft, setDraft: (draft: PineDraft) => void, onDirty: (dirty: boolean) => void,
  ask: (request: ConfirmRequest) => Promise<boolean>) {
  const [saved, setSaved] = useState<SavedScript | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const list = useResource<{ items: ListedScript[] }>('/pine-scripts')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const original = saved || initialPineDraft
  const dirty = draft.name !== original.name || draft.source !== original.source || draft.import_path !== original.import_path
  const renamed = !!saved && draft.name.trim() !== saved.name
  useEffect(() => onDirty(dirty), [dirty, onDirty])

  async function action(work: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return false
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setMessage('')
    try { await work(controller.signal); return true }
    catch (e) { if (!controller.signal.aborted) setMessage((e as Error).message); return false }
    finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  /** Opens a saved script, or a new draft for null, in the editor. Resolves
   *  to the opened source, or undefined when the member keeps the edits. */
  async function open(id: number | null): Promise<string | undefined> {
    if (dirty && !await ask({ title: '捨棄尚未儲存的修改？', message: '編輯器有尚未儲存的修改，開啟後會遺失。', confirm: '捨棄並開啟', danger: true })) return undefined
    let source: string | undefined
    const done = await action(async signal => {
      const script = id ? await api<SavedScript>('/pine-scripts/' + id, { signal }) : null
      setSaved(script)
      const next = script || { ...initialPineDraft }
      setDraft(next)
      source = next.source
    })
    return done ? source : undefined
  }

  /** update: overwrite the open script (renaming it if the name changed);
   *  copy: save the editor as a new script. */
  function save(mode: 'update' | 'copy') {
    const update = mode === 'update' && saved
    void action(async signal => {
      const value = await api<SavedScript>(update ? '/pine-scripts/' + update.id : '/pine-scripts', {
        method: update ? 'PUT' : 'POST', signal,
        body: JSON.stringify({ name: draft.name.trim(), source: draft.source, import_path: draft.import_path,
          ...(update && { revision: update.revision }) }),
      })
      // Keep edits made in the source editor while the save was in flight.
      setSaved(value)
      setMessage(update ? '已儲存到我的腳本庫' : '已另存為新腳本，儲存在我的腳本庫')
      void list.reload()
    })
  }

  async function remove(item: ListedScript) {
    if (!await ask({ title: '刪除「' + item.name + '」？', message: '刪除後無法復原。', confirm: '刪除', danger: true })) return
    void action(async signal => {
      await api('/pine-scripts/' + item.id, { method: 'DELETE', signal })
      if (saved?.id === item.id) {
        setSaved(null)
        setMessage('腳本已刪除，原始碼仍保留在編輯器。')
      } else setMessage('已刪除「' + item.name + '」')
      void list.reload()
    })
  }

  return { saved, busy, message, dirty, renamed, items: list.data?.items ?? [], loading: list.loading, error: list.error, open, save, remove }
}

export type PineLibraryState = ReturnType<typeof usePineLibrary>

const stamp = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

/** The lightbox listing every saved script by name, as TradingView's「開啟腳本」. */
export function PineLibraryDialog({ library, onClose, onApply }: {
  library: PineLibraryState
  onClose: () => void
  onApply: (source: string) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  useEffect(() => {
    const dialog = ref.current!, from = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => { dialog.close(); if (from?.isConnected) from.focus() }
  }, [])
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase()
    return words ? library.items.filter(item => (item.name + ' ' + item.import_path).toLowerCase().includes(words)) : library.items
  }, [library.items, query])
  async function open(id: number | null, apply = false) {
    const source = await library.open(id)
    if (source === undefined) return
    if (apply) onApply(source)
    onClose()
  }
  return <dialog ref={ref} className="pine-library-dialog" aria-labelledby="pine-library-title"
    onCancel={e => { e.preventDefault(); onClose() }} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}>
    <header>
      <h2 id="pine-library-title">我的腳本庫<span>{library.items.length} 份</span></h2>
      <button onClick={onClose}>關閉</button>
    </header>
    <div className="pine-library-tools">
      <input type="search" aria-label="搜尋腳本名稱" placeholder="搜尋腳本名稱或匯入路徑" value={query}
        onChange={e => setQuery(e.target.value)} autoFocus={library.items.length > 6}/>
      <button disabled={library.busy} onClick={() => void open(null)}>＋ 新腳本</button>
    </div>
    <fieldset className="pine-library-list" disabled={library.busy}>
      <legend className="pine-library-hidden">已儲存的腳本</legend>
      {library.loading && !library.items.length && <p>讀取中…</p>}
      {!library.loading && !library.items.length && <p className="pine-library-empty">還沒有儲存的腳本。在編輯器寫好腳本後，按「儲存為新腳本」就會出現在這裡。</p>}
      {library.items.length > 0 && !shown.length && <p className="pine-library-empty">沒有符合「{query}」的腳本。</p>}
      {shown.length > 0 && <ul>{shown.map(item => {
        const current = library.saved?.id === item.id
        return <li key={item.id} aria-current={current || undefined}>
          <button className="pine-library-name" title={item.name} onClick={() => void open(item.id)}>
            <b>{item.name}</b>
            <small>{current && <em>編輯中{library.dirty ? '（有未儲存的修改）' : ''}</em>}
              {item.import_path && <span>函式庫 · {item.import_path}</span>}
              <time dateTime={item.updated_at}>更新於 {stamp.format(new Date(item.updated_at))}</time></small>
          </button>
          <div className="pine-library-row-actions">
            <button aria-label={'開啟 ' + item.name} onClick={() => void open(item.id)}>開啟</button>
            <button aria-label={'套用 ' + item.name + ' 到圖表'} onClick={() => void open(item.id, true)}>套用到圖表</button>
            <button className="danger" aria-label={'刪除 ' + item.name} onClick={() => library.remove(item)}>刪除</button>
          </div>
        </li>
      })}</ul>}
    </fieldset>
    {(library.message || library.error) && <p className="pine-library-status" role="status">{library.message || library.error}</p>}
  </dialog>
}

/** Under the code editor: what the editor holds, its name, and saving. */
export function PineSaveBar({ library, draft, setDraft, onBrowse }: {
  library: PineLibraryState
  draft: PineDraft
  setDraft: (draft: PineDraft) => void
  onBrowse: () => void
}) {
  const { saved, busy, dirty, renamed } = library
  const ready = !!draft.name.trim() && !!draft.source.trim()
  return <fieldset className="pine-library" disabled={busy}>
    <legend>我的腳本庫</legend>
    <p className="pine-library-current">
      {saved ? <>目前開啟：<b>{saved.name}</b>{dirty ? '（有未儲存的修改）' : ''}</> : '目前是新腳本，尚未儲存'}
      <button onClick={onBrowse}>瀏覽全部腳本（{library.items.length}）</button>
    </p>
    <label>腳本名稱<input value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}/></label>
    <details open={draft.import_path ? true : undefined}><summary>存為可匯入的函式庫</summary>
      <label>匯入路徑<input value={draft.import_path} placeholder="作者/函式庫/版本" onChange={e => setDraft({ ...draft, import_path: e.target.value })}/></label>
    </details>
    <div className="pine-actions">
      {!saved && <button disabled={!ready} onClick={() => library.save('copy')}>儲存為新腳本</button>}
      {saved && !renamed && <><button disabled={!ready || !dirty} onClick={() => library.save('update')}>儲存變更</button>
        <button disabled={!ready} onClick={() => library.save('copy')}>另存新腳本</button></>}
      {saved && renamed && <><button disabled={!ready} onClick={() => library.save('copy')}>另存為新腳本</button>
        <button disabled={!ready} onClick={() => library.save('update')}>改名並儲存（取代「{saved.name}」）</button></>}
    </div>
    {library.message && <p role="status">{library.message}</p>}
  </fieldset>
}
