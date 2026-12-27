import {emptyVolume, volumeSeries, type VolumePoint} from './volume.ts'
import { finiteNumber, untradedDay, type CandleRow } from './chart.ts'
import type { MinuteBar } from './intraday'

export interface TechnicalSettings {
  hornLookback: 60 | 120
  bollPeriod: number; bollDeviation: number; squeezeLookback: number; squeezePercentile: number
  kdPeriod: number; kdK: number; kdD: number; macdFast: number; macdSlow: number; macdSignal: number
  volumePeriod: number; showVolumeRatio: boolean; showHolders: boolean; showRetail: boolean
  // Daily only: the 資券占股本比例 panel and the swing highs' labels on the K-line.
  showMarginRatio: boolean; showMarginHighs: boolean
  showBoll: boolean; showBandwidth: boolean; showKD: boolean; showMACD: boolean
}
export const defaultTechnical: TechnicalSettings = { hornLookback:60,volumePeriod:5,showVolumeRatio:true,showHolders:true,showRetail:true,showMarginRatio:true,showMarginHighs:true,bollPeriod:20,bollDeviation:2,squeezeLookback:120,squeezePercentile:20,kdPeriod:9,kdK:3,kdD:3,macdFast:12,macdSlow:26,macdSignal:9,showBoll:true,showBandwidth:true,showKD:true,showMACD:true }
export interface TechnicalBar { key:string; volume?:number|null; close:number|null; high:number|null; low:number|null; session?:string; reset?:boolean; skip?:boolean; estimated?:boolean; forming?:boolean }
export type BollingerHorn = 'bull' | 'bear' | 'none'
export interface TechnicalPoint extends VolumePoint { horn:BollingerHorn|null; holder400?:number|null;holder1000?:number|null;holderDate?:string;holderPreviousDate?:string;holderReason?:string;holder400People?:number|null;holder1000People?:number|null;holder400Change?:number|null;holder1000Change?:number|null; retail100?:number|null;retail100People?:number|null;retail100Change?:number|null; retail200?:number|null;retail200People?:number|null;retail200Change?:number|null; retail400?:number|null;retail400People?:number|null;retail400Change?:number|null; marginRatio?:number|null; shortRatio?:number|null; marginAverageHigh?:number|null; marginLevel?:string; middle:number|null; upper:number|null; lower:number|null; bandwidth:number|null; threshold:number|null; squeeze:boolean|null; rsv:number|null; k:number|null; d:number|null; dif:number|null; signal:number|null; osc:number|null; estimated:boolean; forming:boolean }
const emptyPoint = (): TechnicalPoint => ({...emptyVolume(),horn:null,middle:null,upper:null,lower:null,bandwidth:null,threshold:null,squeeze:null,rsv:null,k:null,d:null,dif:null,signal:null,osc:null,estimated:false,forming:false})
export const hornNames = {bull:'布林多喇叭', bear:'布林空喇叭'} as const
export function hornReadout(point?:TechnicalPoint):string {
  if(point?.forming)return point.horn==='bull'||point.horn==='bear' ? `${hornNames[point.horn]}（未收盤）` : '未收盤'
  if(point?.horn==null)return '喇叭資料不足'
  return point.horn==='none'?'無喇叭訊號':hornNames[point.horn]
}
function bollingerBands(closes:number[], multiplier:number) {
  const middle = closes.reduce((sum, close) => sum + close, 0) / closes.length
  const variance = closes.reduce((sum, close) => sum + (close - middle) ** 2, 0) / closes.length
  const offset = multiplier * Math.sqrt(variance)
  return {middle, upper:middle + offset, lower:middle - offset}
}

// P2's parameters are independent of the displayed bands and squeeze overlay.
class P2Horn {
  private closes:number[] = []
  private widths:number[] = []
  private previous:{upper:number; lower:number; squeezed:boolean|null}|null = null

