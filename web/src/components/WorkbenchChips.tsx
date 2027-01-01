import React from 'react'
import {dateText, type Row} from '../api'
import {sourceLabel} from '../display'
import {holderView, lots, marginFormula, marginSummary, percent, signedLots, tone, type HolderBasis} from '../workbench-chips'
import {marginLevelNames, marginTrend, ratioText, signedPoints, type MarginRatioItem} from '../margin-ratio'
import {useResource} from './DataHooks'
import {TabList, useStoredChoice} from './TabList'
import {BrokerChips} from './BrokerChips'
import {Valuation} from './Valuation'

// The stock page's side column: the strategy verdict (the existing content,
// kept mounted so its draft and chart link survive a tab change), the main
// force's branches (籌碼, BrokerChips), and the day's holder table and margin
// purchases, and what the company is worth by its earnings (估值, companies
// only). All follow the K-line's date.
const tabs = [['strategy', '策略'], ['chips', '籌碼'], ['holders', '籌碼分布'], ['margin', '融資'], ['value', '估值']] as const
type Tab = typeof tabs[number][0]
const storageKey = 'twstock:workbench-side-tab'
// The holder table's share count: the 籌碼K線 app's or the site's.
const bases = [['app', '籌碼K線'], ['site', '本站']] as const
const basisKey = 'twstock:workbench-holder-basis'

export function WorkbenchSide({symbol, date, company = false, onValuationCharts, children}: {symbol: string; date: string; company?: boolean; onValuationCharts?: () => void; children: React.ReactNode}) {
  const [picked, setTab] = useStoredChoice<Tab>(storageKey, tabs, 'strategy')
  const shown = company ? tabs : tabs.filter(([id]) => id !== 'value')
  const tab = picked === 'value' && !company ? 'strategy' : picked
  return <>
    <TabList label="右側資訊" className="side-tabs" tabs={shown} value={tab} onChange={setTab} idPrefix="side-tab-" panelId={id => 'side-panel-' + id}/>
    <div id="side-panel-strategy" role="tabpanel" aria-labelledby="side-tab-strategy" hidden={tab !== 'strategy'}>{children}</div>
    {tab !== 'strategy' && <div id={'side-panel-' + tab} role="tabpanel" aria-labelledby={'side-tab-' + tab} className="side-chips">
      {tab === 'chips' ? <BrokerChips symbol={symbol} date={date} onHolders={() => setTab('holders')}/>
        : tab === 'value' ? <Valuation symbol={symbol} date={date} onCharts={onValuationCharts}/> : <ChipTables symbol={symbol} date={date} view={tab}/>}
    </div>}
  </>
}

export function ChipTables({symbol, date, view}: {symbol: string; date: string; view: 'holders' | 'margin'}) {
  const data = useResource(date ? `/indicators/${symbol}/ownership?${new URLSearchParams({start: date, end: date})}` : null, 30000)
  const point: Row | undefined = data.data?.items?.[0]
  const ratio = useResource(date && view === 'margin' ? `/indicators/${symbol}/margin-ratio?${new URLSearchParams({start: date, end: date})}` : null, 30000)
  const [basis, setBasis] = useStoredChoice<HolderBasis>(basisKey, bases, 'site')
  if (!date) return <p className="side-chips-note">等待 K 線判定日期</p>
  const holders = view === 'holders' ? holderView(point, basis) : undefined
  const body = <>
    <div className="side-chips-head">
      <strong>{dateText(date)}</strong>
      {holders && <span>總張數 {holders.issued == null ? '—' : lots(Number(holders.issued) / 1000)}</span>}
    </div>
    {data.error && <p className="notice error">{data.error}</p>}
    {!holders && ratio.error && <p className="notice error">融資比例讀取失敗：{ratio.error}</p>}
    {!point ? <p className="side-chips-note">{data.loading ? '載入中…' : '這一天沒有資料'}</p>
      : holders ? <HolderTable point={point} view={holders} basis={basis}/> : <MarginTable point={point} ratio={ratio.data}/>}
  </>
  if (!holders) return body
  return <>
    <TabList label="籌碼分布算法" className="basis-tabs" tabs={bases} value={basis} onChange={setBasis} idPrefix="holder-basis-" panelId={() => 'holder-basis-panel'}/>
    <div id="holder-basis-panel" role="tabpanel" aria-labelledby={'holder-basis-' + basis}>{body}</div>
  </>
}

