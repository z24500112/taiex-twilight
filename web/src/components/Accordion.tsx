import {useId, useState, type ReactNode} from 'react'
import './Accordion.css'

/** A section that opens and closes under its heading (user, 2026-12-20:
 *  盤後總覽's 籌碼訊號分布 and 資料進度, closed at first). The summary says
 *  what is inside while it is closed. */
export function Accordion({title, summary, defaultOpen = false, children}: {title: string; summary?: ReactNode; defaultOpen?: boolean; children: ReactNode}) {
  const [open, setOpen] = useState(defaultOpen)
  const id = useId()
  return <section className={'accordion' + (open ? ' open' : '')}>
    <h2 className="accordion-heading" id={id + '-heading'}>
      <button type="button" className="accordion-toggle" aria-expanded={open} aria-controls={id + '-body'} onClick={() => setOpen(!open)}>
        <svg className="accordion-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        <span className="accordion-title">{title}</span>
        {summary && <span className="accordion-summary">{summary}</span>}
        <span className="accordion-hint" aria-hidden="true">{open ? '收合' : '展開'}</span>
      </button>
    </h2>
    <div className="accordion-body" id={id + '-body'} role="region" aria-labelledby={id + '-heading'} hidden={!open}>{children}</div>
  </section>
}
