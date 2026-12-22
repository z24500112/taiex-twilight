import {useEffect, useId, useState, type ReactNode} from 'react'
import {dateText} from '../api'
import {assumptionsOf, epsText, latestSurvey, latestTarget, positionText, priceText, revalue, shareText, signedShare, surveyLink, timesText,
  type Assumptions, type Company, type Method, type Report} from '../company-valuation'
import {useResource} from './DataHooks'
import './Company.css'

/** The side column's 估值 (user, 2026-12-22): numbers only, the charts are the
 *  lower 估值圖表 tab. It follows the K-line's date. */
export function Valuation({symbol, date, onCharts}: {symbol: string; date: string; onCharts?: () => void}) {
  const data = useResource<Company>(date ? `/instruments/${symbol}/company?date=${date}` : null)
  if (!date) return <p className="side-chips-note">等待 K 線判定日期</p>
  const report = data.data?.report
  return <>
    <div className="side-chips-head"><strong>{dateText(date)}</strong>{report && report.close > 0 && <span>收盤 {priceText(report.close)}{report.price_date !== date ? `（${dateText(report.price_date)}）` : ''}</span>}</div>
    {data.error && <p className="notice error">{data.error}</p>}
    {!data.data ? !data.error && <p className="side-chips-note">載入中…</p>
      : !report ? <p className="side-chips-note">基金沒有每股盈餘，不提供估值。</p>
      : <ValuationReport key={symbol + ':' + report.date + ':' + report.close} report={report} note={data.data.note} onCharts={onCharts}/>}
  </>
}

function ValuationReport({report, note, onCharts}: {report: Report; note: string; onCharts?: () => void}) {
  const own = assumptionsOf(report)
  const [input, setInput] = useState<Assumptions>(own)
  const changed = (Object.keys(own) as (keyof Assumptions)[]).some(key => input[key].trim() !== own[key])
  const value = revalue(report, input), {range} = value
  const methods: [string, Method, string][] = [
    ['本益比', value.pe, `每股盈餘 ${epsText(value.pe.base)}`],
    ['股價淨值比', value.pb, `每股淨值 ${epsText(value.pb.base)}`],
    ['殖利率', value.yield, `每股股利 ${epsText(value.yield.base)}`],
  ]
  return <>
    <section className="value-range" aria-label="綜合區間">
      <div className="value-range-head"><span>綜合區間{changed && !value.error ? '（自訂假設）' : ''}</span>{report.character && <span className="badge neutral">{report.character.name}</span>}</div>
      {range ? <>
        <dl>{([['保守', range.low], ['中性', range.mid], ['樂觀', range.high]] as const).map(([label, v]) => <div key={label}><dt>{label}</dt><dd>{priceText(v)}</dd></div>)}</dl>
        {value.position && <p className="value-position">收盤 {priceText(report.close)} <strong>{positionText[value.position]}</strong>，與中性價相差 {signedShare(report.close / range.mid - 1)}</p>}
      </> : <p className="side-chips-note">{value.error || '三種方法的資料都不足，不計算區間。'}</p>}
      {report.character && <p className="value-why">{report.character.why}。</p>}
    </section>
    <table className="side-chips-table value-methods">
      <thead><tr><th scope="col">方法</th><th scope="col">保守</th><th scope="col">中性</th><th scope="col">樂觀</th><th scope="col">權重</th></tr></thead>
      <tbody>{methods.map(([name, m, base]) => <MethodRows key={name} name={name} method={m} base={base} isYield={name === '殖利率'}/>)}</tbody>
    </table>
    <ConsensusPart report={report}/>
    <EstimatePart report={report}/>
    <Adjust input={input} onChange={setInput} changed={changed} error={value.error} onReset={() => setInput(own)}/>
    {onCharts && <button type="button" className="value-charts" onClick={onCharts}>看估值圖表</button>}
    <ul className="side-chips-notes">
      <li>保守、中性、樂觀：這檔股票近五年每週倍數的第 25、50、75 百分位，乘上預估每股盈餘、每股淨值，或用股利除以殖利率。</li>
      <li>過去每一週的本益比都用當時已公布的資料重算預估，不用後來才知道的盈餘。</li>
      <li>檢驗：以 2024 至 2025 年每月底的全市場計算，低於保守價的股票，之後一年報酬的中位數比同期市場低 2.0 個百分點；區間不能用來預測漲跌。</li>
      <li>{note}</li>
    </ul>
  </>
}

function MethodRows({name, method, base, isYield}: {name: string; method: Method; base: string; isYield: boolean}) {
  const m = method.multiples, now = isYield ? shareText(method.current, 2) : timesText(method.current)
  // The yield's low price goes with the highest yield.
  const cells = m && (isYield ? [m.high, m.mid, m.low].map(v => shareText(v, 2)) : [m.low, m.mid, m.high].map(v => timesText(v)))
  return <>
    <tr className={method.weight > 0 ? 'value-used' : ''}><th scope="row">{name}</th>
      {method.prices ? <><td>{priceText(method.prices.low)}</td><td>{priceText(method.prices.mid)}</td><td>{priceText(method.prices.high)}</td><td>{shareText(method.weight, 0)}</td></>
        : <td colSpan={4} className="value-reason">{method.reason || '資料不足'}</td>}
    </tr>
    {method.prices && cells && <tr className="value-detail"><td>{base}<br/>目前 {now}</td>{cells.map((v, i) => <td key={i}>{v}</td>)}<td/></tr>}
  </>
}

