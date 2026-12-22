import {useMemo, type ReactNode} from 'react'
import {dateText} from '../api'
import {epsText, estimateMonths, periodShort, periodText, priceText, riverLines, shareText, signedShare, surveyHistory, timesText, type Company, type Report} from '../company-valuation'
import {themed, tone, toneTheme} from '../theme-colors'
import {EChart} from './EChart'
import {useResource} from './DataHooks'
import {TabList, useStoredChoice} from './TabList'
import './Company.css'

// In the dark theme's values, read in the current one (theme-colors.ts). The
// four series colours keep their order: checked for colour-blind readers on
// both themes' surfaces.
const C = themed({blue: '#338ced', orange: '#e76624', aqua: '#00a888', yellow: '#d28e05', up: '#ee7987', down: '#65c5ac', muted: '#8ea6c0', line: '#263548', ink: '#dfe6ef', panel: '#172538'})
const riverKinds = [['pe', '本益比'], ['pb', '股價淨值比']] as const
type River = typeof riverKinds[number][0]

const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const base = (left = 58, top = 34) => ({animation: false, grid: {left, right: 26, top, bottom: 30}, legend: {top: 0, left: 0, itemWidth: 14, itemHeight: 8, textStyle: {color: C.muted}}})
const category = (data: string[], extra = {}) => ({type: 'category', data, axisLabel: {color: C.muted, hideOverlap: true}, axisLine: {lineStyle: {color: C.line}}, axisTick: {show: false}, ...extra})
const valueAxis = (format: (v: number) => string, extra = {}) => ({type: 'value', scale: true, axisLabel: {color: C.muted, formatter: format}, splitLine: {lineStyle: {color: C.line}}, ...extra})
const percentAxis = () => valueAxis(v => `${Math.round(v * 100)}%`)
const tipBox = () => ({trigger: 'axis', renderMode: 'richText', confine: true, backgroundColor: C.panel, borderColor: C.muted, textStyle: {color: C.ink, fontSize: 12}, axisPointer: {type: 'line'}})
const tip = (formatter: (index: number) => (string | false | null | undefined)[]) => ({...tipBox(),
  formatter: (params: any) => formatter((Array.isArray(params) ? params[0] : params)?.dataIndex ?? 0).filter(Boolean).join('\n')})
const line = (name: string, data: unknown[], color: string, extra = {}) => ({name, type: 'line', data, showSymbol: data.length < 16, symbolSize: 6, connectNulls: false, lineStyle: {width: 2, color}, itemStyle: {color}, ...extra})

/** The lower 估值圖表 tab (user, 2026-12-22). */
export function ValuationCharts({symbol, date}: {symbol: string; date: string}) {
  const data = useResource<Company>(date ? `/instruments/${symbol}/company?date=${date}` : null)
  if (data.error) return <p className="notice error">{data.error}</p>
  if (!data.data) return <div className="loading-row"><span className="spinner"/>載入估值資料</div>
  const report = data.data.report
  if (!report) return <p className="small-note">基金沒有每股盈餘，不提供估值圖表。</p>
  return <div className="value-board">
    <Highlights report={report}/>
    <River report={report}/>
    <div className="value-chart-grid"><EpsChart report={report}/><YearChart report={report}/><MarginChart report={report}/><RevenueChart report={report}/><SurveyCharts report={report}/></div>
    <Tables report={report}/>
    <p className="data-caption">資料至 {dateText(report.date)} 為止已公布的內容。{data.data.note}</p>
  </div>
}

function Figure({title, note, children, controls}: {title: string; note?: ReactNode; children: ReactNode; controls?: ReactNode}) {
  return <section className="value-figure"><header><h3>{title}</h3>{controls}</header>{note && <p>{note}</p>}{children}</section>
}

function Highlights({report}: {report: Report}) {
  const e = report.earnings
  if (!e) return <p className="small-note">還沒有這家公司的財務報表。</p>
  const cards: [string, string, string, string?][] = [
    ['近四季每股盈餘', epsText(e.eps), e.eps == null ? '財報未滿一年' : `比前一年 ${signedShare(e.eps_growth)}`],
    ['未來四季預估', epsText(report.forward?.eps), report.forward ? report.forward.source === 'consensus' ? `法人共識，${report.forward.analysts} 位` : report.forward.consensus != null ? `本站推算；法人 ${epsText(report.forward.consensus)}` : '本站推算' : '無法推算'],
    ['股東權益報酬率', shareText(e.return_on_equity), '近四季'],
    ['業外占稅前淨利', shareText(e.other_income_share), '越高，本業比重越低'],
    ['營業現金流對淨利', shareText(e.cash_conversion, 0), '低於 100% 表示獲利未全數收到現金'],
    ['負債占資產', shareText(e.debt_ratio), '最近一期'],
    ['近三個月營收年增', signedShare(e.revenue_growth_3m), '已公布的最近三個月'],
    ['配息率中位數', shareText(e.payout_ratio, 0), e.dividend_years ? `連續 ${e.dividend_years} 年配現金股利` : '最近一年沒有現金股利'],
  ]
  return <>
    <div className="value-cards">{cards.map(([label, value, note]) => <article key={label}><span>{label}</span><strong>{value}</strong><small>{note}</small></article>)}</div>
    {e.notes.length > 0 && <div className="value-notes"><h3>值得注意</h3><ul>{e.notes.map(note => <li key={note}>{note}</li>)}</ul></div>}
  </>
}

