import type { ReactNode } from 'react'
import { dateText, fmt, labels, timeText, type Row } from '../api'
import { publicText } from '../display'
import { runKind, runState, type NotifyRun } from '../pine-notify'
import { JobRetrySchedule } from './JobRetrySchedule'
import { jobStateText } from './JobFill'
import './JobList.css'

// What a job is for, beside its kind: the scheduler and recovery paths set a
// purpose that tells two jobs of the same kind apart.
const purposes: Record<string, string> = {
  'backtest': '回測資料準備', 'minute-correction': '分鐘校正', 'release-dataset': '發布後更新', 'intraday-recovery': '盤中缺口回補',
  'chip-history': '主力分點歷史', 'chip-history-core': '主力分點歷史', 'chip-market-daily': '主力每日', 'tracked-branches': '追蹤分點',
  'main-window': '主要區間', 'daily-gap-retry': '每日缺口重試', 'auto-quality': '自動查核', 'daily-quality': '每日查核',
  'scheduled-quality': '排程查核', 'deferred-quality': '延後查核', 'auto-analysis': '自動重算', 'current-analysis': '最新日重算',
  'daily-analysis': '每日重算', 'daily-core': '每日核心', 'history-gaps': '歷史缺口', 'release-daily': '每日發布', 'insider-history': '董監持股歷史', 'sitca-quarter': '季報匯入',
  'minute-history': '一分鐘線回補', 'minute-archive': '一分鐘線回補（2025 年以前）', 'minute-probe': '一分鐘線試抓', 'institutional-history': '法人買賣超歷史', 'intraday-recovery-audit': '盤中缺口稽核', 'release-repair': '發布後修補',
  'chip-repair': '主力分點修補', 'calculation-repair': '重算修補', 'pine-footprint': '進階分析逐筆',
}

export const userTaskKinds = ['screening', 'backtest', 'pine_notify']

// A Pine 腳本通知 run's line in the task list: how it was started and how far
// it is, as the 腳本通知 page says it; a failed run's own reason.
export function taskMessage(job: Row): string {
  if (job.kind !== 'pine_notify') return publicText(job.resolution || job.message || '等待背景程序處理')
  const run = job as unknown as NotifyRun
  return `${runKind(run)} · ${job.state === 'failed' && job.error ? publicText(job.error) : runState(run)}`
}

const range = (start?: string, end?: string) => start && end && start !== end ? `${dateText(start)}～${dateText(end)}` : start || end ? dateText(start || end) : ''

// One line that says what the job works on: the member's screening date or
// strategy, or the datasets, period and stocks of a download.
export function jobSubject(job: Row, datasetName: (id: string) => string): string {
  const s = job.subject, p = job.params || {}
  if (job.kind === 'screening') {
    if (!s) return ''
    return [`選股日 ${dateText(s.date)}`, s.start && s.end ? `區間 ${range(s.start, s.end)}` : '', s.symbols ? `指定 ${fmt(s.symbols)} 檔` : '全市場'].filter(Boolean).join(' · ')
  }
  if (job.kind === 'backtest') {
    if (!s) return ''
    return [`${s.strategy}${s.combo ? `：${s.combo}` : s.version ? ' v' + s.version : ''}`, s.place ? `第 ${s.place}／${s.of} 個組合` : '', range(s.start, s.end)].filter(Boolean).join(' · ')
  }
  if (job.kind === 'pine_notify') return s ? `${s.name} · 交易日 ${dateText(s.date)}` : ''
  const datasets: string[] = Array.isArray(p.datasets) ? p.datasets : []
  const names = datasets.slice(0, 2).map(datasetName).join('、') + (datasets.length > 2 ? ` 等 ${datasets.length} 項` : '')
  const symbols: string[] = Array.isArray(p.symbols) ? p.symbols : []
  const stocks = symbols.length === 1 ? symbols[0] : symbols.length ? `${fmt(symbols.length)} 檔` : ''
  return [names, range(p.start, p.end), stocks].filter(Boolean).join(' · ')
}

type Props = {
  items: Row[]
  serverTime?: string
  selected: number | null
  onSelect: (id: number | null) => void
  onControl: (id: number, action: string) => void
  // Opens a Pine 腳本通知 run on its page: the administrator's own in its
  // notification, another member's read only.
  onOpenPine?: (rule: number, run: number) => void
  // Opens a member's screening or backtest result.
  onOpenResult?: (job: Row) => void
  datasetName: (id: string) => string
  icon: (name: string, size?: number) => ReactNode
}

