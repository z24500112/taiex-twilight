import type {NotifyKind} from './notifications'

// 自動選股通知 (user, 2026-12-23): a 選股範本 that runs by itself once the newest
// day's data is in (internal/notify/autoscreen.go).

export type AutoSource = {id:string;name:string;usual:string}
export type AutoLast = {date:string;state:'run'|'missing'|'error'|'before';note:string;run:number|null;run_state?:string;matched?:number}
export type AutoSettings = {enabled:boolean;channels:NotifyKind[];problem:string;sources:AutoSource[];limit:number;others:number;last:AutoLast|null}

/** A source without what its name explains in brackets. */
export const sourceName = (name:string) => name.split('（')[0]

/** What the template waits for, and when it is usually all there. */
export function autoPlan(sources:AutoSource[]):{list:string;last:string} {
  const times=sources.map(s=>s.usual)
  return {
    list:sources.map(s=>sourceName(s.name)+(s.usual?`（約 ${s.usual}）`:'')).join('、'),
    // One whose time is not known yet may well be the last.
    last:times.length&&times.every(Boolean)?times.reduce((a,b)=>b>a?b:a):'',
  }
}

const short = (day:string) => day.slice(5).replace('-','/')

/** What became of the latest day, and whether its result can be opened. */
export function autoLastText(last:AutoLast):{text:string;run:number;warn:boolean} {
  const day=short(last.date)
  if (last.state==='before') return {text:`${day} 的資料在開啟前就已經到齊，會從下一個交易日開始自動選股。要看 ${day} 的結果，請按下方的「開始選股」。`,run:0,warn:false}
  if (last.state==='missing') return {text:`${day} 沒有執行：資料到隔天 08:30 還沒有到齊（${last.note}）。`,run:0,warn:true}
  if (last.state==='error') return {text:`${day} 沒有執行：${last.note.replace(/。$/,'')}。`,run:0,warn:true}
  if (!last.run) return {text:`${day} 已執行，當時的結果已經不在。`,run:0,warn:false}
  if (last.run_state==='completed') return {text:`${day} 已自動選股，符合 ${(last.matched??0).toLocaleString('en-US')} 檔。`,run:last.run,warn:false}
  if (last.run_state==='needs_input') return {text:`${day} 的自動選股中斷，請打開結果查看。`,run:last.run,warn:true}
  if (last.run_state==='cancelled'||last.run_state==='paused') return {text:`${day} 的自動選股已${last.run_state==='paused'?'暫停':'取消'}。`,run:last.run,warn:false}
  return {text:`${day} 的自動選股執行中…`,run:last.run,warn:false}
}

/** Two definitions, or the same one with its keys in another order. */
export function sameDefinition(a:unknown,b:unknown):boolean {
  const flat=(v:unknown):string=>Array.isArray(v)?'['+v.map(flat).join()+']'
    :v&&typeof v==='object'?'{'+Object.entries(v).filter(([,x])=>x!==undefined&&x!==null).sort(([x],[y])=>x<y?-1:1).map(([k,x])=>JSON.stringify(k)+':'+flat(x)).join()+'}'
    :JSON.stringify(v)??'null'
  return flat(a)===flat(b)
}
