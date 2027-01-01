import { useIsAdministrator } from './AuthContext'
import { usePhone } from '../phone'
import { ItemShelf, PhoneAbout } from './PhoneList'
import { AdminOnly } from './AdminOnly'
import { fieldEvidenceText, fieldAvailabilityText } from "../conditions"
import { formatConditionValue } from '../conditions'
import { useManageData } from './Membership'
import { publicText } from '../display'
import { useEffect, useRef, useState } from 'react'
import { api, post, fmt, pct, today, yearsAgo, labels, type Row } from '../api'
import { useResource } from './DataHooks'
import { GlossaryText } from './Glossary'
import { OperandEditor } from './ConditionEditor'
import { OwnItemTools, SharedButton } from './SharedItems'
import { comparison, groups, groupRoot, clean, describe, type Condition } from '../conditions'
import { StrategySets, setError, setName, riskText, riskConditionKeys } from './StrategySets'
import { StrategyPool, poolText } from './StrategyPool'
import { StrategyBar, StrategySection, strategyTypes } from './StrategySummary'
import { BehindList, useReadiness } from './DataReadiness'
import { isReady, type Readiness } from '../readiness'
import { StrategyCombos } from './StrategyCombos'
import { useModules } from '../modules'
import './Strategies.css'

/** The editor keeps every strategy as condition sets: one without sets has
 * its entry and exit as its first. */
function editable(d: Row): Row {
  const sets = (d.sets?.length ? d.sets : [{ entry: d.entry, exit: d.exit }]).map((s: Row) => {
    const set: Row = { ...s, entry: groupRoot(s.entry), exit: groupRoot(s.exit) }
    for (const key of riskConditionKeys) if (s[key]) set[key] = groupRoot(s[key])
    return set
  })
  return { ...d, sets }
}
/** The definition as saved: entry and exit are the first set's, and sets are
 * listed only when there are several or the first is named or has its own risk. */
function wire(d: Row): Row {
  const sets = d.sets.map((s: Row) => {
    const out: Row = { entry: clean(s.entry), exit: clean(s.exit) }
    const name = (s.name || '').trim()
    if (name) out.name = name
    for (const key of ['hold_days', 'stop_loss', 'take_profit', 'add_ratio', 'max_adds']) if (s[key] != null) out[key] = s[key]
    for (const key of riskConditionKeys) if (s[key]) out[key] = clean(s[key])
    return out
  })
  const { sets: _, ...rest } = d
  const plain = sets.length === 1 && Object.keys(sets[0]).length === 2
  return { ...rest, entry: sets[0].entry, exit: sets[0].exit, ...(plain ? {} : { sets }) }
}
/** What a script wrote on a stock's candle; the lines a phrase was found in stand out. */
export function ScriptLines({ value }: { value: Row }) { const lines: string[] = value.lines || [], found: string[] = value.found || []; return lines.length ? <ul className="script-lines" aria-label="K 線上的腳本文字">{lines.map(line => <li key={line} className={found.some(phrase => line.includes(phrase)) ? 'found' : undefined}>{line}</li>)}</ul> : <p className="small-note">這一天的 K 線上沒有腳本文字</p> }
export function ExplanationTree({ value, condition, fields = [] }: { value: Row; condition?: Condition; fields?: Row[] }) { const administrator = useIsAdministrator(); const unit = fields.find(f => f.id === condition?.left?.field)?.unit; const val = (x: any) => formatConditionValue(x, unit); return <div className="condition-group"><b className={value.result === true ? 'up' : value.result === false ? 'down' : 'unavailable'}>{value.result == null ? '未知' : value.result ? '符合' : '未符合'}</b> · {condition ? describe(condition, fields as any) : ({ ...comparison, ...groups } as Row)[value.op] || value.op}{(value.lines || value.found) && <ScriptLines value={value}/>}{value.left != null && <span> · 實際 {val(value.left)}／比較 {val(value.right)}</span>}{value.reason && <p>{publicText(value.reason)}</p>}{[value.left_info, value.right_info].filter(Boolean).map((info: Row, i: number) => <small className="condition-evidence" key={i}>{fieldEvidenceText(info, administrator)}</small>)}{value.children?.map((x: Row, i: number) => <ExplanationTree key={i} value={x} condition={condition?.children?.[["count", "consecutive"].includes(condition?.op || "") ? 0 : i]} fields={fields} />)}</div> }
const yesterday = () => { const d = new Date(today() + 'T12:00:00'); d.setDate(d.getDate() - 1); return d.toISOString().slice(0, 10) }
const verdict = (v?: Row) => v?.result == null ? ['未知', 'unavailable'] : v.result ? ['符合', 'up'] : ['未符合', 'down']

