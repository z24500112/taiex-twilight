import type {PineAdjustment, PineBar} from './pine-data.ts'

export const taiwanPineTickerPattern = /^(?:(TWSE(?:_DLY)?|TPEX):)?([0-9]{4}|00[0-9]{2,4}[A-Z]?)$/i

// FUND identifiers have two semicolons of their own. Only a separator
// following the entire identifier (or the closing JSON brace) starts a style.
function chartSeparator(ticker:string) {
  const last=ticker.lastIndexOf(';')
  if(last<0 || ticker.startsWith('={') && last<ticker.lastIndexOf('}'))return -1
  if(/^FUND:/i.test(ticker)){
    const second=ticker.indexOf(';',ticker.indexOf(';')+1)
    if(second<0||second===last)return -1
  }
  return last
}

const chartTickerTypes = {
  heikinashi:'BarSetHeikenAshi@tv-basicstudies-60!',
  renko:'BarSetRenko@tv-prostudies-73!',
  linebreak:'BarSetPriceBreak@tv-prostudies-34!',
  pointfigure:'BarSetPnF@tv-prostudies-73!',
  kagi:'BarSetKagi@tv-prostudies-73!',
} as const

type TickerInputs=Record<string,string|number|boolean>
type TickerOrder='constructor'|'ascending'|'descending'

function chartTickerSuffix(type:unknown,inputs:Record<string,unknown>):string|undefined {
  const {style,sources,wicks,lb,reversalAmount,boxSize:size,atrLength,percentageLTP}=inputs
  const count=Object.keys(inputs).length
  const positive=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>0
  const whole=(value:unknown):value is number=>positive(value)&&Number.isSafeInteger(value)
  if(type===chartTickerTypes.heikinashi&&count===0)return 'heikinashi'
  if(type===chartTickerTypes.linebreak&&count===1&&whole(lb))return 'linebreak-'+lb
  if(type===chartTickerTypes.kagi){
    if(count===1&&positive(reversalAmount))return 'kagi-'+reversalAmount
    if(count===2&&style==='PercentageLTP'&&positive(percentageLTP))return 'kagi-pct-'+percentageLTP
  }
  const grid=style==='Traditional'&&positive(size)?String(size):
    style==='ATR'&&whole(atrLength)&&atrLength<=100?'atr-'+atrLength:
    style==='PercentageLTP'&&positive(percentageLTP)?'pct-'+percentageLTP:undefined
  if(!grid||count!==4)return
  if(type===chartTickerTypes.renko&&(sources==='Close'||sources==='OHLC')&&typeof wicks==='boolean')
    return 'renko-'+grid+(wicks?'-wicks':'')+(sources==='OHLC'?'-ohlc':'')
  if(type===chartTickerTypes.pointfigure&&(sources==='Close'||sources==='HL')&&whole(reversalAmount))
    return 'pnf-'+sources.toLowerCase()+'-'+grid+'-'+reversalAmount
}

export function internalPineTickerID(ticker: string) {
  if(!ticker.startsWith('={')||!ticker.includes('"inputs"'))return ticker
  const value=JSON.parse(ticker.slice(1))
  if(Object.keys(value).length!==3||!value.inputs||Array.isArray(value.inputs)||typeof value.inputs!=='object')return ticker
  const suffix=chartTickerSuffix(value.type,value.inputs)
  if(!suffix)return ticker
  const {symbol}=value
  // An inherited encoded destination stays a string inside the synthetic ID.
  if(typeof symbol==='string')return (symbol.startsWith('={')?'='+JSON.stringify({symbol}):symbol)+';'+suffix
  if(symbol&&typeof symbol.symbol==='string')return '='+JSON.stringify(symbol)+';'+suffix
  return ticker
}

function tickerLeaf(value:unknown) {
  while(value && (typeof value==='object'||typeof value==='string'&&value.startsWith('={'))) {
    if(typeof value==='string'){
      try {value=JSON.parse(value.slice(1))} catch {return}
    } else value=(value as {symbol?:unknown}).symbol
  }
  return typeof value==='string'?value:undefined
}

