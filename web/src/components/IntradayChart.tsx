import {tone,toneTheme} from '../theme-colors'
import {dateAdjustment,useStrategyChartDate,type StrategyChartLink} from './StrategyChartDate'
import type {IntradayRecovery} from '../recovery'
import {RecoveryNotice} from './RecoveryNotice'
import {volumeColors,volumeRatioMax} from '../volume'
import {VolumeReadout,VolumeLabels,volumeTooltip} from './VolumeChart'
import {usePanelLayout,usePanelLayoutControls} from './WorkbenchTools'
import {intradayLayout,phoneIntradayLayout} from '../intraday-layout'
import {useChartTouch} from '../chart-touch'
import {keepInterval,keptInterval,minutePanels,phoneHeights,phoneLots,phonePlot,usePhoneView} from '../phone'
import {PhoneAverageChoices,PhoneAverages,PhoneChoices,PhoneDays,PhonePanels,PhoneQuote,PhoneSettings,PhoneTools} from './PhoneChart'
import { useManageData } from './Membership'
import { Term } from './Glossary'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api,fmt, post, today, type Row } from '../api'
import { MOVING_AVERAGES, formatLots, formatSigned, placeTooltip } from '../chart'
import { chartTimeline, containingBar, minuteViewport, minuteLabel, intervals, selectedMinuteBar, type MinuteBar, type MinuteViewport } from '../intraday'
import { useChartNavigation } from './ChartNavigation'
import { navigationWindow, type NavigationWindow } from '../chart-navigation'
import { useResource,useTaipeiDate } from './DataHooks'
import { currentQuotes } from '../realtime'
import { EChart } from './EChart'
import { technicalSeries, minuteTechnicalBars, technicalAverage } from '../technical'
import { TechnicalControls, TechnicalReadout, useTechnicalSettings } from './TechnicalControls'
import { TechnicalPanels } from './TechnicalPanels'
import { visibleExtrema } from '../chart-extrema'
import { extremaSeries } from '../echart-extrema'
import { tagSeries } from '../echart-tags'
import { ChartTagBar, TagList, TagTexts, tagTooltip, useChartTags } from './ChartTags'

export function QuoteStrip({ quote }: { quote?: Row }) {
  const date=useTaipeiDate()
  if (!quote||!currentQuotes([quote],date).length) return <div className="notice">等待 {date} 的即時報價；尚無當日成交資料。</div>
  const fields = [['最新', fmt(quote.close, 2)], ['漲跌', `${formatSigned(quote.change)} / ${formatSigned(quote.change_rate)}%`], ['開盤', fmt(quote.open, 2)], ['最高', fmt(quote.high, 2)], ['最低', fmt(quote.low, 2)], ['均價', fmt(quote.average, 2)], ['累積成交', `${formatLots(quote.total_volume)} 張`], ['累積金額', `${fmt(quote.total_amount)} 元`], ['量比', `${fmt(quote.volume_ratio, 2)} 倍`], ['買一', `${fmt(quote.buy_price, 2)} / ${formatLots(quote.buy_volume)} 張`], ['賣一', `${fmt(quote.sell_price, 2)} / ${formatLots(quote.sell_volume)} 張`]]
  return <><div className="quote-strip">{fields.map(([name, value], i) => <div key={name}><span>{name}</span><strong className={i === 1 ? Number(quote.change) > 0 ? 'up' : Number(quote.change) < 0 ? 'down' : '' : ''}>{value}</strong></div>)}</div><p className="small-note">資料來源 · 最後成交 {minuteLabel(quote.source_time)} · 取得 {minuteLabel(quote.fetched_at)}</p></>
}

