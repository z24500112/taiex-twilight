import { useMemo, useRef } from 'react'
import { tokenizePine, type PineToken } from '../pine-highlight'

interface Props {
  value: string
  onChange: (value: string) => void
  errorLine?: number
  label: string
  describedBy?: string
  placeholder?: string
}

/** The Pine Editor: a plain textarea over a highlighted copy of its text, with
 *  line numbers and the line of a diagnostic marked, as TradingView's editor. */
export default function PineCodeEditor({ value, onChange, errorLine, label, describedBy, placeholder }: Props) {
  const area = useRef<HTMLTextAreaElement>(null)
  const view = useRef<HTMLDivElement>(null)
  const gutter = useRef<HTMLDivElement>(null)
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
  return <div className="pine-code">
    <div ref={gutter} className="pine-code-gutter" aria-hidden="true">
      {lines.map((_, index) => <span key={index} className={index + 1 === errorLine ? 'error' : undefined}>{index + 1}</span>)}
    </div>
    <div className="pine-code-body">
      <div ref={view} className="pine-code-view" aria-hidden="true">
        {lines.map((row, index) => <div key={index} className={index + 1 === errorLine ? 'error' : undefined}>
          {row.map((token, i) => token.kind ? <span key={i} className={'tok-' + token.kind}>{token.text}</span> : token.text)}{'\u200b'}
        </div>)}
      </div>
      <textarea ref={area} aria-label={label} aria-describedby={describedBy} aria-invalid={errorLine !== undefined || undefined}
        placeholder={placeholder} spellCheck={false} wrap="off" value={value} onScroll={sync}
        onChange={e => { onChange(e.target.value); requestAnimationFrame(sync) }} />
    </div>
  </div>
}
