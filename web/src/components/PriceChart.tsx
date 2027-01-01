import {tone,toneTheme} from '../theme-colors'
import {dateAdjustment,useStrategyChartDate,type StrategyChartLink} from './StrategyChartDate'
import {chartHorizontalBounds} from '../volume'
import {VolumeReadout,VolumePlot,VolumeRatioOverlay,volumeTooltip} from './VolumeChart'
import {volumeColors} from '../volume'
import type {InstitutionRounding,InstitutionRoundingModes} from '../chip-history'
import {attachHolderHistory} from "../holder-chart"
import {attachMarginRatio,layoutHighLabels,type MarginChartLevels,type MarginHigh} from "../margin-ratio"
import {useResource} from './DataHooks'
import { usePanelLayout, usePanelLayoutControls } from './WorkbenchTools'
import { Term } from './Glossary'
import { useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, MouseEvent, PointerEvent, UIEvent } from 'react'
import { dateText, fmt, today } from '../api'
import { technicalSeries, dailyTechnicalBars, type TechnicalPoint, type TechnicalSettings } from '../technical'
import { TechnicalControls, TechnicalReadout, useTechnicalSettings } from './TechnicalControls'
import { BollingerLines, TechnicalPanels } from './TechnicalPanels'
import { layoutExtrema, visibleExtrema } from '../chart-extrema'
import { ExtremaMarks } from './ExtremaMarks'
import { useChartNavigation } from './ChartNavigation'
import { useChartTouch } from '../chart-touch'
import { phoneHeights, phoneLots, phonePlot, usePhoneView } from '../phone'
import { PhoneAverageChoices, PhoneAverages, PhonePanels, PhoneQuote, PhoneSettings } from './PhoneChart'
import { SubchartTooltip, subchartPoint, type TooltipPoint } from './SubchartTooltip'
import { bandwidthLevel, bandwidthOverLower, bandwidthText } from '../bandwidth'
import { chipLineKey, chipLineModes, holdingLots, holdingRange, holdingRatio, runningSum, storedChipLine, trendPath, trendScale, type ChipLineMode } from '../chip-trend'
import { ChipReadout } from './ChipReadout'
import { chipDayNet, type ChipHistory } from '../chip-history'
import { layoutTags } from '../chart-tag-layout'
import { ChartTagBar, TagList, TagShapes, TagTexts, useChartTags, type TagRun } from './ChartTags'

// The chip panels' bars under a holdings or running-sum line: at .45 they
// read 2.0–2.7:1 on the page, under the 3:1 a chart's marks need (user,
// 2026-12-19: 主力買賣超的柱狀圖對比度不夠); at .85, 4.2–6.5:1 in both
// themes. The line keeps apart from them by a halo of the page colour.
const chipBarsUnderLine = .85
type ChipField = 'volume'|'foreign_net'|'broker_net'|'broker_branch_counts'|'trust_net'|'dealer_net'
import {
  candleAtPoint, candleAverages, candleSelectionReducer, emptySelection, finiteNumber,
  formatLots, formatNetLots, formatInstitutionLots, formatPrice, formatSigned, MOVING_AVERAGES, placeTooltip, plottableCandles, quoteFields, selectedCandleIndex,
  type CandleRow, type NullableNumber, type PlottableCandle, type QuoteField,
} from '../chart'
import {
  firstDateIndex,latestViewport, monthViewport, panViewport, resolveViewport, resizeViewport,
  revealDate, scrollbarGeometryReady, scrollbarOffset, scrollbarStart, viewportAtStart,
} from '../chart-window'

