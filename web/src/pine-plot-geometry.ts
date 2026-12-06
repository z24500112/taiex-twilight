type Point = {value:number|null;color?:string}
type Vertex = [number,number]
type Series = {
  kind:string
  points:Point[]
  style:{pinePlotStyle?:string;pineJoin?:boolean;pineLegacyStroke?:boolean;lineStyle?:string;color:string;width:number;base?:number}
}
type Painter = {
  line:(x0:number,y0:number,x1:number,y1:number,color:string,width:number)=>void
  path?:(vertices:Vertex[],color:string,width:number)=>void
  area:(x0:number,y0:number,x1:number,y1:number,base:number,color:string)=>void
  diamond:(x:number,y:number,width:number,color:string)=>void
}
const seriesKinds:Record<string,string>={line:'line',linebr:'line',area:'area',areabr:'area',
  stepline:'step',steplinebr:'step',stepline_diamond:'step',cross:'cross',circles:'circles'}

export function pineStrokePattern(style:string|undefined,width:number):[number,number]|null {
  if(style==='dashed')return [5*width,6*width]
  if(style==='dotted')return [width,3*width]
  return null
}

// Supply each connected dash to the mesh renderer. Advance the phase across
// clipped segments without tessellating portions outside the chart.
export function visitPineDashes(vertices:Vertex[],pattern:[number,number]|null,
  bounds:{left:number;top:number;width:number;height:number},padding:number,paint:(dash:Vertex[])=>void) {
  if(!pattern){paint(vertices);return}
  const [on,off]=pattern,period=on+off
  const edges=[[bounds.left-padding,bounds.left+bounds.width+padding],[bounds.top-padding,bounds.top+bounds.height+padding]]
  let phase=0,dash:Vertex[]=[]
  const flush=()=>{if(dash.length>1)paint(dash);dash=[]}
  for(let i=1;i<vertices.length;i++){
    const a=vertices[i-1],b=vertices[i]
    const dx=b[0]-a[0],dy=b[1]-a[1],length=Math.hypot(dx,dy)
    if(!Number.isFinite(length)){flush();phase=0;continue}
    if(length===0)continue
    let begin=0,end=1
    for(const [axis,delta] of [dx,dy].entries()){
      const [lo,hi]=edges[axis]
      if(delta===0){if(a[axis]<lo||a[axis]>hi)end=-1;continue}
      const u=(lo-a[axis])/delta,v=(hi-a[axis])/delta
      begin=Math.max(begin,Math.min(u,v));end=Math.min(end,Math.max(u,v))
    }
    if(begin>0||end<=begin)flush()
    if(end>begin){
      const span=(end-begin)*length,ux=dx/length,uy=dy/length
      const start:Vertex=[a[0]+begin*dx,a[1]+begin*dy]
      const pointAt=(s:number):Vertex=>s===span&&end===1?b:[start[0]+s*ux,start[1]+s*uy]
      let cursor=0,position=(phase+(begin*length)%period)%period
      while(cursor<span){
        const drawing=position<on,extent=(drawing?on:period)-position
        const next=Math.min(span,cursor+extent)
        if(next<=cursor)break
        if(drawing){
          if(!dash.length)dash.push(pointAt(cursor))
          dash.push(pointAt(next))
        }
        if(next<span||span-cursor>=extent){
          flush()
          position=drawing?on:0
        }
        cursor=next
      }
    }
    if(end<1)flush()
    phase=(phase+length%period)%period
  }
  flush()
}

// A rounded square rotated 45 degrees. Both paint backends use this contour.
export const pineDiamondContour:ReadonlyArray<readonly [number,number]>=Array.from({length:20},(_,i)=>{
  const corner=Math.floor(i/5)*Math.PI/2
  const angle=corner+(i%5-2)*Math.PI/8
  const center=1-Math.SQRT2/3
  return [center*Math.cos(corner)+Math.cos(angle)/3,center*Math.sin(corner)+Math.sin(angle)/3] as const
})
export function paintPineStepDiamond(width:number,fill:(radius:number,opacity:number)=>void) {
  const core=width<=2?1+3*width:7+1.5*(width-2)
  fill(2.5*core,0.15)
  fill(core,1)
}