export function invalidNestedHeikinAshi(ticker:unknown) {
  if(typeof ticker!=='string'||!ticker.startsWith('={')||!ticker.includes(chartTickerTypes.heikinashi))return false
  try {
    const value=JSON.parse(ticker.slice(1))
    if(value.type!==chartTickerTypes.heikinashi||chartTickerSuffix(value.type,value.inputs??{})!=='heikinashi')return false
    const leaf=typeof value.symbol==='string'?value.symbol:value.symbol?.symbol
    return typeof leaf==='string'&&leaf.startsWith('={')&&taiwanPineTickerPattern.test(tickerLeaf(leaf)??'')
  } catch {return false}
}

export function nestedHeikinAshiError(version:number|null) {
  return Error(version===5?'Internal server study error':
    'Invalid indicator properties. Please remove the indicator from the chart and add it again.')
}

export function nativePineTickerID(ticker: string,order:TickerOrder='constructor',preserveBaseString=false) {
  const separator=chartSeparator(ticker)
  if(separator<0)return ticker
  const suffix=ticker.slice(separator+1)
  if(!/^(?:heikinashi$|renko-|linebreak-|kagi-|pnf-)/.test(suffix))return ticker
  const base=ticker.slice(0,separator)
  const symbol=!preserveBaseString&&base.startsWith('={')?JSON.parse(base.slice(1)):base
  const id=tickerLeaf(symbol)
  if(!id||!taiwanPineTickerPattern.test(id))return ticker
  const context=parseChart(suffix)
  if(context.chart==='standard')return ticker
  const inputs=chartTickerInputs(context)
  const keys=Object.keys(inputs)
  if(order!=='constructor')keys.sort()
  if(order==='descending')keys.reverse()
  // TradingView writes the float inputs with a decimal point even when they are
  // whole: a box size of 50 as 50.0 and a Kagi reversal of 3 as 3.0, while the
  // integer ones (lb, atrLength, a point and figure reversal) stay 3.
  const floats=context.chart==='kagi'?['reversalAmount']:['boxSize']
  const value=(key:string)=>{
    const input=inputs[key]
    return floats.includes(key)&&Number.isInteger(input)&&Math.abs(input as number)<1e21?(input as number).toFixed(1):JSON.stringify(input)
  }
  return '={"inputs":{'+keys.map(key=>JSON.stringify(key)+':'+value(key)).join(',')+'},"symbol":'+JSON.stringify(symbol)+
    ',"type":'+JSON.stringify(chartTickerTypes[context.chart])+'}'
}

export function pineTickerContext(ticker: string) {
  ticker=internalPineTickerID(ticker)
  const separator=chartSeparator(ticker)
  const base=separator<0?ticker:ticker.slice(0,separator)
  const style=parseChart(separator<0?'standard':ticker.slice(separator+1))
  let symbol=base, session: 'regular'|'extended'|undefined, adjustment: PineAdjustment|undefined, currency: string|undefined
  if(base.startsWith('={')) {
    const value=JSON.parse(base.slice(1))
    if(typeof value.symbol!=='string')throw Error('Pine ticker 缺少商品代號')
    symbol=value.symbol
    const stock=taiwanPineTickerPattern.test(symbol)
    for(const [key,param] of Object.entries(value)) {
      if(key==='symbol')continue
      if(key==='session'&&(param==='regular'||param==='extended'))session=param
      else if(key==='adjustment'&&(param==='none'||param==='dividends'||param==='splits'))adjustment=param
      else if(key==='currency-id'&&typeof param==='string'&&param)currency=param.toUpperCase()
      // The ticker ID retains these settings. They only change futures data.
      else if(stock&&(key==='backadjustment'&&param==='default'||key==='settlement-as-close'&&typeof param==='boolean'))continue
      else throw Error('相容性缺口：尚未提供 ticker '+key+'='+String(param)+' 的資料')
    }
  }
  return {symbol,session,adjustment,currency,...style}
}

