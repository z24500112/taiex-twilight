const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {join,dirname}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {expect}=require('playwright/test')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {pointerAway}=require('./pine-pointer-away.cjs')
const {observations}=require('./pine-taiwan-signed-volume.cjs')
const {measureStrokes}=require('../../scripts/pine-stroke-pixels.cjs')
const {strokeDifferences}=require('../../scripts/pine-stroke-comparison.mjs')

async function verifyStrokeWorkspace(browser,base,cookie,renderedBuild) {
  const fixture='pine-tv-taiwan-strokes-20261129.json', raw=await input(fixture), spec=JSON.parse(raw)
  const source=(await verified(spec.source)).toString('utf8')
  const prices=JSON.parse(gunzipSync(await verified(spec.market))).instruments.find(s=>s.symbol==='2330').bars
  const ref=spec.captures.find(c=>c.id==='2330-1D'), rows=await observations(ref,spec.titles)
  const expected=rows.at(-1).values.slice(4)
  const native=spec.images.find(i=>i.id==='day-medium')
  const reference=measureStrokes(await verified(native),spec.strokes)
  const output=process.env.PINE_STROKE_RECEIPT
  const report={fixture,fixture_sha256:sha(raw),reference:native.sha256,charts:[]}
  for(const backend of ['canvas2d','webgl2']) {
    const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1.5})
    try {
      await context.addCookies(cookie)
      await context.addInitScript(mode=>{
        const original=HTMLCanvasElement.prototype.getContext
        const active=new WeakMap()
        window.strokeRenderers=active
        HTMLCanvasElement.prototype.getContext=function(name,...args){
          if(mode==='canvas2d'&&name==='webgl2')return null
          const value=original.call(this,name,...args)
          if(value)active.set(this,name)
          return value
        }
      },backend)
      const page=await context.newPage()
      const errors=[]
      page.on('pageerror',error=>errors.push(error.message))
      await page.route(url=>url.pathname==='/api/v1/prices/2330'&&url.searchParams.get('volume_basis')==='twse_non_block',route=>{
        assert.equal(new URL(route.request().url()).searchParams.get('end'),spec.through)
        return route.fulfill({json:{items:prices}})
      })
      await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
      await page.getByRole('button',{name:'進階分析',exact:true}).click()
      const dialog=page.getByRole('dialog',{name:'進階分析',exact:true}), canvas=dialog.locator('.pine-canvas')
      const editor=dialog.getByRole('textbox',{name:'Pine Script 原始碼'})
      await editor.fill(source)
      await dialog.getByRole('button',{name:'套用到圖表'}).click()
      const title=canvas.getByText('TW v6 stroke widths',{exact:true})
      const legend=title.locator('xpath=../..').locator('span[dir="ltr"]')
      await legend.nth(expected.length-1).waitFor({state:'attached',timeout:20000})
      const values=(await legend.allTextContents()).map(s=>s==='∅'?null:Number(s.replaceAll(',','').replace('−','-')))
      assert.deepEqual(values,expected)
      assert.equal(await editor.inputValue(),source)
      const label=await title.boundingBox(), bounds=await canvas.boundingBox()
      await page.mouse.move(bounds.x+bounds.width*.65,label.y+label.height+10)
      await canvas.locator('button[data-role="maximize"]:visible').click()
      await pointerAway(page,canvas)
      const types=await canvas.locator('canvas').evaluateAll(cs=>cs.map(el=>window.strokeRenderers.get(el)))
      const actual=types.includes('webgl2')?'webgl2':'canvas2d'
      assert.equal(actual,backend,'Requested chart renderer unavailable')
      // The study fades in on the canvas after maximizing. Wait for the
      // reference-colored solid lines before measuring any widths or gaps.
      let png,measured
      try {
        await expect(async()=>{
          png=await canvas.screenshot({animations:'disabled'})
          measured=measureStrokes(png,spec.strokes)
        }).toPass({timeout:10000,intervals:[100,250,500]})
      } finally {
        if(output&&png)await writeFile(join(dirname(output),'strokes-'+backend+'.png'),png)
      }
      assert.deepEqual(errors,[],backend)
      const capture={backend,id:ref.id,csv_sha256:ref.csv_sha256,values,png_sha256:sha(png),measured,
        differences:strokeDifferences(measured,reference,spec.strokes)}
      Object.assign(report,await renderedBuild(page))
      report.charts.push(capture)
      console.log('Pine stock strokes',backend,capture.differences.length)
    } finally {await context.close()}
  }
  if(output)await writeFile(output,JSON.stringify(report)+'\n')
  for(const c of report.charts)assert.deepEqual(c.differences,[],c.backend)
}
module.exports={verifyStrokeWorkspace}
