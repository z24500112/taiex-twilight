import { useEffect, useMemo, useState } from 'react'
import type { IndicatorHandle, ScriptRun, StrategyTrade } from '@luxalgo/vela'
import { fmt } from '../api'
import { isStyleInput } from '../pine-style-settings'
import { equityCurve, settingRows, strategyProperties, type EquityPoint } from '../pine-strategy-report'

const tradeTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
const tabs = [['overview', '概覽'], ['summary', '績效摘要'], ['trades', '交易清單'], ['properties', '屬性']] as const
type Tab = typeof tabs[number][0]

// The performance figures the engine reports for a strategy run. Optional
// figures appear only when the engine computes them.
function StrategySummary({ run }: { run: ScriptRun }) {
  const state = run.strategy
  if (!state) return null
  const closed = state.wins + state.losses + state.even
  const money = (value: number | undefined) => value == null || !Number.isFinite(value) ? '—' : fmt(value, 2)
  const rows: [string, string][] = [
    ['淨損益', money(state.netPnl)],
    ['毛利', money(state.grossProfit)],
    ['毛損', money(state.grossLoss)],
    ['獲利因子', state.grossLoss ? fmt(state.grossProfit / Math.abs(state.grossLoss), 3) : '—'],
    ['已平倉交易', String(closed)],
    ['勝率', closed ? fmt(state.wins / closed * 100, 2) + '%' : '—'],
    ['獲利／虧損／平手', `${state.wins}／${state.losses}／${state.even}`],
    ['最大回落', money(state.maxDrawdown)],
    ['最大上漲', money(state.maxRunup)],
    ['未實現損益', money(state.openPnl)],
    ['持倉數量', String(state.position)],
    ['帳戶權益', money(state.equity)],
    ['初始資金', money(state.initialCapital)],
  ]
  if (state.cagr != null) rows.push(['年化報酬率', fmt(state.cagr, 2) + '%'])
  if (state.sharpe != null) rows.push(['夏普比率', fmt(state.sharpe, 3)])
  if (state.sortino != null) rows.push(['索提諾比率', fmt(state.sortino, 3)])
  if (state.buyHoldPnl != null) rows.push(['買進持有損益', money(state.buyHoldPnl)])
  return <dl className="pine-summary" aria-label={run.title + '策略績效'}>
    {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>
}

// The Overview tab: equity after each closed trade over the initial capital,
// and the drawdown from its running peak below, as TradingView plots them.
function EquityChart({ points, title }: { points: EquityPoint[]; title: string }) {
  if (points.length < 2) return <p>此區間沒有已平倉交易，無法繪製權益曲線。</p>
  const width = 720, height = 220, ddHeight = 60, left = 70, right = 10, top = 10
  const equities = points.map(point => point.equity)
  const low = Math.min(...equities), high = Math.max(...equities)
  const span = high - low || Math.abs(high) || 1
  const deepest = Math.min(...points.map(point => point.drawdown)) || -1
  const x = (index: number) => left + (width - left - right) * index / (points.length - 1)
  const y = (value: number) => top + (height - top - 10) * (high - value) / span
  const dd = (value: number) => height + 8 + ddHeight * value / deepest
  const line = points.map((point, index) => `${index ? 'L' : 'M'}${x(index).toFixed(1)},${y(point.equity).toFixed(1)}`).join('')
  const base = y(points[0].equity)
  const area = `${line}L${x(points.length - 1).toFixed(1)},${base.toFixed(1)}L${x(0).toFixed(1)},${base.toFixed(1)}Z`
  const ticks = [high, (high + low) / 2, low]
  const last = points[points.length - 1]
  return <figure className="pine-equity">
    <svg viewBox={`0 0 ${width} ${height + ddHeight + 16}`} role="img" aria-label={`${title}權益曲線：初始資金 ${fmt(points[0].equity, 2)}，${points.length - 1} 筆已平倉交易後 ${fmt(last.equity, 2)}`}>
      <clipPath id="pine-equity-above"><rect x={left} y={0} width={width} height={base}/></clipPath>
      <clipPath id="pine-equity-below"><rect x={left} y={base} width={width} height={height}/></clipPath>
      {ticks.map(value => <g key={value}><line x1={left} x2={width - right} y1={y(value)} y2={y(value)} className="grid"/>
        <text x={left - 6} y={y(value) + 4} textAnchor="end">{fmt(value, 0)}</text></g>)}
      <path d={area} className="gain" clipPath="url(#pine-equity-above)"/>
      <path d={area} className="loss" clipPath="url(#pine-equity-below)"/>
      <line x1={left} x2={width - right} y1={base} y2={base} className="base"/>
      <path d={line} className="equity"/>
      {points.map((point, index) => point.drawdown < 0 && <rect key={index} x={x(index) - Math.max(1, (width - left - right) / points.length / 2.5)} y={height + 8}
        width={Math.max(2, (width - left - right) / points.length / 1.25)} height={dd(point.drawdown) - height - 8} className="drawdown"/>)}
      <text x={left - 6} y={height + 20} textAnchor="end">回落</text>
      <text x={left - 6} y={height + ddHeight + 8} textAnchor="end">{fmt(deepest, 0)}</text>
    </svg>
    <figcaption><span className="equity-key">權益</span><span className="drawdown-key">回落</span>橫軸為已平倉交易序號</figcaption>
  </figure>
}

// The Properties tab: what the run was computed on, its inputs and the
// strategy() properties, overrides from the settings dialog included.
function StrategyProperties({ handle, symbol, timeframe }: { handle?: IndicatorHandle; symbol: string; timeframe: string }) {
  const sections: [string, [string, string][]][] = [['商品資訊', [['商品', symbol], ['週期', timeframe]]]]
  if (handle) {
    sections.push(['策略輸入', settingRows(handle.inputs, handle.inputValues(), isStyleInput)])
    sections.push(['策略屬性', settingRows(strategyProperties(handle.props), handle.propValues())])
  }
  return <div className="pine-properties">{sections.filter(([, rows]) => rows.length).map(([heading, rows]) => <section key={heading} aria-label={heading}>
    <h4>{heading}</h4>
    <dl className="pine-summary">{rows.map(([label, value], index) => <div key={label + index}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </section>)}</div>
}

/** TradingView's Strategy Tester for one strategy: Overview, Performance
 *  Summary, List of Trades and Properties. */
export function StrategyTester({ run, handle, symbol, timeframe }: { run: ScriptRun; handle?: IndicatorHandle; symbol: string; timeframe: string }) {
  const [trades, setTrades] = useState<readonly StrategyTrade[] | null>(null)
  const [error, setError] = useState('')
  const [tab, setTab] = useState<Tab>('trades')
  useEffect(() => {
    let current = true
    // A live chart reports a new run every few seconds. The list shown stays until the
    // new one is read: taken away in between, it blinks and the page jumps back up.
    run.trades().then(items => { if (current) { setTrades(items); setError('') } })
      .catch(e => { if (current) { setTrades(null); setError(e.message) } })
    return () => { current = false }
  }, [run])
  const points = useMemo(() => trades && run.strategy ? equityCurve(trades, run.strategy.initialCapital) : [], [trades, run.strategy])
  const panel = 'pine-tester-' + run.id
  return <section className="pine-ledger" aria-label={run.title + '交易明細'}>
    <h3>{run.title} · 策略測試器{trades && <small> {trades.length} 筆</small>}</h3>
    <div className="pine-tester-tabs" role="tablist" aria-label={run.title + '策略測試器'}>
      {tabs.map(([id, label]) => <button key={id} type="button" role="tab" id={panel + '-' + id} aria-selected={tab === id} aria-controls={panel}
        onClick={() => setTab(id)}>{label}</button>)}
    </div>
    <div id={panel} role="tabpanel" aria-labelledby={panel + '-' + tab}>
      {tab === 'overview' && (trades ? <EquityChart points={points} title={run.title}/> : <p>{error || '讀取交易明細…'}</p>)}
      {tab === 'summary' && <StrategySummary run={run}/>}
      {tab === 'trades' && <>
        {trades?.length ? <div className="table-scroll"><table><thead><tr>
          {['方向', '進場時間', '進場價', '出場時間', '出場價', '數量', '損益', '手續費', '最大有利變動', '最大不利變動', '進場訊號', '出場訊號'].map(title => <th key={title}>{title}</th>)}
        </tr></thead><tbody>{trades.map((trade, index) => <tr key={trade.id + '-' + index}>
          <td>{trade.side === 'long' ? '多' : '空'}</td><td>{tradeTime.format(trade.entry.time)}</td><td>{trade.entry.price}</td>
          <td>{trade.exit ? tradeTime.format(trade.exit.time) : '持倉中'}</td><td>{trade.exit?.price ?? '—'}</td>
          <td>{trade.qty}</td><td>{trade.pnl == null ? '—' : fmt(trade.pnl, 2)}</td>
          <td>{fmt(trade.commission, 2)}</td><td>{fmt(trade.maxRunup, 2)}</td>
          <td>{fmt(trade.maxDrawdown ? -trade.maxDrawdown : trade.maxDrawdown, 2)}</td>
          <td className="pine-signal">{trade.entry.comment || trade.entry.id}</td>
          <td className="pine-signal">{trade.exit?.comment || trade.exit?.id || '—'}</td>
        </tr>)}</tbody></table></div> : <p>{error || (trades ? '此區間沒有成交。' : '讀取交易明細…')}</p>}
      </>}
      {tab === 'properties' && <StrategyProperties handle={handle} symbol={symbol} timeframe={timeframe}/>}
    </div>
  </section>
}