const phoneBars=90
export function IntradayChart({ symbol,initialDate,cutoff=today(),strategyLink }: { symbol: string;initialDate?:string;cutoff?:string;strategyLink?:StrategyChartLink }) {
  const canManage=useManageData()
  const [date, setDate] = useState(()=>{const initial=new URLSearchParams(location.search).get('intraday_date')||initialDate||today();return initial>cutoff?cutoff:initial}), [interval, setInterval] = useState(Number(new URLSearchParams(location.search).get('interval'))||1), [line, setLine] = useState(!new URLSearchParams(location.search).get('interval'))
  const previousInitialDate=useRef(initialDate)
  useEffect(()=>{if(initialDate&&initialDate!==previousInitialDate.current)setDate(initialDate);previousInitialDate.current=initialDate},[initialDate])
  useEffect(()=>{const q=new URLSearchParams(location.search);q.set('intraday_date',date);if(!line)q.set('interval',String(interval));else q.delete('interval');history.replaceState(null,'',location.pathname+'?'+q)},[interval,line,date])
  const settings = useTechnicalSettings(String(interval))
  const [pin, setPin] = useState<string | null>(null), [hover, setHover] = useState<string | null>(null), [message, setMessage] = useState(''), [busy, setBusy] = useState(false), [afterhours, setAfterhours] = useState(false)
  const [enabled, setEnabled] = useState<Record<string, boolean>>(() => Object.fromEntries(MOVING_AVERAGES.map(m => [`MA${m.period}`, true])))
  const [windowTimes, setWindowTimes] = useState<MinuteViewport | null>(null)
  const chartRef=useRef<HTMLDivElement>(null),volumeReadoutRef=useRef<HTMLDivElement>(null)
  const phone=usePhoneView(),heights=phone?phoneHeights(phone.room,phone.mode,line?'line':'minute'):null,plotsRef=useRef<HTMLDivElement>(null)
  const panelLayout=usePanelLayout(),layoutControls=usePanelLayoutControls(),volumeVisible=heights?heights.volume>0:line||panelLayout.volume
  const [volumeReadoutHeight,setVolumeReadoutHeight]=useState(82)
  const [chartWidth,setChartWidth]=useState(900)
  const data = useResource<{ items: MinuteBar[]; day_count: number; source: string; recovery?:IntradayRecovery[] }>('/realtime/candles/' + symbol + '?' + new URLSearchParams({ date, interval: String(interval) }), 10000)
  const quotes = useResource('/realtime/quotes?symbols=' + symbol, 10000), status = useResource('/realtime/status', 30000)
  const attempted = useRef(new Set<string>())
  const pointerPanel=useRef<'price'|'volume'|'navigation'>('price')
  const layout=useMemo(()=>heights?phoneIntradayLayout(heights.price,heights.volume,phonePlot):intradayLayout(line,settings.value.showVolumeRatio,volumeVisible,panelLayout.height,volumeReadoutHeight),[line,settings.value.showVolumeRatio,volumeVisible,panelLayout.height,volumeReadoutHeight,heights?.price,heights?.volume])
  useEffect(() => { setPin(null); setHover(null); setWindowTimes(null); canManage && post('/realtime/interest/' + symbol).catch(() => {}) }, [symbol, date, canManage])
  const rows = useMemo(() => (data.data?.items || []).filter(b => afterhours || b.session === 'regular'), [data.data, afterhours])
  const points = useMemo(() => chartTimeline(rows), [rows])
  const wholeDay=minuteViewport(points,date,windowTimes,interval,!!pin)
  // As many candles as can be told apart on a phone: the last ones of the day.
  const view=phone&&!line&&!windowTimes&&wholeDay.count>phoneBars?{...wholeDay,start:wholeDay.start+wholeDay.count-phoneBars,count:phoneBars}:wholeDay
  const pointStart=view.start,pointEnd=Math.max(0,view.start+view.count-1)
  const visibleBars=points.slice(pointStart,pointEnd+1).filter(p=>p.bar)
  const start=visibleBars[0]?.index??0,end=visibleBars.at(-1)?.index??0
  const selectedIndex = containingBar(rows, pin || hover), hasSelectedDate=rows.some(b=>b.date===date), current = selectedMinuteBar(rows,date,end,pin||hover)
  const [pendingPin,setPendingPin]=useState('')
  const pinnedBar=pin ? rows[containingBar(rows,pin)] : undefined
  const tradingDay=pinnedBar?.date || (data.data ? date : '')
  useStrategyChartDate(strategyLink,tradingDay,async (requested,signal)=>{
    const query=new URLSearchParams({date:requested,afterhours:String(afterhours)})
    const found=await api<{date:string|null;first:string|null}>('/realtime/candles/'+symbol+'/date?'+query,{signal})
    if(signal.aborted) return {message:''}
    if(!found.date) return {message:found.first ? '最早可選日期為 '+found.first+'。' : '尚無可用的分鐘 K 棒。'}
    setDate(found.date)
    setPendingPin(found.date)
    return dateAdjustment(requested,found.date)
  })
  useEffect(()=>{
    if(!pendingPin || pendingPin!==date || !data.data) return
    const target=rows.filter(b=>b.date===date && b.close>0 && !b.missing).at(-1)
    setPendingPin('')
    if(!target){setMessage('該日尚無可鎖定的 K 棒。');return}
    setPin(target.start)
    setHover(null)
    setWindowTimes(null)
  },[pendingPin,date,data.data,rows])
  function changeView(next:NavigationWindow) {
    if(!points[next.start]||!points[next.start+next.count-1])return
    setPin(null);setHover(null)
    setWindowTimes({start:points[next.start].start,end:points[next.start+next.count-1].start,follow:next.start+next.count===points.length,count:next.count,interval})
  }
  const navigation=useChartNavigation(chartRef,{touch:!phone,keys:points.map(p=>p.start),label:minuteLabel,begin:()=>{setPin(null);setHover(null)},valid:(a,n)=>{if(points.slice(a,a+n).some(p=>p.bar))return true;setMessage('框選範圍只有缺段，已保留原範圍。');return false},enabled:!line&&hasSelectedDate,view,bounds:(w)=>({left:layout.left,right:w-layout.right,top:layout.priceTop,bottom:layout.priceTop+layout.priceHeight}),change:changeView})
  const barAt=(at:number)=>{const i=Math.min(pointEnd,pointStart+Math.floor(at*view.count));return points[i]?.bar}
  useChartTouch(plotsRef,{enabled:!!phone&&hasSelectedDate,pan:!line,view,bounds:w=>({left:layout.left,right:w-layout.right}),change:changeView,
    pick:at=>{const bar=barAt(at);if(bar&&bar.start!==pin)setPin(bar.start)},tap:at=>{const bar=barAt(at);if(bar)setPin(old=>old===bar.start?null:bar.start)}})
  const cursorKey=(pin||hover)?current?.start||(pin||hover)||'':current?.start||''
  async function download(automatic = false) {
    if(!canManage)return
    setBusy(true)
    try { const result = await post('/jobs', { kind: 'datasets', params: { start: date, end: date, symbols: [symbol], datasets: ['TaiwanStockKBar'] } }); setMessage(`官方分鐘補抓工作 #${result.job_id} 已建立，完成後自動校正。`) }
    catch (e) { if (!automatic) setMessage((e as Error).message) }
    finally { setBusy(false) }
  }
  useEffect(() => {
    if (!canManage || !data.data || !status.data?.sponsor_verified || date >= today() || data.data.source === 'official') return
    const key = symbol + ':' + date
    if (!attempted.current.has(key)) { attempted.current.add(key); download(true) }
  }, [data.data, status.data, symbol, date])
  useLayoutEffect(()=>{
    const element=volumeReadoutRef.current;if(!element)return
    const measure=()=>setVolumeReadoutHeight(Math.max(82,Math.ceil(element.getBoundingClientRect().height)+14))
    measure();const observer=new ResizeObserver(measure);observer.observe(element);return()=>observer.disconnect()
  },[line,volumeVisible,hasSelectedDate])
  useLayoutEffect(()=>{
    const node=chartRef.current;if(!node)return
    const measure=()=>setChartWidth(node.clientWidth)
    measure();const observer=new ResizeObserver(measure);observer.observe(node);return()=>observer.disconnect()
  },[hasSelectedDate,line])
  const technicalBars = useMemo(()=>minuteTechnicalBars(rows),[rows])
  const averages = useMemo(() => MOVING_AVERAGES.map(m => {const values=technicalAverage(technicalBars,m.period);return { ...m, data:rows.map(b=>values.get(b.start)??null) }}), [rows,technicalBars,toneTheme()])
  const technical = useMemo(()=>technicalSeries(technicalBars,settings.value),[technicalBars,settings.value])
  const extrema = useMemo(() => visibleExtrema(points.map(p => p.bar), pointStart, pointEnd + 1), [points, pointStart, pointEnd])
  // K線標籤 are of the candles, not of the 分時 line.
  const tagDays=useMemo(()=>points.map(p=>p.bar?.date??''),[points]),tagStarts=useMemo(()=>points.map(p=>p.bar?Date.parse(p.start):NaN),[points])
  const lastBar=rows.at(-1)
  const tags=useChartTags({symbol:line?undefined:symbol,timeframe:String(interval),date,starts:tagStarts,days:tagDays,
    revision:lastBar?[lastBar.start,lastBar.source,lastBar.close,rows.length].join('/'):''})
  const visibleTags=useMemo(()=>tags.marks.filter(mark=>mark.index>=pointStart&&mark.index<=pointEnd),[tags.marks,pointStart,pointEnd])
  const visibleVolume=points.slice(pointStart,pointEnd+1).map(p=>technical.get(p.start))
  const volumeMaximum=Math.max(1,...visibleVolume.flatMap(p=>[p?.volume??0,p?.volumeMean??0,p?.volumeMean20??0]))*1.12
  const option = useMemo(() => {
    function tooltipText(p: any[]) {
      if(pointerPanel.current==='navigation')return ''; const b = pin ? rows[containingBar(rows, pin)] : points[p[0]?.dataIndex]?.bar; if (!b) return '此區間未提供K棒（可能含集合競價時段），未補零'
      if(pointerPanel.current==='volume'&&!line)return `${minuteLabel(b.start)}—${minuteLabel(b.end)}\n${volumeTooltip(technical.get(b.start))}\n${b.source==='sampled'?'盤中採樣':'官方分鐘資料'}${b.missing?' · 有缺段':''}`
      if(pointerPanel.current==='volume')return `${minuteLabel(b.start)}—${minuteLabel(b.end)}\n成交量 ${formatLots(b.volume)} 張\n${b.source==='sampled'?'盤中採樣 · 量為估算':'官方分鐘資料'}${b.missing?' · 有缺段':''}${b.forming?' · 未完成':''}`
      return `${minuteLabel(b.start)}—${minuteLabel(b.end)}\n開 ${fmt(b.open, 2)}  高 ${fmt(b.high, 2)}\n低 ${fmt(b.low, 2)}  收 ${fmt(b.close, 2)}\n${line?'量 '+formatLots(b.volume)+' 張':volumeTooltip(technical.get(b.start))}\n相對前根 ${formatSigned(b.change)} (${formatSigned(b.change_rate)}%)\n${b.source === 'sampled' ? '盤中採樣 · 量為估算' : '官方分鐘資料'}${b.missing ? ' · 有缺段' : ''}${b.forming ? ' · 未完成' : ''}${tagTooltip(tags.on(points.findIndex(p=>p.start===b.start)))}`
    }
    return {
      animation: false, backgroundColor: 'transparent', textStyle: { color: tone('#9db0ca'), fontFamily: 'sans-serif' },
      grid: [{ left:layout.left,right:layout.right,top:layout.priceTop,height:layout.priceHeight,...(phone&&{outerBoundsMode:'none'}) }, { left:layout.left,right:layout.right,top:layout.volumeTop,height:layout.volumeHeight,...(phone&&{outerBoundsMode:'none'}) }],
      tooltip: {
        trigger: 'axis', renderMode: line ? 'richText' : 'html', confine: true,
        backgroundColor:tone('#152335'),borderColor:tone('#54667d'),textStyle:{color:tone('#d9e4f2'),fontSize:11},
        ...(!line && { transitionDuration: 0, hideDelay: 0, extraCssText: 'max-width:calc(100% - 16px);box-sizing:border-box;' }),
        position: (point: number[], _params: unknown, _dom: unknown, _rect: unknown, size: {viewSize:number[];contentSize:number[]}) => {
          const [width,height]=size.viewSize, [tipWidth,tipHeight]=size.contentSize
          const volume=pointerPanel.current==='volume'
          if (line) return [Math.max(0,Math.min(width-tipWidth,point[0]+16)),volume?Math.max(layout.volumeTop,Math.min(height-tipHeight-25,point[1]+8)):Math.max(layout.priceTop,Math.min(layout.priceTop+layout.priceHeight-tipHeight,point[1]+12))]
          const top=volume?layout.volumeReadoutTop:0, bottom=volume?height:layout.priceTop+layout.priceHeight
          const pos=placeTooltip({x:point[0],y:point[1]-top},{width,height:bottom-top},{width:tipWidth,height:tipHeight})
          return [pos.x,top+pos.y]
        },
        axisPointer: { type: 'line', lineStyle:{opacity:0} },
        formatter: (params: any[]) => {
          const text=tooltipText(params)
          if (line || !text) return text
          const content=document.createElement('div')
          content.setAttribute('role','tooltip')
          content.style.whiteSpace='pre-line'
          content.style.overflowWrap='anywhere'
          content.textContent=text
          return content
        }
      },
      axisPointer: { link: [{ xAxisIndex: 'all' }],lineStyle:{opacity:0} },
      xAxis: [0, 1].map(i => ({ type: 'category', gridIndex: i, data: points.map(p => p.start), boundaryGap: true, axisLabel: { show: i === 1&&volumeVisible, formatter: (v: string) => phone&&line?minuteLabel(v).slice(-5):minuteLabel(v), ...(phone&&{alignMinLabel:'left',alignMaxLabel:'right',hideOverlap:true}) }, axisLine: { show:i===0||volumeVisible, lineStyle: { color: tone('#26364b') } }, axisTick: { show: false } })),
      yAxis: [{ scale: true, ...(!line&&visibleTags.length?{boundaryGap:['20%','20%']}:{}), position: 'right', splitLine: { lineStyle: { color: tone('#1e2d40') } } }, { show:volumeVisible,gridIndex: 1, min:0, max:line?undefined:volumeMaximum/1000, scale: true, splitNumber: 2, position: 'right', splitLine: { show: false }, axisLabel: { formatter:line?'{value} 張':(v:number)=>v.toLocaleString('zh-TW',{notation:'compact',maximumFractionDigits:1}) } }, ...(!line&&settings.value.showVolumeRatio?[{gridIndex:0,position:'left',min:0,max:volumeRatioMax(points.slice(pointStart,pointEnd+1).map(p=>technical.get(p.start)?.volumeRatio)),splitNumber:3,axisLabel:{...(phone&&{inside:true,margin:2}),color:volumeColors.ratio,fontSize:10,formatter:'{value}%'},splitLine:{show:false}}]:[])],
      dataZoom: [{ type: 'inside', xAxisIndex: [0, 1], startValue: pointStart, endValue: pointEnd, zoomOnMouseWheel:line,moveOnMouseMove:line,moveOnMouseWheel:false,preventDefaultMouseMove:line,disabled:!line||!!phone }, ...(phone?[]:[{ type: 'slider', xAxisIndex: [0, 1], startValue: pointStart, endValue: pointEnd, minValueSpan:line?Math.min(9,Math.max(0,points.length-1)):0,top:layout.sliderTop,left:layout.left,right:layout.right,height:line?20:24,borderColor: tone('#2d3d50'), textStyle: { color: tone('#9db0ca') }, showDetail: false }])],
      series: [line ? { name: '價格', type: 'line', data: points.map(p => p.bar?.close ?? null), showSymbol: false, connectNulls: false, lineStyle: { color: tone('#dec18c'), width: 1.5 } } : { name: '分鐘 K', type: 'candlestick', data: points.map(p => p.bar ? [p.bar.open, p.bar.close, p.bar.low, p.bar.high] : [null,null,null,null]), itemStyle: { color: tone('#ef6f7a'), color0: tone('#55cda5'), borderColor: tone('#ef6f7a'), borderColor0: tone('#55cda5') } },
        ...(line ? [{ name: '均價', type: 'line', data: points.map(p => p.bar?.average ?? null), showSymbol: false, lineStyle: { color: tone('#78baff'), width: 1 }, connectNulls: false }] : averages.filter(m => enabled[`MA${m.period}`]).map(m => ({ name: `MA${m.period}`, type: 'line', data: points.map(p => p.index < 0 ? null : m.data[p.index]), showSymbol: false, connectNulls: false, lineStyle: { color: m.color, width: 1 } }))),
        ...(!line && settings.value.showBoll ? (['upper','middle','lower'] as const).map((key,i)=>({name:['布林上軌','布林中線','布林下軌'][i],type:'line',showSymbol:false,connectNulls:false,lineStyle:{color:i===1?tone('#acbbd6'):tone('#7b9dcc'),width:1.2,type:i===1?'dashed':'solid'},data:points.map(p=>p.bar?technical.get(p.bar.start)?.[key]??null:null)})) : []),
        ...(volumeVisible?[{ name: '成交張數', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: points.map(p => ({ value: p.bar?.volume == null||p.bar.missing ? null : p.bar.volume / 1000, itemStyle: { color:line?(p.bar && p.bar.close >= p.bar.open ? tone('#b35360') : tone('#36967d')):volumeColors[technical.get(p.start)?.volumeTone||'flat'],opacity:line?1:.75 } })) }]:[]),
        ...(!line&&volumeVisible?(['volumeMean','volumeMean20'] as const).map((key,i)=>({name:i?'均20':'均5',type:'line',xAxisIndex:1,yAxisIndex:1,silent:true,showSymbol:false,connectNulls:false,lineStyle:{color:i?volumeColors.mean20:volumeColors.mean5,width:1.5},data:points.map(p=>{const value=technical.get(p.start)?.[key];return value==null?null:value/1000})})):[]),
        ...(!line&&settings.value.showVolumeRatio?[{name:'五期均量百分比',type:'line',xAxisIndex:0,yAxisIndex:2,silent:true,showSymbol:false,connectNulls:false,lineStyle:{color:volumeColors.ratio,width:1.5},data:points.map(p=>technical.get(p.start)?.volumeRatio??null),markLine:{silent:true,symbol:'none',label:{show:false},lineStyle:{color:volumeColors.ratio,opacity:.4,type:'dashed'},data:[{yAxis:100}]}}]:[]),
        ...(!line ? [...(visibleTags.length?[tagSeries(visibleTags,points.slice(pointStart,pointEnd+1).map(p=>p.bar),pointStart,extrema)]:[]),extremaSeries(extrema)] : [])]
    }
  }, [points, rows, pin, line, averages, enabled, pointStart, pointEnd, technical, settings.value.showBoll, settings.value.showVolumeRatio, extrema,layout,volumeVisible,volumeMaximum,visibleTags,tags,phone,toneTheme()])
  const cursorPoint=points.findIndex(p=>p.start===cursorKey),cursorRatio=(cursorPoint-pointStart+.5)/Math.max(1,pointEnd-pointStart+1)
  function pan(direction: number) { if (hasSelectedDate) changeView(navigationWindow(points.length,pointStart+direction*Math.max(1,Math.floor(view.count/2)),view.count)) }
  /** Holds a candle picked off the list of tags, in the middle where it was not on screen. */
  function showPoint(index:number) {
    const at=points[index]
    if(!at)return
    setPin(at.start);setHover(null)
    if(index<pointStart||index>pointEnd){
      const count=pointEnd-pointStart,from=Math.max(0,Math.min(points.length-1-count,index-Math.floor(count/2)))
      setWindowTimes({start:points[from].start,end:points[Math.min(points.length-1,from+count)].start,follow:false})
    }
  }
  function keyboard(e: React.KeyboardEvent) { if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(e.key) || !hasSelectedDate) return; e.preventDefault(); if (e.key === 'Escape') { setPin(null);setHover(null); return }; const i = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, (selectedIndex >= 0 ? selectedIndex : end) + (e.key === 'ArrowLeft' ? -1 : 1))); setPin(rows[i].start); if (i < start || i > end) { const width = end - start; const a = i < start ? i : Math.max(0, i - width); setWindowTimes({ start: rows[a].start, end: rows[Math.min(rows.length - 1, a + width)].start, follow: false }) } }
  if (phone&&heights) {
    const shown=minutePanels.some(([id])=>id===phone.panel)?phone.panel:minutePanels[0][0]
    const averageItems=averages.map(m=>({period:m.period,color:m.color,on:!!enabled[`MA${m.period}`],value:fmt(current?m.data[(pin||hover)?selectedIndex:end]:undefined,2)}))
    const toLatest=()=>{setPin(null);setHover(null);setWindowTimes(null);setDate(cutoff)}
    const days=phone.days.includes(cutoff)?phone.days:[...phone.days,cutoff],tone=(v:number|null|undefined)=>!v?'muted':v>0?'up':'down'
    const fields=current?[{key:'open',label:'開',value:fmt(current.open,2),unit:'元'},{key:'high',label:'高',value:fmt(current.high,2),unit:'元'},{key:'low',label:'低',value:fmt(current.low,2),unit:'元'},
      {key:'close',label:'收',value:fmt(current.close,2),unit:'元'},{key:'volume',label:'量',value:phoneLots(current.volume),unit:'張',note:current.source==='sampled'?'估':undefined},
      {key:'change',label:'漲跌',value:formatSigned(current.change),unit:'元',tone:tone(current.change)},{key:'change_percent',label:'漲跌幅',value:formatSigned(current.change_rate),unit:'%',tone:tone(current.change_rate)}]:[]
    return <div className="intraday-panel phone-chart">
      <PhoneTools chart={line?'line':'minute'} onChart={chart=>{setHover(null);if(chart==='day')phone.chart('day');else if(chart==='line'){setLine(true);setInterval(1)}else{setLine(false);setInterval(keptInterval())}}}>
        {line?<PhoneDays date={date} days={days} label="行情日期" onPick={day=>{setPendingPin('');setDate(day)}}/>
          :<PhoneChoices label="分鐘週期" items={intervals.map(n=>[n,n+'分'] as const)} value={interval} onPick={n=>{keepInterval(n);setInterval(n);setHover(null)}}/>}</PhoneTools>
      <PhoneQuote when={current?minuteLabel(current.start)+(line?'':'—'+minuteLabel(current.end).slice(-5)):'—'} fields={fields} state={pin?'已選取':current?.forming?'未完成':''} onClear={pin?()=>{setPin(null);setHover(null)}:undefined}
        onLatest={date!==cutoff||!line&&pointEnd<points.length-1?toLatest:undefined}/>
      {!line&&phone.mode==='portrait'&&<PhoneAverages items={averageItems}/>}
      {data.error&&<p className="notice error">{data.error}</p>}
      {hasSelectedDate?<div className="phone-plots" ref={plotsRef}>
        <div ref={chartRef} className="intraday-chart-wrap phone-minute" data-testid="minute-chart" data-plot-left={layout.left} data-plot-right={layout.right} data-price-height={layout.priceHeight} data-visible-from={points[pointStart]?.start} data-visible-to={points[pointEnd]?.start} data-pinned={pin||undefined}
          tabIndex={0} onKeyDown={e=>{e.stopPropagation();keyboard(e)}} aria-label={line?'分時圖：手指左右移動選時間':'分鐘 K 圖：左右滑看歷史，兩指縮放，點一下或長按選時間'}>
          {(pin||hover)&&cursorPoint>=pointStart&&cursorPoint<=pointEnd&&(volumeVisible?['price','volume']:['price']).map(panel=><i key={panel} aria-hidden="true" className={'minute-sync-cursor '+panel} style={{left:`calc(${cursorRatio*100}% + ${layout.left-(layout.left+layout.right)*cursorRatio}px)`,top:panel==='price'?layout.priceTop:layout.volumeTop,height:panel==='price'?layout.priceHeight:layout.volumeHeight}}/>)}
          {volumeVisible&&<p className="phone-panel-head phone-minute-volume" style={{top:layout.volumeReadoutTop}}><b>成交量</b><strong>{phoneLots(current?.volume)} 張</strong>{!line&&<span><small style={{color:volumeColors.mean5}}>均5 {phoneLots(technical.get(current?.start??'')?.volumeMean)}</small><small style={{color:volumeColors.mean20}}>均20 {phoneLots(technical.get(current?.start??'')?.volumeMean20)}</small></span>}</p>}
          <EChart height={layout.height} option={option} label={`${symbol} ${line?'分時':interval+' 分鐘 K'}走勢`}/>
        </div>
        {!line&&<><PhonePanels minutes/><TechnicalPanels compact only={shown==='all'?undefined:shown} height={Math.max(58,heights.panel-22)} onHornLookbackChange={settings.setHornLookback} plotLeft={layout.left} plotRight={layout.right} keys={points.slice(pointStart,pointEnd+1).map(p=>p.start)} points={technical}
          settings={{...settings.value,showHolders:false,showRetail:false,showMarginRatio:false,showMarginHighs:false}} selectedKey={cursorKey} inspecting={!!(pin||hover)} onHover={()=>{}} onLeave={()=>{}} onPin={key=>setPin(p=>p===key?null:key)} onKeyboard={keyboard}/></>}
      </div>:<div className="empty compact"><h3>{data.loading?'讀取分鐘行情…':'這一天還沒有分鐘行情'}</h3>{!data.loading&&<button type="button" onClick={()=>{const before=days.filter(day=>day<date).at(-1);if(before)setDate(before)}}>看前一個交易日</button>}</div>}
      {phone.mode==='portrait'&&<div className="phone-below">
        {!line&&<PhoneDays date={date} days={days} label="行情日期" onPick={day=>{setPendingPin('');setDate(day)}}/>}
        {!line&&pin&&<TagTexts marks={tags.on(points.findIndex(p=>p.start===current?.start))} title={minuteLabel(pin)+' 的 K 線標籤'}/>}
        {!line&&<><ChartTagBar run={tags}/><TechnicalReadout settings={settings.value} point={current?technical.get(current.start):undefined}/></>}
        <QuoteStrip quote={quotes.data?.items?.[0]}/>
        <RecoveryNotice items={data.data?.recovery?.filter((r:any)=>r.trading_date===date)}/>
        <div className="phone-actions"><label className="checkbox"><input type="checkbox" checked={afterhours} onChange={e=>setAfterhours(e.target.checked)}/>顯示盤後交易</label>{canManage&&<button type="button" disabled={busy||!status.data?.sponsor_verified} onClick={()=>download()}>{busy?'建立工作…':'補抓／重新校正官方分鐘'}</button>}</div>
        {message&&<p role="status" className="notice">{message}</p>}
        <p className="small-note">{!current?'選取區間沒有行情':current.source==='official'?'官方分鐘資料':'盤中採樣，非完整逐筆；高低價可能漏掉採樣間成交，量為估算。'}{current?.missing&&' · 此區間有缺段'}。台北時間；採樣保留 90 天，官方資料盤後發布。</p>
      </div>}
      {!line&&<TagList run={tags} current={pin?points.findIndex(p=>p.start===pin):undefined} onPick={showPoint} candle={index=>{const b=points[index]?.bar;return {when:minuteLabel(points[index]?.start??''),close:fmt(b?.close,2),
        change:b?.change_rate==null?undefined:formatSigned(b.change_rate)+'%',tone:!b?.change_rate?'muted':b.change_rate>0?'up':'down'}}}/>}
      {!line&&<PhoneSettings>
        <PhoneAverageChoices items={averageItems} onTurn={period=>setEnabled({...enabled,[`MA${period}`]:!enabled[`MA${period}`]})}/>
        <section><h3>技術指標</h3><TechnicalControls settings={settings}/></section>
        <section className="phone-layout"><h3>「全部展開」的副圖</h3>{layoutControls}</section>
      </PhoneSettings>}
    </div>
  }
  return <div className="intraday-panel" onPointerLeave={()=>setHover(null)}><QuoteStrip quote={quotes.data?.items?.[0]}/><div className="intraday-tools"><div className="segmented"><button className={line ? 'selected' : ''} onClick={() => { setLine(true); setInterval(1) }}>分時</button>{intervals.map(n => <button key={n} className={!line && interval === n ? 'selected' : ''} onClick={() => { setLine(false); setInterval(n); setHover(null) }}>{n} 分</button>)}</div><input aria-label="盤中行情日期" type="date" value={date} max={cutoff} onChange={e => {if(e.target.value && e.target.value<=cutoff){setPendingPin('');setDate(e.target.value)}}}/><button onClick={() => { setPin(null); setHover(null); setWindowTimes(null); setDate(cutoff) }}>回到最新</button></div>
    {!line && <><TechnicalControls settings={settings}/><TechnicalReadout settings={settings.value} point={current?technical.get(current.start):undefined}/><ChartTagBar run={tags}/></>}
    {!line && <div className="moving-average-legend">{averages.map(m => <button key={m.period} aria-pressed={enabled[`MA${m.period}`]} className={enabled[`MA${m.period}`] ? 'is-enabled' : ''} onClick={() => setEnabled({ ...enabled, [`MA${m.period}`]: !enabled[`MA${m.period}`] })}><i style={{ background: m.color }}/><Term term={"MA"+m.period}/><strong>{fmt(current?m.data[(pin||hover)?selectedIndex:end]:undefined, 2)}</strong></button>)}</div>}
    {current && <div className="minute-info"><b>{minuteLabel(current.start)}—{minuteLabel(current.end)}</b><span>開 {fmt(current.open, 2)}</span><span>高 {fmt(current.high, 2)}</span><span>低 {fmt(current.low, 2)}</span><span>收 {fmt(current.close, 2)}</span><span>量 {formatLots(current.volume)} 張</span><span>相對前根 {formatSigned(current.change_rate)}%</span><span className="badge">{pin ? '已固定' : hover ? '游標日期' : '可見區間末日'}</span>{pin && <button onClick={() => setPin(null)}>取消固定</button>}</div>}
    {!current&&(pin||hover)&&<div className="minute-info">{minuteLabel(pin||hover||'')} · 此區間未提供 K 棒，價格、成交量與指標為 — <button onClick={()=>{setPin(null);setHover(null)}}>取消固定</button></div>}
    {!line&&pin&&<TagTexts marks={tags.on(points.findIndex(p=>p.start===current?.start))} title={minuteLabel(pin)+' 的 K 線標籤'}/>}
    {data.error && <p className="notice error">{data.error}</p>}
    <RecoveryNotice items={data.data?.recovery?.filter((r:any)=>r.trading_date===date)}/>
    {hasSelectedDate ? <div ref={chartRef} className={"intraday-chart-wrap "+(!line?"navigable-candles":"")} data-testid="minute-chart" data-plot-left={layout.left} data-plot-right={layout.right} data-volume-top={layout.volumeTop} data-volume-height={layout.volumeHeight} data-price-height={layout.priceHeight} data-visible-from={points[pointStart]?.start} data-visible-to={points[pointEnd]?.start} onPointerMoveCapture={e=>{
      const rect=e.currentTarget.getBoundingClientRect(), x=e.clientX-rect.left, y=e.clientY-rect.top
      const inPlot=line || (x>=layout.left && x<rect.width-layout.right)
      pointerPanel.current=inPlot && volumeVisible && y>=layout.volumeTop && y<=layout.volumeTop+layout.volumeHeight?'volume':
        inPlot && (line || y>=layout.priceTop) && y<=layout.priceTop+layout.priceHeight?'price':'navigation'
    }} tabIndex={0} onKeyDown={e => { e.stopPropagation(); keyboard(e) }} aria-label={line?"分時圖，方向鍵選取日期":"分鐘 K 圖，Ctrl＋滾輪縮放，方向鍵選取日期"}>{(pin||hover)&&cursorPoint>=pointStart&&cursorPoint<=pointEnd&&(volumeVisible?['price','volume']:['price']).map(panel=><i key={panel} aria-hidden="true" className={'minute-sync-cursor '+panel} style={{left:`calc(${cursorRatio*100}% + ${layout.left-(layout.left+layout.right)*cursorRatio}px)`,top:panel==='price'?layout.priceTop:layout.volumeTop,height:panel==='price'?layout.priceHeight:layout.volumeHeight}}/>)}{volumeVisible&&<div ref={volumeReadoutRef} className="minute-volume-readout" style={{top:layout.volumeReadoutTop,left:layout.left,right:layout.right}}><div className="volume-readout"><b>成交量（張）</b><time>{cursorKey?minuteLabel(cursorKey):"—"}</time>{line&&<strong>{current?formatLots(current.volume):"—"}</strong>}</div>{!line?<VolumeReadout point={current?technical.get(current.start):undefined}/>:<>{current?.source==='sampled'&&<small>估算</small>}{current?.forming&&<small>未完成</small>}{!current&&<small>此區間缺漏</small>}</>}</div>}{!line&&<div className="minute-navigation-controls" data-testid="minute-navigation-controls" style={{top:layout.controlsTop,left:layout.left,right:layout.right}}><button disabled={pointStart===0} onClick={()=>pan(-1)}>← 較早</button><button disabled={!navigation.canBack} onClick={navigation.back}>返回上一範圍</button><button disabled={pointEnd>=points.length-1} onClick={()=>pan(1)}>較近 →</button></div>}{!line&&volumeVisible&&<svg data-testid="minute-volume-labels" aria-label="成交量柱五期均量百分比" width={chartWidth} height={layout.volumeHeight} style={{position:'absolute',left:0,top:layout.volumeTop,pointerEvents:'none',zIndex:2,overflow:'hidden'}}><VolumeLabels values={points.slice(pointStart,pointEnd+1).map(p=>({key:p.start,volume:technical.get(p.start)?.volume,ratio:technical.get(p.start)?.volumeRatio}))} selectedKey={cursorKey} left={layout.left} right={chartWidth-layout.right} top={0} bottom={layout.volumeHeight} maximum={volumeMaximum}/></svg>}<EChart height={layout.height} option={option} label={`${symbol} ${line ? '分時' : interval + ' 分鐘 K'}走勢`} events={{ updateAxisPointer: e => { if(navigation.suppressHover()||pointerPanel.current==='navigation')return; const value = e.axesInfo?.find((a:any)=>a.axisDim==='x')?.value; if(value==null)return; const b = typeof value === 'number' ? points[value]?.bar : points.find(p => p.start === value)?.bar; if(!pin)setHover(b?.start || (typeof value==='number'?points[value]?.start:String(value)) || null) }, globalout: () => {}, click: e => { if(navigation.suppressClick()||pointerPanel.current==='navigation')return; const b = points[e.dataIndex]?.bar; if (b) setPin(p => p === b.start ? null : b.start) }, datazoom: (e, chart) => { const z = chart.getOption().dataZoom?.[0]; if (!z) return; const a = Math.max(0, Math.round((z.start || 0) / 100 * (points.length - 1))), b = Math.min(points.length - 1, Math.round((z.end ?? 100) / 100 * (points.length - 1))); if (points[a] && points[b]) { changeView(navigationWindow(points.length,a,b-a+1)) } } }}/></div> : <div className="empty compact"><h3>{data.loading ? '載入分鐘行情…' : '這一天尚無分鐘行情'}</h3><p>{canManage?'可排入官方分鐘補抓，或於交易時段持續收集。':'此日期尚未取得分鐘行情，請聯絡管理者。'}</p></div>}
    {!line&&<TagList run={tags} current={pin?points.findIndex(p=>p.start===pin):undefined} onPick={showPoint} candle={index=>{const b=points[index]?.bar;return {when:minuteLabel(points[index]?.start??''),close:fmt(b?.close,2),
      change:b?.change_rate==null?undefined:formatSigned(b.change_rate)+'%',tone:!b?.change_rate?'muted':b.change_rate>0?'up':'down'}}}/>}
    {!line && hasSelectedDate && <TechnicalPanels onHornLookbackChange={settings.setHornLookback} plotLeft={layout.left} plotRight={layout.right} keys={points.slice(pointStart,pointEnd+1).map(p=>p.start)} points={technical} settings={{...settings.value,showHolders:false,showRetail:false,showMarginRatio:false,showMarginHighs:false}} selectedKey={cursorKey} inspecting={!!(pin||hover)} onHover={key=>{if(!pin)setHover(key)}} onLeave={()=>{}} onPin={key=>setPin(p=>p===key?null:key)} onKeyboard={keyboard}/>}
    <div className="intraday-tools">{line&&<><button disabled={!hasSelectedDate || start === 0} onClick={() => pan(-1)}>← 較早</button><button disabled={!hasSelectedDate || end >= rows.length - 1} onClick={() => pan(1)}>較近 →</button></>}<label className="checkbox"><input type="checkbox" checked={afterhours} onChange={e => setAfterhours(e.target.checked)}/>顯示盤後交易</label>{canManage&&<button disabled={busy || !status.data?.sponsor_verified} onClick={() => download()}>{busy ? '建立工作…' : '補抓／重新校正官方分鐘'}</button>}</div>
    {!line && <p className="small-note">主圖按住 Ctrl 並滾動可縮放，單獨滾動可捲動頁面。</p>}
    <div className="source-note">{!current ? '選取區間沒有行情' : current.source === 'official' ? '官方分鐘資料' : '盤中採樣，非完整逐筆；高低價可能漏掉採樣間成交，量為估算。'}{current?.missing && ' · 此區間有缺段'}{current?.forming && ' · 未完成'}<br/>資料來源 · 台北時間 · 採樣保留 90 天 · 官方資料盤後發布 · 均線按目前週期的 K 棒根數計算；官方收盤集合競價空檔不視為斷線，未補造K棒。</div>{message && <p role="status" className="notice">{message}</p>}
  </div>
}
