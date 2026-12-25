import { useEffect, useRef, useState } from 'react'
import { api, fmt, pct, post, today, type Row } from '../api'
import { useResource } from './DataHooks'
import { ConditionEditor } from './ConditionEditor'
import { useConfirm } from './ConfirmDialog'
import { ExplanationTree } from './Strategies'
import { useModules } from '../modules'
import { clean, conditionError, groupRoot, type Condition } from '../conditions'
import { heldParts, reminderState, ruleWords, wireRule, type Reminder, type ReminderList, type ReminderRule } from '../position-reminders'
import './PositionReminders.css'

/** Raised when reminders change or are looked at, for the count in the menu. */
export const remindersEvent = 'position-reminders'
const changed = () => window.dispatchEvent(new Event(remindersEvent))
const signed = (v: number) => (v > 0 ? '+' : '') + pct(v)
const tint = (v: number) => v === 0 ? '' : v > 0 ? 'up' : 'down'

/** A reminder's stock and rule: a new one of the member's, one of a stock a
 * backtest still holds (`from`), or a change of one (`item`). */
export function ReminderForm({ from, item, onSaved, onClose }: { from?: { run: number; symbol: string; name: string; entry: string }; item?: Reminder; onSaved: () => void; onClose: () => void }) {
  const catalog = useResource('/rule-fields'), rule: ReminderRule = item?.rule || { days: 5 }, fixed = !!from || !!item?.from_backtest
  const [symbol, setSymbol] = useState(item?.symbol || from?.symbol || ''), [entry, setEntry] = useState(item?.entry_date || today()), [price, setPrice] = useState(item ? String(item.entry_price) : '')
  const [mode, setMode] = useState<'days' | 'condition' | 'both'>(rule.days && rule.condition ? 'both' : rule.condition ? 'condition' : 'days'), [days, setDays] = useState(String(rule.days || 5)), [op, setOp] = useState<'and' | 'or'>(rule.op || 'or')
  const [condition, setCondition] = useState<Condition>(() => groupRoot(rule.condition || { op: 'gte', left: { field: 'position_return' }, right: { value: .1 } }))
  const [note, setNote] = useState(item?.note || ''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  // What a strategy may read, the held position's fields too; 盤中價 has its own rules.
  const fields: Row[] = (catalog.data?.items || []).map((f: Row) => ({ ...f, disabled: f.screen_only || f.intraday }))
  const count = Number(days), box = useRef<HTMLElement>(null)
  // In braces: a browser's scrollIntoView gives a promise, which is no clean-up.
  useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }) }, [])
  const problem = !fixed && !item && !/^\w{4,8}$/.test(symbol.trim()) ? '請輸入股票代號' : !fixed && !entry ? '請選擇進場日' : !fixed && !(Number(price) > 0) ? '請輸入進場價'
    : mode !== 'condition' && !(Number.isInteger(count) && count >= 1 && count <= 1250) ? '提醒天數需為 1～1250 的整數' : mode !== 'days' && conditionError(condition, fields as any) || ''
  async function save() {
    setBusy(true); setError('')
    const body = { rule: wireRule(mode, count, op, clean(condition)), note: note.trim(), ...(fixed ? {} : { entry_date: entry, entry_price: Number(price) }), ...(from ? { run_id: from.run, symbol: from.symbol } : item ? {} : { symbol: symbol.trim().toUpperCase() }) }
    try { await post(item ? `/position-reminders/${item.id}` : '/position-reminders', body, item ? 'PUT' : 'POST'); changed(); onSaved() }
    catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return <section ref={box} className="reminder-form" aria-label={item ? '修改提醒' : '新增提醒'}>
    <h4>{item ? `修改提醒：${item.symbol} ${item.name || ''}` : from ? `提醒我：${from.symbol} ${from.name}` : '登記股票與提醒'}</h4>
    {fixed ? <p className="small-note">進場日 {item?.entry_date || from?.entry}。沿用這次回測結束時的持倉，持有天數與報酬率接著往下算。</p>
      : <div className="strategy-fields"><label>股票代號<input value={symbol} disabled={!!item} maxLength={8} onChange={e => setSymbol(e.target.value)} /></label>
        <label>進場日<input type="date" value={entry} max={today()} onChange={e => setEntry(e.target.value)} /></label>
        <label>進場價<input type="number" min="0" step="any" value={price} onChange={e => setPrice(e.target.value)} /></label></div>}
    <div className="strategy-fields"><label>提醒方式<select value={mode} onChange={e => setMode(e.target.value as typeof mode)}><option value="days">天數到了提醒</option><option value="condition">條件成立時提醒</option><option value="both">天數與條件一起用</option></select></label>
      {mode !== 'condition' && <label>進場後第幾個交易日<input type="number" min="1" max="1250" value={days} onChange={e => setDays(e.target.value)} /></label>}
      {mode === 'both' && <label>兩者的關係<select value={op} onChange={e => setOp(e.target.value as typeof op)}><option value="or">任一成立就提醒</option><option value="and">同時成立才提醒</option></select></label>}</div>
    {mode !== 'days' && catalog.data && <ConditionEditor value={condition} onChange={setCondition} fields={fields as any} />}
    <label className="reminder-note">備註（選填）<input value={note} maxLength={200} onChange={e => setNote(e.target.value)} /></label>
    <p className="small-note">進場當天算第 1 天。每個交易日盤後資料到齊時判斷一次，成立時只提醒一次；修改提醒內容後會重新開始。提醒不會改變回測，也不會下單。</p>
    {(error || problem) && <p className="notice error" role="alert">{error || problem}</p>}
    <div className="strategy-actions"><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="button" className="primary" disabled={busy || !!problem || !catalog.data} onClick={() => void save()}>{busy ? '儲存中…' : '儲存提醒'}</button></div>
  </section>
}