const percentKeys = ['allocation', 'stop_loss', 'take_profit', 'commission', 'slippage', 'participation']
/** A number setting of the strategy; a ratio is typed as a percentage. */
function NumberField({ d, change, field, label, step }: { d: Row; change: (next: Row) => void; field: string; label: string; step: number }) {
  const percent = percentKeys.includes(field)
  return <label>{label}{percent ? '（%）' : ''}<input type="number" min="0" step={step}
    value={percent ? Number((d[field] * 100).toPrecision(12)) : d[field]}
    onChange={e => change({ ...d, [field]: Number(e.target.value) / (percent ? 100 : 1) })} /></label>
}

/** A day's check of every set on one stock, and which set it would enter by. */
function PreviewResult({ preview, d, fields }: { preview: Row; d: Row; fields: Row[] }) {
  const results: Row[] = preview.sets?.length ? preview.sets : [{ entry: preview.entry, exit: preview.exit }]
  const chosen = results.findIndex(s => s.entry?.result === true)
  const blocked = results.findIndex(s => s.entry?.result == null)
  const pool: Row | undefined = preview.pool
  const poolText = pool && ({ matched: '這天範本有選出這檔股票。', unmatched: '這天範本沒有選出這檔股票，不會判斷進場。', unknown: '這天範本算不出這檔股票（資料不足），不會判斷進場。', out: '這檔股票不在範本的選股範圍內。' } as Row)[pool.status]
  const decision = pool && pool.status !== 'matched' ? '範本這天沒有選出這檔股票，所以不判斷進場；持有中的股票仍照各套條件出場。'
    : blocked >= 0 && (chosen < 0 || blocked < chosen)
    ? `${setName(d.sets[blocked], blocked)}的進場條件算不出來，這天不會判斷後面的套別。`
    : chosen >= 0 ? `這天會用「${setName(d.sets[chosen], chosen)}」進場，之後依這一套出場。` : '這天沒有任何一套的進場條件成立。'
  return <div className="strategy-preview">
    <p className="small-note">{String(preview.date).replace('T', ' ')} · {preview.historical_basis}</p>
    {pool && <p className={'strategy-preview-pool ' + (pool.status === 'matched' ? 'up' : 'down')}>連動快速選股：{poolText}</p>}
    <p className="strategy-preview-decision" role="status">{decision}</p>
    {d.sets.some((s: Row) => riskConditionKeys.some(key => s[key])) && <p className="small-note">停利、停損、續抱、加碼條件要用持有後的資料（例如持有報酬率），試算只看進場與出場條件。</p>}
    {results.map((r, i) => {
      const set = d.sets[i] || {}, [entry, entryClass] = verdict(r.entry), [exit, exitClass] = verdict(r.exit)
      return <details key={i} className={'strategy-preview-set' + (i === chosen ? ' chosen' : '')} open={results.length === 1}>
        <summary><b>{setName(set, i)}</b><span>進場 <em className={entryClass}>{entry}</em></span><span>出場 <em className={exitClass}>{exit}</em></span></summary>
        <h4>進場條件</h4><ExplanationTree value={r.entry} condition={set.entry} fields={fields} />
        <h4>出場條件</h4><ExplanationTree value={r.exit} condition={set.exit} fields={fields} />
      </details>
    })}
  </div>
}

const sectionIds = ['strategy-basics', 'strategy-pool', 'strategy-sets', 'strategy-money', 'strategy-preview', 'strategy-run'] as const

