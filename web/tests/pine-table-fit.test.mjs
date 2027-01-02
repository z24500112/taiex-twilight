import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync,readFileSync} from 'node:fs'
import {fitTable,isLabel,tableCells,unbroken,wordPieces} from '../src/pine-table-fit.ts'
import {pineVelaCompatibility} from '../pine-vela-build.ts'
import {pineVelaTables} from '../pine-vela-tables-build.ts'

// The plot of an iPhone 17 Pro upright: 338 by 540, the legend's line above it.
const width=338, height=540, top=42
const inside=(t,f)=>f.x>=0&&f.y>=top-.01&&f.x+t.w*f.scale<=width+.01&&f.y+t.h*f.scale<=height+.01

test('a table wider than the phone is seen whole, in its own corner',()=>{
  for(const position of ['top_left','top_center','top_right','middle_left','middle_center','middle_right','bottom_left','bottom_center','bottom_right']){
    const t={position,w:560,h:290}, f=fitTable(t,[t],width,height,top)
    assert.ok(inside(t,f),position)
    assert.ok(t.w*f.scale>width-9,position+': as wide as there is room for')
    assert.ok(f.y<=top+.01||!position.startsWith('top'))
    assert.ok(f.y+t.h*f.scale>height-5||!position.startsWith('bottom'))
  }
})

test('one that has room stays as large as it is',()=>{
  const t={position:'top_right',w:200,h:120}, f=fitTable(t,[t],width,height,top)
  assert.deepEqual(f,{scale:1,x:width-204,y:top})
})

test('two tables side by side are not over each other',()=>{
  const left={position:'top_left',w:260,h:100}, right={position:'top_right',w:200,h:180}, all=[left,right]
  const [a,b]=all.map(t=>fitTable(t,all,width,height,top))
  assert.equal(a.scale,b.scale)
  assert.ok(a.x+left.w*a.scale<b.x)
  const middle={position:'top_center',w:150,h:60}, three=[...all,middle], [l,r,m]=three.map(t=>fitTable(t,three,width,height,top))
  assert.ok(l.x+left.w*l.scale<m.x&&m.x+middle.w*m.scale<r.x)
})

test('a high table leaves the candles two fifths of the chart',()=>{
  const t={position:'top_right',w:330,h:900}, f=fitTable(t,[t],width,height,top)
  assert.equal(f,null)
  const less={...t,h:420}, g=fitTable(less,[less],width,height,top)
  assert.ok(less.h*g.scale<=(height-top)*.61)
  const above={...t,h:300}, below={position:'bottom_right',w:330,h:300}, both=[above,below].map(x=>fitTable(x,[above,below],width,height,top))
  assert.ok(both[0].y+above.h*both[0].scale<both[1].y)
})

test('a chart too low for a table is left to the candles',()=>{
  // On its side: 168 pixels of chart.
  const t={position:'top_right',w:560,h:290}
  assert.equal(fitTable(t,[t],790,168,top),null)
  const small={position:'top_right',w:160,h:60}
  // Nor is one over the latest candles from the top to the bottom.
  const side={position:'top_right',w:120,h:500}, f=fitTable(side,[side],width,height,top)
  assert.ok(side.h*f.scale<(height-top)*.61)
  assert.equal(fitTable(small,[small],790,168,top).scale,1)
})

test('merged cells are one, and rows never written in are not there',()=>{
  const c=(text,merged)=>({text,merged})
  const rows=tableCells({columns:3,rows:4,merges:[{startCol:0,startRow:1,endCol:2,endRow:1}],cells:[[c('a'),null,c('b')],[c('wide',true),c('',true),c('',true)],[c('x'),c('y'),null],[null,null,null]]})
  assert.deepEqual(rows.map(r=>r.map(x=>[x.cell?.text??null,x.cols,x.rows,x.column])),[[['a',1,1,0],[null,1,1,1],['b',1,1,2]],[['wide',3,1,0]],[['x',1,1,0],['y',1,1,1],[null,1,1,2]]])
  // One past the table's end is as far as the table goes.
  assert.equal(tableCells({columns:2,rows:1,merges:[{startCol:0,startRow:0,endCol:5,endRow:3}],cells:[[c('a'),c('b')]]})[0][0].cols,2)
})

