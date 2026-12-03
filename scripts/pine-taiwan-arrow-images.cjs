const assert=require('node:assert/strict')
const {createRequire}=require('node:module')
const path=require('node:path')
const {input,sha}=require('./pine-taiwan-price-sources.cjs')
const webRequire=createRequire(path.resolve(__dirname,'../web/package.json'))
const {PNG}=require(path.join(path.dirname(webRequire.resolve('playwright-core/package.json')),'lib/utilsBundle.js'))

// The native snapshot has four edge coverage levels. The color-channel
// difference discards the achromatic grid underneath translucent edges.
function coverageLevel(pixels,i,up){
  const tint=up?(pixels[i+2]-pixels[i+1])/187:(pixels[i+1]-pixels[i])/188
  return Math.max(0,Math.min(4,Math.round(tint*4)))
}

async function compareArrowImages(page,ref,run){
  const geometryPath=path.resolve(__dirname,'../web/src/pine-marker-geometry.ts')
  const bundle=webRequire('esbuild').buildSync({entryPoints:[geometryPath],bundle:true,format:'iife',globalName:'arrowScene',write:false})
  await page.evaluate(bundle.outputFiles[0].text+'\nglobalThis.drawStockArrow=arrowScene.drawPineShapeArrow;')
  const images=[]
  for(const sample of ref.images){
    const bytes=await input(sample.file)
    assert.equal(sha(bytes),sample.sha256)
    if(!sample.samples)continue
    const image=PNG.sync.read(bytes),checks=[]
    const paired=ref.group==='compactArrows'
    const upBoxes=sample.samples.filter(s=>s.title==='up tiny').map(s=>s.box)
    const downBoxes=sample.samples.filter(s=>s.title==='down tiny').map(s=>s.box)
    if(paired)assert.equal(upBoxes.length,downBoxes.length)
    for(const {title,box} of sample.samples){
      const [x,y,width,height]=box
      const [direction,size]=title.split(' ')
      const style='arrow'+direction,label=run.rendering.labels.find(l=>l.style===style&&l.pineShapeArrowSize===size)
      assert.ok(label,title)
      const native=Array.from({length:height},(_,row)=>{
        let count=0
        for(let col=0;col<width;col++){
          const i=((y+row)*image.width+x+col)*4,[r,g,b]=image.data.subarray(i,i+3)
          if(direction==='up'?r-g>40&&b-g>60:g-r>60&&b-r>65)count++
        }
        return count
      })
      assert.ok(native.every(w=>w>0)&&Math.max(...native)===width,title)
      const radius=Math.ceil(width/2)+2
      const rendered=await page.evaluate(({label,slot,scale,direction,paired,radius,height})=>{
        const canvas=document.createElement('canvas')
        canvas.width=150;canvas.height=200
        const ctx=canvas.getContext('2d')
        ctx.fillStyle='white'
        ctx.fillRect(0,0,150,200)
        ctx.scale(scale,scale)
        globalThis.drawStockArrow(ctx,75/scale,100/scale,slot/scale,label.style,label.pineShapeArrowSize,label.color)
        const pixels=ctx.getImageData(0,0,150,200).data,widths=[]
        for(let y=0;y<200;y++){
          let count=0
          for(let x=0;x<150;x++){
            const i=(y*150+x)*4,r=pixels[i],g=pixels[i+1],b=pixels[i+2]
            if(direction==='up'?r-g>40&&b-g>60:g-r>60&&b-r>65)count++
          }
          if(count)widths.push(count)
        }
        const rgba=[]
        if(paired){
          const top=100-Math.floor(height/2)-1
          const area=ctx.getImageData(75-radius,top,2*radius+1,height+2)
          rgba.push(...area.data)
        }
        return {widths,rgba}
      },{label,slot:sample.slotPixels,scale:sample.renderScale,direction,paired,radius,height})
      const actual=rendered.widths
      const actualWidth=Math.max(...actual)
      const outlineMatched=native.length===actual.length&&native.every((n,i)=>actual[i]===n)
      let coverage
      if(paired){
        const up=direction==='up',bar=(up?upBoxes:downBoxes).indexOf(box)
        const centerOf=b=>b[0]+(b[2]-1)/2
        const center=(centerOf(upBoxes[bar])+centerOf(downBoxes[bar]))/2
        assert.ok(Number.isInteger(center)&&Math.abs(centerOf(box)-center)<=0.5)
        coverage={compared:(2*radius+1)*(height+2),differences:0}
        for(let row=-1;row<=height;row++)for(let col=-radius;col<=radius;col++){
          const a=((row+1)*(2*radius+1)+col+radius)*4
          const b=((y+row)*image.width+center+col)*4
          const expected=coverageLevel(image.data,b,up),got=coverageLevel(rendered.rgba,a,up)
          if(got!==expected){
            coverage.differences++
            coverage.first??={col,row,expected,actual:got}
          }
        }
      }
      checks.push({title,height,width,actualHeight:actual.length,actualWidth,
        matchingScanlines:native.filter((n,i)=>actual[i]===n).length,
        outlineMatched,...(!outlineMatched&&{native,actual}),...(coverage&&{coverage})})
    }
    images.push({file:sample.file,slotPixels:sample.slotPixels,renderScale:sample.renderScale,checks})
  }
  return images
}
module.exports={compareArrowImages}
