// A phone's tables (user, 2027-01-02: 「卡片，可切回表格」): every list that is a
// table on the computer is a card for each row, its cells under their
// headings. The tables themselves are not touched: a cell is told the name of
// its column, and phone.css does the rest. docs/phone.md.

/** Those with cards of their own, and those a card would take apart. */
const own='.stock-table:not(.disposition-table),.screening-table,.disposition-cards,.reminder-table,.backtest-months,.pine-screener-table,[data-as-table] table,.stock-phone table,.pine-workspace table'

const words=(e:Element)=>(e.textContent||'').replace(/[↕▲▼⇅]/g,'').replace(/\s+/g,' ').trim()
/** How wide a line is, in Chinese characters: the others are about half of one. */
const across=(line:string)=>[...line].reduce((sum,c)=>sum+(c.charCodeAt(0)>0x2e7f||c==='～'?1:.55),0)
/** A cell that says much, or holds more than one thing to press, has the card's whole width. */
export const wideCell=(lines:readonly string[],pressed:number)=>pressed>1||lines.some(l=>across(l)>13)||lines.reduce((sum,l)=>sum+across(l),0)>34

function name(table:HTMLTableElement) {
  const head=table.tHead?.rows[table.tHead.rows.length-1]
  if (!head) return
  const names=[...head.cells].map(words)
  for (const row of [...table.tBodies].flatMap(b=>[...b.rows])) {
    const cells=[...row.cells]
    if (cells.length!==names.length) {row.dataset.whole='';continue}
    let title=false
    cells.forEach((cell,i)=>{
      const tick=cell.querySelector('input[type=checkbox]'), text=words(cell)
      const set=(key:string,value:string|null)=>{if(value===null)delete cell.dataset[key];else if(cell.dataset[key]!==value)cell.dataset[key]=value}
      if (tick&&!text) {set('tick','');return}
      // What the row is about comes first, without the name of its column.
      if (!title) {title=true;set('title','');return}
      set('label',names[i]||'')
      set('wide',wideCell([...cell.childNodes].map(n=>(n.textContent||'').trim()).filter(Boolean),cell.querySelectorAll('button,a,select,summary').length)?'':null)
      // Nothing to say of it: nothing is said.
      set('empty',text&&!/^[—－-]$/.test(text)||cell.querySelector('button,input,select,a,svg,img,progress')?null:'')
    })
  }
  if (table.dataset.cards!=='') table.dataset.cards=''
}
/** Keeps the tables that come and go named; tells how many there are. */
export function watchTables(found:(count:number)=>void):()=>void {
  let frame=0,last=-1
  const look=()=>{
    frame=0
    const tables=[...document.querySelectorAll<HTMLTableElement>('table')].filter(t=>!t.matches(own)&&t.closest('main,dialog'))
    for (const table of tables) name(table)
    const inPage=tables.filter(t=>t.closest('main')&&t.getClientRects().length).length
    if (inPage!==last) {last=inPage;found(inPage)}
  }
  const later=()=>{if(!frame)frame=requestAnimationFrame(look)}
  // The corner of a card is its tick's, not the small box alone.
  const tick=(e:MouseEvent)=>{if((e.target as HTMLElement).matches?.('[data-tick]'))(e.target as HTMLElement).querySelector('input')?.click()}
  document.addEventListener('click',tick)
  const o=new MutationObserver(later)
  o.observe(document.body,{subtree:true,childList:true,characterData:true});look()
  return ()=>{o.disconnect();cancelAnimationFrame(frame);document.removeEventListener('click',tick)}
}
