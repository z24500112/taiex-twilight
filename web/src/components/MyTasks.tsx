import { useEffect, useRef, useState } from 'react'
import {PhoneBehind} from './PhoneList'
import { fmt, labels, timeText, type Row } from '../api'
import { publicText } from '../display'
import { useResource } from './DataHooks'
import { JobRetrySchedule } from './JobRetrySchedule'
import { jobSubject, taskMessage } from './JobList'
import { jobStateText } from './JobFill'
import { TaskSummary } from './WorkbenchTools'
import './MyTasks.css'

type Props = {
 jobsData: { data: Row | null; loading: boolean; error: string; reload: () => void }
 page: number; pageSize: number; state: string; kind: string; search: string
 onPage: (value: number) => void; onPageSize: (value: number) => void
 onState: (value: string) => void; onKind: (value: string) => void; onSearch: (value: string) => void
 onBacktest: (id: number) => void
 onPineRun: (rule: number, run: number) => void
}

function Progress({ job }: { job: Row }) {
 const percent = job.total > 0 ? Math.max(0, Math.min(100, job.done / job.total * 100)) : 0
 return <div className="job-progress"><div role="progressbar" aria-label="任務完成進度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={job.total > 0 ? Math.round(percent) : undefined} aria-valuetext={job.total > 0 ? `${job.done} / ${job.total} 項` : '準備中'}><i style={{ width: percent + '%' }}/></div><span>{fmt(job.done ?? 0)} / {fmt(job.total ?? 0)} 項</span></div>
}

