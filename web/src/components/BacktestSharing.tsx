import { useEffect, useState, type KeyboardEvent } from 'react'
import { api, post, fmt, pct, labels, type Row } from '../api'
import { useResource } from './DataHooks'
import { useConfirm } from './ConfirmDialog'
import { describe, groupRoot, operandText } from '../conditions'
import { riskConditions, riskText, setName } from './StrategySets'
import { sharedTime } from './SharedItems'
import './SharedItems.css'
import { kindLabel } from '../strategy-rules'
import './BacktestSharing.css'

// A backtest's version, sharing and discussion: every backtest shows the
// version it ran and copies it into a new strategy draft; its owner shares it
// with every member, and a shared one carries a comment thread.

const types: Row = { intraday: '當沖', short: '短線', swing: '波段' }
/** Others' new comments were read: the sidebar's count refreshes. */
export const commentsReadEvent = 'backtest-comments-read'
/** The longest comment (maxComment in backtest_comments.go). */
const maxComment = 2000

/** The stocks a version tried: a template, the watchlist fixed at publishing, typed codes or whole markets. */
function poolText(v: Row): string {
  if (v.screen) return `快速選股範本「${v.screen.name || '—'}」每天選出的股票`
  const markets = (v.markets || []).map((m: string) => labels[m] || m).join('、') + (v.include_etf ? '，含 ETF' : '')
  if (v.watch_only) return `自選股${v.watched_on ? `（${v.watched_on} 發布時 ${fmt(v.symbols?.length || 0)} 檔）` : ''} · ${markets}`
  if (v.symbols?.length) return `指定 ${fmt(v.symbols.length)} 檔：${v.symbols.slice(0, 12).join('、')}${v.symbols.length > 12 ? '…' : ''}`
  return markets || '—'
}

/** The settings a version's sets share: its pool, order, risk, money and costs. */
export function VersionSettings({ v, fields }: { v: Row; fields: Row[] }) {
  const risk = [v.type !== 'intraday' && `持有 ${fmt(v.hold_days)} 個交易日`, v.stop_loss ? `收盤確認停損 ${pct(v.stop_loss)}` : '不停損',
    v.take_profit ? `收盤確認停利 ${pct(v.take_profit)}` : '不停利'].filter(Boolean).join(' · ')
  return <>
    <dl className="backtest-version-grid">
      <div><dt>股票池</dt><dd>{poolText(v)}</dd></div>
      <div><dt>同時入選時的排序</dt><dd>{v.sort ? operandText(v.sort, fields as any) : '—'} · {v.descending ? '由大到小' : '由小到大'}</dd></div>
      <div><dt>共用風控</dt><dd>{risk}</dd></div>
      <div><dt>資金</dt><dd>初始資金 {fmt(v.initial_cash)} 元 · 最多 {fmt(v.max_positions)} 檔 · 每檔 {pct(v.allocation)}
        {v.type === 'intraday' && <> · {v.last_entry} 停止進場 · {v.flatten} 平倉</>}</dd></div>
      <div><dt>交易成本</dt><dd>雙邊手續費率 {pct(v.commission)} · 最低 {fmt(v.minimum_fee)} 元 · 單邊滑價 {pct(v.slippage)} · 成交量參與上限 {pct(v.participation)}</dd></div>
    </dl>
    {v.screen?.definition?.condition && <p className="backtest-version-line"><span className="refine-tag">選股範本條件</span>{describe(groupRoot(v.screen.definition.condition), fields as any)}</p>}
  </>
}

/**
 * 版本條件: the version a backtest ran — its pool, each set's conditions and
 * risk, the order and the money — and 「複製此版本到策略研究」, which saves it
 * as a new strategy draft of the member's and opens it. Within a comparison's
 * report, whose settings are above, it is the combination's rules.
 */
