import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { moduleList, turnModule, useModules, type ModuleID } from '../modules'
import './StrategyModules.css'

/** The member's switches of the optional modules. */
export function StrategyModules() {
  const { modules, error, reload } = useModules()
  const [busy, setBusy] = useState<ModuleID | ''>(''), [problem, setProblem] = useState('')
  async function turn(id: ModuleID, on: boolean) {
    setBusy(id); setProblem('')
    try { await turnModule(id, on) } catch (e) { setProblem('沒有儲存：' + (e as Error).message) } finally { setBusy('') }
  }
  return <div className="strategy-modules">
    <p className="small-note">選用的進階功能，預設關閉，只影響你自己的畫面。關閉後資料會保留，隨時可以再開。</p>
    {error && <p className="notice error" role="alert">{error}<button type="button" onClick={reload}>重試</button></p>}
    {problem && <p className="notice error" role="alert">{problem}</p>}
    <ul>{moduleList.map(m => <li key={m.id}><label>
      <input type="checkbox" role="switch" checked={!!modules?.[m.id]} disabled={!modules || !!busy} onChange={e => void turn(m.id, e.target.checked)} />
      <span><b>{m.name}<em>{m.where}</em></b><small>{m.note}</small></span></label></li>)}</ul>
  </div>
}

/** The way to the switches from the pages they change: a dialog, over
 * the page and outside the panel the button is in, which cuts off what reaches
 * past it and has its own look for the buttons in it. */
export function StrategyModulesButton() {
  const [open, setOpen] = useState(false)
  return <div className="strategy-modules-entry">
    <button type="button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>功能模組</button>
    {open && <ModulesDialog onClose={() => setOpen(false)} />}
  </div>
}

function ModulesDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null), title = useId()
  useEffect(() => {
    const dialog = ref.current!, trigger = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => { dialog.close(); if (trigger?.isConnected) trigger.focus({ preventScroll: true }) }
  }, [])
  return createPortal(<dialog ref={ref} className="strategy-modules-popup" aria-labelledby={title} onCancel={e => { e.preventDefault(); onClose() }}
    onKeyDown={e => e.stopPropagation()} onClick={e => { if (e.target === e.currentTarget) onClose() }}>
    <div><header><h2 id={title}>功能模組</h2><button type="button" aria-label="關閉功能模組" onClick={onClose}>✕</button></header>
      <StrategyModules /></div></dialog>, document.body)
}
