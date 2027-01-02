// A script's tables on a phone (user, 2027-01-02: 「進階分析套用腳本後 表格太大了沒有
// 顯示完整」). They are written for a computer: at their own size they are wider than
// a phone's chart, which cut them off and had little of the candles left. Here they
// are made as small as it takes to be seen whole, and PinePhoneTables.tsx has them in
// letters to read.

/** A table as large as its script makes it. */
export type Natural = {position:string; w:number; h:number}
export type Fitted = {x:number; y:number; scale:number}

// Between a table and the edges of the chart, and between two tables.
const edge=4, gap=6
// Smaller than this, a table over the candles of a chart too low for it is neither
// read nor looked past.
const legible=.45
// Of the height there is: the rest is for the candles above or below them, the latest
// ones with the others.
const share=.6
const band=(position:string)=>position.startsWith('top')?'top':position.startsWith('bottom')?'bottom':'middle'
const side=(position:string)=>position.endsWith('left')?'left':position.endsWith('right')?'right':'center'
const widest=(tables:readonly Natural[])=>tables.reduce((most,t)=>Math.max(most,t.w),0)

/** Where a table stands in a pane of this size and how small, beside the others in it;
 *  null where the pane is too low for it. The first `top` pixels are the legend's. */
export function fitTable(table:Natural,all:readonly Natural[],width:number,height:number,top:number):Fitted|null {
  const room=Math.max(1,width-2*edge), tall=Math.max(1,height-top-edge)
  // Tables side by side are made smaller alike, so that neither is over the other.
  const scaleOf=(name:string)=>{
    const row=all.filter(t=>band(t.position)===name), at=(where:string)=>widest(row.filter(t=>side(t.position)===where))
    const left=at('left'), center=at('center'), right=at('right')
    const need=center?center+2*Math.max(left,right):left+right, gaps=center?(left||right?2*gap:0):left&&right?gap:0
    const scale=need>0?Math.min(1,Math.max(1,room-gaps)/need):1
    return {scale,high:row.reduce((most,t)=>Math.max(most,t.h),0)*scale}
  }
  const rows=['top','middle','bottom'].map(scaleOf)
  const high=rows.reduce((sum,r)=>sum+r.high,0), less=Math.min(1,tall*share/Math.max(1,high))
  const scale=rows[['top','middle','bottom'].indexOf(band(table.position))].scale*less
  if(less<1&&scale<legible)return null
  const w=table.w*scale, h=table.h*scale, where=side(table.position), row=band(table.position)
  return {scale,
    x:where==='left'?edge:where==='right'?width-edge-w:(width-w)/2,
    y:row==='top'?top:row==='bottom'?Math.max(top,height-edge-h):Math.max(top,(height-h)/2)}
}

/** The cells there are to show, each with the columns and rows it takes: the merged
 *  ones are part of the one they were merged into. */
export function tableCells<C extends {merged?:boolean}>(table:{rows:number;columns:number;cells:readonly (readonly (C|null)[]|undefined)[];merges:readonly {startCol:number;startRow:number;endCol:number;endRow:number}[]}):{cell:C|null;cols:number;rows:number;column:number}[][] {
  const taken=new Set<string>(), first=new Map<string,{cols:number;rows:number}>()
  for(const m of table.merges){
    const endCol=Math.min(m.endCol,table.columns-1), endRow=Math.min(m.endRow,table.rows-1)
    for(let r=m.startRow;r<=endRow;r++)for(let c=m.startCol;c<=endCol;c++)taken.add(r+':'+c)
    first.set(m.startRow+':'+m.startCol,{cols:endCol-m.startCol+1,rows:endRow-m.startRow+1})
  }
  const out:{cell:C|null;cols:number;rows:number;column:number}[][]=[]
  for(let r=0;r<table.rows;r++){
    const row=[]
    for(let c=0;c<table.columns;c++){
      const key=r+':'+c, span=first.get(key), cell=table.cells[r]?.[c]??null
      if(!span&&(taken.has(key)||cell?.merged))continue
      row.push({cell,cols:span?.cols??1,rows:span?.rows??1,column:c})
    }
    out.push(row)
  }
  // Rows that no cell was ever written in, at the end, are not a part of what is seen.
  while(out.length&&out.at(-1)!.every(c=>!c.cell))out.pop()
  return out
}

/** A cell's words in the pieces a line may end after: a name is not broken, and a
 *  sentence goes on below behind a bar, a comma or a stroke. */
export const wordPieces=(line:string)=>{
  const out:string[]=[]
  let piece=''
  for(let i=0;i<line.length;i++){
    piece+=line[i]
    // A time, a date and a number with commas stay as they are.
    if(i<line.length-1&&'｜|、，,。；;：:／/)）】'.includes(line[i])&&!(/\d/.test(line[i-1]??'')&&/\d/.test(line[i+1]))){out.push(piece);piece=''}
  }
  return [...out,piece]
}
const widthOf=(text:string)=>[...text].reduce((n,c)=>n+(c.charCodeAt(0)>0x2e7f?1:.55),0)
/** A label: it stays on one line whatever room there is. */
export const isLabel=(text:string)=>text.split('\n').every(line=>widthOf(line)<=6)
/** Words without such a place, longer than a phone's column. */
export const unbroken=(text:string)=>text.split('\n').some(line=>wordPieces(line).some(piece=>piece.split(/\s+/).some(word=>widthOf(word)>12)))
