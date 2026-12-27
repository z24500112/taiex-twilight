import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { useResource } from './DataHooks'
import type { ConfirmRequest } from './ConfirmDialog'
import { PineTemplates } from './PineTemplates'
import type { PineTemplate } from '../pine-templates'
import { pineTemplates } from '../pine-templates'

export interface PineDraft {
  name: string
  source: string
  import_path: string
}

type SavedScript = PineDraft & { id: number; revision: number }
export type ListedScript = Omit<SavedScript, 'source'> & { updated_at: string; shared_at?: string | null }
/** A script another member shares, as 他人分享 lists it. */
export type SharedScript = { id: number; name: string; import_path: string; owner: string; shared_at: string; updated_at: string }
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

  /** Shares one of the member's scripts with every member, or stops sharing it. */
  function share(item: ListedScript, shared: boolean) {
    void action(async signal => {
      await api('/pine-scripts/' + item.id + '/sharing', { method: 'PUT', signal, body: JSON.stringify({ shared }) })
      setMessage(shared ? '已分享「' + item.name + '」給全站會員，他們可以檢視並複製' : '已取消分享「' + item.name + '」，現在只有你看得到')
      void list.reload()
    })
  }

  /** Copies a script another member shares into the library; resolves to the copy's id. */
  async function copyShared(item: SharedScript): Promise<number | undefined> {
    let id: number | undefined
    await action(async signal => {
      const copied = await api<{ id: number; name: string }>('/shared/pine-scripts/' + item.id + '/copy', { method: 'POST', signal })
      id = copied.id
      setMessage('已複製「' + copied.name + '」到我的腳本庫')
      void list.reload()
    })
    return id
  }

  /** Keeps a copy of a ready indicator in the library; resolves to its id. */
  async function copyTemplate(template: PineTemplate, source: string): Promise<number | undefined> {
    let id: number | undefined
    await action(async signal => {
      const copied = await api<{ id: number }>('/pine-scripts', { method: 'POST', signal, body: JSON.stringify({ name: template.name, source, import_path: '' }) })
      id = copied.id
      setMessage('已複製「' + template.name + '」到我的腳本庫')
      void list.reload()
    })
    return id
  }

  return { saved, busy, message, dirty, renamed, items: list.data?.items ?? [], loading: list.loading, error: list.error, open, save, remove, share, copyShared, copyTemplate }
}

export type PineLibraryState = ReturnType<typeof usePineLibrary>

const stamp = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

export type PineLibraryTab = 'templates' | 'mine' | 'shared'

