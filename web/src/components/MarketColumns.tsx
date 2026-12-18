import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { api, post } from '../api'
import { dropIndex, marketColumnLabels, moveMarketColumn, normalizeMarketColumns, sameMarketColumns, showMarketColumn, defaultMarketColumns, type ColumnSetting, type MarketColumnSetting } from '../market-columns'

// Where a table's arrangement is kept: this device's last copy, the account's
// preference, and how a saved value becomes the table's columns.
export type ColumnStore<K extends string> = { storageKey: string; path: string; normalize: (saved: unknown) => ColumnSetting<K>[] }
const marketStore: ColumnStore<MarketColumnSetting['key']> = { storageKey: 'twstock:market-column-layout', path: '/preferences/market-columns', normalize: normalizeMarketColumns }

function stored(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) || 'null') } catch { return null }
}

// The member's market-list columns: shown at once from this device's last
// copy, then from the member's account, which every change is saved to.
export function useMarketColumns(enabled: boolean) {
  return useColumnLayout(enabled, marketStore)
}

// A table's columns as the member arranged them, the same way.
export function useColumnLayout<K extends string>(enabled: boolean, store: ColumnStore<K>) {
  const [columns, setColumns] = useState<ColumnSetting<K>[]>(() => store.normalize(stored(store.storageKey)))
  const [error, setError] = useState('')
  const changed = useRef(false), chain = useRef(Promise.resolve())
  useEffect(() => {
    if (!enabled) return
    let active = true
    api<{columns: unknown}>(store.path).then(r => {
      if (!active || changed.current || r.columns == null) return
      const next = store.normalize(r.columns)
      setColumns(next)
      localStorage.setItem(store.storageKey, JSON.stringify(next))
    }).catch(e => { if (active) setError((e as Error).message) })
    return () => { active = false }
  }, [enabled, store])
  const save = (next: ColumnSetting<K>[]) => {
    changed.current = true
    setColumns(next); setError('')
    localStorage.setItem(store.storageKey, JSON.stringify(next))
    chain.current = chain.current.catch(() => {}).then(() => post(store.path, {columns: next}, 'PUT'))
      .then(() => {}, e => setError('欄位設定未能存到帳號：' + (e as Error).message))
  }
  return {columns, save, error}
}

// Which columns the market list shows, and their order: each row's box shows
// or hides it; a row moves by its grip (dragged, or with the arrow keys) or by
// its 上移／下移 buttons. The stock column stays first. Every change applies at
// once.
export function MarketColumnPicker({ columns, onChange, onClose }: { columns: MarketColumnSetting[]; onChange: (next: MarketColumnSetting[]) => void; onClose: () => void }) {
  return <ColumnPicker columns={columns} onChange={onChange} onClose={onClose} labels={marketColumnLabels} defaults={defaultMarketColumns} fixed={['股票']}
    description="勾選要顯示的欄位；拖曳左側握把或按上移、下移調整順序。設定存在你的帳號，市場篩選與自選股共用。"/>
}