function River({report}: {report: Report}) {
  const [kind, setKind] = useStoredChoice<River>('twstock:valuation-river', riverKinds, 'pe')
  const river = useMemo(() => riverLines(report, kind), [report, kind]), theme = toneTheme()
  const option = useMemo(() => {
    // One hue from light to dark: the bands are an order, not five things.
    const {lines, levels, dates, close} = river
    const bands = lines.slice(1).map((upper, i) => ({name: `band${i}`, type: 'line', stack: 'river', silent: true, showSymbol: false, lineStyle: {width: 0}, tooltip: {show: false},
      areaStyle: {color: C.blue, opacity: 0.1 + i * 0.09}, itemStyle: {color: C.blue}, data: upper.map((v, j) => v == null || lines[i][j] == null ? null : v - lines[i][j]!)}))
    return {...base(58, 14), legend: undefined, xAxis: category(dates, {boundaryGap: false}), yAxis: valueAxis(v => priceText(v).replace(/\.0+$/, '')), grid: {left: 58, right: 74, top: 14, bottom: 30},
      tooltip: tip(i => [dates[i], `收盤 ${priceText(close[i])}`, river.base[i] == null ? '這一週無法推算' : `${kind === 'pe' ? '預估每股盈餘' : '每股淨值'} ${epsText(river.base[i])}`,
        ...[...levels.keys()].reverse().map(l => lines[l][i] != null && `${timesText(levels[l])}：${priceText(lines[l][i])}`)]),
      series: [{name: 'base', type: 'line', stack: 'river', silent: true, showSymbol: false, lineStyle: {width: 0}, itemStyle: {color: C.blue}, data: lines[0] ?? []}, ...bands,
        ...lines.map((data, i) => ({type: 'line', name: timesText(levels[i]), data, silent: true, showSymbol: false, lineStyle: {width: 1, color: C.blue, opacity: 0.55}, itemStyle: {color: C.blue},
          endLabel: {show: true, formatter: timesText(levels[i]), color: C.muted, fontSize: 11}, labelLayout: {moveOverlap: 'shiftY'}})),
        {type: 'line', name: '收盤', data: close, showSymbol: false, z: 5, lineStyle: {width: 2, color: C.orange}, itemStyle: {color: C.orange}}]}
  }, [river, kind, theme])
  const method = kind === 'pe' ? report.pe : report.pb
  return <Figure title={kind === 'pe' ? '本益比河流圖' : '股價淨值比河流圖'}
    controls={<TabList label="河流圖種類" className="value-switch" tabs={riverKinds} value={kind} onChange={setKind} idPrefix="river-" panelId={() => 'river-panel'}/>}
    note={<><i className="value-key" style={{background: C.orange}}/>收盤價　<i className="value-key band" style={{background: C.blue}}/>近五年倍數的第 10、25、50、75、90 百分位{kind === 'pe' ? `，乘上本站當時推算的未來四季每股盈餘；預估虧損的期間不畫${report.forward?.source === 'consensus' ? '。右側估值用的是法人預估，倍數另外計算，所以數字不同' : ''}` : '，乘上當時的每股淨值'}。</>}>
    <div id="river-panel" role="tabpanel" aria-labelledby={'river-' + kind}>
      {river.levels.length ? <EChart option={option} height={340} label={(kind === 'pe' ? '本益比' : '股價淨值比') + '河流圖'}/> : <p className="side-chips-note">{method.reason || '資料不足，畫不出河流圖。'}</p>}
    </div>
  </Figure>
}

const hollow = (color: string) => ({color: 'transparent', borderColor: color, borderWidth: 1.5, borderType: 'dashed'})