export function derivePineChart(rows: PineBar[], context: ReturnType<typeof pineTickerContext>, mintick?: number): PineBar[] {
  if (context.chart==='heikinashi')return heikinAshi(rows)
  if (context.chart==='linebreak')return lineBreak(rows,context.lines)
  if (context.chart==='kagi') {
    const reversal=context.reversal??percentageLtpBoxSize(rows,context.percent,mintick)
    return reversal===undefined?[]:kagiLines(rows,reversal)
  }
  if (context.chart==='renko'||context.chart==='pointfigure') {
    const size=context.size??(context.percent!==undefined
      ?percentageLtpBoxSize(rows,context.percent,mintick)
      :atrBoxSize(rows,context.atrLength,mintick))
    if (size===undefined)return []
    return context.chart==='renko' ? traditionalRenko(rows,size,context.wicks,context.source) : priceColumns(rows,{...context,size})
  }
  return rows
}

// The converted ID travels with syminfo.tickerid and with an inherited
// request. The raw market feed still receives the original ticker modifiers.
export function setPineTickerCurrency(ticker:string,currency?:string) {
  const internal=internalPineTickerID(ticker)
  const separator=chartSeparator(internal)
  const base=separator<0?internal:internal.slice(0,separator)
  const suffix=separator<0?'':internal.slice(separator)
  const fields=base.startsWith('={')?JSON.parse(base.slice(1)) as Record<string,string>:{symbol:base}
  if(!currency && !Object.hasOwn(fields,'currency-id'))return ticker
  const {'currency-id':_currency,...raw}=fields
  if(currency) {
    const entries=Object.entries({...raw,'currency-id':currency}).sort(([a],[b])=>a<b?-1:a>b?1:0)
    return nativePineTickerID('='+JSON.stringify(Object.fromEntries(entries))+suffix)
  }
  return nativePineTickerID((Object.keys(raw).length===1?raw.symbol:'='+JSON.stringify(raw))+suffix)
}

type BoxSize={size:number;atrLength?:never;percent?:never}|
  {size?:never;atrLength:number;percent?:never}|{size?:never;atrLength?:never;percent:number}
type RenkoSource='Close'|'OHLC'
type Kagi={chart:'kagi'} & ({reversal:number;percent?:never}|{reversal?:never;percent:number})
type PointFigure={chart:'pointfigure';source:'close'|'hl';reversal:number}
type PriceColumn=PointFigure & {size:number}
type ChartStyle=Kagi|PointFigure & BoxSize|{chart:'standard'}|{chart:'heikinashi'}|
  {chart:'renko';wicks:boolean;source:RenkoSource} & BoxSize|{chart:'linebreak';lines:number}

function chartTickerInputs(context:Exclude<ChartStyle,{chart:'standard'}>):TickerInputs {
  if(context.chart==='heikinashi')return {}
  if(context.chart==='linebreak')return {lb:context.lines}
  if(context.chart==='kagi')return context.percent===undefined?{reversalAmount:context.reversal}:
    {percentageLTP:context.percent,style:'PercentageLTP'}
  // The constructor and the confirmed request context expose different string
  // orders for the same symbol configuration.
  const inputs:TickerInputs={}
  if(context.chart==='pointfigure')inputs.reversalAmount=context.reversal
  if(context.size!==undefined)inputs.boxSize=context.size
  inputs.sources=context.chart==='renko'?context.source:context.source==='hl'?'HL':'Close'
  if(context.percent!==undefined)inputs.percentageLTP=context.percent
  if(context.chart==='renko')inputs.wicks=context.wicks
  inputs.style=context.atrLength!==undefined?'ATR':context.percent!==undefined?'PercentageLTP':'Traditional'
  if(context.atrLength!==undefined)inputs.atrLength=context.atrLength
  return inputs
}

function boxSize(raw:string,mode:string|undefined):BoxSize|undefined {
  const value=Number(raw)
  if(!Number.isFinite(value)||value<=0)return
  // Pine validates the supplied value before truncating the ATR period.
  if(mode==='atr-')return value>=1&&value<=100?{atrLength:Math.trunc(value)}:undefined
  return mode==='pct-'?{percent:value}:{size:value}
}

