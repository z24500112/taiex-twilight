import { useEffect, useRef, type ReactNode } from 'react'
import { fmt, timeText } from '../api'
import { publicText } from '../display'
import type { NotifyDelivery } from '../notifications'
import { useResource } from './DataHooks'
import './NotifyDrawer.css'

/** The top bar's 通知歷史 (user, 2026-12-19): the latest pushes in a panel on
 *  the right, each opening its full list on 通知設定's 通知紀錄. A push this
 *  browser receives while it is open shows at once. */
export function NotifyDrawer({ onClose, onOpen, onSettings, icon }: {
  onClose: () => void; onOpen: (id: number) => void; onSettings: () => void; icon: (name: string, size?: number) => ReactNode
}) {
  const list = useResource<{ items: NotifyDelivery[]; today: number }>('/notify/deliveries', 30000)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [onClose])
  const reload = list.reload
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const arrived = (event: MessageEvent) => { if (event.data?.type === 'notify-received') void reload() }
    navigator.serviceWorker.addEventListener('message', arrived)
    return () => navigator.serviceWorker.removeEventListener('message', arrived)
  }, [reload])
  const items = list.data?.items || []
  return <>
    <div className="notify-drawer-backdrop" onClick={onClose}/>
    <aside id="notify-drawer" className="notify-drawer" role="dialog" aria-labelledby="notify-drawer-title">
      <header>
        <h2 id="notify-drawer-title" ref={heading} tabIndex={-1}>通知歷史</h2>
        <button type="button" className="icon-button" aria-label="關閉通知歷史" onClick={onClose}>{icon('close', 16)}</button>
      </header>
      <p className="notify-drawer-summary">今天 {fmt(list.data?.today ?? 0)} 則規則通知 · 顯示最近 100 則</p>
      {list.error && <p className="notice error" role="alert">{publicText(list.error)}</p>}
      {list.loading && !list.data && <p className="loading-row" role="status">讀取通知歷史…</p>}
      {list.data && !items.length && <div className="notify-drawer-empty">
        <p>還沒有通知。</p>
        <p>到「通知設定」建立規則、在這個瀏覽器啟用通知後，盤中的推播會記在這裡。</p>
      </div>}
      <ol className="notify-drawer-list" aria-label="最近的通知">{items.map(d => <li key={d.id}>
        <button type="button" onClick={() => onOpen(d.id)}>
          <span className="notify-drawer-head"><b>{d.title || d.rule_name || '通知'}</b><time dateTime={d.created_at}>{timeText(d.created_at)}</time></span>
          {d.body && <span className="notify-drawer-body">{d.body}</span>}
          <small>{d.rule_id ? `規則「${d.rule_name}」 · ${fmt(d.count)} 檔` : '測試通知'} · 送達 {fmt(d.sent)}／{fmt(d.sent + d.failed)} 個裝置</small>
        </button>
      </li>)}</ol>
      <footer><button type="button" onClick={onSettings}>前往通知設定</button></footer>
    </aside>
  </>
}
