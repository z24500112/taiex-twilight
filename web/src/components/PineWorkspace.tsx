import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {usePhone} from '../phone'
import {PhoneSheet} from './PhoneChart'
import {DrawingHeld, DrawingSheet} from './PinePhoneDraw'
import {TablesButton, TablesSheet} from './PinePhoneTables'
import { registerLocale, Vela, type IndicatorHandle, type ScriptRun } from '@luxalgo/vela'
import zhHant from '@luxalgo/vela/locales/zh-Hant'
import { applyTheme, createTheme, ensureUIHost } from '@luxalgo/vela/ui'
import { DataWindow, ObjectTree } from '@luxalgo/vela/widget'
import PineCodeEditor from './PineCodeEditor'
import { StrategyTester } from './PineStrategyTester'
import { diagnosticLine } from '../pine-highlight'
import { api, today } from '../api'
import { shareReads } from '../pine-shared-read'
import { createPineEngine, type PineLog, type PineRequestLimit } from '../pine-engine'
import { createPineFeed } from '../pine-feed'
import { indexSymbolInfo } from '../pine-index-symbols'
import { loadPineEventDataset, loadPineSeedBars } from '../pine-events'
import { footprintSource, type TapeDownload } from '../pine-footprints'
import type {SessionDate} from '../pine-periods'
import { PineLibraryDialog, PineSaveBar, initialPineDraft, usePineLibrary, type PineLibraryTab } from './PineLibrary'
import { useConfirm } from './ConfirmDialog'
import { useTheme } from '../theme'
import './PineWorkspace.css'

registerLocale(zhHant)
// The workspace follows the site's theme, as TradingView's light and dark
// themes: the chart, its panels and menus; the candles keep their colours.
const pineThemes = {dark: createTheme({base:'dark'}), light: createTheme({base:'light'})}
const periods = [['1', '1 分'], ['5', '5 分'], ['10', '10 分'], ['15', '15 分'], ['30', '30 分'], ['60', '60 分'], ['1D', '日 K'], ['1W', '週 K'], ['1M', '月 K']]

const logLevels = {log:'訊息', warn:'警告', error:'錯誤'} as const
const maxLogs = 1000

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
      {/* TradingView's Pine Logs read "[time]: message". */}
      <span>{logLevels[item.level]}</span><pre>{item.text.replace(/^(\[[^\]\n]*\]) /, '$1: ')}</pre>
    </li>)}</ol>
  </section>
}


interface Props { symbol: string; date: string; initialTimeframe: string; live?: boolean; trigger: HTMLButtonElement; onClose: () => void }

// TradingView's chart types, with its Traditional Chinese names. On a Heikin
// Ashi chart Vela hands the scripts its Heikin Ashi bars and chart style, so
// they see what TradingView's scripts see there: the Heikin Ashi prices,
// chart.is_heikinashi and the Heikin Ashi syminfo.tickerid (the 300 bars of
// testdata/pine-tv-taiwan-chart-types-20261127-heikinashi-1D-v6 agree).
const chartStyles: readonly (readonly [string, string])[] = [['bars', '美國線'], ['candles', 'K線'], ['columns', '柱狀圖'], ['line', '折線'],
  ['linemarkers', '帶標記的折線'], ['stepline', '階梯線'], ['area', '面積'], ['baseline', '基準線'], ['heikinashi', '平均 K 線']]