function parseChart(style:string):ChartStyle {
  if(style==='standard'||style==='heikinashi')return {chart:style}
  const line=/^linebreak-([1-9]\d*)$/.exec(style)
  if(line && Number.isSafeInteger(Number(line[1])))return {chart:'linebreak',lines:Number(line[1])}
  const renko=/^renko-(atr-|pct-)?([\de.+-]+?)(-wicks)?(-ohlc)?$/.exec(style)
  const brick=renko&&boxSize(renko[2],renko[1])
  if(brick)return {chart:'renko',...brick,wicks:!!renko[3],source:renko[4]?'OHLC':'Close'}
  const kagi=/^kagi-(pct-)?([\de.+-]+)$/.exec(style)
  if(kagi && Number.isFinite(+kagi[2]) && +kagi[2]>0)
    return kagi[1]?{chart:'kagi',percent:+kagi[2]}:{chart:'kagi',reversal:+kagi[2]}
  const pnf=/^pnf-(hl|close)-(atr-|pct-)?([\de.+-]+)-([1-9]\d*)$/.exec(style)
  const box=pnf&&boxSize(pnf[3],pnf[2])
  if(box && Number.isSafeInteger(+pnf[4]))return {chart:'pointfigure',source:pnf[1] as 'hl'|'close',...box,reversal:+pnf[4]}
  throw Error('相容性缺口：尚未實作 '+style+' 價格轉換')
}

// Seed from the first available source candle and carry synthetic open/close
// through the whole selected session before trimming the requested bar window.
export function heikinAshi(rows: PineBar[]): PineBar[] {
  let previous: PineBar|undefined
  return rows.map(raw=>{
    const close=raw.open==null||raw.high==null||raw.low==null||raw.close==null?null:(raw.open+raw.high+raw.low+raw.close)/4
    const first=previous?.open, last=previous?.close
    const open=previous ? (first==null||last==null?null:(first+last)/2) : raw.open==null||raw.close==null?null:(raw.open+raw.close)/2
    const high=raw.high==null||open==null||close==null?null:Math.max(raw.high,open,close)
    const low=raw.low==null||open==null||close==null?null:Math.min(raw.low,open,close)
    previous={...raw,open,high,low,close}
    return previous
  })
}

function closeSyntheticBars(source: PineBar[], lines: PineBar[], renko=false) {
  for (let i=0;i+1<lines.length;i++) {
    lines[i].closeTime=lines[i+1].openTime-0.001
    lines[i].forming=lines[i+1].forming
    // Renko can report an earlier brick's closing time while the source
    // candle remains provisional and can still redraw the projected bricks.
    if(renko && lines[i].forming)lines[i].pendingClose=false
  }
  const last=lines.at(-1)
  if (last) {
    last.closeTime=source.at(-1)!.closeTime
    last.forming=true
  }
  return lines
}

// Monotone queues track the extrema of the last N printed lines. Closes inside
// the range do not advance either queue, regardless of elapsed exchange bars.
export function lineBreak(rows:PineBar[], count:number):PineBar[] {
  const lines:PineBar[]=[]
  const highs:number[]=[], lows:number[]=[]
  let highHead=0,lowHead=0,anchor:number|undefined,volume:number|null=0,gap=false
  for(const bar of rows) {
    gap ||= bar.gapBefore || bar.missing
    const close=bar.close
    if(close==null || !Number.isFinite(close)) {volume=null;continue}
    volume=volume==null||bar.volume==null?null:volume+bar.volume
    if(anchor===undefined) {anchor=close;continue}
    const previous=lines.at(-1)
    const ceiling=previous?lines[highs[highHead]].high!:anchor
    const floor=previous?lines[lows[lowHead]].low!:anchor
    if(close<=ceiling && close>=floor)continue
    const up=close>ceiling
    const open=previous?(up?previous.high!:previous.low!):anchor
    const high=Math.max(open,close),low=Math.min(open,close)
    const index=lines.length
    lines.push({...bar,open,high,low,close,volume,gapBefore:gap,syntheticIndex:0})
    volume=0;gap=false
    while(highHead<highs.length&&highs[highHead]<=index-count)highHead++
    while(lowHead<lows.length&&lows[lowHead]<=index-count)lowHead++
    while(highs.length>highHead && lines[highs[highs.length-1]].high!<=high)highs.pop()
    while(lows.length>lowHead && lines[lows[lows.length-1]].low!>=low)lows.pop()
    highs.push(index);lows.push(index)
  }
  return closeSyntheticBars(rows,lines)
}

