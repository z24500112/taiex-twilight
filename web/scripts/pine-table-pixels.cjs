const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {resolve} = require('node:path')
const {PNG} = require(resolve(require.resolve('playwright-core/package.json'),'../lib/utilsBundle.js'))

const palette = {across:0x16b8ad,down:0xad168f,frame:0xd57517,border:0x4365b6,
  heading:0x214867,symbol:0x65447b,description:0x8a423a,up:0x2b6945,downPrice:0x885328,
  background:0x176b75,shares:0x4d3760,descriptionInk:0xffdd95}

function measureTable(bytes) {
  const png=PNG.sync.read(bytes)
  const colors=new Map(Object.entries(palette).map(([name,color])=>[color,{name,x:png.width,y:png.height,r:-1,b:-1}]))
  for(let y=0;y<png.height;y++)for(let x=0;x<png.width;x++){
    const c=colors.get(png.data.readUIntBE(4*(y*png.width+x),3))
    if(!c)continue
    c.x=Math.min(c.x,x);c.y=Math.min(c.y,y);c.r=Math.max(c.r,x);c.b=Math.max(c.b,y)
  }
  const boxes=Object.fromEntries([...colors.values()].filter(c=>c.r>=0)
    .map(c=>[c.name,{x:c.x,y:c.y,w:c.r-c.x+1,h:c.b-c.y+1}]))
  for(const key of ['across','down','frame','border','heading','symbol','description','shares'])
    assert.ok(boxes[key],'Missing table color: '+key)
  const {across,down,frame,heading,symbol,description,shares}=boxes
  // At fractional device scales even the middle of a thin italic stem may
  // be antialiased. Count pixels on its foreground/background color segment.
  const ink={x:png.width,y:png.height,r:-1,b:-1}
  for(let y=frame.y;y<frame.y+frame.h;y++)for(let x=frame.x;x<frame.x+frame.w;x++){
    const pos=4*(y*png.width+x),[r,g,b]=png.data.subarray(pos,pos+3)
    const alpha=(r-138)/117
    if(alpha<0.5||Math.abs(g-66-155*alpha)>7||Math.abs(b-58-91*alpha)>7)continue
    ink.x=Math.min(ink.x,x);ink.y=Math.min(ink.y,y);ink.r=Math.max(ink.r,x);ink.b=Math.max(ink.b,y)
  }
  assert.ok(ink.r>=0,'Missing quote description text')
  const descriptionInk=boxes.descriptionInk={x:ink.x,y:ink.y,w:ink.r-ink.x+1,h:ink.b-ink.y+1}
  // The two 100% guide cells overlap in the top right. Their union defines
  // the available pane independently of the chart's axes, legend and toolbar.
  // The stock chart's HTML legend can tint the left end of a short ruler.
  // Find its continuous teal run underneath that translucent background.
  const guideY=across.y+Math.floor(across.h/2)
  let rulerLeft=across.x
  const teal=x=>{
    const pos=4*(guideY*png.width+x),[r,g,b]=png.data.subarray(pos,pos+3)
    return r<48 && g-r>38 && b-r>33 && Math.abs(g-b)<20
  }
  for(let x=0;x<across.x;x++){
    if(teal(x)&&teal(x+1)&&teal(x+3)&&teal(x+5)){rulerLeft=x;break}
  }
  const width=down.x+down.w-rulerLeft,height=down.h
  const grid=createHash('sha256')
  for(let y=frame.y;y<frame.y+frame.h;y++) {
    const offset=4*(y*png.width+frame.x)
    grid.update(png.data.subarray(offset,offset+4*frame.w))
  }
  return {rulers:{width,height},cols:[heading.w,symbol.w],rows:[heading.h,description.h,shares.h],
    gap:[symbol.x-(heading.x+heading.w),description.y-(heading.y+heading.h),shares.y-(description.y+description.h)],
    frame:[heading.x-frame.x,heading.y-frame.y,frame.x+frame.w-symbol.x-symbol.w,frame.y+frame.h-shares.y-shares.h],
    centered:[frame.x+frame.w/2-(rulerLeft+width/2),frame.y+frame.h/2-(down.y+height/2)],
    descriptionClipped:descriptionInk.x>=description.x && descriptionInk.y>=description.y &&
      descriptionInk.x+descriptionInk.w<=description.x+description.w && descriptionInk.y+descriptionInk.h<=description.y+description.h,
    priceColor:boxes.up?'up':boxes.downPrice?'down':'background',grid_sha256:grid.digest('hex'),boxes}
}

function compareTable(measured,native,inputs) {
  const [mode,nameWidth,quoteHeight]=inputs, a=measured,b=native, differences=[]
  function check(name,actual,expected,tolerance=0){
    const same=typeof expected==='number'?Math.abs(actual-expected)<=tolerance:actual===expected
    if(!same)differences.push({name,actual,expected,tolerance})
  }
  function proportional(key,pixels,observed,axis){
    check(key,pixels,observed/b.rulers[axis]*a.rulers[axis],2)
  }
  if(nameWidth>0)proportional('name-column-width',a.cols[0],b.cols[0],'width')
  proportional('symbol-column-width',a.cols[1],b.cols[1],'width')
  if(quoteHeight>0&&mode!=='Overwrite')proportional('quote-row-height',a.rows[1],b.rows[1],'height')
  // The two outer rows use automatic height. In these overwrite captures
  // the reset price cell also sets the middle row's natural minimum.
  check('heading-auto-height',a.rows[0],b.rows[0],2)
  check('volume-auto-height',a.rows[2],b.rows[2],2)
  if(!quoteHeight||mode==='Overwrite')check('price-auto-height',a.rows[1],b.rows[1],2)
  a.gap.forEach((n,i)=>check('inside-border-'+i,n,b.gap[i],2))
  a.frame.forEach((n,i)=>check('outside-frame-'+i,n,b.frame[i],2))
  a.centered.forEach((n,i)=>check('center-'+i,n,b.centered[i],2))
  check('price-color',a.priceColor,b.priceColor)
  check('cell-text-clipping',a.descriptionClipped,b.descriptionClipped)
  return differences
}

// These scripts paint one opaque blue cell in a centered table. A horizontal
// run removes thin chart strokes from the measurement, including on the no-op control.
function blueTableCell(bytes, native=false) {
  const {width,height,data}=PNG.sync.read(bytes)
  const left=Math.round(width*(native?0.5:0.2)), right=Math.round(width*(native?0.95:0.8))
  const top=Math.round(height*0.2), bottom=Math.round(height*0.78)
  let x0=right,x1=-1,y0=bottom,y1=-1
  for(let y=top;y<bottom;y++){
    let run=0
    for(let x=left;x<=right;x++){
      if(x<right && data.readUIntBE((y*width+x)*4,3)===0x2962ff){run++;continue}
      if(run>=20){
        x0=Math.min(x0,x-run); x1=Math.max(x1,x-1)
        y0=Math.min(y0,y); y1=Math.max(y1,y)
      }
      run=0
    }
  }
  return y1<0?null:{x:x0,y:y0,w:x1-x0+1,h:y1-y0+1}
}

module.exports={measureTable,compareTable,blueTableCell}
