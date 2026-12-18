import {tone} from '../theme-colors'
import { AdminOnly } from './AdminOnly'
import { Term, GlossaryText } from './Glossary'
import { useEffect, useRef, useState } from 'react'
import { api, post } from '../api'
import { defaultTechnical, hornReadout, validTechnicalSettings, type TechnicalPoint, type TechnicalSettings } from '../technical'
import { formatPrice } from '../chart'
import { bandwidthLevel, bandwidthOverLower, bandwidthText } from '../bandwidth'

export function useTechnicalSettings(timeframe:string, initialHornLookback?:TechnicalSettings['hornLookback']){
  const [state,setState]=useState<{frame:string;value:TechnicalSettings}>({frame:timeframe,value:{...defaultTechnical,hornLookback:initialHornLookback??defaultTechnical.hornLookback}})
  const [loaded,setLoaded]=useState(''),[error,setError]=useState(''),[saving,setSaving]=useState(false)
  const version=useRef(0),saveChain=useRef(Promise.resolve())
  useEffect(()=>{const id=++version.current;setLoaded('');setError('');api('/preferences/chart-indicators').then(r=>{if(id===version.current){setState({frame:timeframe,value:{...defaultTechnical,...r.items[timeframe],...(initialHornLookback?{hornLookback:initialHornLookback}:{})}});setLoaded(timeframe)}}).catch(e=>{if(id===version.current)setError(e.message)});return()=>{version.current++}},[timeframe,initialHornLookback])
  const value=state.frame===timeframe?state.value:defaultTechnical
  function save(next:TechnicalSettings){
    if(!validTechnicalSettings(next)){setError('參數需為有效正數；MACD慢線需大於快線。');return}
    const id=version.current,frame=timeframe;setState({frame,value:next});setSaving(true);setError('')
    saveChain.current=saveChain.current.catch(()=>{}).then(async()=>{try{await post('/preferences/chart-indicators',{timeframe:frame,value:next},'PUT')}catch(e){if(id===version.current)setError((e as Error).message)}finally{if(id===version.current)setSaving(false)}})
  }
  const setHornLookback = loaded===timeframe
    ? (hornLookback:TechnicalSettings['hornLookback']) => save({...value,hornLookback})
    : undefined
  return {timeframe,value,save,setHornLookback,error,saving,ready:loaded===timeframe}
}
const fields:[keyof TechnicalSettings,string,number,number,number][]=[['bollPeriod','布林期數',1,500,1],['bollDeviation','標準差倍數',.1,10,.1],['squeezeLookback','壓縮回看根數',2,2000,1],['squeezePercentile','低檔百分位',.1,100,.1],['kdPeriod','KD期數',1,500,1],['kdK','K平滑',1,500,1],['kdD','D平滑',1,500,1],['macdFast','MACD快線',1,500,1],['macdSlow','MACD慢線',2,500,1],['macdSignal','MACD訊號線',1,500,1]]
export function TechnicalControls({settings}:{settings:ReturnType<typeof useTechnicalSettings>}){
 const [draft,setDraft]=useState(settings.value);useEffect(()=>setDraft(settings.value),[settings.value])
 return <section className="technical-controls" aria-label="技術指標設定"><div className="technical-toggles">{([['showVolumeRatio','五期均量百分比（主圖）'],...(settings.timeframe==='day'?[['showHolders','大戶持股比例'] as const,['showRetail','散戶持股比例'] as const,['showMarginRatio','資券占股本比例'] as const,['showMarginHighs','融資高點標籤（主圖）'] as const]:[]),['showBoll','布林軌道'],['showBandwidth','帶寬／壓縮／喇叭'],['showKD','KD'],['showMACD','MACD']] as const).map(([k,label])=><label className="checkbox" key={k}><input type="checkbox" disabled={!settings.ready} checked={settings.value[k]} onChange={e=>settings.save({...settings.value,[k]:e.target.checked})}/><GlossaryText text={label}/></label>)}<AdminOnly><span className="small-note">{settings.saving?'儲存中…':'依使用者及週期保存'}</span></AdminOnly></div>
 <details><summary>參數與計算方式</summary><form onSubmit={e=>{e.preventDefault();settings.save(draft)}}><div className="technical-parameters">{fields.map(([key,label,min,max,step])=><label key={key}><GlossaryText text={label}/><input type="number" min={min} max={max} step={step} required value={Number(draft[key])} onChange={e=>setDraft({...draft,[key]:Number(e.target.value)})}/></label>)}</div><div className="form-actions"><button disabled={!settings.ready||settings.saving}>套用並儲存</button><button type="button" disabled={!settings.ready} onClick={()=>settings.save({...defaultTechnical})}>恢復預設</button></div></form><p className="small-note">圖表五期均量百分比＝當根成交量÷含當根的5根平均成交量×100%。均5、均20皆包含當根；量增紅、量減綠、量平或無比較資料灰，與前一根成交量比較。固定五期，100%代表均量；策略與選股的前期量比維持原算法。期數代表目前週期的K棒根數。布林使用母體標準差；壓縮＝帶寬不高於回看窗口的指定百分位（含當根）。KD以50初始化、遞迴平滑；MACD以SMA初始化EMA，OSC＝DIF－訊號線，不乘2。未還原價格；參數不會變更原SOP。</p></details>{settings.error&&<p className="notice error">{settings.error}</p>}</section>
}
// 布林帶寬（下軌） in the user's colors (bandwidth.ts).
function BandwidthLower({point}:{point:TechnicalPoint}){
 const value=bandwidthOverLower(point.upper,point.lower),level=bandwidthLevel(value)
 return <span className={level?.className} title={level?.title}>{bandwidthText(value)}{value==null?'':'%'}{level?.note?' '+level.note:''}</span>
}
export function TechnicalReadout({point,settings}:{point?:TechnicalPoint;settings:TechnicalSettings}){
 if(!point)return null
 return <div className="technical-readout" aria-label="所選K棒技術指標">
 {settings.showVolumeRatio&&<span className="volume-ratio-legend" style={{color:tone('#c5a2ec')}}>五期均量百分比 {formatPrice(point.volumeRatio)}{point.volumeRatio==null?' · '+point.volumeReason:'%'} · 左軸{point.volumeEstimated?' · 含估算':''}{point.forming?' · 未完成':''}</span>}
 {settings.showBoll&&<span>布林 上 {formatPrice(point.upper)}／中 {formatPrice(point.middle)}／下 {formatPrice(point.lower)}</span>}
 {settings.showBandwidth&&<span>國際帶寬 {formatPrice(point.bandwidth)}% · 下軌帶寬 <BandwidthLower point={point}/> <b className={point.squeeze?'squeeze-badge':''}>{point.squeeze==null?'壓縮判定資料不足':point.squeeze?'壓縮':'未壓縮'}</b> · {hornReadout(point)}</span>}
 {settings.showKD&&<span><Term term="K"/> {formatPrice(point.k)} · <Term term="D"/> {formatPrice(point.d)} · <Term term="RSV"/> {formatPrice(point.rsv)}</span>}
 {settings.showMACD&&<span><Term term="DIF"/> {formatPrice(point.dif)} · 訊號 {formatPrice(point.signal)} · <Term term="OSC"/> {formatPrice(point.osc)}</span>}
 {(point.estimated||point.forming)&&<span className="small-note">{point.estimated?'含採樣估算 ':''}{point.forming?'未完成':''}</span>}
 </div>
}
