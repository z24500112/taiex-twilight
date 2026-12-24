import { useEffect, useId, useRef, useState } from 'react'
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

/** The way to the switches from the pages they change. */
export function StrategyModulesButton() {
  const [open, setOpen] = useState(false), box = useRef<HTMLDivElement>(null), id = useId()
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); box.current?.querySelector('button')?.focus() } }
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key) }
  }, [open])
  return <div className="strategy-modules-entry" ref={box}>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>功能模組</button>
    {open && <div id={id} className="strategy-modules-popup" role="group" aria-label="功能模組"><h3>策略優化模組</h3><StrategyModules /></div>}
  </div>
}
