import React, {useRef, useState} from 'react'
import {dateText, type Row} from '../api'
import {sourceLabel} from '../display'
import {holderView, lots, marginFormula, marginSummary, percent, signedLots, tone, type HolderBasis} from '../workbench-chips'
import {marginLevelNames, marginTrend, ratioText, signedPoints, type MarginRatioItem} from '../margin-ratio'
import {useResource} from './DataHooks'

// The stock page's side column: the strategy verdict (the existing content,
// kept mounted so its draft and chart link survive a tab change), and the
// day's holder table and margin purchases. All follow the K-line's date.
const tabs = [['strategy', '策略'], ['holders', '籌碼分布'], ['margin', '融資']] as const
type Tab = typeof tabs[number][0]
const storageKey = 'twstock:workbench-side-tab'
// The holder table's share count: the 籌碼K線 app's or the site's.
const bases = [['app', '籌碼K線'], ['site', '本站']] as const
const basisKey = 'twstock:workbench-holder-basis'

function savedBasis(): HolderBasis {
  try {
    if (localStorage.getItem(basisKey) === 'app') return 'app'
  } catch {}
  return 'site'
}

function savedTab(): Tab {
  try {
    const v = localStorage.getItem(storageKey)
    if (v === 'holders' || v === 'margin') return v
  } catch {}
  return 'strategy'
}

export function WorkbenchSide({symbol, date, children}: {symbol: string; date: string; children: React.ReactNode}) {
  const [tab, setTab] = useState<Tab>(savedTab)
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const pick = (next: Tab, focus = false) => {
    setTab(next)
    try { localStorage.setItem(storageKey, next) } catch {}
    if (focus) buttons.current[tabs.findIndex(([id]) => id === next)]?.focus()
  }
  const key = (e: React.KeyboardEvent, index: number) => {
    const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault()
      pick(tabs[e.key === 'Home' ? 0 : tabs.length - 1][0], true)
    } else if (move) {
      e.preventDefault()
      pick(tabs[(index + move + tabs.length) % tabs.length][0], true)
    }
  }
  return <>
    <div className="research-tabs side-tabs" role="tablist" aria-label="右側資訊">
      {tabs.map(([id, label], i) => <button key={id} ref={el => { buttons.current[i] = el }} id={'side-tab-' + id} role="tab" aria-selected={tab === id}
        aria-controls={'side-panel-' + id} tabIndex={tab === id ? 0 : -1} className={tab === id ? 'active' : ''} onClick={() => pick(id)} onKeyDown={e => key(e, i)}>{label}</button>)}
    </div>
    <div id="side-panel-strategy" role="tabpanel" aria-labelledby="side-tab-strategy" hidden={tab !== 'strategy'}>{children}</div>
    {tab !== 'strategy' && <div id={'side-panel-' + tab} role="tabpanel" aria-labelledby={'side-tab-' + tab} className="side-chips">
      <ChipTables symbol={symbol} date={date} view={tab}/>
    </div>}
  </>
}

function ChipTables({symbol, date, view}: {symbol: string; date: string; view: 'holders' | 'margin'}) {
  const data = useResource(date ? `/indicators/${symbol}/ownership?${new URLSearchParams({start: date, end: date})}` : null, 30000)
  const point: Row | undefined = data.data?.items?.[0]
  const ratio = useResource(date && view === 'margin' ? `/indicators/${symbol}/margin-ratio?${new URLSearchParams({start: date, end: date})}` : null, 30000)
  const [basis, setBasis] = useState<HolderBasis>(savedBasis)
  const basisButtons = useRef<(HTMLButtonElement | null)[]>([])
  const pickBasis = (next: HolderBasis, focus = false) => {
    setBasis(next)
    try { localStorage.setItem(basisKey, next) } catch {}
    if (focus) basisButtons.current[bases.findIndex(([id]) => id === next)]?.focus()
  }
  const basisKeyDown = (e: React.KeyboardEvent, index: number) => {
    const move = e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End'
    if (!move) return
    e.preventDefault()
    pickBasis(bases[e.key === 'Home' ? 0 : e.key === 'End' ? bases.length - 1 : (index + (e.key === 'ArrowRight' ? 1 : -1) + bases.length) % bases.length][0], true)
  }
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
    <div className="research-tabs basis-tabs" role="tablist" aria-label="籌碼分布算法">
      {bases.map(([id, label], i) => <button key={id} ref={el => { basisButtons.current[i] = el }} id={'holder-basis-' + id} role="tab" aria-selected={basis === id}
        aria-controls="holder-basis-panel" tabIndex={basis === id ? 0 : -1} className={basis === id ? 'active' : ''} onClick={() => pickBasis(id)} onKeyDown={e => basisKeyDown(e, i)}>{label}</button>)}
    </div>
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
