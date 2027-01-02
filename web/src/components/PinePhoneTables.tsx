import type {Vela} from '@luxalgo/vela'
import {useEffect,useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode,type RefObject} from 'react'
import {isLabel,tableCells,unbroken,wordPieces} from '../pine-table-fit'
import {PhoneSheet} from './PhoneChart'

// The tables of the scripts in letters to read (user, 2027-01-02: 「表格太大了沒有
// 顯示完整」). On a phone's chart they are as small as it takes to be seen whole
// (pine-table-fit.ts); this is the same table over the width of the phone.

type Cell={text?:string;textColor?:string;bgColor?:string;hAlign:string;vAlign:string;textSize:string|number;fontFamily:string;tooltip?:string;bold:boolean;italic:boolean;width?:number;merged?:boolean}
type Table={id:string;columns:number;rows:number;bgColor?:string;frameColor?:string;frameWidth:number;borderColor?:string;borderWidth:number;cells:(Cell|null)[][];merges:{startCol:number;startRow:number;endCol:number;endRow:number}[]}
type Read={background:string;textColor:string;items:{id:string;table:Table}[]}

/** Over the chart, at the price scale: that there is more to see of them. */
export function TablesButton({host,onOpen}:{host:RefObject<HTMLDivElement|null>;onOpen:()=>void}) {
  const [scale,setScale]=useState(64)
  useEffect(()=>{
    const el=host.current,note=(e:Event)=>setScale((e as CustomEvent<number>).detail)
    el?.addEventListener('pine-scale-width',note)
    return ()=>el?.removeEventListener('pine-scale-width',note)
  },[host])
  return <button type="button" className="pine-phone-tables-open" style={{right:scale}} aria-haspopup="dialog" aria-label="看完整表格" onClick={onOpen}><span>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/></svg>表格</span></button>
}

const sizes:Record<string,number>={auto:1,tiny:.8,small:.86,normal:1,large:1.25,huge:1.6}
const sizeOf=(size:string|number)=>typeof size==='number'?size>0?Math.min(1.8,Math.max(.8,size/14)):1:sizes[size]??1
const words=(text:string):ReactNode=>text.split('\n').map((line,i)=><span key={i}>{wordPieces(line).map((piece,j)=><span key={j}>{j>0&&<wbr/>}{piece}</span>)}</span>)

function Board({table,look,name}:{table:Table;look:Read;name:string}) {
  const box=useRef<HTMLDivElement>(null),[tip,setTip]=useState(''),rows=tableCells(table)
  // As large as the phone's width allows: the letters get smaller, then a sentence
  // may end its line anywhere, before anything has to be pushed aside.
  useLayoutEffect(()=>{
    const el=box.current!,fit=()=>{
      // Tried without a height, so that the sheet around it does not move meanwhile.
      el.style.height='0'
      for (const [size,tight] of [[16],[15],[14],[13],[13,1],[12,1],[11,1]]) {
        el.style.setProperty('--letters',size+'px')
        el.classList.toggle('is-tight',!!tight)
        if (el.scrollWidth<=el.clientWidth) break
      }
      el.style.height=''
    }
    fit()
    // The sheet around it opens after this, and before the next frame is seen.
    let wide=el.clientWidth,frame=wide?0:requestAnimationFrame(()=>{wide=el.clientWidth;fit()})
    // Turned on its side. Its height is its own doing.
    const observer=new ResizeObserver(()=>{if(el.clientWidth===wide)return;wide=el.clientWidth;cancelAnimationFrame(frame);frame=requestAnimationFrame(fit)})
    observer.observe(el)
    return ()=>{observer.disconnect();cancelAnimationFrame(frame)}
  })
  const line=table.borderWidth>0&&table.borderColor?`${Math.min(2,table.borderWidth)}px solid ${table.borderColor}`:undefined
  const frame=table.frameWidth>0&&table.frameColor?`${Math.min(3,table.frameWidth)}px solid ${table.frameColor}`:undefined
  return <><div className="pine-phone-table" data-as-table ref={box} style={{background:look.background,color:look.textColor}}>
    <table aria-label={name} style={{background:table.bgColor,border:frame}}><tbody>{rows.map((row,r)=><tr key={r}>{row.map(({cell,cols,rows:high,column})=>{
      const text=cell?.text??'',style:CSSProperties={/* As on the chart: over its ground, not over the table's own. */...(cell?.bgColor&&{background:`linear-gradient(${cell.bgColor},${cell.bgColor}) ${look.background}`}),color:cell?.textColor,border:line,textAlign:cell?.hAlign as CSSProperties['textAlign'],
        verticalAlign:cell?.vAlign==='top'||cell?.vAlign==='bottom'?cell.vAlign:'middle',fontSize:cell?sizeOf(cell.textSize)+'em':undefined,
        fontWeight:cell?.bold?700:undefined,fontStyle:cell?.italic?'italic':undefined,fontFamily:cell?.fontFamily==='monospace'?'ui-monospace,Menlo,Consolas,monospace':undefined,
        width:cell?.width&&cols===1?cell.width+'%':undefined}
      return <td key={column} colSpan={cols} rowSpan={high} className={unbroken(text)?'is-long':isLabel(text)?'is-label':undefined} style={style}>
        {cell?.tooltip?<button type="button" aria-label={(text||'這一格')+'的說明'} onClick={()=>setTip(tip===cell.tooltip?'':cell.tooltip!)}>{text?words(text):'？'}</button>:words(text)}</td>
    })}</tr>)}</tbody></table></div>
    {tip&&<p className="pine-phone-table-tip" role="status">{tip}</p>}</>
}

export function TablesSheet({chart,nameOf,shown,onShow,onClose}:{chart:Vela;nameOf:(id:string)=>string;shown:boolean;onShow:(shown:boolean)=>void;onClose:()=>void}) {
  const [look,setLook]=useState(()=>chart.renderer.get('stockTables') as Read)
  // The scripts write them again with every trade.
  useEffect(()=>{
    let last=JSON.stringify(look)
    const timer=setInterval(()=>{const next=chart.renderer.get('stockTables') as Read,text=JSON.stringify(next);if(text!==last){last=text;setLook(next)}},800)
    return ()=>clearInterval(timer)
  },[chart])
  return <PhoneSheet title="腳本的表格" onClose={onClose}><div className="pine-phone-tables">
    {look.items.map(({id,table},i)=><section key={id+':'+table.id}>{look.items[i-1]?.id!==id&&<h3>{nameOf(id)}</h3>}<Board table={table} look={look} name={nameOf(id)+'的表格'}/></section>)}
    {!look.items.length&&<p className="small-note">圖上的腳本現在沒有表格。</p>}
    {/* What a low chart has no room for is only here. */}
    <label className="checkbox"><input type="checkbox" checked={shown} onChange={e=>onShow(e.target.checked)}/>圖上也顯示表格</label>
    <p className="small-note">{shown?'圖上的表格縮到看得完整的大小，點一下就會打開這裡。手機橫放時這裡的字更大，圖上放不下的表格就只在這裡看。':'圖上不顯示表格，要看時點圖右上角的「表格」。'}</p>
  </div></PhoneSheet>
}