  next(close:number, forming:boolean, lookback:60|120):BollingerHorn|null {
    const closes = [...this.closes, close]
    if (!forming) this.closes = closes.slice(-19)
    if (closes.length < 20) return null
    const {middle, upper, lower} = bollingerBands(closes, 2)
    const previous = this.previous
    if (!forming) {
      // Rank this width against preceding widths for the NEXT bar.
      const width = (upper - lower) / middle
      const squeezed = this.widths.length === lookback
        ? this.widths.filter(past => past <= width).length * 100 / lookback <= 20
        : null
      this.previous = {upper, lower, squeezed}
      if (this.widths.length === lookback) this.widths.shift()
      this.widths.push(width)
    }
    if (previous?.squeezed == null) return null
    if (previous.squeezed && close >= upper && upper > previous.upper) return 'bull'
    if (previous.squeezed && close <= lower && lower < previous.lower) return 'bear'
    return 'none'
  }
}
class EMA {
  seed:number[]=[]; value:number|null=null
  period:number
  constructor(period:number){this.period=period}
  next(n:number){ if(this.value===null){this.seed.push(n);if(this.seed.length===this.period)this.value=this.seed.reduce((a,b)=>a+b,0)/this.period} else this.value += 2/(this.period+1)*(n-this.value);return this.value }
}
export function validTechnicalSettings(p:TechnicalSettings):boolean {
  return [p.volumePeriod??20,p.bollPeriod,p.kdPeriod,p.kdK,p.kdD,p.macdFast,p.macdSlow,p.macdSignal].every(n=>Number.isInteger(n)&&n>=1&&n<=500)
    && Number.isInteger(p.squeezeLookback)&&p.squeezeLookback>=2&&p.squeezeLookback<=2000
    && (p.hornLookback===60 || p.hornLookback===120)
    && Number.isFinite(p.bollDeviation)&&p.bollDeviation>0&&p.bollDeviation<=10
    && Number.isFinite(p.squeezePercentile)&&p.squeezePercentile>0&&p.squeezePercentile<=100&&p.macdSlow>p.macdFast
}
/** Indicators have independent state per trading session; overnight holidays do not reset them. */
export function technicalSeries(rows:TechnicalBar[],p:TechnicalSettings=defaultTechnical):Map<string,TechnicalPoint> {
  const result=new Map<string,TechnicalPoint>();if(!validTechnicalSettings(p)){rows.forEach(r=>result.set(r.key,emptyPoint()));return result}
  const create=()=>({closes:[] as number[],highs:[] as number[],lows:[] as number[],widths:[] as number[],p2Horn:new P2Horn(),k:50,d:50,fast:new EMA(p.macdFast),slow:new EMA(p.macdSlow),signal:new EMA(p.macdSignal),estimated:false})
  const states=new Map<string,ReturnType<typeof create>>()
  for(const r of rows){
    const point=emptyPoint(),session=r.session||'regular';let state=states.get(session)||create()
    point.forming=!!r.forming
    if(r.reset){state=create();states.set(session,state)}
    if(r.skip){result.set(r.key,point);continue}
    if(r.close==null||r.high==null||r.low==null||![r.close,r.high,r.low].every(Number.isFinite)||r.close<=0||r.low<=0||r.high<r.low||r.close>r.high||r.close<r.low){states.set(session,create());result.set(r.key,point);continue}
    state.estimated ||= !!r.estimated;point.estimated=state.estimated
    point.horn = state.p2Horn.next(r.close, point.forming, p.hornLookback)
    state.closes.push(r.close);if(state.closes.length>p.bollPeriod)state.closes.shift()
    if(state.closes.length===p.bollPeriod){
      const bands = bollingerBands(state.closes, p.bollDeviation)
      point.middle=bands.middle;point.upper=bands.upper;point.lower=bands.lower
      point.bandwidth=(point.upper-point.lower)/point.middle*100;state.widths.push(point.bandwidth)
      if(state.widths.length>p.squeezeLookback)state.widths.shift()
      if(state.widths.length===p.squeezeLookback){const sorted=[...state.widths].sort((a,b)=>a-b);point.threshold=sorted[Math.ceil(p.squeezeLookback*p.squeezePercentile/100)-1];point.squeeze=point.bandwidth<=point.threshold}
    }
    state.highs.push(r.high);state.lows.push(r.low);if(state.highs.length>p.kdPeriod){state.highs.shift();state.lows.shift()}
    if(state.highs.length===p.kdPeriod){const high=Math.max(...state.highs),low=Math.min(...state.lows),rsv=high===low?50:(r.close-low)/(high-low)*100;state.k+=(rsv-state.k)/p.kdK;state.d+=(state.k-state.d)/p.kdD;point.rsv=rsv;point.k=state.k;point.d=state.d}
    const fast=state.fast.next(r.close),slow=state.slow.next(r.close)
    if(fast!==null&&slow!==null){point.dif=fast-slow;point.signal=state.signal.next(point.dif);if(point.signal!==null)point.osc=point.dif-point.signal}
    states.set(session,state);result.set(r.key,point)
  }
  // Volume has its own validity and warm-up: a confirmed zero-volume day still counts.
  const volumes=fivePeriodVolume(rows)
  for(const [key,value] of volumes){Object.assign(result.get(key)!,value)}
  return result
}
export function dailyTechnicalBars(rows:CandleRow[]):TechnicalBar[]{return rows.map(r=>({key:r.date,volume:finiteNumber(r.volume),close:finiteNumber(r.close),high:finiteNumber(r.high),low:finiteNumber(r.low),reset:r.gap_before,skip:untradedDay(r),forming:r.provisional,estimated:r.provisional}))}
export function minuteTechnicalBars(rows:MinuteBar[]):TechnicalBar[]{
  const previous=new Map<string,MinuteBar>()
  return rows.map(r=>{const last=previous.get(r.session);previous.set(r.session,r);return {key:r.start,volume:r.missing?null:r.volume,close:r.missing?null:r.close,high:r.high,low:r.low,session:r.session,
    reset:r.missing||(r.gap_before??!!(last&&last.date===r.date&&Date.parse(r.start)>Date.parse(last.end))),estimated:r.source==='sampled'||r.missing,forming:r.forming}})
}
export function technicalAverage(rows:TechnicalBar[],period:number):Map<string,number|null>{
 const result=new Map<string,number|null>(),sessions=new Map<string,number[]>()
 for(const r of rows){const session=r.session||'regular';let window=sessions.get(session)||[]
  if(r.reset)window=[]
  if(!r.skip){if(r.close==null||!Number.isFinite(r.close)||r.close<=0)window=[];else window.push(r.close)}
  if(window.length>period)window.shift();sessions.set(session,window)
  result.set(r.key,!r.skip&&window.length===period?window.reduce((a,b)=>a+b,0)/period:null)
 };return result
}

/** Backwards-compatible name for the shared chart-volume calculation. */
export const fivePeriodVolume=volumeSeries
