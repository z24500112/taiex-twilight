import { useMemo, useRef, useState } from 'react'
import { completePine, completionPrefix, tokenizePine, type PineCompletion, type PineToken } from '../pine-highlight'

interface Props {
  value: string
  onChange: (value: string) => void
  errorLine?: number
  label: string
  describedBy?: string
  placeholder?: string
}

// The v6 names the editor completes, from the official reference list.
let names: Promise<PineCompletion[]> | undefined
function completionNames() {
  names ??= import('../../pine-reference.json').then(module => {
    const groups = (module.default as { versions: Record<string, { groups: Record<string, string[]> }> }).versions['6'].groups
    const kinds: Record<string, PineCompletion['kind']> = { Functions: '函式', Variables: '變數', Constants: '常數', Keywords: '關鍵字', Types: '型別' }
    const seen = new Set<string>()
    return Object.entries(kinds).flatMap(([group, kind]) => (groups[group] ?? []).filter(name => /^[A-Za-z_][\w.]*$/.test(name) && !seen.has(name) && seen.add(name))
      .map(name => ({ name, kind })))
  })
  return names
}

const lineHeight = 13 * 1.6, padding = 10

/** The Pine Editor: a plain textarea over a highlighted copy of its text, with
 *  line numbers, the line of a diagnostic marked and v6 name completion, as
 *  TradingView's editor. */
export default function PineCodeEditor({ value, onChange, errorLine, label, describedBy, placeholder }: Props) {
  const area = useRef<HTMLTextAreaElement>(null)
  const view = useRef<HTMLDivElement>(null)
  const gutter = useRef<HTMLDivElement>(null)
  const charWidth = useRef(0)
  const [completion, setCompletion] = useState<{ items: PineCompletion[]; active: number; prefix: string; top: number; left: number } | null>(null)
  const lines = useMemo(() => {
    const rows: PineToken[][] = [[]]
    for (const token of tokenizePine(value)) {
      token.text.split('\n').forEach((part, index) => {
        if (index > 0) rows.push([])
        if (part) rows[rows.length - 1].push({ ...token, text: part })
      })
    }
    return rows
  }, [value])
  const sync = () => {
    const el = area.current
    if (!el) return
    if (view.current) { view.current.scrollTop = el.scrollTop; view.current.scrollLeft = el.scrollLeft }
    if (gutter.current) gutter.current.scrollTop = el.scrollTop
  }
  const suggest = async (source: string, caret: number) => {
    const prefix = completionPrefix(source, caret)
    if (!prefix) { setCompletion(null); return }
    const items = completePine(await completionNames(), prefix)
    const el = area.current
    if (!items.length || !el) { setCompletion(null); return }
    if (!charWidth.current) {
      const context = document.createElement('canvas').getContext('2d')
      if (context) { context.font = getComputedStyle(el).font; charWidth.current = context.measureText('0').width }
    }
    const before = source.slice(0, caret).split('\n')
    const row = before.length, column = before[row - 1].length - prefix.length
    setCompletion({ items, active: 0, prefix, top: row * lineHeight + padding - el.scrollTop, left: column * charWidth.current + padding - el.scrollLeft })
  }
  const accept = (item: PineCompletion) => {
    const el = area.current
    if (!el || !completion) return
    const caret = el.selectionStart
    const start = caret - completion.prefix.length
    const next = value.slice(0, start) + item.name + value.slice(caret)
    onChange(next)
    setCompletion(null)
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = start + item.name.length; sync() })
  }
  return <div className="pine-code">
    <div ref={gutter} className="pine-code-gutter" aria-hidden="true">
      {lines.map((_, index) => <span key={index} className={index + 1 === errorLine ? 'error' : undefined}>{index + 1}</span>)}
    </div>
    <div className="pine-code-body">
      <div ref={view} className="pine-code-view" aria-hidden="true">
        {lines.map((row, index) => <div key={index} className={index + 1 === errorLine ? 'error' : undefined}>
          {row.map((token, i) => token.kind ? <span key={i} className={'tok-' + token.kind}>{token.text}</span> : token.text)}{'​'}
        </div>)}
      </div>
      <textarea ref={area} aria-label={label} aria-describedby={describedBy} aria-invalid={errorLine !== undefined || undefined}
        aria-autocomplete="list" aria-controls={completion ? 'pine-completion' : undefined}
        aria-activedescendant={completion ? 'pine-completion-' + completion.active : undefined}
        placeholder={placeholder} spellCheck={false} wrap="off" value={value} onScroll={() => { sync(); setCompletion(null) }}
        onBlur={() => setTimeout(() => setCompletion(null), 150)}
        onChange={e => { onChange(e.target.value); void suggest(e.target.value, e.target.selectionStart); requestAnimationFrame(sync) }}
        onKeyDown={e => {
          if (e.key === ' ' && e.ctrlKey) { e.preventDefault(); void suggest(value, e.currentTarget.selectionStart); return }
          if (!completion) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const step = e.key === 'ArrowDown' ? 1 : -1
            setCompletion({ ...completion, active: (completion.active + step + completion.items.length) % completion.items.length })
          } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault()
            accept(completion.items[completion.active])
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            setCompletion(null)
          }
        }} />
      {completion && <ul id="pine-completion" className="pine-completion" role="listbox" aria-label="Pine 名稱建議"
        style={{ top: completion.top, left: Math.max(0, completion.left) }}>
        {completion.items.map((item, index) => <li key={item.name} id={'pine-completion-' + index} role="option" aria-selected={index === completion.active}
          onMouseDown={e => { e.preventDefault(); accept(item) }}><span>{item.name}</span><small>{item.kind}</small></li>)}
      </ul>}
    </div>
  </div>
}
