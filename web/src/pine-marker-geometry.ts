const namedHeights:Record<string, number> = {tiny:8, small:16, normal:26, large:38, huge:76/1.5}

// Logical canvas units. Repeated arrows on adjacent bars in the same export
// share a shape. The head can grow taller while its shaft stays the same width.
const arrowMetrics = [
  {spacing:2.5, width:2, head:2},
  {spacing:10, width:10/3, head:2},
  {spacing:18, width:34/3, head:6},
  {spacing:20.77, width:34/3, head:6},
  {spacing:25.42, width:34/3, head:20/3},
  {spacing:31.03, width:50/3, head:26/3},
  {spacing:32, width:50/3, head:26/3},
  {spacing:37.93, width:58/3, head:10},
]

function metric(spacing:number, field:'width'|'head') {
  const first=arrowMetrics[0], last=arrowMetrics[arrowMetrics.length-1]
  if(spacing<=first.spacing)return first[field]
  for(let i=1;i<arrowMetrics.length;i++){
    const lo=arrowMetrics[i-1], hi=arrowMetrics[i]
    if(spacing<=hi.spacing)return lo[field]+(hi[field]-lo[field])*(spacing-lo.spacing)/(hi.spacing-lo.spacing)
  }
  return last[field]+(spacing-last.spacing)*(field==='width'?0.5:0.25)
}

// Four subpixel samples of the two sloping sides of the filled, outlined
// triangle. Evaluate only the edges. Opaque interiors take one fill per row.
const sampleOffsets = [[3/8,1/8],[7/8,3/8],[1/8,5/8],[5/8,7/8]]
type HeadRun = {x:number, row:number, width:number, samples:number}
const cachedHeads = new Map<string, HeadRun[]>()
const snapSubpixel = (value:number) => Math.round(value*256)/256

function arrowHead(halfWidth:number, rows:number) {
  const key=halfWidth+'/'+rows
  const cached=cachedHeads.get(key)
  if(cached)return cached

  const slope=halfWidth/(rows-1)
  const normalX=0.5/Math.hypot(1,slope)
  const edgeX=snapSubpixel(0.5+normalX)-0.5
  const edgeY=snapSubpixel(0.5-normalX*slope)
  const tipInset=Math.max(0.25,edgeY)
  const runs:HeadRun[]=[]
  for(let row=0;row<rows;row++){
    const spans=sampleOffsets.map(([sx,sy])=>{
      if(row+sy<tipInset)return [Infinity,-Infinity]
      const reach=(row+sy-edgeY)*slope+edgeX
      return [Math.ceil(0.5-sx-reach),Math.floor(0.5-sx+reach)]
    })
    const lefts=spans.map(s=>s[0]), rights=spans.map(s=>s[1])
    const solidStart=Math.max(...lefts), solidEnd=Math.min(...rights)
    const last=Math.max(...rights)
    for(let x=Math.min(...lefts);x<=last;x++){
      if(x===solidStart&&solidStart<=solidEnd){
        runs.push({x,row,width:solidEnd-solidStart+1,samples:4})
        x=solidEnd
      }else{
        const samples=spans.filter(([a,b])=>a<=x&&x<=b).length
        if(samples)runs.push({x,row,width:1,samples})
      }
    }
  }
  if(cachedHeads.size>=32)cachedHeads.clear()
  cachedHeads.set(key,runs)
  return runs
}

export function drawPineShapeArrow(ctx:CanvasRenderingContext2D, x:number, y:number, spacing:number,
  direction:string, size:string, color:string) {
  const transform=ctx.getTransform()
  const scaleX=Math.abs(transform.a)||1, scaleY=Math.abs(transform.d)||1
  const center=Math.round(x*transform.a+transform.e), middle=Math.round(y*transform.d+transform.f)
  const step=Number.isFinite(spacing)?Math.max(1,Math.abs(spacing)):1
  const height=Math.max(2,Math.ceil((namedHeights[size]??(step+1)/2)*scaleY))
  const halfWidth=Math.max(1,Math.round((metric(step,'width')*scaleX-1)/2))
  const top=middle-Math.floor(height/2), sign=direction==='arrowdown'?-1:1
  const tip=sign===1?top:top+height-1
  ctx.save()
  ctx.setTransform(1,0,0,1,0,0)
  ctx.fillStyle=color
  if(step<=10.5){
    ctx.fillRect(center,top,1,height)
    for(let i=0;i<=Math.min(halfWidth,height-1);i++){
      const head=Math.min(halfWidth,i+halfWidth-1)
      ctx.fillRect(center-head,tip+sign*i,head*2+1,1)
      if(i>0)ctx.fillRect(center-i,tip+sign*(height-1-halfWidth+i),i*2+1,1)
    }
  }else{
    const head=Math.min(height,Math.max(2,Math.round(metric(step,'head')*scaleY)))
    const alpha=ctx.globalAlpha
    for(const run of arrowHead(halfWidth,head)){
      ctx.globalAlpha=alpha*run.samples/4
      const left=sign===1?run.x:1-run.x-run.width
      ctx.fillRect(center+left,tip+sign*run.row,run.width,1)
    }
    ctx.globalAlpha=alpha
    const shaft=Math.floor(halfWidth/2)
    if(height>head)ctx.fillRect(center-shaft,sign===1?top+head:top,2*shaft+1,height-head)
  }
  ctx.restore()
}
