export interface VolumeLabelValue { key:string; volume:number|null|undefined; ratio:number|null|undefined }
export interface VolumeLabel { key:string; index:number; text:string; x:number; y:number; width:number }
/** Pixel coordinates shared by SVG day bars and the minute chart's overlay.
 * Missing slots keep their x position; selecting a bar never changes the viewport. */
export function volumeBarLabels(values:VolumeLabelValue[], selected:string, plot:{left:number;right:number;top:number;bottom:number}, maximum:number):VolumeLabel[] {
  const width=plot.right-plot.left,height=plot.bottom-plot.top
  if(!values.length||width<36||height<18||!Number.isFinite(maximum)||maximum<=0)return []
  const step=width/values.length
  const candidates:VolumeLabel[]=values.flatMap((p,i)=>{
    if(p.volume==null||p.ratio==null||!Number.isFinite(p.volume)||!Number.isFinite(p.ratio)||p.volume<0||p.ratio<0)return []
    const text=Math.round(p.ratio)+'%',w=text.length*7+8
    if(w>width)return []
    const barHeight=Math.max(0,Math.min(height,p.volume/maximum*height))
    const y=barHeight>=22?plot.bottom-barHeight/2:plot.bottom-barHeight-9
    return [{key:p.key,index:i,text,width:w,x:Math.max(plot.left+w/2,Math.min(plot.right-w/2,plot.left+(i+.5)*step)),y:Math.max(plot.top+7,Math.min(plot.bottom-7,y))}]
  })
  const stride=Math.max(1,Math.ceil((Math.max(0,...candidates.map(p=>p.width))+4)/step))
  const chosen:VolumeLabel[]=[]
  const active=candidates.find(p=>p.key===selected)
  if(active)chosen.push(active)
  for(const p of candidates){
    if(p===active||p.index%stride!==0)continue
    // Use horizontal clearance even at different heights: stable, readable labels.
    if(chosen.every(q=>Math.abs(p.x-q.x)>=(p.width+q.width)/2+4))chosen.push(p)
  }
  return chosen.sort((a,b)=>a.index-b.index)
}