function HolderTable({point, view, basis}: {point: Row; view: ReturnType<typeof holderView>; basis: HolderBasis}) {
  const categories: Row[] = view.categories
  const reasons = categories.flatMap(c => {
    const why = c.balance_lots == null ? c.balance_reason : c.change_lots == null ? c.change_reason : ''
    return why ? [`${c.name}：${why}`] : []
  })
  return <>
    <table className="side-chips-table holder-table">
      <thead><tr><th scope="col">持股者</th><th scope="col">近一個月增減</th><th scope="col">持股張數</th><th scope="col">占股本比</th></tr></thead>
      <tbody>{categories.map(c => <tr key={c.id} className={'holder-' + c.id}>
        <th scope="row"><span className="holder-name">{c.name}</span>{c.estimated && <abbr className="holder-estimate" title="推算值">估</abbr>}</th>
        <td className={tone(c.change_lots)} title={c.change_lots == null ? c.change_reason : undefined}>{signedLots(c.change_lots)}</td>
        <td title={c.balance_lots == null ? c.balance_reason : undefined}>{lots(c.balance_lots)}</td>
        <td title={c.ratio == null ? c.ratio_reason : undefined}>{percent(c.ratio)}</td>
      </tr>)}</tbody>
    </table>
    <ul className="side-chips-notes">
      <li>近一個月：近 20 個交易日{point.baseline_date ? `，與 ${dateText(point.baseline_date)} 比較` : ''}。</li>
      {point.directors_month && <li>董監：{point.directors_month.replace('-', '/')} 月申報{point.directors_published ? `，${point.directors_published_estimated ? '約' : ''}於 ${dateText(point.directors_published)} 公布` : ''}；董事、監察人本人持股。</li>}
      <li>投信：{point.trust_base_quarter ? `以 ${dateText(point.trust_base_quarter)} 季底的基金持股為基準（投信投顧公會季報占淨值 1% 以上的持股，加上公開資訊觀測站 ETF 季持股明細的其餘持股），加計之後每日買賣超推算，與籌碼K線相同。` : `自 ${dateText(point.hold_since)} 起累計每日買賣超推算。`}</li>
      {point.trust_hold_issuer != null && point.trust_hold != null && <li className="holder-trust-issuer">投信另算：ETF 改用元大、國泰、群益官網公布的實際股數，為 {lots(point.trust_hold_issuer)} 張，和上方相差 {signedLots(Number(point.trust_hold_issuer) - Number(point.trust_hold))} 張。</li>}
      <li>自營商：自 {dateText(point.hold_since)} 起累計每日買賣超（自行買賣＋避險），減到負數以 0 計。</li>
      <li>其他：總張數扣除外資、投信、自營商、融資、融券。</li>
      {basis === 'app' ? <>
        <li>總張數：照籌碼K線的算法，用集保戶股權分散表{view.shares_date ? ` ${dateText(view.shares_date)} 那一週` : ''}的合計股數（最新一週的前一週），四捨五入到百張；占股本比與其他都以此計算。</li>
        <li>投信、自營商與「本站」相同；大型股的自營商，籌碼K線的累計起點更早，本站還無法重現。</li>
      </> : <li>總張數：{sourceLabel(point.shares_source)}{view.shares_date ? `，${dateText(view.shares_date)} 生效` : ''}。</li>}
      {reasons.map(r => <li key={r} className="side-chips-reason">{r}</li>)}
    </ul>
  </>
}