// The same for any table: its labels, its default arrangement, the fixed
// columns before the others (always shown) and what the setting covers.
export function ColumnPicker<K extends string>({ columns, onChange, onClose, labels, defaults, fixed, description }: { columns: ColumnSetting<K>[]; onChange: (next: ColumnSetting<K>[]) => void; onClose: () => void;
  labels: Record<K, string>; defaults: ColumnSetting<K>[]; fixed: string[]; description: string }) {
  type Setting = ColumnSetting<K>
  const ref = useRef<HTMLDialogElement>(null), list = useRef<HTMLOListElement>(null)
  // While a row is dragged the list moves with it and is saved on release.
  const [drag, setDrag] = useState<{key: K; before: Setting[]; order: Setting[]} | null>(null)
  const [status, setStatus] = useState('')
  const shown = drag?.order ?? columns
  useEffect(() => {
    const d = ref.current!, from = document.activeElement as HTMLElement | null
    d.showModal()
    return () => { d.close(); if (from?.isConnected) from.focus() }
  }, [])
  const label = (key: K) => labels[key]
  const place = (index: number) => index + fixed.length + 1
  const move = (from: number, to: number, focus = false) => {
    if (to < 0 || to >= columns.length) return
    const key = columns[from].key
    onChange(moveMarketColumn(columns, from, to))
    setStatus(`${label(key)} 移到第 ${place(to)} 欄`)
    if (focus) requestAnimationFrame(() => list.current?.querySelector<HTMLButtonElement>(`[data-grip="${key}"]`)?.focus())
  }
  const rows = () => [...(list.current?.querySelectorAll<HTMLElement>('li[data-key]') ?? [])].map(li => li.getBoundingClientRect())
  const begin = (e: PointerEvent<HTMLButtonElement>, key: K) => {
    if (e.button !== 0) return
    e.preventDefault()
    setDrag({key, before: columns, order: columns})
  }
  // The page follows the pointer while a row is held: the rows move under it,
  // so the grip itself cannot keep the pointer.
  const current = useRef({drag, onChange}); current.current = {drag, onChange}
  const dragging = drag !== null
  useEffect(() => {
    if (!dragging) return
    const follow = (e: {clientY: number}) => {
      const d = current.current.drag
      if (!d) return
      const from = d.order.findIndex(c => c.key === d.key), to = dropIndex(rows(), from, e.clientY)
      if (to !== from) setDrag({...d, order: moveMarketColumn(d.order, from, to)})
    }
    const end = () => {
      const d = current.current.drag
      if (!d) return
      const to = d.order.findIndex(c => c.key === d.key)
      if (!sameMarketColumns(d.order, d.before)) { current.current.onChange(d.order); setStatus(`${label(d.key)} 移到第 ${place(to)} 欄`) }
      setDrag(null)
    }
    const cancel = () => setDrag(null)
    window.addEventListener('pointermove', follow)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', cancel)
    return () => { window.removeEventListener('pointermove', follow); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', cancel) }
  }, [dragging])
  const keys = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); move(index, index + (e.key === 'ArrowUp' ? -1 : 1), true) }
  }
  const all = columns.every(c => c.visible), standard = sameMarketColumns(columns, defaults)
  return <dialog ref={ref} className="watch-import market-column-dialog" aria-labelledby="market-column-title"
    onCancel={e => { e.preventDefault(); if (drag) { setDrag(null); setStatus('已取消移動') } else onClose() }}>
    <header><div><h2 id="market-column-title">表格欄位</h2><p>{description}</p></div></header>
    <div className="watch-import-body">
      <ol className="market-column-list" ref={list}>
        {fixed.map((name, i) => <li key={name} className="is-fixed"><span className="column-grip" aria-hidden="true"/><label className="checkbox"><input type="checkbox" checked disabled/>{name}</label><span className="column-fixed">固定在第{'一二三四'[i]}欄</span></li>)}
        {shown.map((c, i) => <li key={c.key} data-key={c.key} className={drag?.key === c.key ? 'is-dragging' : undefined}>
          <button type="button" className="column-grip" data-grip={c.key} aria-label={`移動 ${label(c.key)}（第 ${place(i)} 欄）`} title="拖曳，或按上、下方向鍵移動"
            onPointerDown={e => begin(e, c.key)} onKeyDown={e => keys(e, i)}><i aria-hidden="true"/></button>
          <label className="checkbox"><input type="checkbox" checked={c.visible} disabled={!!drag} onChange={e => onChange(showMarketColumn(columns, c.key, e.target.checked))}/>{label(c.key)}</label>
          <span className="column-move">
            <button type="button" disabled={!!drag || i === 0} aria-label={`上移 ${label(c.key)}`} onClick={() => move(i, i - 1)}>上移</button>
            <button type="button" disabled={!!drag || i === shown.length - 1} aria-label={`下移 ${label(c.key)}`} onClick={() => move(i, i + 1)}>下移</button>
          </span>
        </li>)}
      </ol>
      <p className="column-status" role="status" aria-live="polite">{status}</p>
    </div>
    <footer><span>顯示 {columns.filter(c => c.visible).length + fixed.length}／{columns.length + fixed.length} 欄</span>
      <button type="button" disabled={all || !!drag} onClick={() => onChange(columns.map(c => ({...c, visible: true})))}>全部顯示</button>
      <button type="button" disabled={standard || !!drag} onClick={() => onChange(defaults.map(c => ({...c})))}>恢復預設</button>
      <button type="button" className="primary" onClick={onClose}>完成</button></footer>
  </dialog>
}
