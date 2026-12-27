const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {join,dirname}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {expect}=require('playwright/test')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {pointerAway}=require('./pine-pointer-away.cjs')
const {measureMarkers,measureColumns}=require('../../scripts/pine-look-pixels.cjs')
const {PNG}=require('pngjs')

// Two screenshots of a chart that has finished fading in. Since 2026-12-08
// two shots of the same still chart can differ by a level or two in a few
// anti-aliased pixels, so byte equality may never come; a fade step changes
// many pixels by far more.
function stillFrame(a,b){
  if(!a||!b)return false
  if(a.equals(b))return true
  const x=PNG.sync.read(a),y=PNG.sync.read(b)
  if(x.width!==y.width||x.height!==y.height)return false
  let changed=0
  for(let i=0;i<x.data.length;i+=4){
    let step=0
    for(let k=0;k<4;k++)step=Math.max(step,Math.abs(x.data[i+k]-y.data[i+k]))
    if(step>2)return false
    if(step)changed++
  }
  return changed<=x.width*x.height/1000
}

// The stock page draws each look probe of the TradingView captures on the
// same bars and the same number of visible bars. Every chart is saved for the
// side-by-side review; the marker and column probes are also measured in
// device pixels against the TradingView snapshots.
async function verifyLooksWorkspace(browser,base,cookie,renderedBuild) {
  const fixture='pine-tv-taiwan-v6-looks-20261206.json', raw=await input(fixture), spec=JSON.parse(raw)
  const prices=JSON.parse(gunzipSync(await verified(spec.market))).items
  assert.equal(prices.at(-1).date,spec.through)
  const output=process.env.PINE_LOOKS_RECEIPT
  const report={fixture,fixture_sha256:sha(raw),market_sha256:spec.market.sha256,charts:[]}
  const native=new Map()
  for(const ref of spec.captures)for(const image of ref.images)if(image.region){
    const bytes=await verified(image)
    native.set(ref.id+'/'+image.bars,ref.id==='marker-widths'?measureMarkers(bytes,image.region):measureColumns(bytes,image.region))
  }
  for(const backend of ['webgl2','canvas2d']) {
    const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:spec.devicePixelRatio})
    try {
      await context.addCookies(cookie)
      await context.addInitScript(mode=>{
        const original=HTMLCanvasElement.prototype.getContext
        const active=new WeakMap()
        window.lookRenderers=active
        HTMLCanvasElement.prototype.getContext=function(name,...args){
          if(mode==='canvas2d'&&name==='webgl2')return null
          // Keep the WebGL frame readable so the plot layers can be measured.
          if(name==='webgl2')args[0]={...args[0],preserveDrawingBuffer:true}
          const value=original.call(this,name,...args)
          if(value)active.set(this,name)
          return value
        }
      },backend)
      const page=await context.newPage()
      const errors=[]
      page.on('pageerror',error=>errors.push(error.message))
      await page.route(url=>url.pathname==='/api/v1/prices/2330',route=>{
        assert.equal(new URL(route.request().url()).searchParams.get('end'),spec.through)
        return route.fulfill({json:{items:prices}})
      })
      for(const ref of spec.captures)for(const image of ref.images){
        const source=(await verified({file:ref.program,sha256:ref.source_sha256})).toString('utf8')
        await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
        await page.getByRole('button',{name:'進階分析',exact:true}).click()
        const dialog=page.getByRole('dialog',{name:'進階分析',exact:true}), canvas=dialog.locator('.pine-canvas')
        await dialog.getByRole('textbox',{name:'Pine Script 原始碼'}).fill(source)
        await dialog.getByRole('button',{name:'套用到圖表'}).click()
        const title=canvas.getByText(ref.title,{exact:true})
        await title.waitFor({timeout:20000})
        // The title is there ahead of the result, whose price labels widen the
        // scale: the range is set on the finished chart.
        await page.waitForTimeout(1200)
        // The same visible bars as the TradingView snapshot: the last
        // image.bars bars through the analysis date.
        const first=prices.at(-image.bars).date, last=prices.at(-1).date
        const at=date=>Date.UTC(+date.slice(0,4),+date.slice(5,7)-1,+date.slice(8,10),1)
        await page.evaluate(range=>{
          const el=document.querySelector('.pine-canvas')
          // The workspace keeps its Vela chart in a ref: the first hook up
          // the component tree whose current value can set the visible range.
          for(let f=el[Object.keys(el).find(k=>k.startsWith('__reactFiber$'))];f;f=f.return){
            for(let s=f.memoizedState;s&&typeof s==='object'&&'memoizedState' in s;s=s.next){
              const chart=s.memoizedState?.current
              if(typeof chart?.setVisibleRange==='function'&&typeof chart?.getVisibleRange==='function'){
                chart.setVisibleRange(range,{rightMargin:true})
                return
              }
            }
          }
          throw Error('The stock chart was not found')
        },{from:at(first),to:at(last)})
        const measured=image.region!==undefined
        if(measured){
          const label=await title.boundingBox(), bounds=await canvas.boundingBox()
          await page.mouse.move(bounds.x+bounds.width*.65,label.y+label.height+10)
          await canvas.locator('button[data-role="maximize"]:visible').click()
        }
        await pointerAway(page,canvas)
        const types=await canvas.locator('canvas').evaluateAll(cs=>cs.map(el=>window.lookRenderers.get(el)))
        assert.equal(types.includes('webgl2')?'webgl2':'canvas2d',backend,'Requested chart renderer unavailable')
        // The plots fade in: wait until two screenshots in a row agree
        // (stillFrame), for up to 45 seconds on a loaded machine.
        let png,previous
        await expect(async()=>{
          png=await canvas.screenshot({animations:'disabled'})
          const settled=stillFrame(previous,png)
          previous=png
          assert.ok(settled)
          // Two alike can also be from before the plots begin to fade in.
          await page.waitForTimeout(1500)
          previous=await canvas.screenshot({animations:'disabled'})
          assert.ok(stillFrame(png,previous))
        }).toPass({timeout:45000,intervals:[250,500,750,1000]})
        const name='looks-'+ref.id+(ref.images.length>1?'-'+image.bars:'')+'-'+backend+'.png'
        if(output)await writeFile(join(dirname(output),name),png)
        const chart={id:ref.id,bars:image.bars,backend,png:name,png_sha256:sha(png)}
        if(measured){
          // Measure the plot layers' own pixels, as TradingView's snapshot
          // composes its chart canvases: a page screenshot resamples a canvas
          // that does not start on a whole device pixel.
          const layers=Buffer.from((await canvas.evaluate(root=>{
            const list=[...root.querySelectorAll('canvas')].filter(c=>c.width>0&&c.offsetParent!==null)
            const width=Math.max(...list.map(c=>c.width)),height=Math.max(...list.map(c=>c.height))
            const out=document.createElement('canvas')
            out.width=width;out.height=height
            const g=out.getContext('2d')
            // The layers are transparent over the chart's own background.
            let el=list[0]
            while(el&&['transparent','rgba(0, 0, 0, 0)'].includes(getComputedStyle(el).backgroundColor))el=el.parentElement
            g.fillStyle=el?getComputedStyle(el).backgroundColor:'#000'
            g.fillRect(0,0,width,height)
            for(const c of list)if(c.width===width&&c.height===height)g.drawImage(c,0,0)
            return out.toDataURL('image/png')
          })).split(',')[1],'base64')
          // The right half of the plot, clear of the legend, the price scale
          // (64 CSS pixels) and the time scale (28).
          const {width,height}=require('../../scripts/pine-look-pixels.cjs').size(layers), scale=spec.devicePixelRatio
          const region={x0:Math.round(width/2),x1:width-Math.ceil(70*scale),y0:0,y1:height-Math.ceil(32*scale)}
          const layerName=name.replace(/.png$/,'-layers.png')
          if(output)await writeFile(join(dirname(output),layerName),layers)
          Object.assign(chart,{layers:layerName,layers_sha256:sha(layers),region})
          chart.measured=ref.id==='marker-widths'?measureMarkers(layers,region):measureColumns(layers,region)
          chart.native=native.get(ref.id+'/'+image.bars)
        }
        report.charts.push(chart)
      }
      assert.deepEqual(errors,[],backend)
      Object.assign(report,await renderedBuild(page))
    } finally {await context.close()}
  }
  if(output)await writeFile(output,JSON.stringify(report)+'\n')
  for(const chart of report.charts.filter(c=>c.measured)){
    const {measured,native}=chart
    if(chart.id==='marker-widths'){
      assert.deepEqual(measured.crosses,native.crosses,chart.backend+' crosses')
      measured.circles.forEach((c,i)=>assert.ok(Math.abs(c.width-native.circles[i].width)<=1,chart.backend+' circle '+i))
    }else{
      // Each column fills its slot less one pixel, as TradingView's do.
      assert.deepEqual(Object.keys(measured.gaps),['1'],chart.backend+' gaps '+chart.bars)
      const widths=Object.keys(measured.widths).map(Number)
      assert.ok(widths.every(w=>w>=Math.floor(measured.pitch)-1&&w<=Math.ceil(measured.pitch)-1),chart.backend+' widths '+chart.bars)
    }
  }
  console.log('Pine stock looks',report.charts.length,'charts')
}
module.exports={verifyLooksWorkspace}
