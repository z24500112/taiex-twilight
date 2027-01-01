import { useEffect, useRef, useState, type ReactNode } from 'react'
import { fmt, post, timeText } from '../api'
import { publicText } from '../display'
import { deliverySource, taskAction, type NotifyDelivery, type NotifyTask } from '../notifications'
import { useResource } from './DataHooks'
import './NotifyDrawer.css'

/** Marks pushes read (user, 2026-12-21: "通知歷史沒辦法已讀通知"): the ones
 *  named, or all. The top bar's count and the open lists refresh on the
 *  'notify-read' event. */
export async function markNotifyRead(body: { ids?: number[]; all?: boolean }): Promise<{ unread: number }> {
  const out = await post('/notify/deliveries/read', body)
  window.dispatchEvent(new Event('notify-read'))
  return out
}

/** The top bar's 通知歷史 (user, 2026-12-19): the latest pushes in a panel on
 *  the right, each opening its full list on 通知設定's 通知紀錄, or a finished
 *  task's result. A push this
 *  browser receives while it is open shows at once. Unread pushes stand out;
 *  opening one reads it, 全部標為已讀 reads them all (2026-12-21). */
export function NotifyDrawer({ onClose, onOpen, onTask, onSettings, icon }: {
  onClose: () => void; onOpen: (id: number) => void; onTask: (task: NotifyTask) => void; onSettings: () => void; icon: (name: string, size?: number) => ReactNode
}) {
  const list = useResource<{ items: NotifyDelivery[]; today: number; unread: number }>('/notify/deliveries', 30000)
  const heading = useRef<HTMLHeadingElement>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])
  const reload = list.reload
  useEffect(() => {
    const read = () => void reload()
    window.addEventListener('notify-read', read)
    if (!('serviceWorker' in navigator)) return () => window.removeEventListener('notify-read', read)
    const arrived = (event: MessageEvent) => { if (event.data?.type === 'notify-received') void reload() }
    navigator.serviceWorker.addEventListener('message', arrived)
    return () => { window.removeEventListener('notify-read', read); navigator.serviceWorker.removeEventListener('message', arrived) }
  }, [reload])
  const items = list.data?.items || []
  const unread = list.data?.unread ?? 0
  const readAll = async () => {
    setBusy(true); setError('')
    try { await markNotifyRead({ all: true }) } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  // Opening a push shows its list on 通知紀錄, which marks it read there too.
  const open = (d: NotifyDelivery) => {
    if (!d.read_at) void markNotifyRead({ ids: [d.id] }).catch(() => { /* 通知紀錄 tries again */ })
    if (d.task) onTask(d.task)
    else onOpen(d.id)
  }
  return <>
    <div className="notify-drawer-backdrop" onClick={onClose}/>
    <aside id="notify-drawer" className="notify-drawer" role="dialog" aria-labelledby="notify-drawer-title">
      <header>
        <h2 id="notify-drawer-title" ref={heading} tabIndex={-1}>通知歷史</h2>
        <button type="button" className="icon-button" aria-label="關閉通知歷史" onClick={onClose}>{icon('close', 16)}</button>
      </header>
      <div className="notify-drawer-summary">
        <span>今天 {fmt(list.data?.today ?? 0)} 則通知 · {unread ? <b className="notify-drawer-unread">{fmt(unread)} 則未讀</b> : '全部已讀'} · 顯示最近 100 則</span>
        <button type="button" className="link-button" disabled={busy || !unread} onClick={() => void readAll()}>全部標為已讀</button>
      </div>
      {(error || list.error) && <p className="notice error" role="alert">{publicText(error || list.error)}</p>}
      {list.loading && !list.data && <p className="loading-row" role="status">讀取通知歷史…</p>}
      {list.data && !items.length && <div className="notify-drawer-empty">
        <p>還沒有通知。</p>
        <p>到「通知設定」在這個瀏覽器啟用通知後，盤中規則的推播與任務完成的通知會記在這裡。</p>
      </div>}
      <ol className="notify-drawer-list" aria-label="最近的通知">{items.map(d => <li key={d.id} className={d.read_at ? undefined : 'unread'}>
        <button type="button" onClick={() => open(d)}>
          <span className="notify-drawer-head"><b>{!d.read_at && <span className="notify-drawer-dot" role="img" aria-label="未讀"/>}{d.title || d.rule_name || '通知'}</b><time dateTime={d.created_at}>{timeText(d.created_at)}</time></span>
          {d.body && <span className={'notify-drawer-body'+(d.task?.kind==='ai'||d.task?.kind==='passkey'?' whole':'')}>{d.body}</span>}
          <small>{deliverySource(d)}{d.rule_id ? ` · ${fmt(d.count)} 檔` : ''} · {d.sent + d.failed ? `送達 ${fmt(d.sent)}／${fmt(d.sent + d.failed)} 個裝置` : '沒有送出（選的通知方式都沒有啟用）'}{d.task && <b className="notify-drawer-go">{taskAction(d.task)} ›</b>}</small>
        </button>
      </li>)}</ol>
      <footer><button type="button" onClick={onSettings}>前往通知設定</button></footer>
    </aside>
  </>
}
