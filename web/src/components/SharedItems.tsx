import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { api, post, type Row } from '../api'
import { useResource } from './DataHooks'
import { useConfirm } from './ConfirmDialog'
import './WatchlistImport.css'
import './SharedItems.css'

// Sharing a 選股範本 or 策略: the owner switches sharing on for every member,
// or deletes the item; other members see what is shared, with the sharer's
// username, and copy it into their own to use it.

export type SharedKind = 'screeners' | 'strategies'

const stamp = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
export const sharedTime = (value?: string | null) => value ? stamp.format(new Date(value)) : ''

/** The member's own saved 範本 or 策略: share it with every member, or delete it. */
export function OwnItemTools({ kind, item, noun, deleteNote, shareNote, onChanged, onDeleted }: {
  kind: SharedKind
  item: Row
  /** 範本 or 策略 */
  noun: string
  deleteNote: ReactNode
  /** What sharing gives away beyond the item itself: said and agreed to first. */
  shareNote?: ReactNode
  onChanged: () => void
  onDeleted: (name: string) => void
}) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(''), [ask, confirmDialog] = useConfirm()
  // The switch turns at once, and back if the server refuses.
  const [shared, setShared] = useState(!!item.shared_at)
  useEffect(() => setShared(!!item.shared_at), [item.id, item.shared_at])
  useEffect(() => setMessage(''), [item.id])
  async function share(next: boolean) {
    if (next && shareNote && !await ask({ title: `分享「${item.name}」？`, message: shareNote, confirm: '分享給全站會員' })) return
    setShared(next); setBusy(true); setMessage('')
    try {
      await post(`/${kind}/${item.id}/sharing`, { shared: next }, 'PUT')
      onChanged()
      setMessage(next ? `已分享給全站會員，他們可以檢視並複製「${item.name}」` : `已取消分享，現在只有你看得到「${item.name}」`)
    } catch (e) { setShared(!next); setMessage((e as Error).message) } finally { setBusy(false) }
  }
  async function remove() {
    if (!await ask({ title: `刪除「${item.name}」？`, message: deleteNote, confirm: '刪除', danger: true })) return
    setBusy(true); setMessage('')
    try { await api(`/${kind}/${item.id}`, { method: 'DELETE' }); setBusy(false); onDeleted(item.name) }
    catch (e) { setMessage((e as Error).message); setBusy(false) }
  }
  return <div className="share-tools" role="group" aria-label={`${noun}分享與刪除`}>
    <label className="share-switch"><input type="checkbox" checked={shared} disabled={busy} onChange={e => void share(e.target.checked)}/>分享給全站會員</label>
    <span className="share-state">{shared ? (item.shared_at ? `已分享（${sharedTime(item.shared_at)} 起）` : '已分享') : '未分享，只有你看得到'}</span>
    <button type="button" className="share-delete" disabled={busy} onClick={() => void remove()}>刪除{noun}</button>
    {message && <p role="status" className="share-message">{message}</p>}
    {confirmDialog}
  </div>
}

/** 他人分享: what other members share, opened from the list of the member's own. */
export function SharedButton({ kind, noun, summary, onCopied }: {
  kind: SharedKind
  noun: string
  /** What an item holds, shown when it is opened. */
  summary: (item: Row) => ReactNode
  /** The copy now in the member's own list. */
  onCopied: (id: number, name: string) => void
}) {
  const list = useResource<{ items: Row[] }>(`/shared/${kind}`)
  const [open, setOpen] = useState(false)
  const count = list.data?.items.length
  return <>
    <button type="button" className="shared-open" aria-haspopup="dialog" onClick={() => { setOpen(true); void list.reload() }}>
      他人分享{count != null ? `（${count}）` : ''}
    </button>
    {/* The dialog goes under <body>: inside the list of the member's own items it would take that list's button styles. */}
    {open && createPortal(<SharedDialog kind={kind} noun={noun} list={list} summary={summary} onClose={() => setOpen(false)}
      onCopied={(id, name) => { setOpen(false); onCopied(id, name) }}/>, document.body)}
  </>
}

function SharedDialog({ kind, noun, list, summary, onClose, onCopied }: {
  kind: SharedKind
  noun: string
  list: ReturnType<typeof useResource<{ items: Row[] }>>
  summary: (item: Row) => ReactNode
  onClose: () => void
  onCopied: (id: number, name: string) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => {
    const dialog = ref.current!, from = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => { dialog.close(); if (from?.isConnected) from.focus() }
  }, [])
  async function copy(item: Row) {
    setBusy(true); setError('')
    try { const copied = await post(`/shared/${kind}/${item.id}/copy`); onCopied(copied.id, copied.name) }
    catch (e) { setError((e as Error).message); void list.reload() }
    finally { setBusy(false) }
  }
  const items = list.data?.items || []
  return <dialog ref={ref} className="watch-import shared-dialog" aria-labelledby={`shared-${kind}-title`}
    onCancel={e => { e.preventDefault(); onClose() }}>
    <header>
      <div><h2 id={`shared-${kind}-title`}>他人分享的{noun}</h2><p>其他會員開啟分享的{noun}。複製一份到你的清單後就能修改、使用，之後原分享者修改或取消分享都不影響你的那一份。</p></div>
      <button type="button" onClick={onClose}>關閉</button>
    </header>
    <div className="watch-import-body">
      {list.loading && !list.data && <p>讀取中…</p>}
      {list.error && <p role="alert">{list.error}</p>}
      {list.data && !items.length && <p className="shared-empty">目前沒有其他會員分享的{noun}。</p>}
      {items.length > 0 && <ul className="shared-list">{items.map(item => <li key={item.id}>
        <div className="shared-head">
          <b>{item.name}</b>
          <small>分享者：{item.owner} · 分享於 {sharedTime(item.shared_at)} · 更新於 {sharedTime(item.updated_at)}</small>
        </div>
        <details><summary>查看內容</summary><div className="shared-summary">{summary(item)}</div></details>
        <button type="button" className="primary" disabled={busy} onClick={() => void copy(item)}>複製到我的{noun}</button>
      </li>)}</ul>}
      {error && <p role="alert" className="shared-error">{error}</p>}
    </div>
  </dialog>
}
