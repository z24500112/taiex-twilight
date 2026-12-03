import { useCallback, useEffect, useRef, useState } from 'react'
import { registerLocale, Vela, type IndicatorHandle, type ScriptRun, type StrategyTrade } from '@luxalgo/vela'
import zhHant from '@luxalgo/vela/locales/zh-Hant'
import { applyTheme, createTheme, ensureUIHost } from '@luxalgo/vela/ui'
import { DataWindow, ObjectTree } from '@luxalgo/vela/widget'
import PineCodeEditor from './PineCodeEditor'
import { diagnosticLine } from '../pine-highlight'
import { api, fmt, today } from '../api'
import { createPineEngine, type PineLog, type PineRequestLimit } from '../pine-engine'
import { createPineFeed } from '../pine-feed'
import { indexSymbolInfo } from '../pine-index-symbols'
import { loadPineEventDataset, loadPineSeedBars } from '../pine-events'
import { footprintSource } from '../pine-footprints'
import type {SessionDate} from '../pine-periods'
import { PineLibrary, initialPineDraft } from './PineLibrary'
import './PineWorkspace.css'

registerLocale(zhHant)
const pineTheme = createTheme({base:'dark'})
const periods = [['1', '1 分'], ['5', '5 分'], ['10', '10 分'], ['15', '15 分'], ['30', '30 分'], ['60', '60 分'], ['1D', '日 K'], ['1W', '週 K'], ['1M', '月 K']]
const tradeTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

const logLevels = {log:'訊息', warn:'警告', error:'錯誤'} as const
const maxLogs = 1000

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

// TradingView's alerts log for the scripts on this chart: what alert() and the
// alertcondition() calls raised on live bars. History and replayed bars raise
// none, as in TradingView. The site sends no notifications.
type PineAlert = { time: number; indicator: string; message: string; title?: string; frequency?: string }
const maxAlerts = 500
const alertFrequencies: Record<string, string> = { all: '每根 K 棒每次', once_per_bar: '每根 K 棒一次', once_per_bar_close: 'K 棒收盤時一次' }