function Section({title, children, aside}: {title: string; children: ReactNode; aside?: ReactNode}) {
  return <section className="value-section"><h3>{title}{aside && <span>{aside}</span>}</h3>{children}</section>
}

function ConsensusPart({report}: {report: Report}) {
  const eps = latestSurvey(report, 'eps'), target = latestTarget(report)
  if (!eps && !target) return <Section title="法人預估"><p className="side-chips-note">這檔股票沒有 FactSet 調查，使用本站推算。</p></Section>
  const link = (id: number, date: string) => <a href={surveyLink(id)} target="_blank" rel="noopener noreferrer">{dateText(date)}</a>
  const ratings = report.surveys.find(s => s.kind === 'target')?.detail.ratings
  return <Section title="法人預估" aside={report.surveys_stale ? <span className="badge neutral">超過 90 天</span> : undefined}>
    {target && <p className="value-line">目標價中位數 <strong>{priceText(target.target)}</strong>
      {target.detail.target_low != null && target.detail.target_high != null && <>（{priceText(target.detail.target_low)}～{priceText(target.detail.target_high)}）</>}，{target.analysts} 位分析師，{link(target.id, target.date)}</p>}
    {ratings?.length === 3 && <p className="value-line">看法：樂觀 {ratings[0]} 位、中立 {ratings[1]} 位、保守 {ratings[2]} 位</p>}
    {eps?.detail.eps && <>
      <table className="side-chips-table"><thead><tr><th scope="col">每股盈餘</th><th scope="col">最低</th><th scope="col">中位數</th><th scope="col">最高</th></tr></thead>
        <tbody>{eps.detail.eps.filter(e => e.median != null).map(e => <tr key={e.year}><th scope="row">{e.year} 年</th><td>{epsText(e.low)}</td>
          <td>{epsText(e.median)}{e.prior != null && e.prior !== e.median && <small className={e.median! > e.prior ? 'up' : 'down'}>{e.median! > e.prior ? ' 上修' : ' 下修'}</small>}</td><td>{epsText(e.high)}</td></tr>)}</tbody></table>
      <p className="value-line">{eps.analysts} 位分析師，{link(eps.id, eps.date)}</p>
    </>}
    <p className="value-line value-source">來源：FactSet，鉅亨網轉載；日期可開啟原文。</p>
  </Section>
}

function EstimatePart({report}: {report: Report}) {
  const e = report.estimate, last = report.earnings?.eps
  if (!e) return <Section title="本站推算"><p className="side-chips-note">財報未滿一年，還不能推算未來四季的每股盈餘。</p></Section>
  const errors = report.trials.length
  return <Section title="本站推算" aside={report.forward?.source === 'consensus' ? '僅供對照' : '目前採用'}>
    <p className="value-line">未來四季每股盈餘 <strong>{epsText(e.eps)}</strong>，近四季實際 {epsText(last)}</p>
    {report.forward?.consensus != null && <p className="value-line">法人預估換算未來四季 <strong>{epsText(report.forward.consensus)}</strong>{report.forward.source === 'consensus' ? '（本益比法採用）' : ''}</p>}
    {report.forward?.consensus != null && report.forward.source === 'site' && <p className="value-line value-source">法人預估的歷史只有 {report.forward.surveyed_weeks} 週，未滿一年，還算不出對應的本益比倍數，所以本益比法先用本站推算。</p>}
    {e.method === 'revenue' ? <p className="value-line value-source">近三個月營收年增 {signedShare(e.growth)}，逐月收斂；營業利益率 {shareText(e.margin)}；業外取近八季中位數。</p>
      : <p className="value-line value-source">{e.reason}，直接沿用近四季，參考性較低。</p>}
    {errors > 0 && <p className="value-line value-source">這檔股票過去 {errors} 次推算，和一年後實際的差距中位數 {shareText(report.trial_error, 0)}。</p>}
  </Section>
}

function Adjust({input, onChange, changed, error, onReset}: {input: Assumptions; onChange: (next: Assumptions) => void; changed: boolean; error: string; onReset: () => void}) {
  const id = useId(), [open, setOpen] = useState(false)
  useEffect(() => { if (changed) setOpen(true) }, [changed])
  const field = (key: keyof Assumptions, label: string) => <label>{label}<input type="number" step="any" inputMode="decimal" value={input[key]} onChange={e => onChange({...input, [key]: e.target.value})}/></label>
  return <section className="value-section value-adjust">
    <h3><button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>自行調整假設<span aria-hidden="true">{open ? '−' : '＋'}</span></button>{changed && <button type="button" className="value-reset" onClick={onReset}>還原</button>}</h3>
    <div id={id} hidden={!open}>
      <div className="value-fields one">{field('eps', '未來四季每股盈餘')}</div>
      <div className="value-fields">{field('low', '保守本益比')}{field('mid', '中性本益比')}{field('high', '樂觀本益比')}</div>
      <div className="value-fields">{field('pe', '本益比權重')}{field('pb', '淨值比權重')}{field('yield', '殖利率權重')}</div>
      {error && <p className="notice error" role="alert">{error}</p>}
      <p className="value-line value-source">只在這個畫面重算，不會儲存。改每股盈餘時，股利依配息率一起調整。</p>
    </div>
  </section>
}
