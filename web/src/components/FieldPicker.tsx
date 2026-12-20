import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Row } from '../api'
import { constantChoice, constantName, fieldChoices, fieldNote, markedParts, searchTerms, type FieldChoice } from '../field-search'
import './FieldPicker.css'

export { constantChoice }

function Highlight({ text, words }: { text: string; words: string[] }) {
  return <>{markedParts(text, words).map((p, i) => p.mark ? <mark key={i}>{p.text}</mark> : p.text)}</>
}

type Choice = FieldChoice
type Place = { left: number; width: number; maxHeight: number; top?: number; bottom?: number }

/**
 * The field list of a condition operand: a button that shows the chosen
 * field and opens a list grouped as before, with a box that narrows it by
 * keywords (any part of the name, the group or the field's id; several
 * words must all match).
 */
export function FieldPicker({ value, fields, onChange, label = '欄位或常數' }: { value: string; fields: Row[]; onChange: (id: string) => void; label?: string }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState<string | null>(null)
  const [place, setPlace] = useState<Place | null>(null)
  const button = useRef<HTMLButtonElement>(null), popup = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null)
  // Whether the highlighted field moved by the pointer, which is over it and
  // needs no scrolling (the list may be scrolling under a still pointer).
  const byPointer = useRef(false)
  const id = useId(), listId = id + '-list', optionId = (choice: string) => `${id}-o-${choice.replace(/[^\w-]/g, '_')}`
  const current = value === constantChoice ? undefined : fields.find(f => f.id === value)
  const words = useMemo(() => searchTerms(query), [query])
  const choices = useMemo(() => fieldChoices(fields as any, query), [fields, query])
  const groups = useMemo(() => {
    const out: { group?: string; items: Choice[] }[] = []
    for (const c of choices) {
      const last = out[out.length - 1]
      if (last && last.group === c.group) last.items.push(c)
      else out.push({ group: c.group, items: [c] })
    }
    return out
  }, [choices])
  const enabled = choices.filter(c => !c.disabled)

  // Where the list goes: below the button, or above it when there is more
  // room there; never wider than the window.
  function measure(): Place | null {
    const r = button.current?.getBoundingClientRect()
    if (!r) return null
    const width = Math.min(Math.max(r.width, 360), window.innerWidth - 16)
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const below = window.innerHeight - r.bottom - 12, above = r.top - 12, want = 420
    return below >= Math.min(want, 280) || below >= above
      ? { left, width, top: r.bottom + 4, maxHeight: Math.min(want, below) }
      : { left, width, bottom: window.innerHeight - r.top + 4, maxHeight: Math.min(want, above) }
  }
  function show(initial = '') {
    setQuery(initial)
    setActive(value)
    setPlace(measure())
    setOpen(true)
  }
  function close(focus = true) {
    setOpen(false)
    if (focus) button.current?.focus()
  }
  function pick(choice: Choice) {
    if (choice.disabled) return
    if (choice.id !== value) onChange(choice.id)
    close()
  }
  function move(step: number) {
    if (!enabled.length) return
    const at = enabled.findIndex(c => c.id === active)
    const next = at < 0 ? (step > 0 ? 0 : enabled.length - 1) : Math.max(0, Math.min(enabled.length - 1, at + step))
    setActive(enabled[next].id)
  }

  // A narrower list keeps the highlighted field if it is still listed, and
  // otherwise moves to the first one that can be chosen.
  useEffect(() => {
    if (open && !enabled.some(c => c.id === active)) setActive(enabled[0]?.id ?? null)
  }, [open, choices])
  // Keep the highlighted field in sight below its sticky group heading when
  // the list opens or the keys move it, scrolling the list alone and never
  // the page. The list's own scrolling (the wheel with a still pointer, user
  // 2026-12-20: it stuck) and the pointer leave it where it is.
  useEffect(() => {
    if (byPointer.current) { byPointer.current = false; return }
    const box = list.current, el = active ? document.getElementById(optionId(active)) : null
    if (!open || !box || !el) return
    const head = (el.closest('[role=group]')?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0
    const top = el.offsetTop, bottom = top + el.offsetHeight
    if (top - head < box.scrollTop) box.scrollTop = top - head
    else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight
  }, [open, active])
  useLayoutEffect(() => {
    if (!open) return
    // The page moving places the list again; the list scrolling does not.
    const update = (e?: Event) => { if (!(e?.target instanceof Node && popup.current?.contains(e.target))) setPlace(measure()) }
    search.current?.focus({ preventScroll: true })
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    // A press outside closes the list; the button and its label toggle it themselves.
    const outside = (e: PointerEvent) => {
      const target = e.target as Node, own = button.current?.closest('label') ?? button.current
      if (!popup.current?.contains(target) && !own?.contains(target)) close(false)
    }
    document.addEventListener('pointerdown', outside, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [open])

  const keyOnButton = (e: React.KeyboardEvent) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); show() }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); show(e.key) }
  }
  const keyOnSearch = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1) }
    else if (e.key === 'PageDown' || e.key === 'PageUp') { e.preventDefault(); move(e.key === 'PageDown' ? 8 : -8) }
    else if (e.key === 'Enter') { e.preventDefault(); const c = enabled.find(c => c.id === active) ?? enabled[0]; if (c) pick(c) }
    // Escape closes the list only, never the dialog the editor sits in.
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
    else if (e.key === 'Tab') { e.preventDefault(); close() }
  }

  const shown = value === constantChoice ? constantName : current ? current.name + fieldNote(current) : value
  const host = button.current?.closest('dialog') ?? document.body
  return <>
    <button ref={button} type="button" className="field-picker" role="combobox" aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
      data-value={value} title={shown} onClick={() => open ? close() : show()} onKeyDown={keyOnButton}>
      <span className="field-picker-value"><span>{shown}</span>{current?.group && <small>{current.group}</small>}</span>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
    {open && createPortal(<div ref={popup} className="field-picker-popup" style={place ?? { visibility: 'hidden' }}
      onBlur={e => { if (!popup.current?.contains(e.relatedTarget as Node) && e.relatedTarget !== button.current && e.relatedTarget) close(false) }}>
      <div className="field-picker-search">
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.8" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="m10.6 10.6 3.4 3.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        <input ref={search} type="search" role="combobox" aria-label="搜尋欄位" aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
          aria-activedescendant={active && enabled.some(c => c.id === active) ? optionId(active) : undefined} autoComplete="off" spellCheck={false}
          placeholder="輸入關鍵字，例如 外資 5日、均線、RSI" value={query} onChange={e => setQuery(e.target.value)} onKeyDown={keyOnSearch} />
      </div>
      <p className="field-picker-count" aria-live="polite">{words.length ? (choices.length ? `找到 ${choices.length} 個` : `找不到符合「${query.trim()}」的欄位`) : `共 ${fields.length} 個欄位，可輸入多個關鍵字縮小範圍`}</p>
      <div ref={list} id={listId} role="listbox" aria-label="可選欄位" className="field-picker-list">
        {groups.map((g, i) => {
          const items = g.items.map(c => <div key={c.id} id={optionId(c.id)} role="option" data-value={c.id} aria-selected={c.id === value} aria-disabled={c.disabled || undefined}
            className={'field-picker-option' + (c.id === active ? ' active' : '')} onPointerMove={() => { if (!c.disabled && c.id !== active) { byPointer.current = true; setActive(c.id) } }}
            onMouseDown={e => e.preventDefault()} onClick={() => pick(c)}>
            <span className="field-picker-name"><Highlight text={c.name} words={words} />{c.note && <small>{c.note}</small>}</span>
            {c.id === value && <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m2.5 6.2 2.3 2.3 4.7-5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>}
          </div>)
          if (!g.group) return <div key={'top-' + i} role="presentation">{items}</div>
          const head = `${id}-g${i}`
          return <div key={g.group + i} role="group" aria-labelledby={head}>
            <div id={head} className="field-picker-group" role="presentation"><Highlight text={g.group} words={words} /><small>{g.items.length}</small></div>
            {items}
          </div>
        })}
      </div>
    </div>, host)}
  </>
}
