const assert = require('node:assert/strict')
const {resolve} = require('node:path')
const {PNG} = require(resolve(require.resolve('playwright-core/package.json'),'../lib/utilsBundle.js'))

function runs(bits, left) {
  const spans=[]
  for (const [i,on] of bits.entries()) {
    if (spans.at(-1)?.on===on) spans.at(-1).last=left+i
    else spans.push({on,first:left+i,last:left+i})
  }
  return spans
}

const median = values => values.length ? values.sort((a,b)=>a-b)[Math.floor(values.length/2)] : null
const channels = rgb => [rgb>>16,(rgb>>8)&255,rgb&255]

// Measure the composited pixels of the actual chart. Two unbroken lines at
// known prices locate each sample independently of the pane's zoom or theme.
function measureStrokes(png, strokes) {
  const im=PNG.sync.read(png), colors=new Map()
  const pixel=(x,y)=>im.data.readUIntBE(4*(y*im.width+x),3)
  for (let y=0;y<im.height;y+=6) for (let x=0;x<im.width;x+=6) {
    const rgb=pixel(x,y)
    colors.set(rgb,(colors.get(rgb)??0)+1)
  }
  const bg=channels([...colors].sort((a,b)=>b[1]-a[1])[0][0])
  const interior=[Math.floor(im.width*.08),Math.floor(im.width*.88)]
  function center(value) {
    const hex=parseInt(strokes.find(s=>s.value===value).color.slice(1),16)
    const counts=[]
    for (let y=0;y<im.height;y++) {
      let n=0
      for(let x=interior[0];x<interior[1];x+=3) if(pixel(x,y)===hex)n++
      counts.push(n)
    }
    const maximum=Math.max(...counts)
    assert.ok(maximum>=20,'Missing solid price level '+value)
    const ys=counts.flatMap((n,i)=>n>=maximum*.98?[i]:[])
    return (ys[0]+ys.at(-1))/2
  }
  const top=center(15), bottom=center(3), step=(bottom-top)/12
  assert.ok(step>4,'Enlarge the study pane to separate the horizontal strokes')
  const samples={}
  for (const s of strokes) {
    const c=channels(parseInt(s.color.slice(1),16)), d=c.map((n,i)=>n-bg[i]), norm=d.reduce((v,n)=>v+n*n,0)
    const alpha=(x,y)=>{
      const p=channels(pixel(x,y)), a=d.reduce((v,n,i)=>v+(p[i]-bg[i])*n,0)/norm
      return a>0 && Math.max(...p.map((n,i)=>Math.abs(bg[i]+a*d[i]-n)))<16 ? Math.min(a,1) : 0
    }
    const at=bottom-(s.value-3)*step, margin=Math.max(2,Math.floor(step*.44))
    let yCenter=Math.round(at), maximum=-1
    for(let y=Math.max(0,Math.round(at)-margin);y<=Math.min(im.height-1,Math.round(at)+margin);y++){
      let score=0
      for(let x=interior[0];x<interior[1];x++) score+=alpha(x,y)
      if (score>maximum || score===maximum && Math.abs(y-at)<Math.abs(yCenter-at)) {maximum=score;yCenter=y}
    }
    const all=runs(Array.from({length:im.width},(_,x)=>alpha(x,yCenter)>=.48),0)
    const key=s.family+' '+s.width
    const ref=samples[key+' solid']
    const solid=s.style==='solid'||s.style==='default'&&s.family==='plot'
    const longest=all.filter(r=>r.on).sort((a,b)=>(b.last-b.first)-(a.last-a.first))[0]
    assert.ok(longest,s.title)
    const left=solid?longest.first:ref.left, right=solid?longest.last:ref.right
    const frame=all.filter(r=>r.last>=left&&r.first<=right)
    const middle=frame.filter(r=>r.first>left+2&&r.last<right-2)
    const on=middle.filter(r=>r.on),off=middle.filter(r=>!r.on)
    const length=r=>r.last-r.first+1
    const period=on.slice(1).map((r,i)=>r.first-on[i].first)
    const extent=frame.filter(r=>r.on)
    const thickness=median(extent.map(r=>{
      const x=Math.floor((Math.max(left,r.first)+Math.min(right,r.last))/2)
      let coverage=0
      for(let y=yCenter-margin;y<=yCenter+margin;y++)if(y>=0&&y<im.height)coverage+=alpha(x,y)
      return coverage
    }))
    samples[key+' '+s.style]={left,right,firstInk:extent[0]?.first??null,lastInk:extent.at(-1)?.last??null,
      on:median(on.map(length)),off:median(off.map(length)),period:median(period),cycles:period.length,
      thickness:thickness===null?null:Number(thickness.toFixed(2))}
  }
  return {width:im.width,height:im.height,samples}
}

module.exports={measureStrokes}