function EpsChart({report}: {report: Report}) {
  const theme = toneTheme(), periods = (report.earnings?.periods ?? []).slice(-12), estimate = report.estimate
  const option = useMemo(() => {
    const months = estimate ? estimateMonths(estimate) : 3, coming = months < 12 ? estimate?.periods ?? [] : []
    const names = [...periods.map(p => periodShort(p.end, p.months)), ...coming.map(p => periodShort(p.end, months))]
    return {...base(), xAxis: category(names), yAxis: valueAxis(v => String(v), {scale: false}),
      tooltip: tip(i => i < periods.length ? [periodText(periods[i].end, periods[i].months), `每股盈餘 ${epsText(periods[i].eps)} 元`, `比去年同期 ${signedShare(periods[i].growth)}`]
        : [periodText(coming[i - periods.length].end, months), `本站推算 ${epsText(coming[i - periods.length].eps)} 元`]),
      series: [{name: '實際', type: 'bar', stack: 'eps', barMaxWidth: 22, itemStyle: {color: C.blue}, data: [...periods.map(p => p.eps), ...coming.map(() => null)]},
        {name: '本站推算', type: 'bar', stack: 'eps', barMaxWidth: 22, itemStyle: hollow(C.blue), data: [...periods.map(() => null), ...coming.map(p => Number(p.eps.toFixed(2)))]}]}
  }, [report, theme])
  if (!periods.length) return null
  return <Figure title="每股盈餘（單期）" note="單位：元；虛線框是推算值。"><EChart option={option} height={260} label="每股盈餘單期走勢"/></Figure>
}

function YearChart({report}: {report: Report}) {
  const theme = toneTheme(), years = (report.earnings?.years ?? []).filter(y => y.complete), survey = report.surveys.find(s => s.kind === 'eps')
  const option = useMemo(() => {
    const last = years.at(-1)?.year ?? 0, coming = (survey?.detail.eps ?? []).filter(e => e.year > last && number(e.median))
    return {...base(), xAxis: category([...years.map(y => String(y.year)), ...coming.map(e => String(e.year))]), yAxis: valueAxis(v => String(v), {scale: false}),
      tooltip: tip(i => i < years.length ? [`${years[i].year} 年`, `每股盈餘 ${epsText(years[i].eps)} 元`, `現金股利 ${epsText(years[i].cash_dividend)} 元`, years[i].payout != null && `配息率 ${shareText(years[i].payout, 0)}`]
        : [`${coming[i - years.length].year} 年`, `法人預估中位數 ${epsText(coming[i - years.length].median)} 元`, `最低 ${epsText(coming[i - years.length].low)}，最高 ${epsText(coming[i - years.length].high)}`]),
      series: [{name: '每股盈餘', type: 'bar', stack: 'eps', barMaxWidth: 24, itemStyle: {color: C.blue}, data: [...years.map(y => y.eps), ...coming.map(() => null)]},
        ...(coming.length ? [{name: '法人預估', type: 'bar', stack: 'eps', barMaxWidth: 24, itemStyle: hollow(C.blue), data: [...years.map(() => null), ...coming.map(e => e.median)]}] : []),
        {name: '現金股利', type: 'bar', barMaxWidth: 24, itemStyle: {color: C.orange}, data: [...years.map(y => y.cash_dividend), ...coming.map(() => null)]}]}
  }, [report, theme])
  if (!years.length) return null
  return <Figure title="年度每股盈餘與現金股利" note={survey ? '單位：元；虛線框是法人預估的中位數。' : '單位：元。'}><EChart option={option} height={260} label="年度每股盈餘與現金股利"/></Figure>
}

function MarginChart({report}: {report: Report}) {
  const theme = toneTheme(), periods = report.earnings?.periods ?? []
  const option = useMemo(() => {
    const all = [['毛利率', 'gross_margin', C.blue], ['營業利益率', 'operating_margin', C.orange], ['淨利率', 'net_margin', C.aqua], ['權益報酬率', 'return_on_equity', C.yellow]] as const
    const shown = all.filter(([, key]) => periods.some(p => number(p[key])))
    return {...base(), xAxis: category(periods.map(p => periodShort(p.end, p.months))), yAxis: percentAxis(),
      tooltip: tip(i => [periodText(periods[i].end, periods[i].months), ...shown.map(([name, key]) => `${name} ${shareText(periods[i][key])}`)]),
      series: shown.map(([name, key, color]) => line(name, periods.map(p => p[key]), color))}
  }, [report, theme])
  if (!periods.length) return null
  return <Figure title="獲利能力" note="權益報酬率以當時的近四季計算。"><EChart option={option} height={280} label="毛利率、營業利益率、淨利率與權益報酬率"/></Figure>
}

function RevenueChart({report}: {report: Report}) {
  const theme = toneTheme(), months = report.revenue.slice(-36)
  const option = useMemo(() => ({...base(58, 14), legend: undefined, xAxis: category(months.map(m => m.month.replace('-', '/'))), yAxis: {...percentAxis(), scale: false},
    tooltip: tip(i => [months[i].month.replace('-', '/'), `營收 ${(months[i].revenue / 1e8).toLocaleString('zh-TW', {maximumFractionDigits: 2})} 億元`, `年增率 ${signedShare(months[i].growth)}`]),
    series: [{name: '年增率', type: 'bar', barMaxWidth: 12, data: months.map(m => ({value: m.growth, itemStyle: {color: (m.growth ?? 0) >= 0 ? C.up : C.down}}))}]}), [report, theme])
  if (!months.length) return null
  return <Figure title="月營收年增率" note="近 36 個月；比去年同月增加為紅色，減少為綠色。"><EChart option={option} height={280} label="月營收年增率"/></Figure>
}