export function Strategies({ notify, onRun, onBatch }: { notify: (s: string) => void; onRun: (id: number) => void; onBatch: (id: number) => void }) {
  const canManage = useManageData(), administrator = useIsAdministrator()
  const catalog = useResource('/rule-fields'), list = useResource('/strategies')
  const [id, setId] = useState<number | null>(null), [name, setName_] = useState('我的均線策略'), [d, setD] = useState<Row | null>(null)
  const [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [preview, setPreview] = useState<Row | null>(null)
  const [symbol, setSymbol] = useState('2330'), [date, setDate] = useState(yesterday()), [start, setStart] = useState(yearsAgo()), [end, setEnd] = useState(yesterday())
  const [version, setVersion] = useState(0), [preflight, setPreflight] = useState<Row | null>(null), [behind, setBehind] = useState<Readiness | null>(null)
  const [ready, readyDialog] = useReadiness(), combining = !!useModules().modules?.combos
  const [closed, setClosed] = useState<Record<string, boolean>>({}), [saved, setSaved] = useState('')
  // On a phone one part is open at a time.
  const phone = usePhone(), [part, setPart] = useState('strategy-basics')
  const versions = useResource(id ? `/strategies/${id}/versions` : null)
  // The versions the member published: a combination's is made by its comparison and run again from there.
  const published: Row[] = (versions.data?.items || []).filter((v: Row) => !v.definition?.combo)
  // A new strategy gets its id while it is being published: the list of versions is read again through its latest reader.
  const reloadVersions = useRef(versions.reload); reloadVersions.current = versions.reload
  // 僅自選股：the member's groups for the pool, and the stocks the chosen version was published with.
  const watchGroups = useResource(d?.watch_only ? '/watchlist-groups' : null)
  // 快速選股範本：the member's templates, for a pool that follows one.
  const templates = useResource('/screeners')
  const snapshot = (n: string, def: Row) => JSON.stringify([n, wire(def)])
  function open(sid: number | null, n: string, draft: Row) {
    const next = editable(structuredClone(draft))
    setId(sid); setName_(n); setD(next); setSaved(sid ? snapshot(n, next) : ''); setVersion(0); setPreflight(null); setPreview(null)
  }
  useEffect(() => { if (catalog.data?.defaults && !d) open(null, '我的均線策略', catalog.data.defaults) }, [catalog.data])
  useEffect(() => { const sid = Number(sessionStorage.getItem('open-strategy')); const found = list.data?.items?.find((s: Row) => s.id === sid); if (found) { open(found.id, found.name, found.draft); sessionStorage.removeItem('open-strategy') } }, [list.data])
  // A comparison's report leads back to its strategy's 規則組合.
  useEffect(() => { if (id && combining && sessionStorage.getItem('open-combos')) { sessionStorage.removeItem('open-combos'); jump('strategy-combos') } }, [id, combining])
  // A held position's fields (持有報酬率…) are for the take-profit and stop-loss conditions alone.
  const riskFields: Row[] = (catalog.data?.items || []).map((f: Row) => ({ ...f, disabled: f.screen_only || (d?.type === 'intraday' && f.intraday) || (!!d?.include_etf && f.stock_only) }))
  const fields: Row[] = riskFields.map(f => f.position ? { ...f, disabled: true } : f)
  function change(next: Row) { setD(next); setVersion(0); setPreflight(null); setPreview(null) }
  async function save(publish = false) {
    if (!d) return
    setBusy(true); setMessage('')
    try {
      const saved = await post(id ? `/strategies/${id}` : '/strategies', { name, definition: wire(d) }, id ? 'PUT' : 'POST')
      setId(saved.id); setSaved(snapshot(name, d)); list.reload()
      if (publish) { const v = await post(`/strategies/${saved.id}/versions`); setVersion(v.id); reloadVersions.current(); setMessage(`已發布版本 ${v.version}，內容已固定，可在「發布與回測」進行回測。`) }
      else setMessage('草稿已保存')
    } catch (e) { setMessage((e as Error).message) } finally { setBusy(false) }
  }
  // What the evening's import has not brought yet is shown with the check, and asked about again when the backtest starts.
  async function check() { setBusy(true); try { const span = { version_id: version, start, end }; const [found, late] = await Promise.all([post('/backtests/preflight', span), post('/backtests/check', span).catch(() => null)]); setPreflight(found); setBehind(late) } catch (e) { setMessage((e as Error).message) } finally { setBusy(false) } }
  async function run() { setBusy(true); try { const answer = await ready('/backtests/check', { version_id: version, start, end }, { ranged: true, effect: canManage ? '回測前會先試著補抓；還補不到的資料會讓回測停在那一天，並標示不完整。' : '回測遇到缺少的資料會停在那一天，並標示不完整。' }); if (!answer) return; const until = answer === 'run' ? end : answer.day; if (until !== end) setEnd(until); const r = await post('/backtests', { version_id: version, start, end: until, fill_missing: canManage }); notify(`回測 #${r.id} 已排入工作 #${r.job_id}`); onRun(r.id) } catch (e) { setMessage((e as Error).message) } finally { setBusy(false) } }
  const watchError = d?.watch_only && d.watch_group_ids ? (!d.watch_group_ids.length ? '請至少選擇一個自選群組' : watchGroups.error || (!watchGroups.data ? '正在載入自選群組' : d.watch_group_ids.some((g: number) => !watchGroups.data.items.some((item: Row) => item.id === g)) ? '原選擇的群組已無法使用，請重新選擇群組' : '')) : ''
  const setProblem = d ? d.sets.map((s: Row, i: number) => { const e = setError(s, fields, riskFields); return e && `${setName(s, i)}：${e}` }).find(Boolean) || '' : ''
  const nameProblem = !name.trim() ? '請輸入策略名稱' : ''
  const poolProblem = watchError || (d?.screen && !(d.screen.screener_id > 0) ? '請選擇要連動的快速選股範本' : '')
  const problem = nameProblem || poolProblem || setProblem
  const pinned = versions.data?.items?.find((v: Row) => v.id === version)?.definition
  const current: Row | undefined = list.data?.items?.find((s: Row) => s.id === id)
  // Another member's strategy, as 他人分享 shows it.
  const sharedSummary = (item: Row) => {
    const x = item.draft || {}
    const sets: Row[] = x.sets?.length ? x.sets : [{ entry: x.entry, exit: x.exit }]
    return <>
      <p>類型：{strategyTypes[x.type] || x.type || '—'} · 市場：{(x.markets || []).map((m: string) => labels[m] || m).join('、') || '—'}{x.include_etf ? '，含 ETF' : ''}</p>
      {x.watch_only && <p>只用自選股{item.watch_groups ? '：分享者原本限定自己的自選群組，複製後改為你的全部自選股' : '：複製後用你的自選股'}</p>}
      {sets.map((s, i) => <div key={i}>
        {sets.length > 1 && <p><b>{setName(s, i)}</b></p>}
        <p>入場：{s.entry ? describe(groupRoot(s.entry), fields as any) || '無' : '無'}</p>
        <p>出場：{s.exit ? describe(groupRoot(s.exit), fields as any) || '無' : '無'}</p>
      </div>)}
      <p>初始資金 {fmt(x.initial_cash)} 元 · 最多 {fmt(x.max_positions)} 檔 · 每檔 {pct(x.allocation)}{x.stop_loss ? ` · 停損 ${pct(x.stop_loss)}` : ''}{x.take_profit ? ` · 停利 ${pct(x.take_profit)}` : ''}</p>
    </>
  }
  const fresh = () => open(null, '新的策略', catalog.data.defaults)
  if (!d) return <p>{catalog.error || '載入策略欄位…'}</p>
  const dirty = snapshot(name, d) !== saved
  const isOpen = (key: string) => phone ? part === key : !closed[key]
  const toggle = (key: string) => phone ? setPart(part === key ? '' : key) : setClosed(c => ({ ...c, [key]: !c[key] }))
  function jump(key: string) { setPart(key); setClosed(c => ({ ...c, [key]: false })); requestAnimationFrame(() => document.getElementById(key)?.scrollIntoView({ behavior: 'smooth', block: 'start' })) }
  const sets: Row[] = d.sets
  const steps: [string, string, string][] = [
    ['strategy-basics', '基本設定', nameProblem], ['strategy-pool', '股票池', poolProblem], ['strategy-sets', '進出場條件', setProblem],
    ['strategy-money', '排序與資金風控', ''], ['strategy-preview', '試算', ''], ['strategy-run', '發布與回測', ''],
    ...(combining ? [['strategy-combos', '規則組合', ''] as [string, string, string]] : []),
  ]
  const sortField = fields.find(f => f.id === d.sort?.field)?.name || '固定值'
  return <div className="strategy-layout">
    <ItemShelf className="strategy-list panel" noun="策略" current={name.trim() || '未命名策略'}><button className="primary" onClick={fresh}>＋建立策略</button>{list.data?.items?.map((s: Row) => <button key={s.id} className={s.id === id ? 'selected' : ''} onClick={() => open(s.id, s.name, s.draft)}>{s.name}{s.shared_at && <span className="shared-tag">已分享</span>}<small>{strategyTypes[s.draft.type]}{s.draft.sets?.length > 1 ? ` · ${s.draft.sets.length} 套` : ''}{s.draft.screen ? ' · 連動選股' : ''}</small></button>)}
      <SharedButton kind="strategies" noun="策略" summary={sharedSummary} onCopied={async (copy, copied) => { setMessage(''); try { const all = await api<Row>('/strategies'); const s = all.items.find((x: Row) => x.id === copy); if (s) open(s.id, s.name, s.draft); list.reload(); setMessage(`已複製「${copied}」到你的策略`) } catch (e) { setMessage((e as Error).message) } }} /></ItemShelf>
    <section className="strategy-editor panel">
      <AdminOnly><PhoneAbout title="設定說明"><div className="research-readonly">視覺化策略與既有 Excel 分析規則各自保存。條件中的百分比直接輸入百分比數值，例如 1 表示 1%。資金與費用欄位另有單位標示。</div></PhoneAbout></AdminOnly>
      <header className="strategy-head">
        <div><h2>{name.trim() || '未命名策略'}</h2><p className="small-note">{id ? (dirty ? '草稿有尚未保存的修改' : '草稿已保存') : '新的策略，尚未保存'}{published.length ? ` · 已發布 ${published.length} 個版本` : ''}</p></div>
        {current && <OwnItemTools kind="strategies" item={current} noun="策略" deleteNote="刪除後無法復原。已發布版本跑過的回測結果會保留在「回測結果」頁。" onChanged={list.reload} onDeleted={deleted => { fresh(); list.reload(); setMessage(`已刪除策略「${deleted}」，已跑過的回測結果仍可在「回測結果」頁查看`) }} />}
      </header>
      <nav className="strategy-steps" aria-label="策略設定步驟">{steps.map(([key, label, p], i) => <button key={key} type="button" className={p ? 'has-problem' : ''} onClick={() => jump(key)}><span>{i + 1}</span>{label}</button>)}</nav>

      <StrategySection n={1} id={sectionIds[0]} title="基本設定" open={isOpen(sectionIds[0])} onToggle={() => toggle(sectionIds[0])} problem={nameProblem}
        summary={`${name.trim() || '未命名'} · ${strategyTypes[d.type]}${d.type === 'intraday' ? ` · ${d.interval} 分 K` : ''}`}>
        <div className="strategy-fields">
          <label>策略名稱<input value={name} maxLength={100} onChange={e => setName_(e.target.value)} /></label>
          <label>交易類型<select value={d.type} onChange={e => { const type = e.target.value; change({ ...d, type, hold_days: type === 'swing' ? 20 : 5 }); if (type === 'intraday') { const a = new Date(yesterday() + 'T12:00:00'); a.setDate(a.getDate() - 90); setStart(a.toISOString().slice(0, 10)) } else setStart(yearsAgo()) }}><option value="intraday">當沖</option><option value="short">短線</option><option value="swing">波段</option></select></label>
          {d.type === 'intraday' && <label>分鐘週期<select value={d.interval} onChange={e => change({ ...d, interval: Number(e.target.value) })}>{[1, 5, 10, 15, 30, 60].map(n => <option key={n} value={n}>{n} 分</option>)}</select></label>}
        </div>
        <p className="small-note">{d.type === 'intraday' ? '當沖：已完成的分鐘 K 確認訊號，下一分鐘開盤執行，當日平倉。' : d.type === 'swing' ? '波段：正式日線收盤確認，次一交易日開盤執行，預設持有 20 個交易日。' : '短線：正式日線收盤確認，次一交易日開盤執行，預設持有 5 個交易日。'}{d.type !== 'intraday' && ' 含「盤中價」欄位的條件改在當天該時間判斷（其他日資料取前一交易日），在下一分鐘以官方分鐘 K 開盤價成交；官方分鐘 K 自 2026 年起，2021-12 起陸續回補。'}</p>
      </StrategySection>

      <StrategySection n={2} id={sectionIds[1]} title="股票池" open={isOpen(sectionIds[1])} onToggle={() => toggle(sectionIds[1])} problem={poolProblem} summary={poolText(d)}>
        <StrategyPool d={d} change={change} strategyKey={String(id || 'new')} watchGroups={watchGroups} watchError={watchError} templates={templates} fields={riskFields} />
      </StrategySection>

      <StrategySection n={3} id={sectionIds[2]} title="進出場條件" open={isOpen(sectionIds[2])} onToggle={() => toggle(sectionIds[2])} problem={setProblem}
        summary={sets.length > 1 ? `${sets.length} 套：${sets.map((s, i) => setName(s, i)).join('、')}` : '1 套'}>
        <StrategySets d={d} change={change} fields={fields} riskFields={riskFields} />
      </StrategySection>

      <StrategySection n={4} id={sectionIds[3]} title="排序與資金風控" open={isOpen(sectionIds[3])} onToggle={() => toggle(sectionIds[3])}
        summary={`${sortField}${d.descending ? '由大到小' : '由小到大'} · 最多 ${fmt(d.max_positions)} 檔 · 每檔 ${pct(d.allocation)}`}>
        <h4>同時入選時的排序</h4>
        <p className="small-note">同一天符合的股票比空位多時{sets.length > 1 ? '，先比套別，同一套內' : ''}依這個欄位排序買進。</p>
        <div className="strategy-sort"><OperandEditor value={d.sort} onChange={sort => change({ ...d, sort })} fields={fields.filter(f => !f.intraday)} /><label className="strategy-sort-order">排序方向<select value={String(d.descending)} onChange={e => change({ ...d, descending: e.target.value === 'true' })}><option value="true">由大到小</option><option value="false">由小到大</option></select></label></div>
        <h4>共用風控</h4>
        <p className="small-note">各套沒有另外設定時，使用這裡的持有天數、停損與停利。{sets.length > 1 && sets.some(s => riskText(s, d) !== '沿用共用設定') ? '目前有套別使用自己的設定。' : ''}</p>
        <div className="strategy-fields">
          {d.type !== 'intraday' && <label>持有幾個交易日後出場<input type="number" min="1" max="1250" value={d.hold_days} onChange={e => change({ ...d, hold_days: Number(e.target.value) })} /></label>}
          <NumberField d={d} change={change} field="stop_loss" label="收盤確認停損（0 為關閉）" step={.01} />
          <NumberField d={d} change={change} field="take_profit" label="收盤確認停利（0 為關閉）" step={.01} />
        </div>
        <h4>資金</h4>
        <div className="strategy-fields">
          <NumberField d={d} change={change} field="initial_cash" label="初始資金（元）" step={1} />
          <NumberField d={d} change={change} field="max_positions" label="最多持股檔數" step={1} />
          <NumberField d={d} change={change} field="allocation" label="每檔資金比例" step={.01} />
          {d.type === 'intraday' && <><label>停止進場<input type="time" value={d.last_entry} onChange={e => change({ ...d, last_entry: e.target.value })} /></label><label>預定平倉<input type="time" value={d.flatten} onChange={e => change({ ...d, flatten: e.target.value })} /></label></>}
        </div>
        <details className="strategy-costs"><summary>交易成本（進階）：手續費 {pct(d.commission)}、滑價 {pct(d.slippage)}</summary>
          <div className="strategy-fields">
            <NumberField d={d} change={change} field="commission" label="雙邊手續費率" step={.0001} />
            <NumberField d={d} change={change} field="minimum_fee" label="每筆最低手續費（元）" step={1} />
            <NumberField d={d} change={change} field="slippage" label="單邊滑價率" step={.0001} />
            <NumberField d={d} change={change} field="participation" label="前一期成交量參與上限" step={.01} />
          </div>
          <p className="small-note">整張交易、不借款；加碼依各套的加碼條件。稅費依生效日期及標的資格核對。</p>
        </details>
      </StrategySection>

      <StrategySection n={5} id={sectionIds[4]} title="試算" open={isOpen(sectionIds[4])} onToggle={() => toggle(sectionIds[4])} summary="選一檔股票和日期，看各套條件當天的結果">
        <div className="task-toolbar strategy-preview-tools"><input aria-label="預覽股票" value={symbol} onChange={e => setSymbol(e.target.value)} /><input aria-label="預覽日期" type="date" value={date} max={today()} onChange={e => setDate(e.target.value)} /><button disabled={busy || !!setProblem} onClick={async () => { setBusy(true); try { setPreview(await post('/strategies/preview', { definition: wire(d), symbol, date })) } catch (e) { setMessage((e as Error).message) } finally { setBusy(false) } }}>查看條件值</button></div>
        {preview && <PreviewResult preview={preview} d={d} fields={fields} />}
      </StrategySection>

      <StrategySection n={6} id={sectionIds[5]} title="發布與回測" open={isOpen(sectionIds[5])} onToggle={() => toggle(sectionIds[5])}
        summary={version ? `版本已選定 · ${start}～${end}` : '回測前請先發布版本'}>
        <p className="small-note">回測使用已發布的版本：發布後內容就固定，之後修改草稿不會影響已發布的版本。</p>
        <div className="strategy-fields"><label>版本<select value={version} onChange={e => { setVersion(Number(e.target.value)); setPreflight(null) }}><option value="0">請先發布或選擇版本</option>{published.map(v => <option key={v.id} value={v.id}>版本 {v.version}</option>)}{version > 0 && !published.some((v: Row) => v.id === version) && <option value={version}>剛發布版本 #{version}</option>}</select></label><label>開始<input type="date" value={start} max={end} onChange={e => { setStart(e.target.value); setPreflight(null) }} /></label><label>結束<input type="date" value={end} max={today()} onChange={e => { setEnd(e.target.value); setPreflight(null) }} /></label></div>
        <div className="strategy-actions"><button disabled={!version || busy} onClick={check}>檢查資料與下載量</button><button className="primary" disabled={!version || busy || !preflight} onClick={run}>{preflight?.ready ? '開始回測' : (canManage ? '補資料並回測' : '使用現有資料回測')}</button></div>
        {pinned?.watched_on && <p className="small-note strategy-version-pool">此版本的股票池：{fmt(pinned.symbols?.length)} 檔，是 {pinned.watched_on} 發布時的自選股。</p>}
        {preflight && behind && !isReady(behind) && <div className="strategy-behind notice" role="status"><p>有些資料還沒更新</p><BehindList value={behind} /></div>}
        {preflight && <PreflightView value={preflight} />}
        {readyDialog}
      </StrategySection>

      {combining && <StrategySection n={7} id="strategy-combos" title="規則組合" open={isOpen('strategy-combos')} onToggle={() => toggle('strategy-combos')} summary="把規則搭配成不同組合，並排比較回測結果">
        <StrategyCombos id={id} d={d} sets={sets} dirty={dirty} fields={fields} riskFields={riskFields} start={start} end={end} onSpan={(from, to) => { setStart(from); setEnd(to); setPreflight(null) }} onOpenBatch={onBatch} />
      </StrategySection>}

      <details className="strategy-glossary"><summary>全部條件欄位與資料定義</summary><div className="table-scroll"><table><thead><tr><th>欄位</th><th>單位／暖機</th><th>可用條件</th></tr></thead><tbody>{fields.map(f => <tr key={f.id}><td><GlossaryText text={f.name} /></td><td>{f.unit}／{f.warmup}根</td><td>{fieldAvailabilityText(f, administrator)}</td></tr>)}</tbody></table></div></details>
      <StrategyBar d={d} dirty={dirty} problem={problem} busy={busy} message={message} onSave={() => save()} onPublish={() => save(true)} />
    </section>
  </div>
}
export function PreflightView({ value }: { value: Row }) {
  if (value.screened) return <div className="strategy-status"><b>連動快速選股：選股後檢查入選股票的資料</b><p>選股範圍約 {fmt(value.symbols)} 檔 · {fmt(value.days)} 個交易日 · 預估選股約 {fmt(value.estimated_minutes)} 分鐘</p>{value.warnings?.map((w: string) => <p key={w} className="small-note">{publicText(w)}</p>)}</div>
  return <div className="strategy-status"><b>{value.ready ? '資料檢查通過' : '資料尚未完整'}</b><p>{fmt(value.symbols)}檔 · {fmt(value.price_rows)}筆日行情 · 待補抓約 {fmt(value.estimated_requests)} 次請求</p>{value.warnings?.map((w: string) => <p key={w} className="small-note">{publicText(w)}</p>)}{!!value.missing?.length && <details open><summary>缺漏與阻塞原因（{value.missing.length}項）</summary><div className="table-scroll" style={{ maxHeight: 320 }}><table><thead><tr><th>股票</th><th>資料</th><th>原因</th><th>處理</th></tr></thead><tbody>{value.missing.map((x: Row, i: number) => <tr key={i}><td>{x.symbol || '—'}</td><td>{publicText(x.dataset || '證據')}<small>{x.start}～{x.end}</small></td><td>{publicText(x.reason)}</td><td>{x.downloadable ? '可排程補抓' : '需補足證據'}</td></tr>)}</tbody></table></div></details>}</div>
}