/** The lightbox listing every saved script by name, as TradingView's「開啟腳本」. */
export function PineLibraryDialog({ library, start, ready, onClose, onApply }: {
  library: PineLibraryState
  /** The page it opens on. */
  start: PineLibraryTab
  /** The chart can take a script now. */
  ready: boolean
  onClose: () => void
  onApply: (source: string) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  // 指標範本, 我的腳本, or 他人分享: what other members share.
  const [tab, setTab] = useState<PineLibraryTab>(start)
  const shared = useResource<{ items: SharedScript[] }>(tab === 'shared' ? '/shared/pine-scripts' : null)
  const [viewing, setViewing] = useState<{ id: number; source?: string; error?: string } | null>(null)
  useEffect(() => {
    const dialog = ref.current!, from = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => { dialog.close(); if (from?.isConnected) from.focus() }
  }, [])
  const shown = useMemo(() => {
    const words = query.trim().toLowerCase()
    return words ? library.items.filter(item => (item.name + ' ' + item.import_path).toLowerCase().includes(words)) : library.items
  }, [library.items, query])
  const sharedItems = shared.data?.items ?? []
  const sharedShown = useMemo(() => {
    const words = query.trim().toLowerCase()
    return words ? sharedItems.filter(item => (item.name + ' ' + item.import_path + ' ' + item.owner).toLowerCase().includes(words)) : sharedItems
  }, [sharedItems, query])
  async function view(item: SharedScript) {
    if (viewing?.id === item.id) { setViewing(null); return }
    setViewing({ id: item.id })
    try {
      const script = await api<{ source: string }>('/shared/pine-scripts/' + item.id)
      setViewing(current => current?.id === item.id ? { id: item.id, source: script.source } : current)
    } catch (e) {
      setViewing(current => current?.id === item.id ? { id: item.id, error: (e as Error).message } : current)
    }
  }
  async function copy(item: SharedScript) {
    const id = await library.copyShared(item)
    if (id) await open(id)
    else void shared.reload()
  }
  async function keep(template: PineTemplate, source: string) {
    const id = await library.copyTemplate(template, source)
    if (id) await open(id)
  }
  async function open(id: number | null, apply = false) {
    const source = await library.open(id)
    if (source === undefined) return
    if (apply) onApply(source)
    onClose()
  }
  return <dialog ref={ref} className="pine-library-dialog" aria-labelledby="pine-library-title"
    onCancel={e => { e.preventDefault(); onClose() }} onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}>
    <header>
      <h2 id="pine-library-title">{tab === 'templates' ? <>指標範本<span>{pineTemplates.length} 個</span></> : tab === 'mine' ? <>我的腳本庫<span>{library.items.length} 份</span></> : <>他人分享的腳本{shared.data && <span>{sharedItems.length} 份</span>}</>}</h2>
      <button onClick={onClose}>關閉</button>
    </header>
    <div className="pine-library-tabs" role="tablist" aria-label="腳本來源">
      <button role="tab" aria-selected={tab === 'templates'} className={tab === 'templates' ? 'active' : ''} onClick={() => setTab('templates')}>指標範本</button>
      <button role="tab" aria-selected={tab === 'mine'} className={tab === 'mine' ? 'active' : ''} onClick={() => setTab('mine')}>我的腳本</button>
      <button role="tab" aria-selected={tab === 'shared'} className={tab === 'shared' ? 'active' : ''} onClick={() => { setTab('shared'); void shared.reload() }}>他人分享</button>
    </div>
    <div className="pine-library-tools">
      <input type="search" aria-label={tab === 'templates' ? '搜尋範本' : '搜尋腳本名稱'} placeholder={tab === 'templates' ? '搜尋範本，例如 均線、KD、支撐' : '搜尋腳本名稱或匯入路徑'} value={query}
        onChange={e => setQuery(e.target.value)} autoFocus={library.items.length > 6}/>
      {tab === 'mine' && <button disabled={library.busy} onClick={() => void open(null)}>＋ 新腳本</button>}
    </div>
    {/* The box that scrolls is around the fieldset: Chrome cuts a fieldset off where it is to scroll itself. */}
    <div key={tab} className="pine-library-scroll">
    {tab === 'templates' && <PineTemplates query={query} busy={library.busy} ready={ready} onCopy={(template, source) => void keep(template, source)}
      onApply={(_, source) => { onApply(source); onClose() }}/>}
    {tab === 'shared' && <fieldset className="pine-library-list" aria-label="他人分享的腳本" disabled={library.busy}>
      <p className="pine-library-note">其他會員開啟分享的腳本。複製到我的腳本庫後就能修改、套用到圖表；之後原分享者修改或取消分享，都不影響你的那一份。</p>
      {shared.loading && !shared.data && <p>讀取中…</p>}
      {shared.error && <p className="pine-library-empty">{shared.error}</p>}
      {shared.data && !sharedItems.length && <p className="pine-library-empty">目前沒有其他會員分享的腳本。</p>}
      {sharedItems.length > 0 && !sharedShown.length && <p className="pine-library-empty">沒有符合「{query}」的腳本。</p>}
      {sharedShown.length > 0 && <ul>{sharedShown.map(item => <li key={item.id} className="pine-library-shared-row">
        <div className="pine-library-shared-main">
          <div className="pine-library-name">
            <b title={item.name}>{item.name}</b>
            <small><span>分享者：{item.owner}</span>
              {item.import_path && <span>函式庫 · {item.import_path}</span>}
              <time dateTime={item.updated_at}>更新於 {stamp.format(new Date(item.updated_at))}</time></small>
          </div>
          <div className="pine-library-row-actions">
            <button aria-expanded={viewing?.id === item.id} aria-label={'檢視 ' + item.name + ' 的原始碼'} onClick={() => void view(item)}>{viewing?.id === item.id ? '收合原始碼' : '檢視原始碼'}</button>
            <button aria-label={'複製 ' + item.name + ' 到我的腳本庫'} onClick={() => void copy(item)}>複製到我的腳本</button>
          </div>
        </div>
        {viewing?.id === item.id && (viewing.error ? <p className="pine-library-empty">{viewing.error}</p>
          : viewing.source == null ? <p className="pine-library-empty">讀取原始碼…</p>
          : <pre className="pine-library-source" tabIndex={0} aria-label={item.name + ' 的原始碼'}>{viewing.source}</pre>)}
      </li>)}</ul>}
    </fieldset>}
    {tab === 'mine' && <fieldset className="pine-library-list" disabled={library.busy}>
      <legend className="pine-library-hidden">已儲存的腳本</legend>
      {library.loading && !library.items.length && <p>讀取中…</p>}
      {!library.loading && !library.items.length && <p className="pine-library-empty">還沒有儲存的腳本。不會寫程式可以先到「指標範本」挑一個；自己寫的腳本，按編輯器下方的「儲存為新腳本」就會出現在這裡。</p>}
      {library.items.length > 0 && !shown.length && <p className="pine-library-empty">沒有符合「{query}」的腳本。</p>}
      {shown.length > 0 && <ul>{shown.map(item => {
        const current = library.saved?.id === item.id
        return <li key={item.id} aria-current={current || undefined}>
          <button className="pine-library-name" title={item.name} onClick={() => void open(item.id)}>
            <b>{item.name}</b>
            <small>{current && <em>編輯中{library.dirty ? '（有未儲存的修改）' : ''}</em>}
              {item.import_path && <span>函式庫 · {item.import_path}</span>}
              {item.shared_at && <span className="pine-library-shared">已分享給全站會員</span>}
              <time dateTime={item.updated_at}>更新於 {stamp.format(new Date(item.updated_at))}</time></small>
          </button>
          <div className="pine-library-row-actions">
            <button aria-label={'開啟 ' + item.name} onClick={() => void open(item.id)}>開啟</button>
            <button aria-pressed={!!item.shared_at} aria-label={(item.shared_at ? '取消分享 ' : '分享 ') + item.name} onClick={() => library.share(item, !item.shared_at)}>{item.shared_at ? '取消分享' : '分享'}</button>
            <button aria-label={'套用 ' + item.name + ' 到圖表'} onClick={() => void open(item.id, true)}>套用到圖表</button>
            <button className="danger" aria-label={'刪除 ' + item.name} onClick={() => library.remove(item)}>刪除</button>
          </div>
        </li>
      })}</ul>}
    </fieldset>}
    </div>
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