// The data center's job list: one compact row a job, with what it works on,
// who started a member's task, its state, progress and the next retry. The
// administrator opens every member's result from here (user, 2026-12-21): a
// Pine 腳本通知 run on its own page, a screening or backtest by its run.
export function JobList({ items, serverTime, selected, onSelect, onControl, onOpenPine, onOpenResult, datasetName, icon }: Props) {
  return <div className="job-list">{items.map(j => {
    const user = userTaskKinds.includes(j.kind)
    const pine = j.kind === 'pine_notify'
    const subject = jobSubject(j, datasetName)
    const purpose = purposes[j.params?.purpose] || ''
    const percent = j.total ? Math.min(100, j.done / j.total * 100) : 0
    const state = j.resolved_at ? 'resolved' : j.state
    return <div className={'job-line' + (!pine && selected === j.id ? ' selected' : '') + (user ? ' user-task' : '')} key={j.kind + ':' + j.id} data-kind={j.kind}>
      <div className="job-line-icon" aria-hidden>{icon(pine ? 'bell' : user ? (j.kind === 'backtest' ? 'chart' : 'sliders') : j.kind === 'recalculate' ? 'sliders' : 'database', 15)}</div>
      <div className="job-line-main">
        <div className="job-line-title">
          {pine ? onOpenPine
            ? <button className="link-button" title="在 Pine 腳本通知頁查看這次執行" onClick={() => onOpenPine(j.rule_id || 0, j.id)}>{labels[j.kind]}</button>
            : <strong>{labels[j.kind]}</strong>
            : <button className="link-button" aria-expanded={selected === j.id} onClick={() => onSelect(selected === j.id ? null : j.id)}>{labels[j.kind] || j.kind}</button>}
          <small>#{j.id}</small>
          {purpose && <span className="job-tag">{purpose}</span>}
          {user && j.creator && <span className="job-tag job-owner" title="建立者">{icon('users', 11)}{j.creator}</span>}
          <span className={'badge ' + state}>{j.resolved_at ? labels[state] || state : jobStateText(j)}</span>
        </div>
        <p className="job-line-detail" title={[subject, taskMessage(j)].filter(Boolean).join('\n')}>
          {subject && <span className="job-subject">{subject}</span>}
          <span>{taskMessage(j)}</span>
        </p>
        <JobRetrySchedule state={j.state} nextRun={j.next_run} serverTime={serverTime} compact fill={j.fill}/>
      </div>
      <div className="job-line-progress" title={`${fmt(j.done)} / ${fmt(j.total)} 項`}>
        <div role="progressbar" aria-label="完成進度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={j.total ? Math.round(percent) : undefined}><i style={{ width: percent + '%' }}/></div>
        <span>{j.total ? `${fmt(j.done)} / ${fmt(j.total)}` : '準備中'}</span>
      </div>
      <time className="job-line-time" dateTime={j.updated_at}>{timeText(j.updated_at)}</time>
      <div className="job-line-actions">
        {pine && onOpenPine && <button title="查看這次執行的結果" aria-label={`查看腳本通知 #${j.id} 的結果`} onClick={() => onOpenPine(j.rule_id || 0, j.id)}>{icon('chart', 13)}結果</button>}
        {user && !pine && onOpenResult && j.params?.run_id > 0 && <button title="查看結果" aria-label={`查看${labels[j.kind]} #${j.id} 的結果`} onClick={() => onOpenResult(j)}>{icon('chart', 13)}結果</button>}
        {!pine && ['running', 'queued', 'waiting'].includes(j.state) && <button title="暫停" aria-label={`暫停工作 #${j.id}`} onClick={() => onControl(j.id, 'pause')}>{icon('pause', 13)}</button>}
        {!pine && ['paused', 'needs_input'].includes(j.state) && <button title="續跑" onClick={() => onControl(j.id, 'resume')}>{icon('play', 13)}續跑</button>}
        {!pine && !j.resolved_at && ['completed', 'completed_with_errors', 'needs_input', 'waiting'].includes(j.state) && !(user && ['completed', 'completed_with_errors'].includes(j.state)) &&
          <button title="重試缺口" onClick={() => onControl(j.id, 'retry')}>{icon('refresh', 13)}重試</button>}
      </div>
    </div>
  })}</div>
}