export function MyTasks({ jobsData, page, pageSize, state, kind, search, onPage, onPageSize, onState, onKind, onSearch, onBacktest, onPineRun }: Props) {
 const [selected, setSelected] = useState<number | null>(null)
 const heading = useRef<HTMLHeadingElement>(null)
 const opener = useRef<HTMLButtonElement | null>(null)
 useEffect(() => {
  if (!selected) return
  heading.current?.focus({ preventScroll: true })
  heading.current?.scrollIntoView({ block: 'start' })
 }, [selected])
 const detail = useResource(selected ? `/jobs/${selected}` : null, 8000)
 const job = detail.data
 const change = <T,>(callback: (value: T) => void, value: T) => { setSelected(null); callback(value) }
 const filtered = !!(state || kind || search)
 const clear = () => { setSelected(null); onState(''); onKind(''); onSearch('') }
 return <div className="my-tasks">
  <TaskSummary onState={value => change(onState, value)} showSchedules={false}/>
  <section className="panel">
   <div className="panel-header"><div><h2>任務進度</h2><p>自己的快速選股、策略回測與 Pine 腳本通知，每 8 秒自動更新。</p></div><button onClick={() => { jobsData.reload(); detail.reload() }}>重新整理</button></div>
   <PhoneBehind title="篩選" count={[kind,state,search].filter(Boolean).length}><div className="my-task-filters">
    <label>任務類型<select value={kind} onChange={e => change(onKind, e.target.value)}><option value="">全部類型</option><option value="screening">快速選股</option><option value="backtest">策略回測</option><option value="pine_notify">Pine 腳本通知</option></select></label>
    <label>狀態<select value={state} onChange={e => change(onState, e.target.value)}><option value="">全部狀態</option>{['running', 'waiting', 'paused', 'queued', 'completed', 'errors'].map(value => <option key={value} value={value}>{labels[value]}</option>)}</select></label>
    <label className="my-task-search">搜尋任務<input type="search" placeholder="任務編號或訊息" value={search} onChange={e => change(onSearch, e.target.value)}/></label>
   </div></PhoneBehind>
   {jobsData.error && <p className="notice error" role="alert">{publicText(jobsData.error)}</p>}
   {jobsData.loading && !jobsData.data && <p className="loading-row" role="status">讀取我的任務…</p>}
   <div className="jobs-list" aria-busy={jobsData.loading}>
    {jobsData.data?.items?.map((item: Row) => <div className="job-row" key={item.kind + ':' + item.id} data-kind={item.kind}>
     <div className="job-main"><div className="job-title">{item.kind === 'pine_notify'
      ? <button className="link-button" title="在 Pine 腳本通知頁查看這次執行" disabled={!item.rule_id} onClick={() => onPineRun(item.rule_id, item.id)}>{labels[item.kind]}<small>#{item.id}</small></button>
      : <button className="link-button" aria-expanded={selected === item.id} aria-controls="my-task-detail" onClick={e => { opener.current = e.currentTarget; setSelected(selected === item.id ? null : item.id) }}>{labels[item.kind]}<small>#{item.id}</small></button>}<span className={'badge ' + item.state}>{jobStateText(item)}</span></div>
      <p>{item.kind === 'pine_notify' ? <>{jobSubject(item, id => id)} · {taskMessage(item)}</> : publicText(item.message || '等待執行')}</p><JobRetrySchedule state={item.state} nextRun={item.next_run} serverTime={jobsData.data?.server_time} fill={item.fill}/><Progress job={item}/>
     </div><div className="my-task-updated">更新於 <time dateTime={item.updated_at}>{timeText(item.updated_at)}</time></div>
    </div>)}
   </div>
   {!jobsData.loading && !jobsData.error && !jobsData.data?.items?.length && <div className="empty"><h3>{filtered ? '沒有符合條件的任務' : '尚無選股、回測或腳本通知任務'}</h3><p>{filtered ? '可調整類型、狀態或搜尋條件。' : '在「快速選股」、「策略研究」或「Pine 腳本通知」開始執行後，可在這裡查看進度。'}</p>{filtered && <button onClick={clear}>清除篩選</button>}</div>}
   <nav className="pagination job-pagination" aria-label="我的任務分頁"><span>共 {fmt(jobsData.data?.total ?? 0)} 筆 · 第 {jobsData.data?.page ?? page} / {jobsData.data?.total_pages ?? 1} 頁</span><div className="job-pagination-controls"><label>每頁<select value={pageSize} disabled={jobsData.loading} onChange={e => change(onPageSize, Number(e.target.value))}>{[10, 20, 50].map(size => <option key={size} value={size}>{size} 筆</option>)}</select></label><button disabled={jobsData.loading || page <= 1} onClick={() => change(onPage, page - 1)}>上一頁</button><button disabled={jobsData.loading || page >= (jobsData.data?.total_pages ?? 1)} onClick={() => change(onPage, page + 1)}>下一頁</button></div></nav>
  </section>
  <div id="my-task-detail">{selected && <section className="panel">
   <div className="panel-header"><h2 ref={heading} tabIndex={-1}>任務 #{selected} · 進度明細</h2><button onClick={() => { setSelected(null); opener.current?.focus() }}>關閉明細</button></div>
   <div className="panel-body">
    {detail.error && <p className="notice error" role="alert">{publicText(detail.error)}</p>}
    {detail.loading && !job && <p role="status">讀取任務明細…</p>}
    {job && <><div className="job-title"><strong>{labels[job.kind]}</strong><span className={'badge ' + job.state}>{jobStateText(job)}</span></div><p className="my-task-message">{publicText(job.message || '等待執行')}</p><Progress job={job}/>
     <JobRetrySchedule state={job.state} nextRun={job.next_run} serverTime={job.server_time} fill={job.fill}/>
     <dl className="my-task-meta"><div><dt>建立時間（台北）</dt><dd>{timeText(job.created_at)}</dd></div><div><dt>最後更新（台北）</dt><dd>{timeText(job.updated_at)}</dd></div></dl>
     {job.params?.run_id > 0 && (job.kind === 'screening' ? <a className="button-link" href={`/?screen_run=${job.params.run_id}`}>查看選股結果</a> : <button onClick={() => onBacktest(job.params.run_id)}>查看回測結果</button>)}
    </>}
   </div>
  </section>}</div>
 </div>
}
