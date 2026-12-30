import {useMemo,useState} from 'react'
import {kindNames,phraseRows,toggleMarker,type NotifyAnalysis,type SeenPhrase} from '../pine-notify'
import './PhrasePicker.css'

/** The phrases to look for in what a Pine script writes: the ones read from
 *  the script, the member's own keywords, and the lines it really wrote that
 *  none of them covers. One part for the Pine script notifications and for a
 *  快速選股's 腳本文字 condition, and the stock page's K線標籤. */
export function PhrasePicker({analysis,seen,seenLabel,unit='檔',value,onChange,max,label,verb}:{
  analysis:NotifyAnalysis|null|undefined;seen:SeenPhrase[]
  /** Where the seen lines are from: 上次執行, 12／24 的計算. */
  seenLabel:string
  /** What the seen lines are counted in: stocks, or candles of one stock. */
  unit?:string
  value:string[];onChange:(phrases:string[])=>void;max:number;label:string
  /** What a ticked phrase does, for the add buttons: 要通知的文字, 要找的文字. */
  verb:string
}) {
  const [filter,setFilter]=useState(''),[keyword,setKeyword]=useState('')
  const rows=useMemo(()=>phraseRows(analysis,seen,value),[analysis,seen,value])
  const wanted=filter.trim(),shown=wanted?rows.filter(row=>row.text.includes(wanted)):rows
  // Lines the script wrote that no ticked phrase covers: worth a look.
  const unlisted=seen.filter(phrase=>!value.some(text=>phrase.text.includes(text))).slice(0,60)
  const mark=(text:string,on:boolean)=>onChange(toggleMarker(value,text,on))
  const add=()=>{if(keyword.trim()){mark(keyword,true);setKeyword('')}}
  return <>
    {rows.length>12&&<div className="form-actions"><input aria-label="篩選片語" placeholder="篩選片語" value={filter} onChange={e=>setFilter(e.target.value)}/>
      <button type="button" onClick={()=>onChange([...new Set([...value,...shown.map(row=>row.text)])].slice(0,max))}>全選{wanted?'篩選結果':''}</button>
      <button type="button" onClick={()=>onChange(value.filter(text=>!shown.some(row=>row.text===text)))}>全不選{wanted?'篩選結果':''}</button></div>}
    <div className="notify-phrases" role="group" aria-label={label}>
      {shown.map(row=><label key={row.text} className={'notify-phrase'+(row.checked?' checked':'')}>
        <input type="checkbox" checked={row.checked} onChange={e=>mark(row.text,e.target.checked)}/>
        <span className="notify-phrase-text">{row.text}</span>
        <small>{row.from==='custom'?'自訂':row.kinds.map(kind=>kindNames[kind]??kind).join('／')+(row.lines.length?' · 第 '+row.lines.slice(0,3).join('、')+(row.lines.length>3?'…':'')+' 行':'')}
          {row.dynamic&&' · 旁邊有數值'}{row.stocks!==undefined&&` · ${seenLabel} ${row.stocks} ${unit}`}</small>
      </label>)}
      {!shown.length&&<p className="small-note">{rows.length?'沒有符合篩選的片語':'還沒有可勾選的片語'}</p>}
    </div>
    <div className="form-actions"><input aria-label="自訂關鍵字" placeholder="自訂關鍵字" maxLength={100} value={keyword} onChange={e=>setKeyword(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();add()}}}/>
      <button type="button" disabled={!keyword.trim()} onClick={add}>加入關鍵字</button></div>
    {unlisted.length>0&&<details className="notify-seen"><summary>{seenLabel}實際出現、但不含任何已勾選片語的文字（{unlisted.length}）</summary>
      <ul>{unlisted.map(phrase=><li key={phrase.text}><button type="button" title={`把這一行加入${verb}`} onClick={()=>mark(phrase.text,true)}>＋</button>{phrase.text}<small> · {phrase.stocks} {unit}</small></li>)}</ul></details>}
  </>
}
