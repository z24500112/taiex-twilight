// Coordinates, lengths and composited thickness are in device pixels. Edges
// at subpixel coordinates can include one more raster column or row.
export function strokeDifferences(captured,reference,strokes) {
  const differences=[]
  for(const s of strokes){
    const key=s.family+' '+s.width+' '+s.style
    const actual=captured?.samples?.[key],expected=reference?.samples?.[key]
    if(!actual||!expected){differences.push({key,field:'missing'});continue}
    const compare=(field,value,target,tolerance=1)=>{
      if(!Number.isFinite(value)||!Number.isFinite(target)||Math.abs(value-target)>tolerance)
        differences.push({key,field,actual:value,expected:target})
    }
    compare('thickness',actual.thickness,expected.thickness)
    const solid=s.style==='solid'||s.style==='default'&&s.family==='plot'
    if(solid){
      const base=captured.samples[s.family+' 1 solid'],nativeBase=reference.samples[s.family+' 1 solid']
      if(actual.on!==null||actual.off!==null||actual.right-actual.left<90||
         !base||Math.abs(actual.left-base.left)>s.width)differences.push({key,field:'continuous'})
      if(base&&nativeBase)compare('cap',actual.right-base.right,expected.right-nativeBase.right)
      continue
    }
    if(!(actual.cycles>=2)){differences.push({key,field:'cycles',actual:actual.cycles});continue}
    // A dash's two ends fall anywhere between pixels, so a run and its gap each count one more
    // or one less than in the reference; the length of the pattern does not.
    for(const field of ['on','off'])compare(field,actual[field],expected[field],2)
    compare('period',actual.period,expected.period)
    compare('pattern',actual.on+actual.off,actual.period)
    const shift=r=>s.family==='plot'?r.right-r.lastInk:r.firstInk-r.left
    compare('anchor',shift(actual),shift(expected))
  }
  return differences
}