function FieldValue({ field }: { field: QuoteField }) {
  return <><span className={field.tone} title={field.title}>{field.value}</span>{field.value !== '—' && <small>{field.unit}</small>}
    {field.note && <em className="quote-note">{field.note}</em>}</>
}
interface Props {
  strategyLink?: StrategyChartLink
  symbol?:string
  initialHornLookback?:TechnicalSettings['hornLookback']
  rows: CandleRow[]
  visibleCount?: number
  availableFrom?: string | null
  availableTo?: string | null
  total?: number
  rangeVersion?: number
  onCustomRange?: () => void
  institutionRounding?: InstitutionRoundingModes
  onInstitutionRounding?: (who:"foreign"|"trust",mode:InstitutionRounding)=>void
  brokerRounding?: InstitutionRounding
  onBrokerRounding?: (mode:InstitutionRounding)=>void
  brokerMethod?: "daily"|"interval"
  onBrokerMethod?: (method:"daily"|"interval")=>void
  chips?: ChipHistory | null
  chipsLoading?: boolean
  chipsError?: string
}
export function PriceChart({ strategyLink,symbol,initialHornLookback, rows, visibleCount = 126, availableFrom, availableTo, total, rangeVersion, onCustomRange, institutionRounding, onInstitutionRounding, brokerMethod, onBrokerMethod, brokerRounding, onBrokerRounding, chips, chipsLoading, chipsError }: Props) {
  const settings = useTechnicalSettings('day',initialHornLookback)
  const holders=useResource(symbol&&rows.length?`/indicators/${symbol}/holders?end=${rows.at(-1)?.date||''}&start=${rows[0]?.date||''}`:null,30000)
  // The 外資／投信／自營商 holdings (庫存) and the dealers' split, per day.
  const holdingLines=useResource(symbol&&rows.length?`/indicators/${symbol}/holding-lines?end=${rows.at(-1)?.date||''}&start=${rows[0]?.date||''}`:null,30000)
  const holdingByDate=useMemo(()=>new Map<string,Record<string,unknown>>(((holdingLines.data as {items?:Record<string,unknown>[]}|null)?.items??[]).map(h=>[String(h.date),h])),[holdingLines.data])
  // The trusts' and dealers' share of the stock uses the holdings table's
  // basis (the exchange's share count, or the 籌碼K線 app's).
  const holderBasis=(()=>{try{return localStorage.getItem('twstock:workbench-holder-basis')==='app'?'app':'site'}catch{return 'site'}})()
  const wantMargin=settings.value.showMarginRatio||settings.value.showMarginHighs
  const margin=useResource(symbol&&rows.length&&wantMargin?`/indicators/${symbol}/margin-ratio?end=${rows.at(-1)?.date||''}&start=${rows[0]?.date||''}`:null,30000)
  const technical = useMemo(() => {
    return attachMarginRatio(attachHolderHistory(technicalSeries(dailyTechnicalBars(rows),settings.value),rows.map(r=>r.date),holders.data?.items||[]),margin.data?.items||[])
  },[rows,settings.value,holders.data,margin.data])
  const marginLevels=useMemo<MarginChartLevels|null>(()=>margin.data?.levels?{...margin.data.levels,tierName:margin.data.tier_name||'',count:margin.data.count}:null,[margin.data])
  const span = Number.isFinite(visibleCount) ? Math.max(1, Math.floor(visibleCount)) : 126
  const valid = useMemo(() => plottableCandles(rows), [rows])
  // K線標籤 follow the candles: a day that gets its official prices is calculated again.
  const tagDays = useMemo(() => valid.map(row => row.date), [valid])
  const tagStarts = useMemo(() => tagDays.map(day => Date.parse(day + 'T00:00:00+08:00')), [tagDays])
  const lastRow = valid.at(-1)
  const tags = useChartTags({ symbol, timeframe: '1D', date: availableTo ?? lastRow?.date ?? '', starts: tagStarts, days: tagDays,
    revision: lastRow ? [lastRow.date, lastRow.provisional ? 'live' : '', lastRow.close].join('/') : '' })
  // Include every source closing price, even when that day's high/low cannot be plotted.
  const averages = useMemo(() => new Map<number, Map<string, number | null>>(
    MOVING_AVERAGES.map(({ period }) => [period, candleAverages(rows, period)]),
  ), [rows,toneTheme()])
  if (!valid.length) return <div className="empty"><h3>行情尚未匯入</h3><p>可在資料中心查看這檔股票的下載狀態。</p></div>
  return <>{holders.error&&(settings.value.showHolders||settings.value.showRetail)&&<p className="notice error">集保持股週資料讀取失敗：{holders.error}</p>}{margin.error&&wantMargin&&<p className="notice error">融資比例讀取失敗：{margin.error}</p>}{holders.loading&&(settings.value.showHolders||settings.value.showRetail)&&<p className="small-note">載入集保持股歷史週資料…</p>}<InteractivePriceChart tags={tags} strategyLink={strategyLink} holdingByDate={holdingByDate} holderBasis={holderBasis} technical={technical} marginHighs={settings.value.showMarginHighs?margin.data?.highs||[]:[]} marginLevels={marginLevels} settings={settings} rows={valid} averages={averages} visibleCount={span}
    availableFrom={availableFrom ?? rows[0]?.date} availableTo={availableTo ?? rows.at(-1)?.date} total={total ?? rows.length}
    rangeVersion={rangeVersion} onCustomRange={onCustomRange} institutionRounding={institutionRounding} onInstitutionRounding={onInstitutionRounding} brokerMethod={brokerMethod} onBrokerMethod={onBrokerMethod} brokerRounding={brokerRounding} onBrokerRounding={onBrokerRounding} chips={chips} chipsLoading={chipsLoading} chipsError={chipsError}/></>
}
interface InteractiveProps {
  tags: TagRun
  strategyLink?: StrategyChartLink
  // The 外資／投信／自營商 holdings and the dealers' split per day, and the
  // share count basis of their ratios.
  holdingByDate?: Map<string, Record<string, unknown>>
  holderBasis?: 'site' | 'app'
  technical: Map<string, TechnicalPoint>
  marginHighs?: MarginHigh[]
  marginLevels?: MarginChartLevels | null
  settings: ReturnType<typeof useTechnicalSettings>
  rows: PlottableCandle[]
  averages: Map<number, Map<string, number | null>>
  visibleCount: number
  availableFrom?: string
  availableTo?: string
  total: number
  rangeVersion?: number
  onCustomRange?: () => void
  institutionRounding?: InstitutionRoundingModes
  onInstitutionRounding?: (who:"foreign"|"trust",mode:InstitutionRounding)=>void
  brokerRounding?: InstitutionRounding
  onBrokerRounding?: (mode:InstitutionRounding)=>void
  brokerMethod?: "daily"|"interval"
  onBrokerMethod?: (method:"daily"|"interval")=>void
  chips?: ChipHistory | null
  chipsLoading?: boolean
  chipsError?: string
}
function InteractivePriceChart({ tags,strategyLink,holdingByDate = new Map(),holderBasis = 'site',technical, marginHighs = [], marginLevels, settings, rows: allRows, averages, visibleCount, availableFrom, availableTo, total, rangeVersion = 0, onCustomRange, institutionRounding, onInstitutionRounding, brokerMethod, onBrokerMethod, brokerRounding, onBrokerRounding, chips, chipsLoading, chipsError }: InteractiveProps) {
 const panelLayout=usePanelLayout(),layoutControls=usePanelLayoutControls()
  // A phone's page: the same chart and days, laid out to be seen at once.
  const phone = usePhoneView(), heights = phone ? phoneHeights(phone.room, phone.mode, 'day') : null
  const plotsRef = useRef<HTMLDivElement>(null)
  const [selection, dispatch] = useReducer(candleSelectionReducer, emptySelection)
  const [enabledAverages, setEnabledAverages] = useState<Set<number>>(() => new Set(MOVING_AVERAGES.map(ma => ma.period)))
  const [viewport, setViewport] = useState(() => latestViewport(allRows, visibleCount))
  const appliedPreset = useRef(`${visibleCount}:${rangeVersion}`)
  const [customRange, setCustomRange] = useState(false)
  const chipDates = useMemo(() => new Map(chips?.items.map(p => [p.date, p]) || []), [chips])
  const [month, setMonth] = useState(() => allRows.at(-1)!.date.slice(0, 7))
  const [monthMessage, setMonthMessage] = useState('')
  const [width, setWidth] = useState(900)
  const [scrollbarWidth, setScrollbarWidth] = useState(900)
  const [activePanel,setActivePanel] = useState<string|null>(null)
  const [pointer, setPointer] = useState({ x: 0, y: 0 })
  const [subPointer, setSubPointer] = useState<TooltipPoint>({ x: 0, y: 0 })
  const [tipSize, setTipSize] = useState({ width: 244, height: 232 })
  const canvasRef = useRef<HTMLDivElement>(null)
  const scrollbarRef = useRef<HTMLDivElement>(null)
  const pendingScroll = useRef<number | null>(null)
  const layoutSyncPending = useRef(true)
  const userScrollPending = useRef(false)
  const measuredGeometry = useRef({ canvas: 0, scrollbar: 0 })
  const tooltipRef = useRef<HTMLDivElement>(null)
  const helpId = useId(), tooltipId = useId(), plotId = useId()
  // The chip panels' lines (外資／投信／自營商 庫存, 主力 累計), shown or not:
  // one choice for all, kept in the browser.
  const [lineMode, setLineModeState] = useState<ChipLineMode>(storedChipLine)
  const setLineMode = (mode: ChipLineMode) => {
    try { localStorage.setItem(chipLineKey, mode) } catch { /* private mode: this page only */ }
    setLineModeState(mode)
  }
  const view = resolveViewport(allRows, viewport, selection.pinnedDate)
  const rows = useMemo(() => allRows.slice(view.start, view.end), [allRows, view.start, view.end])
  const rowIndex = useMemo(() => new Map(rows.map((r, i) => [r.date, i])), [rows])
  const extrema = useMemo(() => visibleExtrema(rows), [rows])
  const visibleTags = useMemo(() => tags.marks.filter(mark => mark.index >= view.start && mark.index < view.end), [tags.marks, view.start, view.end])
  const visibleAverages = useMemo(() => MOVING_AVERAGES.filter(ma => enabledAverages.has(ma.period)).map(ma => ({
    ...ma, values: rows.map(row => averages.get(ma.period)?.get(row.date) ?? null),
  })), [rows, averages, enabledAverages,toneTheme()])
  const plot = heights ? { width, height: heights.price, ...phonePlot, top: 12, bottom: 18 } : { width, height: 300, ...chartHorizontalBounds(settings.value.showVolumeRatio), top: 20, bottom: 28 }
  const selectedIndex = selectedCandleIndex(rows, selection)
  const selected = rows[selectedIndex]
  // The day's own candle is not judged before its official prices are in: until
  // it is picked, the panels beside the chart stay on the last judged day.
  useStrategyChartDate(strategyLink,selection.pinnedDate || (rows.filter(row=>!row.provisional).at(-1)??rows[rows.length-1]).date,requested=>{
    const next=firstDateIndex(allRows,requested)
    const target=allRows[allRows[next]?.date===requested ? next : next-1]
    if (!target) return {message:'最早可選日期為 '+allRows[0].date+'。'}
    userScrollPending.current=false
    setViewport(revealDate(allRows,viewport,target.date,selection.pinnedDate))
    dispatch({type:'focus',date:target.date})
    return dateAdjustment(requested,target.date)
  })
  const globalSelectedIndex = view.start + selectedIndex
  const pinned = selection.pinnedDate === selected.date
  const inspecting = pinned || selection.hoverDate === selected.date
  const showPriceTooltip = inspecting && activePanel === 'price'
  // 布林帶寬（下軌） on the chart's own bands, colored by the user's scale.
  const bands = technical.get(selected.date), bandwidth = bandwidthOverLower(bands?.upper, bands?.lower), level = bandwidthLevel(bandwidth)
  const fields = [...quoteFields(selected), { key: 'bandwidth_lower', label: '布林帶寬（下軌）', value: bandwidthText(bandwidth), unit: '%',
    tone: level?.className, note: level?.note, title: level ? level.title + '；（上軌 − 下軌）÷ 下軌，依圖表的布林參數' : '布林通道資料不足或下軌小於等於 0' }]
  const step = Math.max(1, width - plot.left - plot.right) / rows.length
  const x = (i: number) => plot.left + step * (i + .5)
  const navigate = (next: { start: number; count: number }, zoom: boolean) => {
    userScrollPending.current = false
    setViewport(viewportAtStart(allRows, next.count, next.start))
    dispatch({ type: 'clear' }); setActivePanel(null); setMonthMessage('')
    if (zoom) { setCustomRange(true); onCustomRange?.() }
  }
  const navigation = useChartNavigation(canvasRef, {
    touch: !phone,
    keys: allRows.map(r=>r.date), label: dateText,
    begin: () => { dispatch({type:'clear'}); setActivePanel(null) },
    view: { total: allRows.length, start: view.start, count: view.count },
    bounds: w => ({ left: plot.left, right: w - plot.right, top: plot.top, bottom: plot.height - plot.bottom }),
    change: navigate,
  })
  useChartTouch(plotsRef, {
    enabled: !!phone, view: { total: allRows.length, start: view.start, count: view.count },
    bounds: w => ({ left: plot.left, right: w - plot.right }),
    change: next => navigate(next, next.count !== view.count),
    pick: at => {
      const date = rows[Math.floor(at * rows.length)]?.date
      if (!date || date === selection.pinnedDate) return
      userScrollPending.current = false
      setViewport(viewportAtStart(allRows, viewport.count, view.start, false))
      dispatch({ type: 'focus', date })
    },
    tap: at => { const row = rows[Math.floor(at * rows.length)]; if (row) togglePin(row.date) },
  })
  const bounds = useMemo(() => {
    const bands = settings.value.showBoll ? rows.flatMap(r => [technical.get(r.date)?.upper, technical.get(r.date)?.lower]).filter((v): v is number => v != null) : []
    const ma = [...bands, ...visibleAverages.flatMap(series => series.values).filter((value): value is number => value != null && Number.isFinite(value))]
    const min = Math.min(...rows.map(row => row.low), ...ma), max = Math.max(...rows.map(row => row.high), ...ma)
    // The highest and the lowest candle have room for a tag as well.
    const padding = (max - min) * (visibleTags.length ? .2 : .08) || Math.abs(max) * .02 || 1
    return { min: min - padding, max: max + padding }
  }, [rows, visibleAverages, technical, settings.value.showBoll, visibleTags.length > 0])
  const y = (v: number) => plot.top + (bounds.max - v) / (bounds.max - bounds.min) * (plot.height - plot.top - plot.bottom)

  useEffect(() => { dispatch({ type: 'sync', dates: allRows.map(row => row.date) }) }, [allRows])
  useLayoutEffect(() => {
    const preset = `${visibleCount}:${rangeVersion}`
    if (appliedPreset.current !== preset) {
      appliedPreset.current = preset
      setCustomRange(false)
      layoutSyncPending.current = true
      userScrollPending.current = false
      setViewport(resizeViewport(allRows, viewport, visibleCount, selection.pinnedDate))
      dispatch({ type: 'clear' })
      setMonthMessage('')
    }
  }, [visibleCount, rangeVersion, allRows, viewport, selection.pinnedDate])
  useLayoutEffect(() => {
    const element = canvasRef.current
    if (!element) return
    const measure = () => {
      const next = element.getBoundingClientRect().width
      const barWidth = scrollbarRef.current?.clientWidth ?? (phone ? next : 0)
      if (next > 0 && barWidth > 0 && (measuredGeometry.current.canvas !== next || measuredGeometry.current.scrollbar !== barWidth)) {
        measuredGeometry.current = { canvas: next, scrollbar: barWidth }
        layoutSyncPending.current = true
        setWidth(next)
        setScrollbarWidth(barWidth)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (scrollbarRef.current) observer.observe(scrollbarRef.current)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const element = scrollbarRef.current
    if (!element) return
    if (!scrollbarGeometryReady(element.clientWidth, element.scrollWidth, scrollbarWidth, allRows.length, view.count)) return
    const maxScroll = element.scrollWidth - element.clientWidth
    // While dragging, the native thumb can be ahead of React's last rendered index.
    if (userScrollPending.current && !layoutSyncPending.current) {
      userScrollPending.current = false
      return
    }
    userScrollPending.current = false
    layoutSyncPending.current = false
    // Do not snap a user-dragged thumb while it already represents the correct candle.
    if (scrollbarStart(element.scrollLeft, maxScroll, view.maxStart) === view.start) return
    const target = scrollbarOffset(view.start, view.maxStart, maxScroll)
    pendingScroll.current = target
    element.scrollLeft = target
  }, [view.start, view.count, view.maxStart, allRows.length, width, scrollbarWidth])
  useLayoutEffect(() => {
    const element = tooltipRef.current
    if (!showPriceTooltip || !element) return
    let active = true
    const measure = () => {
      // Switching panels unmounts this tooltip even while the date stays pinned.
      // Ignore detached-node notifications and measure each new mount before paint.
      if (!active || !element.isConnected) return
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      setTipSize(old => old.width === rect.width && old.height === rect.height ? old : { width: rect.width, height: rect.height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => { active = false; observer.disconnect() }
  }, [showPriceTooltip, selected.market])

  const drawing = useMemo(() => {
    const { height: chartHeight, left, right, top, bottom } = plot
    const step = Math.max(1, width - left - right) / rows.length
    const x = (i: number) => left + step * (i + .5)
    const y = (value: number) => top + (bounds.max - value) / (bounds.max - bounds.min) * (chartHeight - top - bottom)
    const candleWidth = Math.min(10, Math.max(.35, step * .6))
    const inner = { x: left, y: top, width: width - left - right, height: chartHeight - top - bottom }
    const anchors = extrema.map(e => ({ ...e, x: x(e.index), y: y(e.price) })), extremaBoxes = layoutExtrema(anchors, inner).map(mark => mark.box)
    const highLabels = marginHighs.length ? layoutHighLabels(marginHighs, date => { const i = rowIndex.get(date); return i == null ? null : x(i) }, y, { left, right: width - right, top }, extremaBoxes) : []
    const placedTags = visibleTags.length ? layoutTags(visibleTags, rows.map((row, i) => { const open = finiteNumber(row.open) ?? row.close; return { x: x(i), high: y(row.high), low: y(row.low), top: y(Math.max(open, row.close)), bottom: y(Math.min(open, row.close)), half: candleWidth / 2 } }), view.start, inner,
      [...extremaBoxes, ...highLabels.map(label => ({ x: label.x, y: label.y - 11, width: label.width, height: 14 }))]) : []
    const paths = visibleAverages.map(series => ({ ...series, path: series.values.map((value, i) => value == null ? '' : (i === 0 || series.values[i - 1] == null ? 'M' : 'L') + x(i) + ',' + y(value)).join(' ') }))
    return <>
      {settings.value.showBoll && <BollingerLines keys={rows.map(r=>r.date)} points={technical} x={x} y={y}/>}
      {[0, 1, 2, 3, 4].map(i => {
        const value = bounds.min + (bounds.max - bounds.min) / 4 * i
        return <g key={i}><line x1={left} x2={width - right} y1={y(value)} y2={y(value)} stroke={tone('#202b3a')} strokeDasharray="3 4"/><text x={width - right + 10} y={y(value) + 4} fill={tone('#7e8da2')} fontSize="11">{fmt(value, 1)}</text></g>
      })}
      {rows.map((row, i) => {
        const open = row.market === 'emerging' ? null : finiteNumber(row.open)
        const change = finiteNumber(row.change)
        const direction = open == null ? change : row.close - open
        const color = direction == null || direction === 0 ? tone('#9aa7b8') : direction > 0 ? tone('#ee7f87') : tone('#62c7aa')
        return <g key={row.date}>
          <line x1={x(i)} x2={x(i)} y1={y(row.high)} y2={y(row.low)} stroke={color} strokeWidth={Math.min(1.2, Math.max(.3, step * .6))}/>
          {open != null
            ? <rect x={x(i) - candleWidth / 2} y={Math.min(y(open), y(row.close))} width={candleWidth} height={Math.max(1, Math.abs(y(open) - y(row.close)))} fill={color}/>
            : <line x1={x(i)} x2={x(i) + candleWidth} y1={y(row.close)} y2={y(row.close)} stroke={color}/>}
        </g>
      })}
      {paths.map(series => <path key={series.period} d={series.path} fill="none" stroke={series.color} strokeWidth="1.2" data-testid={'visible-ma' + series.period} data-ma-period={series.period}/>)}
      {settings.value.showVolumeRatio && <VolumeRatioOverlay values={rows.map(r=>technical.get(r.date)?.volumeRatio??null)} x={x} plot={plot}/>}
      {marginHighs.length > 0 && <g className="margin-high-labels" pointerEvents="none" aria-label="融資高點標籤">{highLabels.map(label =>
        <text key={label.key} data-date={label.key} x={label.x} y={label.y} fontSize="10.5" fill={tone('#f2a65a')} aria-label={`${label.key} 高點 ${label.high.price} 元，${label.text}`}>{label.text}</text>)}</g>}
      {placedTags.length > 0 && <TagShapes placed={placedTags} keys={index => allRows[index].date}/>}
      <ExtremaMarks anchors={anchors} plot={inner}/>
      {[...new Set([0, Math.floor(rows.length / 2), rows.length - 1])].map(i => <text key={i} x={x(i)} y={chartHeight - 5} textAnchor={i === 0 ? 'start' : i === rows.length - 1 ? 'end' : 'middle'} fill={tone('#7e8da2')} fontSize="11">{dateText(rows[i].date)}</text>)}
    </>
  }, [rows, width, bounds, visibleAverages, technical, settings.value.showBoll, settings.value.showVolumeRatio, extrema, marginHighs, rowIndex, visibleTags, allRows, view.start, plot.height, toneTheme()])

  function clearSelection() {
    userScrollPending.current = false
    dispatch({ type: 'clear' })
    setViewport(viewportAtStart(allRows, viewport.count, view.start))
  }
  function manualPan(start: number, fromNativeScroll = false) {
    userScrollPending.current = fromNativeScroll
    setViewport(viewportAtStart(allRows, viewport.count, start))
    dispatch({ type: 'clear' })
    setMonthMessage('')
  }
  /** Holds a candle picked off the list of tags, in the middle where it was not on screen. */
  function showCandle(index: number) {
    const row = allRows[index]
    if (!row) return
    userScrollPending.current = false
    if (index < view.start || index >= view.end) setViewport(viewportAtStart(allRows, viewport.count, Math.max(0, index - Math.floor(view.count / 2)), false))
    dispatch({ type: 'focus', date: row.date })
    setMonthMessage('')
  }
  function shift(direction: -1 | 1) {
    userScrollPending.current = false
    setViewport(panViewport(allRows, viewport, direction, selection.pinnedDate))
    dispatch({ type: 'clear' })
    setMonthMessage('')
  }
  function jump(event: FormEvent) {
    event.preventDefault()
    const target = monthViewport(allRows, viewport, month)
    if (!target) { setMonthMessage(month.replace('-', '/') + ' 尚無可繪製行情，已保留目前位置。'); return }
    userScrollPending.current = false
    setViewport(target.viewport)
    dispatch({ type: 'focus', date: target.date })
    setMonthMessage('')
  }
  function latest() {
    userScrollPending.current = false
    setViewport(latestViewport(allRows, viewport.count))
    dispatch({ type: 'clear' })
    setMonth(allRows.at(-1)!.date.slice(0, 7))
    setMonthMessage('')
  }
  function scrolled(event: UIEvent<HTMLDivElement>) {
    const element = event.currentTarget
    if (layoutSyncPending.current || !scrollbarGeometryReady(element.clientWidth, element.scrollWidth, scrollbarWidth, allRows.length, view.count)) return
    if (pendingScroll.current != null && Math.abs(element.scrollLeft - pendingScroll.current) < 1.5) {
      pendingScroll.current = null
      return
    }
    pendingScroll.current = null
    const next = scrollbarStart(element.scrollLeft, element.scrollWidth - element.clientWidth, view.maxStart)
    if (next !== view.start) manualPan(next, true)
  }
  function scrollKeys(event: KeyboardEvent<HTMLDivElement>) {
    let next: number
    switch (event.key) {
      case 'ArrowLeft': next = view.start - 1; break
      case 'ArrowRight': next = view.start + 1; break
      case 'PageUp': next = view.start - Math.max(1, Math.floor(view.count / 2)); break
      case 'PageDown': next = view.start + Math.max(1, Math.floor(view.count / 2)); break
      case 'Home': next = 0; break
      case 'End': next = view.maxStart; break
      default: return
    }
    event.preventDefault()
    manualPan(next)
  }
  function eventPoint(event: PointerEvent<SVGSVGElement> | MouseEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    return { x: (event.clientX - rect.left) / rect.width * width, y: (event.clientY - rect.top) / rect.height * plot.height }
  }
  function move(event: PointerEvent<SVGSVGElement>) {
    if (navigation.suppressHover()) return
    setActivePanel('price')
    if (event.pointerType === 'touch' || pinned) return
    const point = eventPoint(event), index = candleAtPoint(point.x, point.y, plot, rows.length)
    setPointer(point)
    dispatch({ type: 'hover', date: index == null ? null : rows[index].date })
  }
  function togglePin(date: string) {
    userScrollPending.current = false
    const clearing = selection.pinnedDate === date
    setViewport(viewportAtStart(allRows, viewport.count, view.start, clearing ? view.end === allRows.length : false))
    dispatch({ type: 'pin', date })
  }
  function pin(event: MouseEvent<SVGSVGElement>) {
    if (navigation.suppressClick()) return
    const point = eventPoint(event), index = candleAtPoint(point.x, point.y, plot, rows.length)
    if (index == null) return
    event.currentTarget.focus({ preventScroll: true })
    setPointer(point)
    togglePin(rows[index].date)
  }
  function keyboard(event: KeyboardEvent<SVGSVGElement>) {
    let index: number
    if(event.key === 'Escape'){event.preventDefault();clearSelection();return}
    if (event.key === 'ArrowLeft') index = Math.max(0, globalSelectedIndex - 1)
    else if (event.key === 'ArrowRight') index = Math.min(allRows.length - 1, globalSelectedIndex + 1)
    else if (event.key === 'Home') index = 0
    else if (event.key === 'End') index = allRows.length - 1
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); togglePin(selected.date); return }
    else return
    event.preventDefault()
    const date = allRows[index].date
    userScrollPending.current = false
    setViewport(revealDate(allRows, viewport, date, selection.pinnedDate))
    dispatch({ type: 'focus', date })
    setMonthMessage('')
  }
  const tipPosition = placeTooltip(pinned ? { x: x(selectedIndex), y: y(selected.close) } : pointer, plot, tipSize)
  const crossY = pinned ? y(selected.close) : Math.max(plot.top, Math.min(plot.height - plot.bottom, pointer.y))
  const visibleRange = dateText(rows[0].date) + ' — ' + dateText(rows.at(-1)!.date)
  const chipFields: readonly ChipField[] = [
      ...(panelLayout.volume ? ['volume'] as const : []),
      ...(panelLayout.institutional ? ['foreign_net','broker_net'] as const : []),
      ...(panelLayout.brokerBranchCounts ? ['broker_branch_counts'] as const : []),
      ...(panelLayout.institutional ? ['trust_net','dealer_net'] as const : []),
    ]
  function chipPanel(field: ChipField) {
      const isCount = field === 'broker_branch_counts'
      const label = {volume:'成交量',foreign_net:'外資買賣超',broker_net:'主力買賣超',trust_net:'投信買賣超',dealer_net:'自營商買賣超',broker_branch_counts:'買賣家數差'}[field]
      const counts = chipDates.get(selected.date)?.broker_branch_counts
      const valueAt = (row: PlottableCandle) => field === 'broker_branch_counts'
        ? chipDates.get(row.date)?.broker_branch_counts?.difference ?? null
        : field === 'dealer_net' ? finiteNumber(holdingByDate.get(row.date)?.dealer_net as NullableNumber)
        : finiteNumber(row[field])
      const v = valueAt(selected), max = Math.max(1,...rows.map(r=>Math.abs(valueAt(r)??0))), h=heights?Math.max(44,heights.panel-22):60, base=h/2
      // Hovered, a chip panel reads the day as its 近1日 card counts it (籌碼K線's rounding); the bars keep the raw values.
      const shown = field === 'broker_branch_counts' || field === 'volume' || field === 'dealer_net' ? v : chipDayNet(field, v, chipDates.get(selected.date), selected.provisional)
      const quantity = isCount ? v == null ? '—' : (v>0?'+':'')+v : field === 'volume' ? formatLots(v) : field === 'broker_net' ? formatNetLots(shown) : formatInstitutionLots(shown)
      const unit = isCount ? '家' : '張'
      // 外資／投信／自營商: the holdings (庫存) on a scale of their own spanning
      // the days on screen; 主力: the running sum from the first day on
      // screen, sharing the bars' zero (red above, green below). As 籌碼K線
      // counts it (user, 2026-12-19, 2313: 9,261 over 11/09–12/18, not the
      // raw 9,277.75), each day is its 近1日 card's figure and the readout
      // leads with the total over the days on screen, its 統計區間.
      const lineOn = !isCount && lineMode === 'on'
      const holdingKey = field === 'foreign_net' ? 'foreign' : field === 'trust_net' ? 'trust' : field === 'dealer_net' ? 'dealer' : null
      const holdingLine = lineOn && holdingKey ? rows.map(r => finiteNumber(holdingByDate.get(r.date)?.[holdingKey] as NullableNumber)) : []
      const holdingSpan = holdingRange(holdingLine)
      const holdingY = (n: number) => holdingSpan ? 4 + (holdingSpan.high - n) / (holdingSpan.high - holdingSpan.low) * (h - 8) : base
      const holdingValues = holdingLine.filter((n): n is number => n != null)
      const sum = lineOn && field === 'broker_net' ? runningSum(allRows.map(r => chipDayNet('broker_net', finiteNumber(r.broker_net), chipDates.get(r.date), r.provisional)), view.start, view.end) : []
      let sumTotal: number | null = null
      for (let i = sum.length - 1; i >= 0 && sumTotal == null; i--) sumTotal = sum[i]
      const sumMax = trendScale(sum), sumY = (n: number) => base - n / sumMax * (base - 5)
      const held = holdingKey ? holdingByDate.get(selected.date) : undefined
      const heldLots = holdingKey ? finiteNumber(held?.[holdingKey] as NullableNumber) : null
      const heldRatio = holdingKey === 'foreign' ? (held?.foreign_ratio == null ? null : Number(held.foreign_ratio) * 100)
        : holdingRatio(heldLots, finiteNumber((holderBasis === 'app' ? held?.app_issued : held?.issued) as NullableNumber))
      const sumNow = lineOn && field === 'broker_net' ? sum[selectedIndex] ?? null : null
      const lineText = !lineOn ? '' : holdingKey ? `庫存 ${holdingLots(heldLots)} 張${heldRatio == null ? '' : `（${heldRatio.toFixed(2)}%）`}${holdingKey === 'foreign' ? '' : ' 估'}`
        // Until the 近1日 figures arrive the sum would be the raw shares, which
        // 籌碼K線 never shows: say it is coming instead.
        : chipsLoading ? '區間累計 讀取籌碼資料中…'
        : `區間累計 ${formatNetLots(sumTotal)} 張（${dateText(rows[0]?.date)}–${dateText(rows[rows.length - 1]?.date)}）`
          + (selectedIndex === rows.length - 1 ? '' : `，至 ${dateText(selected.date)} ${formatNetLots(sumNow)} 張`)
      const dealerSplit = field === 'dealer_net' ? `自行買賣 ${formatInstitutionLots(held?.dealer_self as NullableNumber)} · 避險 ${formatInstitutionLots(held?.dealer_hedge as NullableNumber)}` : ''
      const lineClip = plotId.replace(/[^a-zA-Z0-9_-]/g, '') + '-' + field
      const detail = isCount ? `買家數 ${counts?.buyers??'—'} 家 · 賣家數 ${counts?.sellers??'—'} 家` : ''
      let reason = ''
      if (v == null) {
        if (!isCount) reason = '該日資料缺漏'
        else if (chipsLoading) reason = '載入分點資料中'
        else if (chipsError) reason = '分點資料讀取失敗'
        else if (selected.provisional || selected.date===today()) reason = '尚未取得當日盤後分點資料'
        else reason = '缺少完整分點日明細'
      }
      const at=(e:PointerEvent<SVGSVGElement>|MouseEvent<SVGSVGElement>)=>{const r=e.currentTarget.getBoundingClientRect(),px=(e.clientX-r.left)/r.width*width;return px<plot.left||px>=width-plot.right?null:Math.min(rows.length-1,Math.floor((px-plot.left)/step))}
      function hoverSubchart(event: PointerEvent<SVGSVGElement>) {
        const index = at(event)
        const rect = event.currentTarget.getBoundingClientRect()
        const yInPlot = (event.clientY - rect.top) / rect.height * panelLayout.height
        if (index == null || event.pointerType === 'touch' || (field === 'volume' && (yInPlot < 12 || yInPlot >= panelLayout.height - 20))) {
          setActivePanel(null)
          return
        }
        setActivePanel(field)
        setSubPointer(subchartPoint(event))
        if (!pinned) {
          setPointer({ x: x(index), y: y(rows[index].close) })
          dispatch({ type: 'hover', date: rows[index].date })
        }
      }
      if(field==='volume')return phone ? null : <section className="volume-strip combined-volume" key={field} data-selected-date={selected.date}>
        <div className="volume-readout"><b>成交量（張）</b><time>{dateText(selected.date)}</time></div><VolumeReadout point={technical.get(selected.date)}/>
        <VolumePlot keys={rows.map(r=>r.date)} points={technical} selectedKey={selected.date} width={width} height={panelLayout.height} left={plot.left} right={plot.right} inspecting={inspecting}
          onHover={hoverSubchart} onLeave={()=>setActivePanel(null)}
          onPin={e=>{const i=at(e);if(i!=null){e.currentTarget.focus({preventScroll:true});togglePin(rows[i].date)}}} onKeyboard={keyboard}/>
        {activePanel===field&&<SubchartTooltip point={subPointer}>{dateText(selected.date)} · {volumeTooltip(technical.get(selected.date))}</SubchartTooltip>}
      </section>
      const bars = <svg viewBox={`0 0 ${width} ${h}`} style={heights ? { height: h } : undefined} role="img" aria-label={label+'，與K線同步'} tabIndex={0} onPointerMove={hoverSubchart} onPointerLeave={()=>setActivePanel(null)} onClick={e=>{const i=at(e);if(i!=null){e.currentTarget.focus({preventScroll:true});togglePin(rows[i].date)}}} onKeyDown={keyboard}>
      {rows.map((r,i)=>{const n=valueAt(r);if(n==null)return null;if(isCount && n===0)return <line key={r.date} x1={x(i)-step*.325} x2={x(i)+step*.325} y1={base} y2={base} stroke={tone('#91a6be')} strokeWidth="2"/>;const bh=Math.abs(n)/max*(base-5);return <rect key={r.date} x={x(i)-step*.325} y={n>=0?base-bh:base} width={Math.max(.5,step*.65)} height={bh} fill={n>=0?tone('#ee7f87'):tone('#62c7aa')} fillOpacity={lineOn?chipBarsUnderLine:1}/>})}<line x1={plot.left} x2={width-plot.right} y1={base} y2={base} stroke={tone('#243044')}/>{lineOn&&holdingKey&&holdingSpan&&<g className="chip-line" data-line="holding"><path className="chip-line-halo" d={trendPath(holdingLine,x,holdingY)} fill="none" stroke={tone('#121a25')} strokeWidth="4" strokeLinejoin="round"/><path data-holding={holdingKey} d={trendPath(holdingLine,x,holdingY)} fill="none" stroke={tone('#f2a541')} strokeWidth="1.6" strokeLinejoin="round"/>
        <text x={width-plot.right+6} y={9} fontSize="9" fill={tone('#c99a4a')}>{holdingLots(Math.max(...holdingValues))}</text><text x={width-plot.right+6} y={h-2} fontSize="9" fill={tone('#c99a4a')}>{holdingLots(Math.min(...holdingValues))}</text></g>}
        {lineOn&&field==='broker_net'&&<g className="chip-line" data-line="sum"><defs><clipPath id={lineClip+'-up'}><rect x={0} y={0} width={width} height={base}/></clipPath><clipPath id={lineClip+'-down'}><rect x={0} y={base} width={width} height={h-base}/></clipPath></defs>
        <path className="chip-line-halo" d={trendPath(sum,x,sumY)} fill="none" stroke={tone('#121a25')} strokeWidth="4" strokeLinejoin="round"/>
        <path data-trend="up" d={trendPath(sum,x,sumY)} fill="none" stroke={tone('#ee7f87')} strokeWidth="1.6" strokeLinejoin="round" clipPath={`url(#${lineClip}-up)`}/>
        <path data-trend="down" d={trendPath(sum,x,sumY)} fill="none" stroke={tone('#62c7aa')} strokeWidth="1.6" strokeLinejoin="round" clipPath={`url(#${lineClip}-down)`}/>
        {sum.some(t=>t!=null)&&<><text x={width-plot.right+6} y={9} fontSize="9" fill={tone('#8da1bb')}>+{formatLots(sumMax)}</text><text x={width-plot.right+6} y={h-2} fontSize="9" fill={tone('#8da1bb')}>−{formatLots(sumMax)}</text></>}</g>}{inspecting&&<line x1={x(selectedIndex)} x2={x(selectedIndex)} y1="0" y2={h} stroke={tone('#91a6be')} strokeDasharray="3 4"/>}</svg>
      if (phone) {
        const said = isCount ? detail : field === 'broker_net' ? lineOn && !chipsLoading ? `區間累計 ${formatNetLots(sumTotal)} 張` : '' : [lineText, dealerSplit].filter(Boolean).join(' · ')
        return <section className="phone-panel" key={field} data-panel={field} data-selected-date={selected.date}>
          <p className="phone-panel-head"><b>{label}</b><strong className={shown == null || shown === 0 ? 'muted' : shown > 0 ? 'up' : 'down'}>{quantity} {unit}</strong><span>{reason || said}</span></p>{bars}</section>
      }
      return <section className="volume-strip" key={field} data-panel={field} data-selected-date={selected.date}><div className="volume-readout"><b>{label}（{unit}）</b><time>{dateText(selected.date)}</time><strong className={shown==null||shown===0?'muted':shown>0?'up':'down'}>{quantity}{isCount?' 家':''}</strong>{detail&&<span>{detail}</span>}{reason&&<small>{reason}</small>}{lineOn&&<span className={'trend-readout '+(holdingKey?'holding':sumTotal==null||sumTotal===0?'muted':sumTotal>0?'up':'down')}>{lineText}</span>}{dealerSplit&&<span className="dealer-split">{dealerSplit}</span>}{!isCount&&<div className="segmented small chip-trend-toggle" role="group" aria-label={label+(holdingKey?'庫存線':'累計線')}>{chipLineModes.map(([mode,text])=><button key={mode} type="button" className={lineMode===mode?'selected':''} aria-pressed={lineMode===mode} onClick={()=>setLineMode(mode)}>{text}</button>)}</div>}</div>{!isCount&&field!=='dealer_net'&&<ChipReadout rounding={field==='broker_net'?(brokerMethod==='interval'?brokerRounding:'exact'):field==='foreign_net'?institutionRounding?.foreign:institutionRounding?.trust} onRounding={field==='broker_net'?(brokerMethod==='interval'?onBrokerRounding:undefined):onInstitutionRounding?(mode)=>onInstitutionRounding(field==='foreign_net'?'foreign':'trust',mode):undefined} symbol={chips?.symbol} method={brokerMethod} onMethod={onBrokerMethod} point={chipDates.get(selected.date)} participant={field==='foreign_net'?'foreign':field==='trust_net'?'trust':'broker'} provisional={selected.provisional} loading={chipsLoading} error={chipsError} kind={chips?.kind}/>}{bars}{activePanel===field&&<SubchartTooltip point={subPointer}>{dateText(selected.date)} · {label} {quantity} {unit}{detail&&' · '+detail}{reason&&' · '+reason}{lineOn&&' · '+lineText}{dealerSplit&&' · '+dealerSplit}</SubchartTooltip>}</section>
  }
  // Held, hovered or the newest: the line through the candles.
  const crosshair = inspecting && <g className="candle-crosshair" pointerEvents="none">
    <line x1={x(selectedIndex)} x2={x(selectedIndex)} y1={plot.top} y2={plot.height - plot.bottom} stroke={tone('#91a6be')} strokeDasharray="3 4"/>
    <line x1={plot.left} x2={width - plot.right} y1={crossY} y2={crossY} stroke={tone('#91a6be')} strokeDasharray="3 4" opacity=".55"/>
    <circle cx={x(selectedIndex)} cy={y(selected.close)} r="3" fill={tone('#dec18c')} stroke={tone('#121a25')}/>
  </g>
  const averageItems = MOVING_AVERAGES.map(ma => ({ period: ma.period, color: ma.color, on: enabledAverages.has(ma.period), value: formatPrice(averages.get(ma.period)?.get(selected.date)) }))
  const turnAverage = (period: number) => setEnabledAverages(previous => { const next = new Set(previous); if (next.has(period)) next.delete(period); else next.add(period); return next })
  const tagList = <TagList run={tags} current={pinned ? globalSelectedIndex : undefined} onPick={showCandle} candle={index => {
    const row = allRows[index], change = finiteNumber(row?.change), before = row && change != null ? row.close - change : 0
    return { when: dateText(row?.date), close: formatPrice(row?.close), change: before > 0 ? formatSigned(change! / before * 100) + '%' : undefined, tone: !change ? 'muted' : change > 0 ? 'up' : 'down' }
  }}/>
  if (phone && heights) {
    const panel = phone.panel, point = technical.get(selected.date), chip = (['foreign_net','broker_net','trust_net','dealer_net','broker_branch_counts'] as const).find(field => field === panel)
    const technicals = (only?: typeof panel) => <TechnicalPanels compact only={only} height={Math.max(58, heights.panel - 22)} marginLevels={marginLevels} onHornLookbackChange={settings.setHornLookback} plotLeft={plot.left} plotRight={plot.right}
      keys={rows.map(r => r.date)} points={technical} settings={settings.value} selectedKey={selected.date} inspecting={inspecting} onHover={() => {}} onLeave={() => {}} onPin={togglePin} onKeyboard={keyboard}/>
    return <div className="price-chart phone-chart" data-plot-left={plot.left} data-plot-right={plot.right} data-visible-from={rows[0].date} data-visible-to={rows.at(-1)!.date} data-selected-date={selected.date}>
      <PhoneQuote when={dateText(selected.date)} fields={fields.map(f => f.key === 'volume' ? { ...f, value: phoneLots(finiteNumber(selected.volume)) } : f)} state={pinned ? '已選取' : view.end < allRows.length ? '' : selected.provisional ? '即時' : '最新'}
        onClear={pinned ? clearSelection : undefined} onLatest={view.end < allRows.length ? latest : undefined}/>
      {phone.mode === 'portrait' && <PhoneAverages items={averageItems}/>}
      <div className="phone-plots" ref={plotsRef}>
        <div className="chart-canvas" ref={canvasRef} style={{ height: plot.height }}>
          <svg id={plotId} viewBox={'0 0 ' + width + ' ' + plot.height} style={{ height: plot.height }} role="img" tabIndex={0} data-testid="candle-plot"
            aria-label="互動 K 線圖：左右滑看歷史，兩指縮放，點一下或長按選日期" onPointerMove={move} onPointerLeave={() => setActivePanel(null)} onClick={pin} onKeyDown={keyboard}>{drawing}{crosshair}</svg>
        </div>
        {heights.volume > 0 && <section className="phone-panel phone-volume" data-panel="volume">
          <p className="phone-panel-head"><b>成交量</b><strong>{phoneLots(point?.volume)} 張</strong><span><small style={{ color: volumeColors.mean5 }}>均5 {phoneLots(point?.volumeMean)}</small><small style={{ color: volumeColors.mean20 }}>均20 {phoneLots(point?.volumeMean20)}</small><small style={{ color: volumeColors.ratio }}>五期均量 {formatPrice(point?.volumeRatio)}{point?.volumeRatio == null ? '' : '%'}</small></span></p>
          <VolumePlot compact keys={rows.map(r => r.date)} points={technical} selectedKey={selected.date} width={width} height={Math.max(34, heights.volume - 20)} left={plot.left} right={plot.right} inspecting={inspecting}
            onHover={() => {}} onLeave={() => {}} onPin={e => { const r = e.currentTarget.getBoundingClientRect(), i = Math.floor(((e.clientX - r.left) / r.width * width - plot.left) / step); if (rows[i]) togglePin(rows[i].date) }} onKeyboard={keyboard}/>
        </section>}
        <PhonePanels/>
        {panel === 'all' ? <>{chipFields.map(chipPanel)}{technicals()}</> : chip ? chipPanel(chip) : technicals(panel)}
      </div>
      {phone.mode === 'portrait' && <div className="phone-below">
        {pinned && <TagTexts marks={tags.on(globalSelectedIndex)} title={dateText(selected.date) + ' 的 K 線標籤'}/>}
        <ChartTagBar run={tags}/>
        <TechnicalReadout point={point} settings={settings.value}/>
        <p className="small-note">畫面上 {visibleRange}，{fmt(view.count)} 根日 K。已載入 {dateText(availableFrom)} — {dateText(availableTo)}，共 {fmt(total)} 筆。價格未還原，紅漲綠跌；均線使用完整歷史，不足計算天數時顯示「—」。</p>
        {selected.market === 'emerging' && <p className="small-note">興櫃無開盤價；前日均價獨立列示。</p>}
        <p className="small-note">左右滑看歷史，兩指縮放，點一下或長按後移動可以選日期；「籌碼」與「策略」會跟著換到那一天。</p>
      </div>}
      {tagList}
      <PhoneSettings>
        <section><h3>移到某個月</h3><form className="phone-jump" onSubmit={e => { jump(e); phone.setSettings(false) }}><input aria-label="跳至年月" type="month" value={month} min={availableFrom?.slice(0, 7)} max={availableTo?.slice(0, 7)} required onChange={event => setMonth(event.target.value)}/><button type="submit">跳轉</button><button type="button" onClick={() => { latest(); phone.setSettings(false) }}>最新</button></form></section>
        <PhoneAverageChoices items={averageItems} onTurn={turnAverage}/>
        <section><h3>技術指標</h3><TechnicalControls settings={settings}/></section>
        <section><h3>籌碼副圖的庫存與累計線</h3><div className="phone-chips">{chipLineModes.map(([mode, text]) => <button key={mode} type="button" aria-pressed={lineMode === mode} onClick={() => setLineMode(mode)}>{text}</button>)}</div></section>
        <section className="phone-layout"><h3>「全部展開」的副圖</h3>{layoutControls}</section>
      </PhoneSettings>
      {monthMessage && <p className="history-message" role="status">{monthMessage}</p>}
    </div>
  }
  return <div onPointerLeave={()=>{dispatch({type:"leave"});setActivePanel(null)}} className="price-chart" data-plot-left={plot.left} data-plot-right={plot.right} data-visible-from={rows[0].date} data-visible-to={rows.at(-1)!.date}>
    <div className="history-navigation">
      <form className="history-month-jump" onSubmit={jump}>
        <label>跳至年月<input aria-label="跳至年月" type="month" value={month}
          min={availableFrom?.slice(0, 7)} max={availableTo?.slice(0, 7)} required onChange={event => setMonth(event.target.value)}/></label>
        <button type="submit">跳轉</button>
      </form>
      <button type="button" onClick={latest}>回到最新</button>
    </div>
    {monthMessage && <div className="history-message" role="status">{monthMessage}</div>}
    <div className="history-visible-range" data-testid="chart-visible-range"><span>可見日期</span><strong>{visibleRange}</strong><small>{customRange ? '自訂 · ' : ''}{fmt(view.count)} 根日 K</small></div>
    <section className="candle-info" data-testid="candle-info" data-selected-date={selected.date} aria-label="所選交易日行情">
      <div className="candle-info-heading">
        <strong>{dateText(selected.date)}</strong>
        <span className={'candle-selection-mode ' + (pinned ? 'pinned' : '')}>{pinned ? '固定日期' : inspecting ? '游標日期' : viewport.followLatest && view.end === allRows.length ? '最新交易日' : '可見區間末日'}</span>
        {pinned && <button type="button" className="unpin-button" onClick={clearSelection}>取消固定</button>}
      </div>
      <dl className="candle-quote-grid">{fields.map(field => <div key={field.key} data-field={field.key}><dt>{field.label}</dt><dd><FieldValue field={field}/></dd></div>)}</dl>
      {selected.market === 'emerging' && <p className="candle-emerging-note">興櫃無開盤價；前日均價獨立列示。</p>}
    </section>
    <TechnicalControls settings={settings}/>
    <TechnicalReadout point={technical.get(selected.date)} settings={settings.value}/>
    <ChartTagBar run={tags}/>
    <div className="moving-average-legend" aria-label="均線顯示設定">
      {MOVING_AVERAGES.map(ma => <button type="button" key={ma.period} aria-pressed={enabledAverages.has(ma.period)}
        aria-label={'MA' + ma.period + ' 均線'} className={enabledAverages.has(ma.period) ? 'is-enabled' : ''}
        title={'切換 MA' + ma.period + '；數值對應 ' + dateText(selected.date)}
        onClick={() => setEnabledAverages(previous => { const next = new Set(previous); if (next.has(ma.period)) next.delete(ma.period); else next.add(ma.period); return next })}>
        <i style={{ backgroundColor: ma.color }}/><Term term={"MA"+ma.period}/><strong>{formatPrice(averages.get(ma.period)?.get(selected.date))}</strong>
      </button>)}
    </div>
    <div className="chart-canvas" ref={canvasRef}>
      <svg id={plotId} viewBox={'0 0 ' + width + ' ' + plot.height} role="img" tabIndex={0}
        aria-label="互動 K 線圖：拖曳框選放大、Ctrl＋滾輪縮放；點擊固定日期，左右鍵選日"
        aria-describedby={helpId} data-testid="candle-plot"
        onPointerMove={move} onPointerLeave={() => setActivePanel(null)} onClick={pin} onKeyDown={keyboard}>
        {drawing}
        {inspecting && <g className="candle-crosshair" pointerEvents="none">
          <line x1={x(selectedIndex)} x2={x(selectedIndex)} y1={plot.top} y2={plot.height - plot.bottom} stroke={tone('#91a6be')} strokeDasharray="3 4"/>
          <line x1={plot.left} x2={width - plot.right} y1={crossY} y2={crossY} stroke={tone('#91a6be')} strokeDasharray="3 4" opacity=".55"/>
          <circle cx={x(selectedIndex)} cy={y(selected.close)} r="3" fill={tone('#dec18c')} stroke={tone('#121a25')}/>
        </g>}
      </svg>
      {showPriceTooltip && <div ref={tooltipRef} id={tooltipId} role="tooltip" className="candle-tooltip" data-testid="candle-tooltip"
        style={{ left: tipPosition.x, top: tipPosition.y }} data-selected-date={selected.date}>
        <div className="candle-tooltip-heading"><strong>{dateText(selected.date)}</strong><span>{pinned ? '已固定' : '點擊固定'}</span></div>
        <TagTexts marks={tags.on(globalSelectedIndex)}/>
        <dl>{fields.map(field => <div key={field.key}><dt>{field.label}</dt><dd><FieldValue field={field}/></dd></div>)}</dl>
        <div className="candle-tooltip-volume">{volumeTooltip(technical.get(selected.date))}</div>
        {selected.market === 'emerging' && <div className="candle-tooltip-note">興櫃無開盤價</div>}
      </div>}
    </div>
    {pinned && <TagTexts marks={tags.on(globalSelectedIndex)} title={dateText(selected.date) + ' 的 K 線標籤'}/>}
    <TagList run={tags} current={pinned ? globalSelectedIndex : undefined} onPick={showCandle} candle={index => {
      const row = allRows[index], change = finiteNumber(row?.change), before = row && change != null ? row.close - change : 0
      return { when: dateText(row?.date), close: formatPrice(row?.close), change: before > 0 ? formatSigned(change! / before * 100) + '%' : undefined, tone: !change ? 'muted' : change > 0 ? 'up' : 'down' }
    }}/>
    <div className="chart-legend"><span>均線不足計算天數時顯示「—」</span><span>價格未還原 · 紅漲綠跌</span></div>
    <div className="history-scroll-controls">
      <button type="button" disabled={view.start === 0} onClick={() => shift(-1)} aria-label="查看較早行情">← 較早</button>
      <div ref={scrollbarRef} className={'history-scrollbar ' + (view.maxStart === 0 ? 'is-disabled' : '')}
        role="scrollbar" tabIndex={view.maxStart ? 0 : -1} aria-label="歷史行情水平捲軸" aria-orientation="horizontal"
        aria-controls={plotId} aria-valuemin={0} aria-valuemax={view.maxStart} aria-valuenow={view.start}
        aria-valuetext={visibleRange} aria-disabled={view.maxStart === 0} onScroll={scrolled} onKeyDown={scrollKeys}>
        <div aria-hidden="true" style={{ width: Math.max(scrollbarWidth, scrollbarWidth * allRows.length / view.count), height: 1 }}/>
      </div>
      <button type="button" disabled={view.end === allRows.length} onClick={() => shift(1)} aria-label="查看較近行情">較近 →</button>
    </div>
    <div className="history-loaded-range"><button disabled={!navigation.canBack} onClick={navigation.back}>返回上一範圍</button><span>已載入 {dateText(availableFrom)} — {dateText(availableTo)}</span><span>{fmt(total)} 筆{view.maxStart === 0 ? ' · 已顯示全部可用 K 棒' : ''}</span></div>
    {chipFields.map(chipPanel)}
    <TechnicalPanels marginLevels={marginLevels} onHornLookbackChange={settings.setHornLookback} plotLeft={plot.left} plotRight={plot.right} keys={rows.map(r=>r.date)} points={technical} settings={settings.value} selectedKey={selected.date} inspecting={inspecting} onHover={date=>{setActivePanel("technical");const index=rows.findIndex(r=>r.date===date);if(index>=0&&!pinned)setPointer({x:x(index),y:y(rows[index].close)});dispatch({type:"hover",date})}} onLeave={()=>setActivePanel(null)} onPin={togglePin} onKeyboard={keyboard}/>
    <p id={helpId} className="candle-help">按住 K 線水平拖曳框選時間；Escape 取消框選。按住 Ctrl 並向上滾動可放大，向下滾動可縮小。單獨滾動可捲動頁面。點擊固定日期。近 N 日籌碼以選取日期為截止日；主力累計為畫面上這段期間的合計（與籌碼K線的統計區間相同），點選日期時另外顯示到該日為止的累計。均線使用完整歷史。固定日期後，右側 SOP 會顯示該日的分析。</p>
  </div>
}

