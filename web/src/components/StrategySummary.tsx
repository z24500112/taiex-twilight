import type { ReactNode } from 'react'
import { fmt, pct, type Row } from '../api'
import { poolText } from './StrategyPool'

export const strategyTypes: Row = { intraday: '當沖', short: '短線', swing: '波段' }

/** The strategy in a sentence, as the action bar shows it. */
export function strategyText(d: Row): string {
  const sets = d.sets?.length || 1
  const risk = [
    d.type !== 'intraday' && `持有 ${fmt(d.hold_days)} 日`,
    d.stop_loss > 0 && `停損 ${pct(d.stop_loss)}`,
    d.take_profit > 0 && `停利 ${pct(d.take_profit)}`,
  ].filter(Boolean).join('、')
  return [strategyTypes[d.type] || d.type, poolText(d), `${sets} 套進出場`, `最多 ${fmt(d.max_positions)} 檔、每檔 ${pct(d.allocation)}`, risk].filter(Boolean).join(' · ')
}

/** A numbered part of the editor; folded, it shows its summary. */
export function StrategySection({ n, id, title, summary, problem, open, onToggle, children }: {
  n: number; id: string; title: string; summary: ReactNode; problem?: string; open: boolean; onToggle: () => void; children: ReactNode
}) {
  return <section className={'strategy-section' + (problem ? ' has-problem' : '') + (open ? ' open' : '')} id={id}>
    <h3 className="strategy-section-head">
      <button type="button" aria-expanded={open} aria-controls={id + '-body'} onClick={onToggle}>
        <span className="strategy-step" aria-hidden="true">{n}</span>
        <span className="strategy-section-title">{title}</span>
        {problem && <span className="strategy-problem" title={problem}>需修正</span>}
        <span className="strategy-section-summary">{summary}</span>
        <span className="strategy-chevron" aria-hidden="true" />
      </button>
    </h3>
    <div className="strategy-section-body" id={id + '-body'} hidden={!open}>{children}</div>
  </section>
}

/** The bar that stays at the bottom of the editor: the strategy in brief,
 * whether it has unsaved changes, and saving and publishing it. */
export function StrategyBar({ d, dirty, problem, busy, message, onSave, onPublish }: {
  d: Row; dirty: boolean; problem: string; busy: boolean; message: string; onSave: () => void; onPublish: () => void
}) {
  return <div className="strategy-bar">
    <div className="strategy-bar-text">
      <p>{strategyText(d)}</p>
      {problem ? <small className="strategy-bar-problem">{problem}</small>
        : dirty ? <small className="strategy-bar-dirty">有尚未保存的修改</small>
          : <small>草稿已是最新內容</small>}
      {message && <small className="strategy-status" role="status">{message}</small>}
    </div>
    <div className="strategy-actions">
      <button disabled={busy || !!problem} onClick={onSave}>保存草稿</button>
      <button className="primary" disabled={busy || !!problem} onClick={onPublish}>發布新版本</button>
    </div>
  </div>
}