export function kagiLines(rows: PineBar[], reversal: number): PineBar[] {
  const lines: PineBar[]=[]
  let start: PineBar|undefined, extreme=0, direction=0, volume:number|null=0, gap=false
  for (const bar of rows) {
    gap ||= bar.missing||bar.gapBefore
    const close=bar.close
    if(close==null||!Number.isFinite(close)) {volume=null;continue}
    if(!start) {start=bar;extreme=close}
    const change=close-extreme, move=Math.sign(change), prior=lines.at(-1)
    const reversalPrice=extreme+move*reversal
    volume=volume==null||bar.volume==null?null:volume+bar.volume
    if (move && move!==direction && (move>0?close>=reversalPrice:close<=reversalPrice)) {
      if(prior)volume=bar.volume
      lines.push({...prior?bar:start,open:extreme,high:Math.max(extreme,close),low:Math.min(extreme,close),close,
        volume,gapBefore:gap,forming:bar.forming,syntheticIndex:0})
      direction=move
      extreme=close
      gap=false
    } else if (prior && move===direction) {
      // The volume snapshot stops at the last price that extended this leg.
      prior.close=extreme=close
      prior.high=Math.max(prior.open!,close)
      prior.low=Math.min(prior.open!,close)
      prior.volume=volume
      prior.gapBefore ||= gap
      gap=false
    }
  }
  return closeSyntheticBars(rows,lines)
}

export function renkoTicker(symbol:string,style:string,size:number,wicks:boolean,source:string,metadataOnly=false) {
  if(!['Traditional','ATR','PercentageLTP'].includes(style)||(source!=='Close'&&source!=='OHLC'))throw Error('相容性缺口：ticker.renko 的 '+style+' / '+source+' 尚未實作')
  const suffix='renko-'+boxId('ticker.renko',style,size,metadataOnly)+(wicks?'-wicks':'')+(source==='OHLC'?'-ohlc':'')
  return replaceChartTicker(symbol,suffix)
}

export function kagiTicker(symbol:string,reversal:number,style='Traditional') {
  if(style!=='Traditional'&&style!=='PercentageLTP')throw Error('相容性缺口：ticker.kagi 的 '+style+' 反轉幅度尚未實作')
  if(!Number.isFinite(reversal)||reversal<=0)throw Error('ticker.kagi 的反轉幅度必須是正數')
  return replaceChartTicker(symbol,'kagi-'+(style==='PercentageLTP'?'pct-':'')+reversal)
}

export function pnfTicker(symbol:string,source:string,style:string,size:number,reversal:number,metadataOnly=false) {
  if(!['Traditional','ATR','PercentageLTP'].includes(style))throw Error('相容性缺口：ticker.pointfigure 的 '+style+' 方格尺寸尚未實作')
  if(source!=='close'&&source!=='hl')throw Error('ticker.pointfigure 的來源需為 hl 或 close')
  if(!Number.isSafeInteger(reversal)||reversal<1)throw Error('ticker.pointfigure 的反轉格數必須是正整數')
  return replaceChartTicker(symbol,'pnf-'+source+'-'+boxId('ticker.pointfigure',style,size,metadataOnly)+'-'+reversal)
}

export function linebreakTicker(symbol:string,lines:number) {
  if(!Number.isSafeInteger(lines)||lines<1)throw Error('linebreak 的 number_of_lines 必須是正整數')
  return replaceChartTicker(symbol,'linebreak-'+lines)
}

function replaceChartTicker(symbol:string,suffix:string) {
  const internal=internalPineTickerID(symbol), separator=chartSeparator(internal)
  return nativePineTickerID((separator<0?internal:internal.slice(0,separator))+';'+suffix)
}

function boxId(name:string,style:string,value:number,metadataOnly:boolean) {
  const mode=style==='ATR'?'atr-':style==='PercentageLTP'?'pct-':''
  if(!boxSize(String(value),mode)){
    if(mode==='atr-'){
      // The legacy metadata probe runs on a dummy bar. TradingView checks
      // the ATR parameter during execution, before either chart reads data.
      if(metadataOnly)return 'atr-1'
      throw Error(`Invalid value of the 'param' argument (${value}) in the 'renko' function. It must be in the range [1..100].`)
    }
    throw Error(name+(mode==='pct-'?' 的百分比格距必須是正數':' 的固定方格尺寸必須是正數'))
  }
  return mode+value
}