function PineAlerts({ alerts, onClear }: { alerts: PineAlert[]; onClear: () => void }) {
  return <section className="pine-logs pine-alerts" aria-label="警示紀錄">
    <header>
      <h3>警示紀錄 <small>{alerts.length >= maxAlerts ? `最近 ${maxAlerts} 筆` : `${alerts.length} 筆`}</small></h3>
      <button type="button" onClick={onClear}>清除</button>
    </header>
    <ol>{alerts.map((item, index) => <li key={index}>
      <time dateTime={new Date(item.time).toISOString()}>{new Date(item.time + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')}</time>
      <span>{item.indicator}{item.title ? ' · ' + item.title : ''}{item.frequency && alertFrequencies[item.frequency] ? ' · ' + alertFrequencies[item.frequency] : ''}</span>
      <pre>{item.message}</pre>
    </li>)}</ol>
  </section>
}

function PineLogs({ logs, onClear }: { logs: PineLog[]; onClear: () => void }) {
  const [level, setLevel] = useState<'all' | PineLog['level']>('all')
  const shown = level === 'all' ? logs : logs.filter(item => item.level === level)
  return <section className="pine-logs" aria-label="Pine Logs">
    <header>
      <h3>Pine Logs <small>{logs.length >= maxLogs ? `最近 ${maxLogs} 筆` : `${logs.length} 筆`}</small></h3>
      <label>層級 <select value={level} onChange={event => setLevel(event.target.value as typeof level)}>
        <option value="all">全部</option>
        {Object.entries(logLevels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <button type="button" onClick={onClear}>清除</button>
    </header>
    <ol>{shown.map((item, index) => <li key={index} className={'pine-log-' + item.level}>
      <span>{logLevels[item.level]}</span><pre>{item.text}</pre>
    </li>)}</ol>
  </section>
}

function TradeList({ run }: { run: ScriptRun }) {
  const [trades, setTrades] = useState<readonly StrategyTrade[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    setTrades(null)
    setError('')
    run.trades().then(items => { if (current) setTrades(items) })
      .catch(e => { if (current) setError(e.message) })
    return () => { current = false }
  }, [run])
  return <section className="pine-ledger" aria-label={run.title + '交易明細'}>
    <h3>{run.title} · 模擬交易{trades && <small> {trades.length} 筆</small>}</h3>
    <StrategySummary run={run}/>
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
  </section>
}

interface Props { symbol: string; date: string; initialTimeframe: string; live?: boolean; trigger: HTMLButtonElement; onClose: () => void }

// TradingView's chart types that only change how the bars are drawn, with
// TradingView's Traditional Chinese names. A Heikin Ashi chart would also have
// to feed its bars to the Pine scripts, as TradingView does; the site's Pine
// engine still reads the standard bars, so it is not offered yet.
const chartStyles: readonly (readonly [string, string])[] = [['bars', '美國線'], ['candles', 'K線'], ['columns', '柱狀圖'], ['line', '折線'],
  ['linemarkers', '帶標記的折線'], ['stepline', '階梯線'], ['area', '面積'], ['baseline', '基準線']]

export default function PineWorkspace({ symbol, date, initialTimeframe, live = false, trigger, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const chartHost = useRef<HTMLDivElement>(null)
  const chartFrame = useRef<HTMLDivElement>(null)
  const chart = useRef<Vela | null>(null)
  const readout = useRef<DataWindow | null>(null)
  const [readoutOpen,setReadoutOpen] = useState(false)
  // TradingView's object tree: the chart's indicators and drawings, to show,
  // hide, lock, reorder or remove. One side panel is open at a time.
  const objectTree = useRef<ObjectTree | null>(null)
  const [treeOpen, setTreeOpen] = useState(false)
  const [priceStyle, setPriceStyle] = useState('candles')
  const [logScale, setLogScale] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  // Bar replay (TradingView's Bar Replay): the chart rewinds to a past bar and
  // reveals the next ones by hand or on a timer; scripts see them as new bars.
  const [replayOpen, setReplayOpen] = useState(false)
  const [replay, setReplay] = useState<{active: boolean; playing: boolean; cursorTime: number | null; remaining: number}>({active: false, playing: false, cursorTime: null, remaining: 0})
  const [replayFrom, setReplayFrom] = useState(() => { const d = new Date(date + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 3); return d.toISOString().slice(0, 10) })
  const [replaySpeed, setReplaySpeed] = useState(1000)
  const pickingReplay = useRef(false)
  const [picking, setPicking] = useState(false)
  const requestLimit = useRef<PineRequestLimit>(40)
  const [timeframe, setTimeframe] = useState(initialTimeframe)
  const [chartTicker, setChartTicker] = useState('')
  const [draft, setDraft] = useState(initialPineDraft)
  const [dirty, setDirty] = useState(false)
  const [dataStatus, setDataStatus] = useState('載入行情…')
  const [error, setError] = useState('')
  const [handles, setHandles] = useState<IndicatorHandle[]>([])
  const [runs, setRuns] = useState<Record<string, ScriptRun>>({})
  const [target, setTarget] = useState('')
  const [running, setRunning] = useState(false)
  const [logs, setLogs] = useState<PineLog[]>([])
  const [alerts, setAlerts] = useState<PineAlert[]>([])
  const noteDirty = useCallback((value: boolean) => setDirty(value), [])
  useEffect(() => {
    const change = () => { setFullscreen(!!document.fullscreenElement); chart.current?.resize() }
    document.addEventListener('fullscreenchange', change)
    return () => document.removeEventListener('fullscreenchange', change)
  }, [])
  const serial = useRef(0)
  const close = () => { if (!dirty || window.confirm('捨棄尚未儲存的編輯並返回個股？')) onClose() }

  useEffect(() => {
    const element = dialog.current!
    // Vela portals dropdowns, calendars and palettes to its closest UI host.
    // The host must be inside the native dialog to receive pointer events.
    ensureUIHost(element, pineTheme)
    element.showModal()
    return () => { element.close(); if (trigger.isConnected) trigger.focus({ preventScroll: true }) }
  }, [trigger])

  useEffect(() => {
    const scope = new AbortController()
    const feed = createPineFeed(date, api, scope.signal, issue => setError(issue.message), () => {
      // Vela treats a supplied data window as a market reload. An empty window
      // re-reads the feed and re-executes all studies with their current inputs.
      void chart.current?.setMarket({data:[]}).catch(issue => { if (!scope.signal.aborted) setError(issue.message) })
    })
    setChartTicker('')
    void feed.lookupSymbolInfo(symbol).then(info => {
      if (!scope.signal.aborted && typeof info.tickerid === 'string') setChartTicker(info.tickerid)
    }).catch(issue => { if (!scope.signal.aborted) setError(issue.message) })
    const engine = createPineEngine(async (author, name, version) => {
      const path = [author, name, String(version)].map(encodeURIComponent).join('/')
      const result = await api<{ source: string }>('/pine-libraries/' + path, { signal: scope.signal })
      return result.source
    }, (kind, ticker, field, period, asOf) => loadPineEventDataset(kind, ticker, field, period, date, api, scope.signal, asOf),
    async ticker => indexSymbolInfo(ticker) ?? feed.lookupSymbolInfo(ticker), footprintSource(date, feed, api, scope.signal),
    (source, ticker) => loadPineSeedBars(source, ticker, date, api, scope.signal),
    (ticker, timeframe, range) => feed.loadRange!({symbol:ticker,timeframe},range),
    async year => (await api<{items:SessionDate[]}>('/pine-calendar?from='+year+'-01-01&to='+year+'-12-31',{signal:scope.signal})).items,
    () => requestLimit.current, feed.watchSeries,
    batch => setLogs(current => [...current, ...batch].slice(-maxLogs)))
    const instance = new Vela(chartHost.current!, {
      symbol, timeframe: initialTimeframe, bars: 32000, live: live && date === today(),
      theme: 'dark', locale: 'zh-Hant', upColor: '#e48284', downColor: '#69bea5',
    }, { dataFeed: feed, engines: [engine] })
    chart.current = instance
    const panel = new DataWindow(chartFrame.current!, instance.i18n)
    applyTheme(panel.el, pineTheme)
    panel.el.id = 'pine-data-window'
    panel.el.setAttribute('role','region')
    panel.el.setAttribute('aria-label','資料視窗')
    panel.onChart(instance)
    readout.current = panel
    setReadoutOpen(false)
    const tree = new ObjectTree(chartFrame.current!, undefined, instance.i18n)
    applyTheme(tree.el, pineTheme)
    tree.el.id = 'pine-object-tree'
    tree.el.setAttribute('role','region')
    tree.el.setAttribute('aria-label','物件樹')
    tree.onOpenChange = open => { setTreeOpen(open); if (open) panel.toggle(false) }
    panel.onOpenChange = open => { setReadoutOpen(open); if (open) tree.toggle(false) }
    tree.setSymbol(symbol)
    tree.onChart(instance)
    objectTree.current = tree
    setTreeOpen(false)
    const scripts = () => setHandles(instance.indicators().filter(item => item.language === 'pine'))
    instance.on('load:start', () => { setDataStatus('載入行情…'); setRuns({}); setLogs([]) })
    instance.on('alert', alert => setAlerts(current => [{ time: alert.time, indicator: alert.indicator ?? '', message: alert.message,
      title: alert.title, frequency: alert.freq }, ...current].slice(0, maxAlerts)))
    instance.on('load:end', ({ bars }) => setDataStatus(bars ? '' : '此商品與週期尚無可用行情。'))
    const replayState = () => setReplay({...instance.replay.state})
    for (const event of ['replay:start', 'replay:step', 'replay:play', 'replay:pause', 'replay:end'] as const) instance.on(event, replayState)
    instance.renderer.onClick(({ time }) => {
      if (!pickingReplay.current || time === null) return
      pickingReplay.current = false
      setPicking(false)
      setReplayFrom(new Date(time + 8 * 3600_000).toISOString().slice(0, 10))
      void instance.replay.start({from: time})
    })
    instance.on('data:unavailable', ({ reason }) => setError('無法載入此行情 · ' + reason))
    instance.on('indicator:error', ({ error }) => setError(error.message))
    instance.on('indicator:removed', ({ id }) => {
      scripts()
      setTarget(current => current === id ? '' : current)
      setRuns(current => { const next = { ...current }; delete next[id]; return next })
    })
    instance.on('script:run', run => {
      scripts()
      setRuns(current => ({ ...current, [run.id]: run }))
    })
    return () => {
      readout.current = null
      objectTree.current = null
      tree.destroy()
      panel.destroy()
      chart.current = null
      ++serial.current
      scope.abort()
      instance.destroy()
      engine.terminate()
    }
  }, [symbol, date, initialTimeframe, live])

  async function changeMarket(next: {timeframe?: string; symbol?: string}) {
    const instance = chart.current
    if (!instance || next.timeframe === timeframe || next.symbol === chartTicker) return
    const generation = ++serial.current
    if (next.timeframe) setTimeframe(next.timeframe)
    if (next.symbol) setChartTicker(next.symbol)
    setError('')
    setRunning(false)
    try { await instance.setMarket(next) }
    catch (e) { if (serial.current === generation) setError((e as Error).message) }
  }

  async function apply() {
    const instance = chart.current
    if (!instance || running || !draft.source.trim()) return
    const generation = ++serial.current
    setRunning(true)
    setError('')
    setLogs([])
    try {
      const old = instance.indicators().find(item => item.id === target)
      // Keep the previous drawing and its ledger until the new code succeeds.
      const sameSource=old?.source===draft.source
      const result = await instance.runIndicator(draft.source, {language:'pine',inputs:sameSource?old.inputValues():undefined,
        props:sameSource?old.propValues():undefined})
      if (serial.current !== generation) { result.handle?.remove(); return }
      if (!result.ok || !result.handle) { setError(result.error?.message || '腳本無法執行'); return }
      old?.remove()
      setTarget(result.handle.id)
      setHandles(instance.indicators().filter(item => item.language === 'pine'))
    } catch (e) { if (serial.current === generation) setError((e as Error).message) }
    finally { if (serial.current === generation) setRunning(false) }
  }

  const listedTicker = /^TWSE(?:_DLY)?:/.test(chartTicker) ? chartTicker.replace(/^TWSE(?:_DLY)?:/, '') : ''
  return <dialog ref={dialog} className="pine-workspace" aria-labelledby="pine-title"
    onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}
    onCancel={e => { e.preventDefault(); close() }}>
    <header className="pine-header">
      <button onClick={close}>← 返回個股</button><h2 id="pine-title">進階分析</h2>
      <b>{symbol}</b><span>分析截止 {date}</span>
      <a className="pine-status" href="/pine-compatibility.txt" target="_blank" rel="noreferrer">台股 Pine v6 相容性驗證中</a>
    </header>
    <div className="pine-grid">
      <section className="pine-market">
        <div className="pine-chart-tools"><nav aria-label="K 線週期">{periods.map(([value, label]) => <button key={value} aria-pressed={timeframe === value}
          onClick={() => void changeMarket({timeframe:value})}>{label}</button>)}</nav>
          {listedTicker && <label className="pine-ticker" title="兩種代號都使用本站行情。可選擇與 TradingView 主圖相同的 Pine 代號。">Pine 主圖代號
            <select value={chartTicker} onChange={e=>void changeMarket({symbol:e.target.value})}>
              {['TWSE:', 'TWSE_DLY:'].map(prefix=><option key={prefix}>{prefix+listedTicker}</option>)}
            </select></label>}
          <label className="pine-ticker">圖表類型
            <select value={priceStyle} onChange={e => { setPriceStyle(e.target.value); chart.current?.renderer.set('priceStyle', e.target.value) }}>
              {chartStyles.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
          <div className="pine-chart-actions">
            <button aria-pressed={logScale} title="對數座標" onClick={() => { chart.current?.renderer.set('logScale', !logScale); setLogScale(!logScale) }}>對數</button>
            <button aria-expanded={replayOpen} aria-controls="pine-replay" onClick={() => setReplayOpen(!replayOpen)}>回放</button>
            <button aria-expanded={treeOpen} aria-controls="pine-object-tree" onClick={() => objectTree.current?.toggle()}>物件樹</button>
            <button aria-expanded={readoutOpen} aria-controls="pine-data-window" onClick={() => readout.current?.toggle()}>資料視窗</button>
            <button aria-pressed={fullscreen} onClick={() => document.fullscreenElement ? void document.exitFullscreen()
              : void chartFrame.current?.closest('.pine-market')?.requestFullscreen()}>{fullscreen ? '結束全螢幕' : '全螢幕'}</button>
          </div>
        </div>
        {replayOpen && <div id="pine-replay" className="pine-replay" role="group" aria-label="K 棒回放">
          <label>起點<input type="date" value={replayFrom} max={date} onChange={e => setReplayFrom(e.target.value)}/></label>
          <button onClick={() => void chart.current?.replay.start({from: Date.parse(replayFrom + 'T00:00:00+08:00')})}>{replay.active ? '重設起點' : '開始回放'}</button>
          <button aria-pressed={picking} onClick={() => { pickingReplay.current = !picking; setPicking(!picking) }}>在圖上點選起點</button>
          <button disabled={!replay.active || replay.remaining === 0} onClick={() => replay.playing ? chart.current?.replay.pause() : chart.current?.replay.play(replaySpeed)}>{replay.playing ? '暫停' : '播放'}</button>
          <button disabled={!replay.active || replay.remaining === 0} onClick={() => chart.current?.replay.step()}>下一根</button>
          <label>速度<select value={replaySpeed} onChange={e => { const pace = Number(e.target.value); setReplaySpeed(pace); if (replay.playing) chart.current?.replay.play(pace) }}>
            {[[3000, '每 3 秒'], [1000, '每秒'], [300, '每 0.3 秒'], [100, '每 0.1 秒']].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <button disabled={!replay.active} onClick={() => chart.current?.replay.stop()}>結束回放</button>
          <span role="status">{replay.active && replay.cursorTime !== null ? `回放至 ${new Date(replay.cursorTime + 8 * 3600_000).toISOString().slice(0, 10)}，尚有 ${replay.remaining} 根` : picking ? '請在 K 線圖上點選起點' : '只回放歷史 K 棒，不下單'}</span>
        </div>}
        <div ref={chartFrame} className="pine-chart"><div ref={chartHost} className="pine-canvas" aria-label={symbol + ' 進階 K 線'}/>
          {dataStatus && <span className="pine-data-status" role="status">{dataStatus}</span>}</div>
        {handles.length > 0 && <div className="pine-studies">{handles.map(item => <div key={item.id}>
          <span>{runs[item.id]?.title ?? item.title}</span>
          {(item.inputs.length > 0 || item.props.length > 0) && <button onClick={() => chart.current?.renderer.openIndicatorSettings(item.id)}>調整參數</button>}
          <button aria-label={'移除 ' + (runs[item.id]?.title ?? item.title)} onClick={() => item.remove()}>移除</button>
        </div>)}</div>}
        {Object.values(runs).filter(run => run.kind === 'strategy').map(run => <TradeList key={run.id} run={run}/>)}
      </section>
      <aside className="pine-editor">
        <h3>Pine 編輯器</h3>
        <small id="pine-version-hint">請貼上含 <code>//@version=6</code> 的原稿。Pine v1 至 v5 暫緩支援。</small>
        <PineCodeEditor label="Pine Script 原始碼" describedBy="pine-version-hint" placeholder="貼上台股 TradingView Pine Script v6 原始碼"
          value={draft.source} onChange={source => setDraft({ ...draft, source })} errorLine={error ? diagnosticLine(error, draft.source) : undefined} />
        {handles.length > 0 && <label>套用位置<select value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">新增至圖表</option>{handles.map(item => <option key={item.id} value={item.id}>取代 {runs[item.id]?.title ?? item.title}</option>)}
        </select></label>}
        <label>資料請求上限<select defaultValue="40" disabled={running} onChange={e => { requestLimit.current=e.target.value==='64'?64:40 }}>
          <option value="40">40（預設）</option><option value="64">64（Pine v6）</option>
        </select></label>
        <button className="primary" disabled={running || !!dataStatus || !draft.source.trim()} onClick={() => void apply()}>
          {running ? '執行中…' : '套用到圖表'}</button>
        {error && <pre className="pine-error" role="alert">{error}</pre>}
        {Object.values(runs).flatMap(run => run.warnings.map((warn, i) => <p className="pine-warning" key={run.id + i}>{run.title} · {warn.message}</p>))}
        {alerts.length > 0 && <PineAlerts alerts={alerts} onClear={() => setAlerts([])}/>}
        {logs.length > 0 && <PineLogs logs={logs} onClear={() => setLogs([])}/>}
        <PineLibrary draft={draft} setDraft={setDraft} onDirty={noteDirty}/>
        <footer><a href="/pine-coverage.csv" download>相容性清單</a><a href="/pine-source.tgz" download>本站對應原始碼</a><a href="/pine-licenses/pinets.txt" target="_blank" rel="noreferrer">引擎授權</a></footer>
      </aside>
    </div>
  </dialog>
}
