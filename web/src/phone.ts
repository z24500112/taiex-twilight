import {createContext,useContext,useEffect,useRef,useSyncExternalStore} from 'react'

// 個股頁手機版 (user, 2027-01-02): the stock page is laid out anew for a phone
// held upright or on its side. A computer and a tablet keep the page they have:
// nothing below is used there. docs/stock-phone.md.

export type PhoneMode = 'portrait'|'landscape'
export const phoneQueries = {
  portrait:'(max-width: 680px)',
  // On its side a phone is as wide as a small window, and low; a finger is
  // what tells it from one.
  landscape:'(max-height: 500px) and (orientation: landscape) and (pointer: coarse)',
} as const
export const phoneMode=(upright:boolean,onItsSide:boolean):PhoneMode|null=>onItsSide?'landscape':upright?'portrait':null

const queries=()=>typeof matchMedia==='function'?[matchMedia(phoneQueries.portrait),matchMedia(phoneQueries.landscape)]:[]
const now=():PhoneMode|null=>{const [upright,side]=queries();return phoneMode(!!upright?.matches,!!side?.matches)}
function watch(tell:()=>void) {
  const all=queries()
  for (const q of all) q.addEventListener('change',tell)
  return ()=>{for (const q of all) q.removeEventListener('change',tell)}
}
export const usePhone=()=>useSyncExternalStore(watch,now,()=>null)

/** The panels under the candles, one at a time; 'all' has every one below the other. */
export const phonePanels = [['foreign_net','外資'],['broker_net','主力'],['trust_net','投信'],['dealer_net','自營商'],['broker_branch_counts','家數差'],
  ['holders','大戶'],['retail','散戶'],['margin_ratio','資券'],['bandwidth','帶寬'],['kd','KD'],['macd','MACD'],['all','全部展開']] as const
export type PhonePanel = typeof phonePanels[number][0]
/** Those the minute candles have as well. */
export const minutePanels = phonePanels.filter(([id])=>id==='bandwidth'||id==='kd'||id==='macd'||id==='all')

export type PhoneChart = 'line'|'minute'|'day'
export interface PhoneView {
  mode:PhoneMode
  /** How high the page is between the bars. */
  room:number
  panel:PhonePanel; setPanel:(panel:PhonePanel)=>void
  chart:(chart:PhoneChart)=>void
  /** The trading days there are, the oldest first. */
  days:readonly string[]
  settings:boolean; setSettings:(open:boolean)=>void
}
/** Set by the phone's page only: what reads it lays itself out for a phone. */
export const PhoneContext=createContext<PhoneView|null>(null)
export const usePhoneView=()=>useContext(PhoneContext)

/** What the charts share of the height there is: all of them are seen at once. */
export function phoneHeights(room:number,mode:PhoneMode,chart:PhoneChart):{price:number;volume:number;panel:number} {
  const split=(free:number,price:number,volume:number)=>({price:Math.round(free*price),volume:Math.round(free*volume),panel:Math.max(0,Math.round(free*(1-price-volume)))})
  // The minutes have their times below the volume; what else there is beside the
  // charts is the tools, the numbers, the averages and the names of the panels.
  const times=chart==='day'?0:18
  if (mode==='landscape') {
    const free=Math.max(150,room-26-times)
    return chart==='line'?split(free,.8,.2):split(free,.67,0)
  }
  return chart==='line'?split(Math.min(620,Math.max(300,room-130-times)),.78,.22):split(Math.min(700,Math.max(330,room-158-times)),.58,.16)
}
/** The plot goes nearly from edge to edge; the prices keep their place on the right. */
export const phonePlot = {left:6,right:48}

// The way back of a phone is a swipe from the edge, or its back button: it
// closes what was opened last, where it would have left the site.
type Layer={close:()=>void}
const layers:Layer[]=[]
let leaving=0,gone=0,clean='',listening=false
function back() {
  if (leaving>0) {leaving--;if(clean)history.replaceState(history.state,'',clean);clean='';return}
  layers.pop()?.close()
}
export function useBackCloses(open:boolean,onClose:()=>void) {
  const close=useRef(onClose);close.current=onClose
  useEffect(()=>{
    if (!open) return
    if (!listening) {listening=true;window.addEventListener('popstate',back)}
    const layer={close:()=>close.current()}
    layers.push(layer)
    history.pushState({...history.state,layer:layers.length},'')
    return ()=>{
      const at=layers.indexOf(layer)
      if (at<0) return
      // Closed on the page: its place in the browser's history goes as well, and
      // the address stays what the page has made of it.
      layers.splice(at,1)
      // Several closed together are one way back, once the page has written what
      // closing them changed in the address.
      if (++gone===1) queueMicrotask(()=>{const n=gone;gone=0;leaving++;clean=location.href;history.go(-n)})
    }
  },[open])
}

// The minutes of 分K the member looked at last, to come back to.
const intervalKey='twstock:phone-interval'
export const keptInterval=()=>{try{const n=Number(localStorage.getItem(intervalKey));return [1,5,10,15,30,60].includes(n)?n:5}catch{return 5}}
export const keepInterval=(n:number)=>{try{localStorage.setItem(intervalKey,String(n))}catch{/* This page only. */}}
/** Lots as a phone has room for: to the share only where there are few. */
export const phoneLots=(shares:number|null|undefined)=>shares==null||!Number.isFinite(Number(shares))||shares<0?'—':(shares/1000).toLocaleString('zh-TW',{maximumFractionDigits:shares<10_000?3:0})