function MarginTable({point, ratio}: {point: Row; ratio?: Row}) {
  const m = marginSummary(point as never)
  const item: MarginRatioItem | undefined = ratio?.items?.[0]
  const level = item?.level ? marginLevelNames[item.level] : undefined
  const trend = marginTrend(item)
  const levels = ratio?.levels
  const rows: [string, React.ReactNode, string?][] = [
    ['融資餘額', <>{lots(m.balance)} 張<small>占股本 {ratioText(item?.margin_ratio)} · 使用率 {percent(m.usage)}</small></>],
    ['融資變動', <>{signedLots(m.flow ?? m.difference)} 張</>, tone(m.flow ?? m.difference)],
    ['融資買進', <>{lots(m.buy)} 張</>],
    ['融資現金償還', <>{lots(m.repayment)} 張</>],
    ['融資賣出', <>{lots(m.sell)} 張</>],
    ['前日餘額', <>{lots(m.yesterday)} 張</>],
  ]
  return <>
    <section className="margin-gauge" aria-label="融資比例指標">
      <div className="margin-gauge-head"><span>融資比例指標{ratio?.tier_name ? `・${ratio.tier_name}` : ''}</span>{level && <span className={'badge ' + level.badge}>{level.label}</span>}</div>
      <p className="margin-gauge-value"><strong>{ratioText(item?.margin_ratio)}</strong><span>融資占股本</span><span className="margin-gauge-short">融券 {ratioText(item?.short_ratio)}</span></p>
      {ratio?.reason && <p className="margin-gauge-reason">{ratio.reason}</p>}
      {!ratio?.reason && <>
        <p className="margin-gauge-trend margin-gauge-average">
          <span>平均高點</span>
          <span>{item?.average_high != null ? `${ratioText(item.average_high)}（近 ${item.average_count} 次，${dateText(item.average_from)} 起）` : levels ? `還沒有融資 ${levels.floor}% 以上的確定高點` : '—'}</span>
        </p>
        <p className="margin-gauge-trend">
          <span>近 20 個交易日{item?.baseline_date ? `，與 ${dateText(item.baseline_date)} 比較` : ''}</span>
          {trend ? <>
            <span>{ratioText(item?.baseline_ratio)} → {ratioText(item?.margin_ratio)}，{signedPoints(trend.points)} 個百分點</span>
            <strong className={trend.tone}>{trend.label}</strong>
          </> : <span>{item ? '不足 20 個交易日或缺少融資資料，無法比較' : '—'}</span>}
        </p>
      </>}
    </section>
    <table className="side-chips-table margin-table">
      <tbody>{rows.map(([label, value, cls]) => <tr key={label}><th scope="row">{label}</th><td className={cls}>{value}</td></tr>)}</tbody>
    </table>
    <p className="margin-formula"><span>融資買進 − 融資現金償還 − 融資賣出 ＝ 融資變動</span><strong>{marginFormula(m)}</strong></p>
    {!m.consistent && <p className="notice">今日餘額 − 前日餘額 ＝ {signedLots(m.difference)} 張，與買賣合計 {signedLots(m.flow)} 張不同，可能含交易所調整。</p>}
    <ul className="side-chips-notes">
      <li>占股本＝餘額 ÷ 交易所公告發行股數{item?.issued_date ? `（${dateText(item.issued_date)} 起 ${lots(Number(item.issued) / 1000)} 張）` : ''}。</li>
      {levels && <li>{ratio?.tier_name || '未分級'}門檻：融資 {levels.danger}% 以上危險、{levels.extreme}% 以上極度危險，由系統管理員依股本級距設定。</li>}
      {levels && <li>平均高點：左右各 5 根日 K 的波段高點，第 5 根走完才確定；取融資 {levels.floor}% 以上的最近 {ratio?.count ?? 12} 次平均。</li>}
      <li>與 20 個交易日前比較，融資比例下降代表散戶的融資減少，相對安全。</li>
      <li>單位：張。使用率＝融資餘額 ÷ 融資限額 {lots(point.margin_limit)} 張。</li>
    </ul>
  </>
}