export default function PineWorkspace({ symbol, date, initialTimeframe, live = false, trigger, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const {theme} = useTheme()
  // The chart and its panels are built with the theme of the moment; a later
  // switch re-skins them in place.
  const themeNow = useRef(theme), themeShown = useRef(theme)
  themeNow.current = theme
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
  // The editor can be hidden to give the chart the full width; the choice is
  // remembered on this device.
  // On a phone the chart has the page; the editor is a page of its own, when asked for.
  const phone = usePhone(), [phoneSheet, setPhoneSheet] = useState<'' | 'tools' | 'studies' | 'draw' | 'tables'>('')
  const [editorOpen, setEditorOpen] = useState(() => { if (phone) return false; try { return localStorage.getItem('pine-editor-hidden') !== '1' } catch { return true } })
  const toggleEditor = () => {
    const open = !editorOpen
    setEditorOpen(open)
    if (phone) return
    try { if (open) localStorage.removeItem('pine-editor-hidden'); else localStorage.setItem('pine-editor-hidden', '1') } catch { /* private mode */ }
  }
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
  // A canvas that begins or ends between two pixels of the screen is drawn blurred,
  // with every word on it: at a zoom of 150 % half of all heights do.
  useLayoutEffect(() => {
    const frame = chartFrame.current!, host = chartHost.current!
    const fit = () => {
      const {top, right, bottom, left} = frame.getBoundingClientRect(), pixels = window.devicePixelRatio || 1
      const after = (edge: number) => Math.ceil(edge * pixels - .05) / pixels - edge, before = (edge: number) => edge - Math.floor(edge * pixels + .05) / pixels
      host.style.inset = [after(top), before(right), before(bottom), after(left)].map(v => Math.max(0, v) + 'px').join(' ')
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(frame)
    observer.observe(frame.parentElement!)
    window.addEventListener('resize', fit)
    return () => { observer.disconnect(); window.removeEventListener('resize', fit) }
  }, [])
  // The tables of the scripts: whether there are any, and whether they are put away.
  const [hasTables, setHasTables] = useState(false)
  const [showTables, setShowTables] = useState(true)
  useEffect(() => {
    const host = chartHost.current
    const note = (e: Event) => setHasTables((e as CustomEvent<boolean>).detail)
    host?.addEventListener('pine-tables', note)
    return () => host?.removeEventListener('pine-tables', note)
  }, [])
  useEffect(() => { chart.current?.renderer.set('stockTables', showTables) }, [showTables, hasTables])
  // On a phone they are made small enough to be seen whole, under the legend's line,
  // and a touch on one opens them in letters to read.
  useEffect(() => { chart.current?.renderer.set('stockTableFit', phone ? {top: 42} : null) }, [phone, hasTables])
  useEffect(() => {
    const host = chartHost.current
    if (!phone || !host) return
    const open = (e: Event) => { if (pickingReplay.current) return; e.preventDefault(); setPhoneSheet('tables') }
    host.addEventListener('pine-table-touch', open)
    return () => host.removeEventListener('pine-table-touch', open)
  }, [phone])
  const [target, setTarget] = useState('')
  const [running, setRunning] = useState(false)
  const [logs, setLogs] = useState<Record<string, PineLog[]>>({})
  // FinMind tape downloads queued for request.footprint(), by stock.
  const [tapeDownloads, setTapeDownloads] = useState<Record<string, TapeDownload>>({})
  const noteDirty = useCallback((value: boolean) => setDirty(value), [])
  const [ask, confirmDialog] = useConfirm()
  const library = usePineLibrary(draft, setDraft, noteDirty, ask)
  const [libraryOpen, setLibraryOpen] = useState<PineLibraryTab | null>(null)
  useEffect(() => {
    const change = () => { setFullscreen(!!document.fullscreenElement); chart.current?.resize() }
    document.addEventListener('fullscreenchange', change)
    return () => document.removeEventListener('fullscreenchange', change)
  }, [])
  useEffect(() => {
    if (themeShown.current === theme) return
    themeShown.current = theme
    for (const el of [dialog.current, readout.current?.el, objectTree.current?.el]) if (el) applyTheme(el, pineThemes[theme])
    chart.current?.setTheme(theme)
    // Scripts reading chart.bg_color or chart.fg_color calculate again.
    void chart.current?.setMarket({data: []}).catch(issue => setError(issue.message))
  }, [theme])
  const serial = useRef(0)
  const close = async () => {
    if (!dirty || await ask({ title: '捨棄尚未儲存的編輯？', message: '返回個股後，編輯器內尚未儲存的修改會遺失。', confirm: '捨棄並返回', danger: true })) onClose()
  }

  useEffect(() => {
    const element = dialog.current!
    // Vela portals dropdowns, calendars and palettes to its closest UI host.
    // The host must be inside the native dialog to receive pointer events.
    ensureUIHost(element, pineThemes[themeNow.current])
    element.showModal()
    return () => { element.close(); if (trigger.isConnected) trigger.focus({ preventScroll: true }) }
  }, [trigger])

  useEffect(() => {
    const scope = new AbortController()
    const feed = createPineFeed(date, shareReads(api), scope.signal, issue => setError(issue.message), () => {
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
    async ticker => indexSymbolInfo(ticker) ?? feed.lookupSymbolInfo(ticker), footprintSource(date, feed, api, scope.signal, (code, download) => setTapeDownloads(current => ({...current, [code]: download}))),
    (source, ticker) => loadPineSeedBars(source, ticker, date, api, scope.signal),
    (ticker, timeframe, range) => feed.loadRange!({symbol:ticker,timeframe},range),
    async year => (await api<{items:SessionDate[]}>('/pine-calendar?from='+year+'-01-01&to='+year+'-12-31',{signal:scope.signal})).items,
    () => requestLimit.current, feed.watchSeries,
    // Each script keeps the logs of its latest calculation, as TradingView's
    // Pine Logs do; realtime ticks add to them.
    (batch, replace, script) => setLogs(current => {
      const next = { ...current, [script]: (replace ? batch : [...current[script] ?? [], ...batch]).slice(-maxLogs) }
      if (!next[script].length) delete next[script]
      return next
    }),
    // chart.bg_color and chart.fg_color follow the theme shown.
    () => themeNow.current)
    const instance = new Vela(chartHost.current!, {
      symbol, timeframe: initialTimeframe, bars: 32000, live: live && date === today(),
      theme: themeNow.current, locale: 'zh-Hant', upColor: '#e48284', downColor: '#69bea5',
      // A phone has the drawing tools by name, behind 畫圖.
      ...(phone && {drawings: {toolbar: false}}),
    }, { dataFeed: feed, engines: [engine] })
    chart.current = instance
    // Vela's NOTICE allows turning its logomark off only with an equivalent
    // visible attribution on the same screen: the "圖表由 Vela™ 提供" link in
    // the chart toolbar, which the full-screen chart keeps.
    instance.renderer.set('attribution', false)
    // Vela shows times in UTC by default; Taiwan stocks trade on Taipei time,
    // which TradingView's chart shows for TWSE and TPEx symbols.
    instance.renderer.set('timezone', 'Asia/Taipei')
    // The chart's own manners for a finger: its legend folded behind a button, its
    // dialogs as large as the page, and a way back to the latest bar always in sight.
    if (phone) instance.renderer.setLayoutMode('mobile')
    const panel = new DataWindow(chartFrame.current!, instance.i18n)
    applyTheme(panel.el, pineThemes[themeNow.current])
    panel.el.id = 'pine-data-window'
    panel.el.setAttribute('role','region')
    panel.el.setAttribute('aria-label','資料視窗')
    panel.onChart(instance)
    readout.current = panel
    setReadoutOpen(false)
    const tree = new ObjectTree(chartFrame.current!, undefined, instance.i18n)
    applyTheme(tree.el, pineThemes[themeNow.current])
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
    instance.on('load:start', () => { setDataStatus('載入行情…'); setRuns({}); setLogs({}) })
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

  // A script chosen in the library is added to the chart beside the others;
  // the editor's own code goes where the「套用位置」choice says.
  async function apply(source = draft.source, beside = false) {
    const instance = chart.current
    if (!instance || running || !source.trim()) return
    const generation = ++serial.current
    setRunning(true)
    setError('')
    setTapeDownloads({})
    try {
      const old = beside ? undefined : instance.indicators().find(item => item.id === target)
      // Keep the previous drawing and its ledger until the new code succeeds.
      const sameSource=old?.source===source
      const result = await instance.runIndicator(source, {language:'pine',inputs:sameSource?old.inputValues():undefined,
        props:sameSource?old.propValues():undefined})
      if (serial.current !== generation) { result.handle?.remove(); return }
      if (!result.ok || !result.handle) { setError(result.error?.message || '腳本無法執行'); return }
      old?.remove()
      setTarget(result.handle.id)
      setHandles(instance.indicators().filter(item => item.language === 'pine'))
      if (phone) setEditorOpen(false)
    } catch (e) { if (serial.current === generation) setError((e as Error).message) }
    finally { if (serial.current === generation) setRunning(false) }
  }

  const listedTicker = /^TWSE(?:_DLY)?:/.test(chartTicker) ? chartTicker.replace(/^TWSE(?:_DLY)?:/, '') : ''
  const periodButtons = <nav aria-label="K 線週期">{periods.map(([value, label]) => <button key={value} aria-pressed={timeframe === value}
          onClick={() => void changeMarket({timeframe:value})}>{label}</button>)}</nav>
  const marketChoices = <>{listedTicker && <label className="pine-ticker" title="兩種代號都使用本站行情。可選擇與 TradingView 主圖相同的 Pine 代號。">Pine 主圖代號
            <select value={chartTicker} onChange={e=>void changeMarket({symbol:e.target.value})}>
              {['TWSE:', 'TWSE_DLY:'].map(prefix=><option key={prefix}>{prefix+listedTicker}</option>)}
            </select></label>}
          <label className="pine-ticker">圖表類型
            <select value={priceStyle} onChange={e => { setPriceStyle(e.target.value); chart.current?.renderer.set('priceStyle', e.target.value) }}>
              {chartStyles.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label></>
  const chartActions = <><button aria-pressed={logScale} title="對數座標" onClick={() => { chart.current?.renderer.set('logScale', !logScale); setLogScale(!logScale) }}>對數</button>
            <button aria-expanded={replayOpen} aria-controls="pine-replay" onClick={() => setReplayOpen(!replayOpen)}>回放</button>
            <button aria-expanded={treeOpen} aria-controls="pine-object-tree" onClick={() => objectTree.current?.toggle()}>物件樹</button>
            <button aria-expanded={readoutOpen} aria-controls="pine-data-window" onClick={() => readout.current?.toggle()}>資料視窗</button>
            {hasTables && <button aria-pressed={!showTables} title="腳本畫在圖上的表格" onClick={() => setShowTables(!showTables)}>{showTables ? '隱藏表格' : '顯示表格'}</button>}
            <button aria-pressed={fullscreen} onClick={() => document.fullscreenElement ? void document.exitFullscreen()
              : void chartFrame.current?.closest('.pine-market')?.requestFullscreen()}>{fullscreen ? '結束全螢幕' : '全螢幕'}</button>
            <button aria-haspopup="dialog" onClick={() => setLibraryOpen('templates')}>指標範本</button>
            <button aria-haspopup="dialog" onClick={() => setLibraryOpen('mine')}>我的腳本庫</button>
            <button aria-expanded={editorOpen} aria-controls="pine-editor" onClick={toggleEditor}>{editorOpen ? '隱藏編輯器' : 'Pine 編輯器'}</button>
            <a className="pine-attribution" href="https://velacharts.dev" target="_blank" rel="noreferrer">圖表由 Vela™ 提供</a></>
  const studyList = <div className="pine-studies">{handles.map(item => <div key={item.id}>
          <span>{runs[item.id]?.title ?? item.title}</span>
          {(item.inputs.length > 0 || item.props.length > 0) && <button onClick={() => chart.current?.renderer.openIndicatorSettings(item.id)}>調整參數</button>}
          <button aria-label={'移除 ' + (runs[item.id]?.title ?? item.title)} onClick={() => item.remove()}>移除</button>
        </div>)}</div>
  return <dialog ref={dialog} className="pine-workspace" aria-labelledby="pine-title"
    onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}
    onCancel={e => { e.preventDefault(); void close() }}>
    {phone ? <header className="pine-phone-bar"><button type="button" aria-label="返回個股" onClick={() => void close()}>‹</button>
      <h2 id="pine-title">{symbol}<small>進階分析・截止 {date}</small></h2><button type="button" aria-haspopup="dialog" onClick={() => setPhoneSheet('tools')}>工具</button></header> : <header className="pine-header">
      <button onClick={() => void close()}>← 返回個股</button><h2 id="pine-title">進階分析</h2>
      <b>{symbol}</b><span>分析截止 {date}</span>
      <a className="pine-status" href="/pine-compatibility.txt" target="_blank" rel="noreferrer">台股 Pine v6 相容性驗證中</a>
    </header>}
    <div className={editorOpen ? 'pine-grid' : 'pine-grid pine-editor-hidden'}>
      <section className="pine-market">
        {phone ? <div className="pine-phone-periods">{periodButtons}</div> : <div className="pine-chart-tools">{periodButtons}
          {marketChoices}
          <div className="pine-chart-actions">
            {chartActions}
          </div>
        </div>}
        {!editorOpen && (running || error) && <p className="pine-editor-notice" role="status">
          {running ? '腳本執行中…' : '腳本有錯誤訊息'}
          {error && <button onClick={toggleEditor}>開啟編輯器查看</button>}</p>}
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
          {phone && hasTables && !dataStatus && <TablesButton host={chartHost} onOpen={() => setPhoneSheet('tables')}/>}
          {phone && !dataStatus && <DrawingHeld chart={chart.current}/>}
          {dataStatus && <span className="pine-data-status" role="status">{dataStatus}</span>}</div>
        {!phone && handles.length > 0 && studyList}
        {Object.values(runs).filter(run => run.kind === 'strategy').map(run => <StrategyTester key={run.id} run={run} handle={handles.find(item => item.id === run.id)}
          symbol={chartTicker || symbol} timeframe={periods.find(([id]) => id === timeframe)?.[1] ?? timeframe}/>)}
      </section>
      <aside id="pine-editor" className="pine-editor" hidden={!editorOpen}>
        <div className="pine-editor-title"><h3>Pine 編輯器</h3>
          <button aria-haspopup="dialog" onClick={() => setLibraryOpen('mine')}>我的腳本庫（{library.items.length}）</button>
          <button onClick={toggleEditor} aria-controls="pine-editor" aria-expanded={editorOpen}>隱藏</button></div>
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
        <PineSaveBar library={library} draft={draft} setDraft={setDraft} onBrowse={() => setLibraryOpen('mine')}/>
        {Object.values(runs).flatMap(run => run.warnings.map((warn, i) => <p className="pine-warning" key={run.id + i}>{run.title} · {warn.message}</p>))}
        {Object.entries(tapeDownloads).map(([code, d]) => <p className="pine-warning" key={'tape-' + code}>
          Footprint · {code} 有 {d.days} 個交易日（{d.from}～{d.to}）尚無逐筆成交，已向 FinMind 下載（工作 #{d.job}）。下載期間這些日子的 Footprint 為 na，完成後重新套用即可顯示。</p>)}
        {Object.keys(logs).length > 0 && <PineLogs logs={Object.values(logs).flat()} onClear={() => setLogs({})}/>}
        <footer><a href="/pine-coverage.csv" download>相容性清單</a><a href="/pine-source.tgz" download>本站對應原始碼</a><a href="/pine-licenses/pinets.txt" target="_blank" rel="noreferrer">引擎授權</a></footer>
      </aside>
    </div>
    {phone && <nav className="pine-phone-nav" aria-label="進階分析的功能">
      <button type="button" aria-haspopup="dialog" onClick={() => setLibraryOpen('templates')}>範本</button>
      <button type="button" aria-haspopup="dialog" onClick={() => setLibraryOpen('mine')}>我的腳本</button>
      <button type="button" aria-haspopup="dialog" disabled={!!dataStatus} onClick={() => { setEditorOpen(false); setPhoneSheet('draw') }}>畫圖</button>
      <button type="button" aria-haspopup="dialog" disabled={!handles.length} onClick={() => setPhoneSheet('studies')}>參數{handles.length > 0 && `（${handles.length}）`}</button>
      <button type="button" aria-pressed={editorOpen} aria-controls="pine-editor" onClick={toggleEditor}>{editorOpen ? '看圖' : '編輯器'}</button></nav>}
    {phoneSheet === 'draw' && chart.current && <DrawingSheet chart={chart.current} onClose={() => setPhoneSheet('')}/>}
    {phoneSheet === 'tables' && chart.current && <TablesSheet chart={chart.current} nameOf={id => runs[id]?.title ?? handles.find(item => item.id === id)?.title ?? '腳本'}
      shown={showTables} onShow={setShowTables} onClose={() => setPhoneSheet('')}/>}
    {phoneSheet === 'tools' && <PhoneSheet title="工具" onClose={() => setPhoneSheet('')}>
      <div className="phone-filters">{marketChoices}</div>
      <div className="pine-phone-tools" onClick={e => { if ((e.target as Element).closest('button')) setPhoneSheet('') }}>{chartActions}</div>
      <p className="small-note">分析截止 {date}。<a href="/pine-compatibility.txt" target="_blank" rel="noreferrer">台股 Pine v6 相容性驗證中</a></p></PhoneSheet>}
    {phoneSheet === 'studies' && <PhoneSheet title="圖上的腳本" onClose={() => setPhoneSheet('')}>
      <div className="pine-phone-studies" onClick={e => { if ((e.target as Element).closest('button')) setPhoneSheet('') }}>{studyList}</div></PhoneSheet>}
    {libraryOpen && <PineLibraryDialog library={library} start={libraryOpen} ready={!running && !dataStatus} onClose={() => setLibraryOpen(null)} onApply={source => void apply(source, true)}/>}
    {confirmDialog}
  </dialog>
}