function SurveyCharts({report}: {report: Report}) {
  const theme = toneTheme(), history = useMemo(() => surveyHistory(report), [report])
  const colors = () => [C.blue, C.orange, C.aqua, C.yellow]
  // The latest four years: each year keeps its colour as surveys are added.
  const years = history.years.slice(-4)
  const time = () => ({type: 'time', axisLabel: {color: C.muted, hideOverlap: true, formatter: '{yyyy}/{MM}'}, axisLine: {lineStyle: {color: C.line}}, axisTick: {show: false}, splitLine: {show: false}})
  const near = (params: any) => { const rows = Array.isArray(params) ? params : [params]; return [new Date(rows[0].value[0]).toLocaleDateString('sv-SE', {timeZone: 'Asia/Taipei'}), rows] as const }
  const eps = useMemo(() => ({...base(), xAxis: time(), yAxis: valueAxis(v => String(v)),
    tooltip: {...tipBox(), formatter: (params: any) => { const [day, rows] = near(params); return [day, ...rows.map((r: any) => `${r.seriesName} ${epsText(r.value[1])} 元`)].join('\n') }},
    series: years.map(({year, points}, i) => line(`${year} 年`, points.map(p => [p.date, p.value]), colors()[i], {step: 'end'}))}), [report, theme])
  const target = useMemo(() => ({...base(58, 14), legend: undefined, xAxis: time(), yAxis: valueAxis(v => priceText(v).replace(/\.0+$/, '')),
    tooltip: {...tipBox(), formatter: (params: any) => { const [day, rows] = near(params); const t = history.targets[rows[0].dataIndex]
      return [day, `中位數 ${priceText(t?.value)}`, t?.low != null && t.high != null && `最低 ${priceText(t.low)}，最高 ${priceText(t.high)}`].filter(Boolean).join('\n') }},
    series: [line('目標價中位數', history.targets.map(t => [t.date, t.value]), C.blue, {step: 'end'})]}), [report, theme])
  if (!report.surveys.length) return null
  return <>
    {years.length > 0 && <Figure title="法人預估每股盈餘的調整" note="各年度中位數，單位：元；來源 FactSet，鉅亨網轉載。"><EChart option={eps} height={260} label="法人預估每股盈餘的調整"/></Figure>}
    {history.targets.length > 0 && <Figure title="法人目標價的調整" note="中位數，單位：元；來源 FactSet，鉅亨網轉載。"><EChart option={target} height={260} label="法人目標價的調整"/></Figure>}
  </>
}

function Tables({report}: {report: Report}) {
  const e = report.earnings
  if (!e?.periods.length) return null
  return <details className="value-tables"><summary>看數字</summary>
    <div className="table-scroll"><table><caption>各期財報</caption><thead><tr>{['期別', '每股盈餘', '年增', '毛利率', '營業利益率', '淨利率', '股東權益報酬率（近四季）'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>{[...e.periods].reverse().map(p => <tr key={p.end}><th scope="row">{periodText(p.end, p.months)}</th><td>{epsText(p.eps)}</td><td>{signedShare(p.growth)}</td><td>{shareText(p.gross_margin)}</td><td>{shareText(p.operating_margin)}</td><td>{shareText(p.net_margin)}</td><td>{shareText(p.return_on_equity)}</td></tr>)}</tbody></table></div>
    <div className="table-scroll"><table><caption>各年度</caption><thead><tr>{['年度', '每股盈餘', '現金股利', '股票股利', '配息率'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>{[...e.years].reverse().map(y => <tr key={y.year}><th scope="row">{y.year}{y.complete ? '' : '（未滿一年）'}</th><td>{epsText(y.eps)}</td><td>{epsText(y.cash_dividend)}</td><td>{epsText(y.stock_dividend)}</td><td>{shareText(y.payout, 0)}</td></tr>)}</tbody></table></div>
    {report.trials.length > 0 && <div className="table-scroll"><table><caption>本站過去的推算與實際</caption><thead><tr>{['推算日', '推算的未來四季', '一年後實際', '差距'].map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
      <tbody>{[...report.trials].reverse().map(t => <tr key={t.date}><th scope="row">{dateText(t.date)}</th><td>{epsText(t.estimate)}</td><td>{epsText(t.actual)}</td><td>{shareText(t.error, 0)}</td></tr>)}</tbody></table></div>}
  </details>
}
