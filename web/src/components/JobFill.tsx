import { fmt, labels, type Row } from '../api'
import './JobFill.css'

/** A backtest waiting on the data fills it queued: it is not retrying. */
export const waitingOnFills = (job?: Row) => job?.state === 'waiting' && job?.fill?.total > 0

/** A job's state in words, a backtest waiting on its fills said so. */
export const jobStateText = (job: Row) => waitingOnFills(job) ? '等待補資料' : labels[job.state] || job.state

/** How far a backtest's data fills are: done of all, and any that failed. */
export function FillProgress({ fill, compact }: { fill?: Row; compact?: boolean }) {
  if (!fill?.total) return null
  return <div className={'fill-progress' + (compact ? ' compact' : '')}>
    <span>補資料 {fmt(fill.done)}／{fmt(fill.total)}{fill.failed > 0 && <b> · 失敗 {fmt(fill.failed)}</b>}</span>
    <i role="progressbar" aria-label="補資料進度" aria-valuemin={0} aria-valuemax={fill.total} aria-valuenow={fill.done}>
      <em style={{ width: `${Math.min(100, fill.done / fill.total * 100)}%` }} /></i>
    {!compact && <small>補完後會自動開始回測，不必重新建立。</small>}
  </div>
}