/** 個股提醒: what has been told, and every reminder with where it stands. */
export function PositionReminders({ openStock, openRun }: { openStock: (symbol: string, date?: string) => void; openRun: (id: number) => void }) {
  const list = useResource<ReminderList>('/position-reminders', 60000), catalog = useResource('/rule-fields'), on = !!useModules().modules?.reminders
  const [form, setForm] = useState<'new' | number | null>(null), [open, setOpen] = useState(0), [error, setError] = useState(''), [busy, setBusy] = useState(false), [ask, dialog] = useConfirm()
  const fields: Row[] = catalog.data?.items || [], items = list.data?.items || [], hits = list.data?.hits || [], changing = items.find(r => r.id === form)
  useEffect(() => { const f = () => void list.reload(); window.addEventListener(remindersEvent, f); return () => window.removeEventListener(remindersEvent, f) }, [list.reload])
  async function act(work: () => Promise<unknown>) { setBusy(true); setError(''); try { await work(); changed() } catch (e) { setError((e as Error).message) } finally { setBusy(false) } }
  const remove = async (r: Reminder) => { if (await ask({ title: `刪除 ${r.symbol} ${r.name || ''} 的提醒？`, message: '這筆提醒和它的提醒紀錄都會刪除。', confirm: '刪除', danger: true })) await act(() => api(`/position-reminders/${r.id}`, { method: 'DELETE' })) }
  const stock = (x: { symbol: string; name: string | null }) => <button type="button" className="link-button" onClick={() => openStock(x.symbol)}>{x.symbol} {x.name || ''}</button>
  return <div className="position-reminders">
    {!on && <p className="notice" role="status">「個股提醒」模組已關閉：不會再判斷或通知，原本的內容都還在。可在「功能模組」重新開啟。</p>}
    {(list.error || error) && <p className="notice error" role="alert">{error || list.error}</p>}
    <section className="panel"><div className="panel-header"><h2>提醒清單{!!list.data?.unseen && <b className="comment-unread">{list.data.unseen}</b>}</h2>
      {!!list.data?.unseen && <button type="button" disabled={busy} onClick={() => void act(() => post('/position-reminders/seen', { all: true }))}>全部標為已查看</button>}</div>
      <div className="panel-body">{!list.data ? <p role="status">載入提醒…</p> : !hits.length ? <p className="small-note">還沒有成立的提醒。</p>
        : <ul className="reminder-hits">{hits.map(h => <li key={h.id} className={h.seen_at ? '' : 'unseen'}><div><p>{stock(h)}<span>{h.date}</span>{!h.seen_at && <em>未查看</em>}</p>
          <p>{heldParts(h.rule, h.day, fields)}</p><p className="small-note">收盤 {fmt(h.day.close, 2)} · 持有 {fmt(h.day.days)} 天 · 報酬 <span className={tint(h.day.return)}>{signed(h.day.return)}</span> · 距最高收盤 {pct(-h.day.drawdown)}{h.note && ` · ${h.note}`}</p>
          {open === h.id && h.day.evidence && <ExplanationTree value={h.day.evidence} condition={h.rule.condition} fields={fields} />}</div>
          <span className="reminder-tools">{h.day.evidence && <button type="button" className="link-button" aria-expanded={open === h.id} onClick={() => setOpen(open === h.id ? 0 : h.id)}>{open === h.id ? '收合' : '條件值'}</button>}
            {h.run_id && <button type="button" className="link-button" onClick={() => openRun(h.run_id!)}>看回測</button>}
            {!h.seen_at && <button type="button" className="link-button" disabled={busy} onClick={() => void act(() => post('/position-reminders/seen', { ids: [h.id] }))}>標為已查看</button>}</span></li>)}</ul>}</div></section>
    <section className="panel"><div className="panel-header"><h2>設定中的提醒{items.length > 0 && `（${items.length}）`}</h2><button type="button" className="primary" onClick={() => setForm(form === 'new' ? null : 'new')}>＋登記股票</button></div>
      <div className="panel-body">
        {form === 'new' && <ReminderForm key="new" onSaved={() => setForm(null)} onClose={() => setForm(null)} />}
        {changing && <ReminderForm key={changing.id} item={changing} onSaved={() => setForm(null)} onClose={() => setForm(null)} />}
        {list.data && !items.length && form !== 'new' && <p className="small-note">還沒有提醒。可以按「登記股票」輸入自己買進的股票，或在「回測結果」的期末持倉按「提醒我」。</p>}
        {items.length > 0 && <div className="table-scroll"><table className="reminder-table"><thead><tr><th>股票</th><th>進場</th><th>提醒條件</th><th>目前狀態</th><th>持有</th><th>收盤／報酬</th><th aria-label="操作" /></tr></thead>
          <tbody>{items.map(r => { const state = reminderState(r, on)
            return <tr key={r.id}><td>{stock(r)}{r.from_backtest ? <small>{r.run_id ? <button type="button" className="link-button" onClick={() => openRun(r.run_id!)}>回測 #{r.run_id}</button> : '來自回測'}</small> : <small>自己登記</small>}</td>
              <td>{r.entry_date}<small>{fmt(r.entry_price, 2)} 元</small></td><td className="reminder-rule">{ruleWords(r.rule, fields)}{r.note && <small>{r.note}</small>}</td>
              <td><span className={'reminder-state ' + state.tone}>{state.text}</span>{r.last && <small>資料日 {r.last.date}</small>}</td><td>{r.last ? `${fmt(r.last.days)} 天` : '—'}</td>
              <td>{r.last ? <>{fmt(r.last.close, 2)}<small className={tint(r.last.return)}>{signed(r.last.return)}</small></> : '—'}</td>
              <td><span className="reminder-tools"><button type="button" className="link-button" onClick={() => setForm(form === r.id ? null : r.id)}>修改</button>
                {!r.hit && <button type="button" className="link-button" disabled={busy} onClick={() => void act(() => post(`/position-reminders/${r.id}`, { rule: r.rule, note: r.note, enabled: !r.enabled }, 'PUT'))}>{r.enabled ? '暫停' : '繼續'}</button>}
                <button type="button" className="link-button" disabled={busy} onClick={() => void remove(r)}>刪除</button></span></td></tr> })}</tbody></table></div>}
        <p className="small-note">提醒成立時會列在上面的清單，並送到你已設定的通知方式；可在「通知設定」的「任務通知」關閉。自己登記的報酬率以價格計算並加上股利，不含手續費與交易稅。這是研究工具，不是個人化的投資建議，我也不是持牌的投資顧問。</p></div></section>
    {dialog}
  </div>
}