// Use the regular, confirmed candles of this request. A forming candle can
// project bricks using this size, but updates to it cannot resize past bricks.
export function confirmedAtr(rows:readonly Pick<PineBar,'high'|'low'|'close'|'forming'>[],length:number):number|undefined {
  let lastClose:number|null=null, count=0, sum=0, average:number|undefined
  for(const row of rows){
    if(row.forming)continue
    const previous=lastClose
    lastClose=row.close!=null&&Number.isFinite(row.close)?row.close:null
    const {high,low}=row
    if(high==null||low==null||!Number.isFinite(high)||!Number.isFinite(low)||high<low)continue
    const range=previous==null?high-low:Math.max(high-low,Math.abs(high-previous),Math.abs(low-previous))
    if(average!==undefined)average+=(range-average)/length
    else {
      sum+=range
      if(++count===length)average=sum/length
    }
  }
  return average
}

export function atrBoxSize(rows:PineBar[],length:number,mintick?:number) {
  const value=confirmedAtr(rows,length)
  if(value===undefined)return
  if(mintick===undefined)return value>0?value:undefined
  return Number((Math.max(1,Math.round(gridLevel(value,mintick)))*mintick).toPrecision(15))
}

// A percentage grid is fixed across the loaded history. Above the minimum
// tick range the grid snaps to half-decade steps. Smaller widths round up
// in the instrument's own ticks.
export function percentageLtpBoxSize(rows:readonly Pick<PineBar,'close'>[],percent:number,mintick?:number) {
  let last:number|null|undefined
  for (let i=rows.length-1;i>=0;i--) {
    last=rows[i].close
    if(last!=null&&Number.isFinite(last))break
  }
  if(last==null)return
  const value=(Math.abs(last)/100)*percent
  if(!Number.isFinite(value)||value<=0)return
  const decade=Math.floor(Math.log10(value))-1
  const tick=mintick!=null&&Number.isFinite(mintick)&&mintick>0?mintick:undefined
  const step=5*10**(tick===undefined?decade:Math.max(decade,Math.ceil(Math.log10(tick))))
  const rounded=Math.round(value/step)*step
  const size=rounded>0?rounded:tick===undefined?value:Math.ceil(gridLevel(value,tick))*tick
  return Number(size.toPrecision(15))
}

function gridLevel(raw:number,size:number) {
  const ratio=raw/size,nearest=Math.round(ratio)
  if(!Number.isSafeInteger(Math.trunc(ratio)))throw Error('價格與方格尺寸超出可精確計算範圍')
  return Math.abs(nearest-ratio)<=Number.EPSILON*Math.max(1,Math.abs(ratio))*2?nearest:ratio
}

function renkoPrices(bar:PineBar,source:RenkoSource):number[] {
  const {open,high,low,close}=bar
  if(close==null||!Number.isFinite(close))return []
  if(source==='Close')return [close]
  if(open==null||high==null||low==null||![open,high,low].every(Number.isFinite))return []
  return close>=open?[open,low,high,close]:[open,high,low,close]
}