test('a line ends behind a bar, never within a time, a date or a number',()=>{
  assert.deepEqual(wordPieces('空方候選｜13:20'),['空方候選｜','13:20'])
  assert.deepEqual(wordPieces('12/31 13:25，量 1,234｜'),['12/31 13:25，','量 1,234｜'])
  assert.deepEqual(wordPieces('價格:12'),['價格:','12'])
  assert.deepEqual(wordPieces(''),[''])
  assert.equal(unbroken('前次 空方候選｜13:20'),false)
  assert.equal(unbroken('這是一段沒有任何標點符號的很長的文字'),true)
  assert.equal(isLabel('空方延續'),true)
  assert.equal(isLabel('無量貼5MA空｜12/31'),false)
})

// The chart's own way of painting, with and without the page asking for the fit.
const folder=new URL('../node_modules/@luxalgo/vela/dist/',import.meta.url)
const chunk=readdirSync(folder).filter(n=>/^chunk-.*\.js$/.test(n)).find(n=>readFileSync(new URL(n,folder),'utf8').includes('function mergeRenderPlan('))
const id='C:/x/node_modules/@luxalgo/vela/dist/'+chunk
const before=(r=>typeof r==='string'?r:r.code)(pineVelaCompatibility().transform(readFileSync(new URL(chunk,folder),'utf8'),id)), after=pineVelaTables().transform(before,id)
const painter=code=>{
  const from=code.indexOf('var SIZE_PX2 ='), to=code.indexOf('// src/renderers/native/drawings/IndicatorDrawingSlices.ts')
  assert.ok(from>0&&to>from)
  return Function('fitTable',code.slice(from,to)+'\nreturn paintTable')(fitTable)
}
const canvas=()=>{
  let m=[1,0,0], stack=[]
  const drawn=[], put=(kind,...rest)=>drawn.push([kind,...rest.map(v=>typeof v==='number'?Math.round(v*100)/100:v)])
  const ctx={drawn,font:'',beginPath(){},clip(){},rect(){},moveTo(x,y){put('from',x*m[0]+m[1],y*m[0]+m[2])},lineTo(x,y){put('to',x*m[0]+m[1],y*m[0]+m[2])},stroke(){},strokeRect(){},
    save(){stack.push([...m])},restore(){m=stack.pop()},translate(x,y){m=[m[0],m[1]+x*m[0],m[2]+y*m[0]]},scale(k){m=[m[0]*k,m[1],m[2]]},
    getTransform:()=>({a:m[0],d:m[0],e:m[1],f:m[2]}),measureText:t=>({width:[...t].length*parseFloat(/([\d.]+)px/.exec(ctx.font)[1])}),
    fillRect(x,y,w,h){put('rect',x*m[0]+m[1],y*m[0]+m[2],w*m[0],h*m[0])},fillText(t,x,y){put('text',t,x*m[0]+m[1],y*m[0]+m[2],m[0])}}
  return ctx
}
const cell=(text,more)=>({text,bgColor:'navy',hAlign:'center',vAlign:'middle',textSize:'normal',bold:false,italic:false,...more})
const table={position:'top_right',columns:3,rows:2,frameWidth:0,borderWidth:1,borderColor:'gray',merges:[],cells:[[cell('週期'),cell('狀態'),cell('動作與提醒的文字很長很長很長很長')],[cell('長波'),cell('多空拉鋸',{tooltip:'說明'}),cell('前次空方候選',{width:10})]]}

test('the computer paints a table as before',()=>{
  const args={plotWidth:900,paneHeight:600,theme:{background:'black'}}, [a,b]=[before,after].map(code=>{const ctx=canvas(),tips=[],covers=[];painter(code)(ctx,table,{...args,stockCover:(...c)=>covers.push(c)},tips);return [ctx.drawn,tips,covers]})
  assert.ok(a[0].length>12)
  assert.deepEqual(b,a)
})

test('the phone paints all of it within the chart',()=>{
  const ctx=canvas(), tips=[], covers=[]
  painter(after)(ctx,table,{plotWidth:width,paneHeight:height,theme:{background:'black'},stockCover:(...c)=>covers.push(c),stockFit:{top,tables:[table],sizes:null}},tips)
  const texts=ctx.drawn.filter(d=>d[0]==='text')
  assert.equal(texts.length,6)
  assert.ok(texts.every(([,,x,y,k])=>x>0&&x<width&&y>top&&y<height&&k<1))
  const [[x,y,w,h,solid]]=covers
  assert.ok(x>=3.9&&x+w<=width-3.9&&y===top&&h<100&&solid)
  // A touch and a pointer find the cell where it is seen.
  assert.ok(tips[0].left>x&&tips[0].right<x+w&&tips[0].top>y&&tips[0].bottom<=y+h+.01)
  for(const [,left,,wide] of ctx.drawn.filter(d=>d[0]==='rect'))assert.ok(left>=x-.01&&left+wide<=x+w+.01)
})
