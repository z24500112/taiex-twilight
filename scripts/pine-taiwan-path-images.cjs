const assert=require('node:assert/strict')
const path=require('node:path')
const {createRequire}=require('node:module')
const webRequire=createRequire(path.resolve(__dirname,'../web/package.json'))
const {PNG}=require(path.join(path.dirname(webRequire.resolve('playwright-core/package.json')),'lib/utilsBundle.js'))
const colors={'line':'304ffe','broken line':'ff6d00',step:'673ab7','broken step':'00695c',diamonds:'d50000',
  'diamonds 1':'d50000','diamonds 2':'008000','diamonds 4':'0091ea'}
const rgb=hex=>[0,2,4].map(i=>parseInt(hex.slice(i,i+2),16))
const linear=([[a,pa],[b,pb]])=>value=>pa+(value-a)*(pb-pa)/(b-a)

// Project the chromatic part onto the plot's ink color. Gray grid lines and
// the white background have zero projection, even under a translucent edge.
function ink(image,x,y,color){
  const i=4*(Math.round(y)*image.width+Math.round(x)),c=image.data.subarray(i,i+3)
  const hi=color.indexOf(Math.max(...color)),lo=color.indexOf(Math.min(...color))
  const opacity=(c[hi]-c[lo])/(color[hi]-color[lo])
  if(opacity<=0)return 0
  return color.every((v,j)=>Math.abs((v-color[lo])*opacity-(c[j]-c[lo]))<6)?opacity:0
}
function record(check,same,detail){
  check.compared++
  if(!same){check.differences++;check.first??=detail}
}
function isGrid(image,x,y){
  const i=4*(y*image.width+x)
  return image.data[i]===211&&image.data[i+1]===211&&image.data[i+2]===211
}
async function comparePaths(ref,file,bytes,bars,run){
  const {paintPinePlot,paintPineStepDiamond,pineDiamondContour}=await import('../web/src/pine-plot-geometry.ts')
  const im=PNG.sync.read(bytes),scale=file.devicePixelRatio
  assert.deepEqual([im.width,im.height],[file.width,file.height])
  const timeAxes=file.axes.date.map(([day,column])=>{
    const index=bars.findIndex(b=>b.time===Date.parse(day+'T09:00:00+08:00'))
    assert.ok(index>=0&&Array.from({length:500},(_,j)=>isGrid(im,column,200+j)).filter(Boolean).length>40)
    return [index,column]
  })
  for(const [,row] of file.axes.price)assert.ok(Array.from({length:500},(_,j)=>isGrid(im,100+j,row)).some(Boolean))
  const x=linear(timeAxes),y=linear(file.axes.price),first=timeAxes[0][0],last=timeAxes[1][0]
  const plots=[]
  for(const name of ref.columns){
    const s=run.styles.find(row=>row.title===name),points=run.plots[name]
    assert.ok(points.every((p,i)=>p.time===bars[i].time))
    const lines=[],diamonds=[],inkColor=rgb(colors[name]),series={...s,points}
    const color=points.find(p=>p.value!==null)?.color??s.style.color
    assert.deepEqual(rgb(color.slice(1,7)),inkColor)
    paintPinePlot(series,first,last,0,i=>x(i)/scale,v=>y(v)/scale,{
      line:(x0,y0,x1,y1,color,width)=>lines.push({x0:x0*scale,y0:y0*scale,x1:x1*scale,y1:y1*scale,color,width}),
      area:()=>assert.fail('Unexpected area plot'),
      diamond:(cx,cy,width)=>{
        const layers=[]
        paintPineStepDiamond(width,(radius,opacity)=>layers.push({radius:radius*scale,opacity}))
        diamonds.push({cx:cx*scale,cy:cy*scale,layers})
      },
    })
    const pathCheck={compared:0,differences:0},markers={compared:0,differences:0}
    const diamondInk={compared:0,differences:0},strokeSamples=[]
    const values=[...new Set(points.slice(first,last+1).map(p=>p.value).filter(v=>v!==null))].sort((a,b)=>a-b)
    assert.equal(values.length,2)
    const upper=Math.floor(y(values[1])-4),lower=Math.ceil(y(values[0])+4)
    for(let slot=first;slot<last;slot++){
      for(const fraction of [0.125,0.375,0.625,0.875]){
        const px=Math.round(x(slot+fraction))
        const segment=lines.find(l=>l.x0<=px&&px<=l.x1&&l.x1>l.x0)
        const siteY=segment?segment.y0+(segment.y1-segment.y0)*(px-segment.x0)/(segment.x1-segment.x0):null
        const native=[]
        for(let py=upper;py<=lower;py++)if(ink(im,px,py,inkColor)>0.4)native.push(py)
        record(pathCheck,siteY===null?native.length===0:native.some(py=>Math.abs(py-siteY)<=1.5),{px,siteY,native})
        if(segment&&native.length&&segment.y0===segment.y1&&s.style.pinePlotStyle!=='stepline_diamond')
          strokeSamples.push(Math.max(...native.map(py=>ink(im,px,py,inkColor))))
      }
      if(s.style.pinePlotStyle!=='stepline_diamond')continue
      // The solid core covers four diagonal samples beyond the horizontal
      // and vertical strokes. Test both the bar center and its left boundary.
      for(const center of [slot+0.5,slot+1])for(const price of values){
        const px=x(center),py=y(price),d=Math.ceil(s.style.width*scale/2)+1
        // Price and date ticks identify whole pixels. Match the marker within
        // one raster pixel of the intersection of the calibrated axes.
        const visible=[-1,0,1].some(ox=>[-1,0,1].some(oy=>[-1,1].every(dx=>
          [-1,1].every(dy=>ink(im,px+ox+d*dx,py+oy+d*dy,inkColor)>0.5))))
        const actual=diamonds.some(({cx,cy})=>Math.abs(cx-px)<1.5&&Math.abs(cy-py)<1.5)
        record(markers,actual===visible,{px,py,price,visible,actual})
      }
    }
    // Sample the core, halo and background on the diagonals, away from the
    // step strokes. Exclude probes covered by a neighboring marker or stroke.
    for(const marker of diamonds){
      const {cx,cy,layers}=marker
      if(cx<x(first)||cx>x(last))continue
      const [halo,core]=layers
      const diag=Math.max(...pineDiamondContour.map(([a,b])=>(a+b)/2))
      for(const [d,expected] of [[core.radius*diag*0.65,core.opacity],
        [(core.radius+halo.radius)*diag/2,halo.opacity],[halo.radius*diag+3,0]]){
        for(const dx of [-d,d])for(const dy of [-d,d]){
          const px=Math.round(cx+dx),py=Math.round(cy+dy)
          if(px<x(first)||px>x(last)||diamonds.some(m=>m!==marker&&Math.abs(px-m.cx)+Math.abs(py-m.cy)<m.layers[0].radius+2))continue
          if(lines.some(l=>l.y0===l.y1?Math.abs(py-l.y0)<=scale*l.width/2+1&&px>=l.x0-1&&px<=l.x1+1:
            Math.abs(px-l.x0)<=scale*l.width/2+1&&py>=Math.min(l.y0,l.y1)-1&&py<=Math.max(l.y0,l.y1)+1))continue
          const native=ink(im,px,py,inkColor)
          record(diamondInk,Math.abs(expected-native)<=0.05,{px,py,expected,native})
        }
      }
    }
    const native=strokeSamples.length?strokeSamples.sort((a,b)=>a-b)[Math.floor(strokeSamples.length/2)]:null
    const paintedColor=lines[0]?.color??color
    assert.ok(lines.every(l=>l.color===paintedColor))
    const siteOpacity=paintedColor.length===9?parseInt(paintedColor.slice(7),16)/255:1
    const strokeOpacity=native===null?null:{samples:strokeSamples.length,native,site:siteOpacity,matched:Math.abs(siteOpacity-native)<=1/255}
    plots.push({name,color,path:pathCheck,markers,diamondInk,strokeOpacity})
  }
  return {file:file.file,axes:file.axes,plots}
}
module.exports={comparePaths}
