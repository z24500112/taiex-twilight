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
// The page is laid out as it was opened. A phone is turned at once; a window
// drawn narrower than a phone keeps the computer's frame until another page is
// opened, because what is being written on this one would go with the frame.
let shown:PhoneMode|null|undefined
const told=new Set<()=>void>()
export const phoneTurns=(from:PhoneMode|null,to:PhoneMode|null)=>from!==to&&!!from===!!to
const mode=()=>shown===undefined?shown=now():shown
const turn=(always:boolean)=>{const from=mode(),to=now();if(always?from!==to:phoneTurns(from,to)){shown=to;for(const tell of [...told])tell()}}
/** Another page is opened: the frame is what the window is now. */
export const settlePhone=()=>turn(true)
let watching=false
function watch(tell:()=>void) {
  if (!watching) {watching=true;for(const q of queries())q.addEventListener('change',()=>turn(false))}
  told.add(tell)
  return ()=>{told.delete(tell)}
}
export const usePhone=()=>useSyncExternalStore(watch,mode,()=>null)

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
// Which opening of the site a place in the history is of, and how many layers were open there.
const run=Math.random().toString(36).slice(2)
/** How many of the open layers a step back closes: none where the step was
 *  another's, as a report of 回測結果 has, and one where it cannot be told. */
export const layersToClose=(open:number,state:{run?:string;layer?:number}|null,mine:string)=>state?.run===mine?Math.max(0,open-(state.layer??0)):Math.min(open,1)
function back() {
  if (leaving>0) {leaving--;if(clean)history.replaceState(history.state,'',clean);clean='';return}
  for (let n=layersToClose(layers.length,history.state,run);n>0;n--) layers.pop()?.close()
}
function listen() {
  if (listening) return
  listening=true
  window.addEventListener('popstate',back)
  // What writes the address leaves the place its own number.
  const write=history.replaceState.bind(history)
  history.replaceState=(state,unused,url)=>write(history.state?.run===run?{...state,run,layer:history.state.layer}:state,unused,url)
  write({...history.state,run,layer:0},'')
}
/** Gives what was just opened a place in the browser's history; returns what takes it away again. */
export function openLayer(close:()=>void):()=>void {
  listen()
  const layer={close}
  layers.push(layer)
  history.pushState({...history.state,run,layer:layers.length},'')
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
}
export function useBackCloses(open:boolean,onClose:()=>void) {
  const close=useRef(onClose);close.current=onClose
  useEffect(()=>open?openLayer(()=>close.current()):undefined,[open])
}
/** The site's own dialogs close by the way back as well, as by their Esc. A
 *  sheet of the phone's (.phone-sheet) sees to itself. */
export function watchDialogs():()=>void {
  const open=new Map<HTMLDialogElement,()=>void>()
  const look=()=>{
    const now=new Set([...document.querySelectorAll<HTMLDialogElement>('dialog[open]:not(.phone-sheet)')])
    for (const [dialog,gone] of open) if (!now.has(dialog)) {open.delete(dialog);gone()}
    for (const dialog of now) if (!open.has(dialog)) open.set(dialog,openLayer(()=>{
      open.delete(dialog)
      if (dialog.open&&dialog.dispatchEvent(new Event('cancel',{cancelable:true}))) dialog.close()
      // One that stays open all the same (work is under way) keeps its place.
      setTimeout(look)
    }))
  }
  const o=new MutationObserver(look)
  o.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['open']});look()
  return ()=>{o.disconnect();for(const gone of open.values())gone()}
}
/** Marks the page, for phone.css: its rules are a phone's alone. */
export function markPhone() {
  const mark=()=>{const is=mode();if(is)document.documentElement.dataset.phone=is;else delete document.documentElement.dataset.phone}
  mark();watch(mark)
}


// The minutes of 分K the member looked at last, to come back to.
const intervalKey='twstock:phone-interval'
export const keptInterval=()=>{try{const n=Number(localStorage.getItem(intervalKey));return [1,5,10,15,30,60].includes(n)?n:5}catch{return 5}}
export const keepInterval=(n:number)=>{try{localStorage.setItem(intervalKey,String(n))}catch{/* This page only. */}}
/** Lots as a phone has room for: to the share only where there are few. */
export const phoneLots=(shares:number|null|undefined)=>shares==null||!Number.isFinite(Number(shares))||shares<0?'—':(shares/1000).toLocaleString('zh-TW',{maximumFractionDigits:shares<10_000?3:0})