// An OHLC candle contributes four successive prices and can reverse within a
// single bar. Bricks from that bar receive consecutive millisecond timestamps.
export function traditionalRenko(rows:PineBar[], size:number, wicks:boolean, source:RenkoSource='Close'):PineBar[] {
  const bricks:PineBar[]=[]
  let anchor:number|undefined,last:number|undefined,direction=0,highest=-Infinity,lowest=Infinity,volume:number|null=0,gap=false
  const price=(level:number)=>Number((level*size).toPrecision(15))
  const ohlc=source==='OHLC'
  const wholeVolume=ohlc&&rows.every(bar=>bar.volume==null||Number.isSafeInteger(bar.volume)&&bar.volume>=0)
  for(const bar of rows) {
    gap ||= bar.gapBefore || bar.missing
    const prices=renkoPrices(bar,source)
    if(!prices.length) {volume=null;continue}
    // Whole-share feeds assign the remaining shares to the first price points.
    const share=bar.volume==null?null:wholeVolume?Math.floor(bar.volume/4):bar.volume/prices.length
    const remainder=wholeVolume&&bar.volume!=null?bar.volume%4:0
    let emitted=0
    for(const [index,quote] of prices.entries()){
      const level=gridLevel(quote,size)
      highest=Math.max(highest,quote);lowest=Math.min(lowest,quote)
      volume=volume==null||share==null?null:volume+share+Number(index<remainder)
      if(anchor===undefined){anchor=level;continue}
      if(last===undefined){
        const up=Math.ceil(anchor),down=Math.floor(anchor)
        if(level>=up+1)last=up
        else if(level<=down-1)last=down
        else continue
      }
      const steps=Math.trunc(level-last)
      const move=Math.sign(steps)
      const reversal=direction!==0 && move!==direction
      const count=Math.abs(steps)-(reversal?1:0)
      if(count<1)continue
      if(bricks.length+count>200_000)throw Error('Renko 行情超過單次 200000 根 K 棒上限')
      if(reversal)last+=move
      for(let i=0;i<count;i++) {
        const open=price(last),close=price(last+move)
        const highWick=move<0&&wicks&&!i&&(ohlc?gridLevel(highest,size)>last+1:highest-open>=size)
        const lowWick=move>0&&wicks&&!i&&(ohlc?gridLevel(lowest,size)<last-1:open-lowest>=size)
        const high=highWick?highest:Math.max(open,close)
        const low=lowWick?lowest:Math.min(open,close)
        bricks.push({...bar,openTime:bar.openTime+emitted,open,high,low,close,
          volume:volume==null?null:volume/count,syntheticIndex:emitted,gapBefore:emitted===0&&gap})
        emitted++
        last+=move
      }
      highest=-Infinity;lowest=Infinity;volume=0;gap=false;direction=move
    }
  }
  return closeSyntheticBars(rows,bricks,true)
}

// A P&F column continues across source candles. Its final extreme only
// becomes known at the close which triggers the next column. Keep the
// unfinished column in the feed for lookahead and live projections.
export function priceColumns(rows:PineBar[],style:PriceColumn):PineBar[] {
  const result:PineBar[]=[]
  const box=style.size
  const useRange=style.source==='hl'
  const price=(level:number)=>Number((level*box).toPrecision(15))
  let start:PineBar|undefined, extreme=0, seedLow=0, seedHigh=0, direction=0, volume:number|null=0, gap=false
  for(const b of rows) {
    gap ||= b.missing||b.gapBefore
    const high=useRange?b.high:b.close,low=useRange?b.low:b.close
    if(high==null||low==null||b.close==null){volume=null;continue}
    volume=volume==null||b.volume==null?null:volume+b.volume
    if(!start){
      start=b
      extreme=seedLow=seedHigh=Math.floor(gridLevel(high,box))
      continue
    }
    const up=Math.floor(gridLevel(high,box)),down=Math.ceil(gridLevel(low,box))
    const prev=result.at(-1)
    let next=extreme, openLevel=extreme
    if(!direction){
      if(useRange){seedLow=Math.min(seedLow,down);seedHigh=Math.max(seedHigh,up)}
      const initialBoxes=useRange?2:1
      const rise=up-seedLow>=initialBoxes, fall=seedHigh-down>=initialBoxes
      if(rise&&(!fall||b.close>=price(extreme))){openLevel=seedLow;next=up}
      else if(fall){openLevel=seedHigh;next=down}
    } else if(direction>0 && up>extreme)next=up
    else if(direction<0 && down<extreme)next=down
    else if(direction<0 && up-extreme>=style.reversal)next=up
    else if(direction>0 && extreme-down>=style.reversal)next=down
    const move=Math.sign(next-openLevel)
    if(move && move!==direction){
      if(prev)volume=b.volume
      const open=price(openLevel+(prev?move:0)),close=price(next)
      result.push({...prev?b:start,open,high:Math.max(open,close),low:Math.min(open,close),close,forming:b.forming,
        syntheticIndex:0,gapBefore:gap,volume})
      direction=move;gap=false
      extreme=next
    } else if(prev&&move) {
      prev.volume=volume
      prev.gapBefore ||= gap
      prev.close=price(next)
      prev.high=Math.max(prev.open!,prev.close)
      prev.low=Math.min(prev.open!,prev.close)
      gap=false
      extreme=next
    }
  }
  return closeSyntheticBars(rows,result)
}