export function BacktestVersion({ id, d, within, onStrategy }: { id: number; d: Row; within?: boolean; onStrategy: (id: number) => void }) {
  const catalog = useResource('/rule-fields')
  const fields: Row[] = catalog.data?.items || []
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const v: Row = d.definition || {}
  const sets: Row[] = v.sets?.length ? v.sets : [{ entry: v.entry, exit: v.exit }]
  const text = (c?: Row) => c ? describe(groupRoot(c as any), fields as any) : '—'
  async function copy() {
    setBusy(true); setError('')
    try { const copied = await post(`/backtests/${id}/copy-strategy`); onStrategy(copied.id) }
    catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return <details className="backtest-version" open>
    <summary><b>{within ? '這個組合的條件' : '版本條件'}</b><span>{within ? '進場、出場與風控規則' : `版本 ${d.version} · ${types[v.type] || ''} · ${sets.length} 套進出場條件`}</span></summary>
    <div className="backtest-version-body">
      {!within && <VersionSettings v={v} fields={fields} />}
      {v.combo && <p className="backtest-version-line"><span className="refine-tag">規則組合</span>{v.combo.name}：{(v.combo.rules || []).map((r: Row) => `${kindLabel(r.kind)}「${r.name}」第 ${r.version} 版`).join('、')}</p>}
      {sets.map((s, i) => <section className="backtest-version-set" key={i} aria-label={setName(s, i)}>
        <h4>{sets.length > 1 || s.name ? setName(s, i) : '進出場條件'}<small>{riskText(s, v)}</small></h4>
        <p className="backtest-version-line"><span className="refine-tag added">進場</span>{text(s.entry)}</p>
        <p className="backtest-version-line"><span className="refine-tag">出場</span>{text(s.exit)}</p>
        {riskConditions.map(([label, key]) => s[key] && <p className="backtest-version-line" key={key}><span className="refine-tag">{label}</span>{text(s[key])}</p>)}
      </section>)}
      {/* Another member's private backtest, read by an administrator: only its owner or, once shared, members copy it. */}
      {(d.mine || d.shared_at) && <div className="backtest-version-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void copy()}>{busy ? '建立中…' : within ? '複製這個組合到策略研究' : '複製此版本到策略研究'}</button>
        <span className="small-note">{d.mine
          ? '建立一個新的策略草稿，內容和這個版本相同；原策略和它的草稿都不會被改動。'
          : `建立一個新的策略草稿；分享者的自選群組不會帶過來，連動的選股範本會複製一份到你的範本。`}</span>
        {error && <p role="alert" className="notice error">{error}</p>}
      </div>}
    </div>
  </details>
}

/** The owner's switch: share the backtest at path, or a comparison's whole
 * report, with every member, or stop. */
export function BacktestShare({ path, d, report, onChanged }: { path: string; d: Row; report?: boolean; onChanged: () => void }) {
  const [shared, setShared] = useState(!!d.shared_at), [busy, setBusy] = useState(false), [message, setMessage] = useState('')
  useEffect(() => setShared(!!d.shared_at), [path, d.shared_at])
  useEffect(() => setMessage(''), [path])
  // Backtests of a comparison shared one by one, before they were a report.
  const alone = report && !d.shared_at ? Number(d.shared_alone || 0) : 0, waiting = report && !d.completed
  async function share(next: boolean) {
    setShared(next); setBusy(true); setMessage('')
    try {
      await post(`${path}/sharing`, { shared: next }, 'PUT')
      onChanged()
      setMessage(next ? report ? '已分享整份報告給全站會員：他們可以比較所有組合、查看每個組合的完整結果，並在下方留言討論。' : '已分享給全站會員：他們可以查看完整結果、複製這個版本，並在下方留言討論。' : '已取消分享，現在只有你看得到；既有留言保留，但不能再新增。')
    } catch (e) { setShared(!next); setMessage((e as Error).message) } finally { setBusy(false) }
  }
  return <div className="share-tools backtest-share" role="group" aria-label="回測分享">
    <label className="share-switch"><input type="checkbox" checked={shared} disabled={busy || waiting && !shared} onChange={e => void share(e.target.checked)} />{report ? '分享整份報告給全站會員' : '分享給全站會員'}</label>
    <span className="share-state">{shared ? (d.shared_at ? `已分享（${sharedTime(d.shared_at)} 起）` : '已分享') : waiting ? '全部組合完成後才能分享' : alone > 0 ? `目前只單獨分享了其中 ${alone} 個組合` : '未分享，只有你看得到'}</span>
    {alone > 0 && !waiting && <button type="button" disabled={busy} onClick={() => void share(false)}>取消單獨分享</button>}
    {message && <p role="status" className="share-message">{message}</p>}
  </div>
}

/** A shared backtest's comment thread; reading it marks it read. */
export function BacktestComments({ id, d }: { id: number; d: Row }) {
  const list = useResource<{ items: Row[]; open: boolean }>(`/backtests/${id}/comments`, 30000)
  const [body, setBody] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [ask, confirmDialog] = useConfirm()
  useEffect(() => { if (list.data) window.dispatchEvent(new Event(commentsReadEvent)) }, [list.data])
  useEffect(() => { setBody(''); setError('') }, [id])
  // Sharing switched on or off: whether new comments are taken changes with it.
  const reload = list.reload
  useEffect(() => { void reload() }, [d.shared_at, reload])
  const items = list.data?.items || []
  const open = list.data ? list.data.open : !!d.shared_at
  if (!open && !items.length) return null
  const length = [...body.trim()].length
  async function send() {
    if (!length || length > maxComment || busy) return
    setBusy(true); setError('')
    try { await post(`/backtests/${id}/comments`, { body }); setBody(''); await list.reload() }
    catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  async function remove(c: Row) {
    if (!await ask({ title: '刪除這則留言？', message: '刪除後無法復原。', confirm: '刪除', danger: true })) return
    setError('')
    try { await api(`/backtest-comments/${c.id}`, { method: 'DELETE' }); await list.reload() }
    catch (e) { setError((e as Error).message) }
  }
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() } }
  return <section className="backtest-comments" aria-label="留言討論">
    <header><h3>留言討論</h3><span>{items.length ? `${items.length} 則` : '還沒有留言'}{open ? ' · 留言會公開給全站會員' : ' · 已取消分享，只有你看得到'}</span></header>
    {list.error && <p role="alert" className="notice error">{list.error}</p>}
    {items.length > 0 && <ol className="backtest-comment-list">{items.map(c => <li key={c.id} className={c.mine ? 'mine' : ''}>
      <div className="backtest-comment-head"><b>{c.user}</b>{c.user === d.owner && <span className="refine-tag">回測作者</span>}<time dateTime={c.created_at}>{sharedTime(c.created_at)}</time>
        {c.can_delete && <button type="button" className="link-button" onClick={() => void remove(c)}>刪除</button>}</div>
      <p>{c.body}</p>
    </li>)}</ol>}
    {open && <div className="backtest-comment-form">
      <label htmlFor={`comment-${id}`}>寫下你的看法或改良建議</label>
      <textarea id={`comment-${id}`} value={body} maxLength={maxComment + 200} rows={3} disabled={busy}
        placeholder="例如：停損改 20% 後勝率掉到 76%，但最大回落少了 3 個百分點" onChange={e => setBody(e.target.value)} onKeyDown={keys} />
      <div className="backtest-comment-actions">
        <span className={length > maxComment ? 'over' : ''}>{fmt(length)}／{fmt(maxComment)} 字 · Ctrl＋Enter 送出</span>
        <button type="button" className="primary" disabled={busy || !length || length > maxComment} onClick={() => void send()}>{busy ? '送出中…' : '送出留言'}</button>
      </div>
    </div>}
    {error && <p role="alert" className="notice error">{error}</p>}
    {confirmDialog}
  </section>
}

