import React, {useRef, useState} from 'react'

export type Tabs<T extends string> = readonly (readonly [T, string])[]

// A choice kept in localStorage, falling back when the stored value is not one of the ids.
export function useStoredChoice<T extends string>(key: string, tabs: Tabs<T>, fallback: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(key)
      const found = tabs.find(([id]) => id === stored)
      if (found) return found[0]
    } catch {}
    return fallback
  })
  return [value, next => {
    setValue(next)
    try { localStorage.setItem(key, next) } catch {}
  }]
}

// A row of tabs. Arrow keys, Home and End pick a tab and move the focus to it.
export function TabList<T extends string>({label, tabs, value, onChange, idPrefix, panelId, className}: {
  label: string; tabs: Tabs<T>; value: T; onChange: (next: T) => void
  idPrefix: string; panelId: (id: T) => string; className: string
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const keyDown = (e: React.KeyboardEvent, index: number) => {
    const n = tabs.length
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1
      : e.key === 'ArrowRight' ? (index + 1) % n : e.key === 'ArrowLeft' ? (index - 1 + n) % n : -1
    if (next < 0) return
    e.preventDefault()
    onChange(tabs[next][0])
    buttons.current[next]?.focus()
  }
  return <div className={'research-tabs ' + className} role="tablist" aria-label={label}>
    {tabs.map(([id, text], i) => <button key={id} ref={el => { buttons.current[i] = el }} id={idPrefix + id} role="tab"
      aria-selected={value === id} aria-controls={panelId(id)} tabIndex={value === id ? 0 : -1}
      className={value === id ? 'active' : ''} onClick={() => onChange(id)} onKeyDown={e => keyDown(e, i)}>{text}</button>)}
  </div>
}