// Indices refer to chart slots. The values and times used by the Data Window
// stay untouched, including null bars crossed by a continuous stroke.
export function paintPinePlot(series:Series,first:number,last:number,offset:number,
  x:(slot:number)=>number,y:(price:number)=>number,paint:Painter) {
  const {style,kind,points}=series
  const name=style.pinePlotStyle
  if(!name||seriesKinds[name]!==kind)return false
  const area=kind==='area',step=kind==='step',markers=kind==='circles'||kind==='cross'
  if(markers&&!style.pineJoin)return false
  const gaps=name==='linebr'||name==='areabr'||name==='steplinebr'
  const width=markers?1:Math.max(1,style.width)
  const base=area?y(style.base??0):0
  let start=Math.max(0,first-offset-1)
  const end=Math.min(points.length-1,last-offset+1)
  if(start>end)return !markers
  if(!gaps)while(start>0&&points[start]?.value==null)start--
  const path=!markers&&!style.pineLegacyStroke&&(kind==='line'||pineStrokePattern(style.lineStyle,width))?paint.path:undefined
  let vertices:Vertex[]=[],pathColor=''
  function flush(){
    // The latest point establishes the dash origin on a Pine plot.
    if(vertices.length>1)path!(vertices.reverse(),pathColor,width)
    vertices=[]
  }
  function line(x0:number,y0:number,x1:number,y1:number,color:string,width:number){
    if(!path){paint.line(x0,y0,x1,y1,color,width);return}
    const tail=vertices.at(-1)
    if(tail&&(pathColor!==color||tail[0]!==x0||tail[1]!==y0))flush()
    if(!vertices.length){vertices.push([x0,y0]);pathColor=color}
    vertices.push([x1,y1])
  }
  let previous:number|undefined
  for(let index=start;index<points.length;index++){
    const point=points[index]
    if(point?.value!=null){
      const right=x(index+offset),to=y(point.value),ink=point.color??style.color
      const color=style.pineLegacyStroke&&/^#[a-f0-9]{6}$/i.test(ink)?ink+'a6':ink
      if(step){
        const leftEdge=index===0?right:(x(index+offset-1)+right)/2
        const rightEdge=index===points.length-1?right:(right+x(index+offset+1))/2
        if(previous!==undefined){
          const from=y(points[previous].value!)
          if(previous+1<index){
            const held=(x(previous+offset)+x(previous+offset+1))/2
            line(held,from,leftEdge,from,color,width)
          }
          if(from!==to)line(leftEdge,from,leftEdge,to,color,width)
        }
        if(leftEdge!==rightEdge)line(leftEdge,to,rightEdge,to,color,width)
        if(name==='stepline_diamond'&&points[index-1]?.value!==point.value)
          paint.diamond(leftEdge,to,width,color)
      }else if(previous!==undefined){
        const left=x(previous+offset),from=y(points[previous].value!)
        if(area){
          // When the line crosses histbase the fill is two triangles.
          if((from-base)*(to-base)<0){
            const crossing=left+(right-left)*(base-from)/(to-from)
            paint.area(left,from,crossing,base,base,color)
            paint.area(crossing,base,right,to,base,color)
          }else paint.area(left,from,right,to,base,color)
        }
        line(left,from,right,to,color,width)
      }
      previous=index
    }else if(gaps){previous=undefined;flush()}
    if(index>=end&&(point?.value!=null||gaps||previous===undefined))break
  }
  flush()
  // Vela paints the actual circles and crosses after the optional joins.
  return !markers
}

// TradingView draws plot.style_cross as a plus of five t-by-t device-pixel
// squares, t = floor(linewidth * dpr): each arm spans 3t and is t thick
// (6 by 18 pixels for width 4 at 1.5 dpr). Returns the horizontal and the
// vertical bar as [x, y, width, height] in CSS pixels.
export function pineCrossRects(x:number,y:number,width:number,dpr:number):[number,number,number,number][] {
  const t=Math.max(1,Math.floor(width*dpr)),span=3*t
  const cx=Math.round(x*dpr),cy=Math.round(y*dpr),outer=Math.floor(span/2),inner=Math.floor(t/2)
  return [[cx-outer,cy-inner,span,t],[cx-inner,cy-outer,t,span]].map(r=>r.map(v=>v/dpr) as [number,number,number,number])
}

// TradingView fills each bar's slot with its column and leaves one device
// pixel between neighbours at every zoom. Returns [left, width] in CSS pixels.
export function pineColumnSpan(x:number,spacing:number,dpr:number):[number,number] {
  const left=Math.round((x-spacing/2)*dpr),right=Math.round((x+spacing/2)*dpr)-1
  return [left/dpr,Math.max(1,right-left)/dpr]
}

// TradingView centres plot.style_circles on a device pixel with a radius of
// max(2, floor(linewidth * dpr)) pixels beyond it: 13 pixels across for width
// 4 at 1.5 dpr. Returns the centre and radius in CSS pixels.
export function pineCircle(x:number,y:number,width:number,dpr:number):[number,number,number] {
  const r=Math.max(2,Math.floor(width*dpr))
  return [(Math.round(x*dpr-0.5)+0.5)/dpr,(Math.round(y*dpr-0.5)+0.5)/dpr,(r+0.5)/dpr]
}