/** 他人分享: the backtests other members share, newest first. */
export function SharedBacktestList({ list, selected, batch, onSelect, onBatch }: { list: ReturnType<typeof useResource<{ items: Row[] }>>; selected: number; batch: number; onSelect: (id: number) => void; onBatch: (id: number) => void }) {
  const items = list.data?.items || []
  const signed = (v: unknown) => v == null ? '—' : (Number(v) > 0 ? '+' : '') + pct(v)
  const tint = (v: unknown) => v == null || Number(v) === 0 ? '' : Number(v) > 0 ? 'up' : 'down'
  if (list.error) return <p role="alert" className="notice error">{list.error}</p>
  if (!list.data) return <p className="panel-body" role="status">讀取他人分享的回測…</p>
  if (!items.length) return <p className="panel-body shared-empty">目前沒有其他會員分享的回測。打開自己回測上方的「分享給全站會員」，大家就能一起看結果、留言討論。</p>
  return <div className="table-scroll"><table className="research-table shared-backtests">
    <thead><tr><th>策略／版本</th><th>分享者</th><th>期間</th><th className="num">總報酬</th><th className="num">勝率</th><th className="num">最大回落</th><th>留言</th></tr></thead>
    <tbody>{items.map(r => { const p = (r.batch ? r.best?.performance : r.performance) || {}
      return <tr key={r.batch ? 'b' + r.batch : r.id} aria-current={(r.batch ? r.batch === batch : !batch && r.id === selected) ? 'true' : undefined}>
        <td>{r.batch ? <button className="link-button" onClick={() => onBatch(r.batch)}>{r.name}<small>組合比較報告 · {fmt(r.total)} 個組合 · {types[r.type] || ''}</small>{r.best && <small>右邊是總報酬最高的「{r.best.name}」</small>}</button>
          : <button className="link-button" onClick={() => onSelect(r.id)}>{r.name}{r.combo ? '' : ` · v${r.version}`}<small>#{r.id}{r.combo ? ` · 組合：${r.combo}` : ''} · {types[r.type] || ''}</small></button>}</td>
        <td>{r.owner}<small>分享於 {sharedTime(r.shared_at)}</small></td>
        <td>{r.start}～{r.end}</td>
        <td className={'num ' + tint(p.total_return)}>{signed(p.total_return)}</td>
        <td className="num">{pct(p.win_rate)}</td>
        <td className="num down">{p.max_drawdown == null ? '—' : pct(p.max_drawdown)}</td>
        <td><CommentCount comments={r.comments} unread={r.unread} /></td>
      </tr> })}</tbody>
  </table></div>
}

/** A row's comments, with the unread ones. */
export function CommentCount({ comments, unread }: { comments?: number; unread?: number }) {
  if (!comments) return <span className="quiet-label">—</span>
  return <span className="comment-count">{fmt(comments)} 則{unread ? <b className="comment-unread">{fmt(unread)} 則新留言</b> : null}</span>
}
