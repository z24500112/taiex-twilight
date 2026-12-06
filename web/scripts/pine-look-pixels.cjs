// Device-pixel measurements of the look probes, taken the same way on a
// TradingView chart snapshot and on the stock page's chart canvas.
const path=require('node:path')
const {createRequire}=require('node:module')
const webRequire=createRequire(path.resolve(__dirname,'../package.json'))
const {PNG}=require(path.join(path.dirname(webRequire.resolve('playwright-core/package.json')),'lib/utilsBundle.js'))

const red=p=>p[0]>180&&p[1]<120&&p[2]<120
const blue=p=>p[2]>180&&p[0]<120&&p[1]<160
const green=p=>p[1]>140&&p[0]<120&&p[2]<120

function image(bytes){
  const im=PNG.sync.read(bytes)
  const at=(x,y)=>{const i=4*(y*im.width+x);return [im.data[i],im.data[i+1],im.data[i+2]]}
  return {width:im.width,height:im.height,at}
}

// Horizontal bands of rows holding the colour, top to bottom.
function bands(im,test,x0,x1,y0,y1){
  const out=[];let current=null
  for(let y=y0;y<y1;y++){
    let n=0
    for(let x=x0;x<x1;x++)if(test(im.at(x,y)))n++
    if(n>0){if(!current){current={top:y,bottom:y,rows:[]};out.push(current)}current.bottom=y;current.rows.push({y,n})}
    else current=null
  }
  return out
}

function runs(im,test,y,x0,x1){
  const out=[];let current=null
  for(let x=x0;x<x1;x++){
    if(test(im.at(x,y))){if(!current){current={x,n:0};out.push(current)}current.n++}else current=null
  }
  return out
}

// Rows of markers, from the top: each reports the marker height and, for a
// plus, the thickness of its horizontal arm (rows where the arm spans the
// marker). Markers that touch their neighbours report the arm alone.
function measureMarkers(bytes,{x0=0,x1,y0=0,y1}={}){
  const im=image(bytes),right=x1??im.width,bottom=y1??im.height
  const measure=(test,cross)=>bands(im,test,x0,right,y0,bottom).map(band=>{
    const height=band.bottom-band.top+1
    const middle=band.rows[Math.floor(band.rows.length/2)].y
    const all=runs(im,test,middle,x0,right),pick=all[Math.floor(all.length/2)]
    const span=Math.min(pick.n,height)
    const thick=cross?band.rows.filter(r=>{
      const rr=runs(im,test,r.y,x0,right);return rr.some(q=>q.n>=span-1)
    }).length:undefined
    return {height,...cross?{thickness:thick}:{width:span}}
  })
  return {crosses:measure(red,true),circles:measure(blue,false)}
}

// Widths of the green columns and the gaps between them, ignoring the first
// and last (clipped) column.
function measureColumns(bytes,{x0=0,x1,y0=0,y1}={}){
  const im=image(bytes),right=x1??im.width,bottom=y1??im.height
  // The row with the most column ink crosses every column below its top
  // and above any line drawn across the columns.
  let best={y:0,ink:0}
  for(let y=y0;y<bottom;y++){
    const ink=runs(im,green,y,x0,right).reduce((n,r)=>n+r.n,0)
    if(ink>best.ink)best={y,ink}
  }
  const all=runs(im,green,best.y,x0,right).slice(1,-1)
  const widths={},gaps={}
  all.forEach((r,i)=>{
    widths[r.n]=(widths[r.n]??0)+1
    if(i+1<all.length){const g=all[i+1].x-(r.x+r.n);gaps[g]=(gaps[g]??0)+1}
  })
  const pitch=all.length>1?(all.at(-1).x-all[0].x)/(all.length-1):undefined
  return {columns:all.length,widths,gaps,pitch}
}

const size=bytes=>{const im=image(bytes);return {width:im.width,height:im.height}}

module.exports={measureMarkers,measureColumns,size}
