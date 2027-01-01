import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import './ReportBar.css'

// The list of backtests and a backtest's report are two pages (user,
// 2026-12-25: 「使用者點擊報告後 分頁那個就要不見直接進報告詳情頁…往下滑的時候 會有
// 類似一個表頭設定那樣懸浮 可以讓使用者快速返回報告分頁」).

/** The bar over a report that stays in view: back to the list, which report
 * it is, and what the report puts there. */
export function ReportBar({ title, sub, onBack, children }: { title: string; sub?: string; onBack: () => void; children?: ReactNode }) {
  return <div className="report-bar" role="group" aria-label="報告導覽">
    <button type="button" className="report-back" aria-label="返回回測紀錄" onClick={onBack}><span aria-hidden>←</span><span>返回<span className="report-back-to">回測紀錄</span></span></button>
    <p className="report-bar-title"><b>{title}</b>{sub && <small>{sub}</small>}</p>
    {children && <div className="report-bar-tools">{children}</div>}
  </div>
}

/**
 * The report shown in place of the list while key is not empty: from its top,
 * and the browser's back button leads to the list as onClose does. The list
 * comes back where it was, its row in focus. Returns how to leave.
 */
export function useReportPage(key: string, onClose: () => void): (to?: string) => void {
  const open = key !== '', from = useRef<{ top: number; to: string } | null>(null), close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (!open) return
    // The page scrolls back by itself, below: the browser would go where the
    // report began.
    const restoring = history.scrollRestoration
    history.scrollRestoration = 'manual'
    history.pushState({ ...history.state, report: true }, '')
    // A page opened over the report (a stock, on a phone) has its own place in
    // the history, and coming back from it leads here.
    const back = (e: PopStateEvent) => { if (!e.state?.report) close.current() }
    window.addEventListener('popstate', back)
    return () => { window.removeEventListener('popstate', back); history.scrollRestoration = restoring }
  }, [open])
  // Where the list is, as it is left: the report's own scrolling comes after.
  const last = useRef('')
  if (open && !last.current) from.current = { top: window.scrollY, to: '' }
  useLayoutEffect(() => {
    if (key && key !== last.current) window.scrollTo(0, 0)
    else if (!key && last.current && from.current) {
      const { top, to } = from.current, target = to && document.querySelector(to)
      if (target) target.scrollIntoView({ block: 'start' })
      else { window.scrollTo(0, top); document.querySelector<HTMLElement>(`[data-report="${last.current}"]`)?.focus({ preventScroll: true }) }
    }
    last.current = key
  }, [key])
  return to => { if (from.current) from.current.to = to || ''; if (history.state?.report) history.back(); else close.current() }
}
