import {useEffect, useRef, useState, type KeyboardEvent} from 'react'
import {themeChoices, themeLabel, useTheme, type ThemeChoice} from '../theme'

function ThemeIcon({kind}: {kind: ThemeChoice}) {
  const common = {width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true}
  if (kind === 'light') return <svg {...common}><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6"/></svg>
  if (kind === 'system') return <svg {...common}><rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20h7M12 16.5V20"/></svg>
  return <svg {...common}><path d="M20.2 14.6A8.4 8.4 0 0 1 9.4 3.8a8.4 8.4 0 1 0 10.8 10.8Z"/></svg>
}

/** The quick theme switch: one press swaps dark and light; the arrow offers following the device too. */
export function ThemeSwitch({className = ''}: {className?: string}) {
  const {choice, theme, choose} = useTheme()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null), more = useRef<HTMLButtonElement>(null)
  const next = theme === 'dark' ? 'light' : 'dark'
  useEffect(() => {
    if (!open) return
    box.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus()
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])
  const close = () => { setOpen(false); more.current?.focus() }
  const keys = (e: KeyboardEvent) => {
    const items = [...box.current!.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'Escape') { e.preventDefault(); close() }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
    } else if (e.key === 'Tab') setOpen(false)
  }
  return <div className={'theme-switch ' + className} ref={box}>
    <button type="button" className="theme-toggle" onClick={() => choose(next)}
      aria-label={`樣式：目前${themeLabel(choice)}${choice === 'system' ? `（${theme === 'light' ? '明亮' : '深色'}）` : ''}，按一下改為${themeLabel(next)}`}
      title={`改為${themeLabel(next)}樣式`}>
      <ThemeIcon kind={choice === 'system' ? 'system' : theme}/>
    </button>
    <button type="button" className="theme-more" ref={more} aria-haspopup="menu" aria-expanded={open} aria-label="選擇樣式" title="選擇樣式"
      onClick={() => setOpen(!open)}>
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
    </button>
    {open && <div className="theme-menu" role="menu" aria-label="樣式" onKeyDown={keys}>
      {themeChoices.map(([id, label]) => <button key={id} type="button" role="menuitemradio" aria-checked={choice === id} tabIndex={choice === id ? 0 : -1}
        onClick={() => { choose(id); close() }}><ThemeIcon kind={id}/><span>{label}</span>{choice === id && <span className="theme-check" aria-hidden="true">✓</span>}</button>)}
    </div>}
  </div>
}
