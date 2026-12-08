import {themed} from './theme-colors.ts'
/** Chart volume; research chart-volume-inclusive-v1 shares fixed parity fixtures. Legacy prior-period ratios retain their own formula. */
export interface VolumeBar { key:string; volume?:number|null; session?:string; reset?:boolean; estimated?:boolean; forming?:boolean }
export interface VolumePoint {
  volume:number|null; volumeMean:number|null; volumeMean20:number|null; volumeRatio:number|null
  volumeReason:string; volumeMean20Reason:string; volumeComparisonReason:string
  volumeTone:'up'|'down'|'flat'; volumeEstimated:boolean; forming:boolean
}
// Read in the current colour theme (theme-colors.ts); the values are the dark theme's.
export const volumeColors = themed({up:'#ee7f87',down:'#62c7aa',flat:'#8996a8',mean5:'#dec18c',mean20:'#83bafa',ratio:'#c5a2ec'})
export function emptyVolume():VolumePoint {
  return {volume:null,volumeMean:null,volumeMean20:null,volumeRatio:null,volumeReason:'未滿5根有效成交量',volumeMean20Reason:'未滿20根有效成交量',volumeComparisonReason:'前一根成交量資料不足',volumeTone:'flat',volumeEstimated:false,forming:false}
}
/** Inclusive SMA, independent regular/afterhours windows, never skip an unknown gap. */
export function volumeSeries(rows:VolumeBar[]):Map<string,VolumePoint> {
  const result=new Map<string,VolumePoint>(), states=new Map<string,{volume:number;estimated:boolean}[]>()
  for(const r of rows){
    const session=r.session||'regular';let previous=r.reset?[]:states.get(session)||[]
    const point={...emptyVolume(),forming:!!r.forming,volumeEstimated:!!r.estimated}
    if(r.volume==null||!Number.isFinite(r.volume)||r.volume<0){
      previous=[];point.volumeReason=point.volumeMean20Reason=point.volumeComparisonReason='成交量缺漏'
    }else{
      point.volume=r.volume
      const last=previous.at(-1)
      if(last){point.volumeTone=r.volume>last.volume?'up':r.volume<last.volume?'down':'flat';point.volumeComparisonReason=''}
      const window=[...previous,{volume:r.volume,estimated:!!r.estimated}].slice(-20)
      point.volumeEstimated=window.some(v=>v.estimated)
      if(window.length>=5){
        point.volumeMean=window.slice(-5).reduce((sum,v)=>sum+v.volume,0)/5
        point.volumeReason=point.volumeMean===0?'五期平均成交量為零':''
        if(point.volumeMean>0)point.volumeRatio=r.volume/point.volumeMean*100
      }
      if(window.length===20){point.volumeMean20=window.reduce((sum,v)=>sum+v.volume,0)/20;point.volumeMean20Reason=''}
      // Incomplete observations can be displayed, but cannot seed subsequent bars.
      if(!r.forming)previous=window
    }
    states.set(session,previous);result.set(r.key,point)
  }
  return result
}
export function volumeRatioMax(values:(number|null|undefined)[]):number {
  const maximum=Math.max(100,...values.filter((v):v is number=>v!=null&&Number.isFinite(v)))
  return Math.ceil(maximum*1.1/50)*50
}
export function chartHorizontalBounds(ratio:boolean){return {left:ratio?54:12,right:65}}
