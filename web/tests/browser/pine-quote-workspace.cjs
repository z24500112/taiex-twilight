const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {dirname,join}=require('node:path')
const {expect}=require('playwright/test')
const {quoteReferences,nativeBars}=require('./pine-taiwan-table-cells.cjs')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {pointerAway}=require('./pine-pointer-away.cjs')
const {gunzipSync}=require('node:zlib')
const {measureTable,compareTable,blueTableCell}=require('../../scripts/pine-table-pixels.cjs')

async function withStockTable(browser,base,cookie,ref,backend,viewport,verify) {
    const {spec,source,responses}=ref
    const context=await browser.newContext({viewport,deviceScaleFactor:1.5})
    try {
      await context.addCookies(cookie)
      await context.addInitScript(mode=>{
        const get=HTMLCanvasElement.prototype.getContext
        window.quoteCanvasTypes=new WeakMap()
        HTMLCanvasElement.prototype.getContext=function(name,...args){
          if(name==='webgl2'&&mode==='canvas2d')return null
          const ctx=get.call(this,name,...args)
          if(ctx)window.quoteCanvasTypes.set(this,name)
          return ctx
        }
      },backend)
      const page=await context.newPage(), errors=[]
      page.setDefaultTimeout(15000)
      page.on('pageerror',error=>errors.push(error.message))
      await page.route(url=>url.pathname.startsWith('/api/v1/'),route=>{
        const url=new URL(route.request().url()),path=url.pathname.slice('/api/v1'.length)+url.search
        if(Object.hasOwn(responses,path))return route.fulfill({json:responses[path]})
        return route.fallback()
      })
      await page.goto(base+'/?symbol=6488&mode=daily&date_mode=fixed&date='+spec.through)
      await page.getByRole('button',{name:'進階分析',exact:true}).click()
      const workspace=page.getByRole('dialog',{name:'進階分析',exact:true})
      const editor=workspace.getByRole('textbox',{name:'Pine Script 原始碼'})
      const canvas=workspace.locator('.pine-canvas')
      await workspace.getByRole('button',{name:'1 分',exact:true}).click()
      await editor.fill(source)
      await workspace.getByRole('button',{name:'套用到圖表',exact:true}).click()
      const study=workspace.locator('.pine-studies').getByText(spec.script,{exact:true}).locator('..')
      await study.waitFor()
      const types=await canvas.locator('canvas').evaluateAll(es=>es.map(el=>window.quoteCanvasTypes.get(el)))
      assert.equal(types.includes('webgl2')?'webgl2':'canvas2d',backend)
      await verify({page,canvas,study,settings:page.locator('.vela-ind-dialog')})
      assert.equal(await editor.inputValue(),source)
      assert.deepEqual(errors,[])
    } finally { await context.close() }
}

async function verifyQuoteWorkspace(browser,base,cookie,renderedBuild,observe=false) {
  const references=await quoteReferences()
  const {fixture,fixture_sha256,spec,csv}=references
  const report={fixture,fixture_sha256,charts:[]},output=process.env.PINE_QUOTE_RECEIPT
  for(const backend of ['canvas2d','webgl2']){
    await withStockTable(browser,base,cookie,references,backend,{width:1440,height:850},async ({page,canvas,study,settings})=>{
      const outputForBackend=[]
      for(const image of spec.images.filter(image=>image.id.startsWith('otc-'))){
        const ref=spec.captures[image.capture],[mode]=ref.inputs
        const logged=nativeBars(csv[ref.csv_sha256],ref).messages.at(-1).split('|')
        if(mode!=='Setters'){
          await study.getByRole('button',{name:'調整參數',exact:true}).click()
          await settings.getByLabel('Cell updates',{exact:true}).click()
          await page.getByRole('option',{name:mode,exact:true}).click()
          await settings.getByRole('button',{name:'確定',exact:true}).click()
        }
        await pointerAway(page,canvas)
        const expected=measureTable(await verified(image))
        let bytes,measured
        try {
          await expect(async()=>{
            bytes=await canvas.screenshot({animations:'disabled'})
            measured=measureTable(bytes)
            assert.equal(measured.priceColor,expected.priceColor)
          }).toPass({timeout:12000,intervals:[150,300]})
        } finally {
          if(output&&bytes)await writeFile(join(dirname(output),'quote-'+backend+'-'+image.id+'.png'),bytes)
        }
        // Pointer coordinates use CSS pixels, while the screenshots use device pixels.
        const bounds=await canvas.boundingBox(),scale=await page.evaluate(()=>devicePixelRatio)
        const col=measured.boxes.symbol,row=measured.boxes.description
        const x=bounds.x+(col.x+col.w/2)/scale, y=bounds.y+(row.y+row.h/2)/scale
        const text=ref.symbol+' close '+logged[14]
        const tooltip=page.getByText(text,{exact:true})
        // First establish the neighboring cell's tooltip. Both modes without
        // a price tooltip must clear a visible tooltip when the pointer moves.
        await page.mouse.move(bounds.x+(row.x+row.w/2)/scale,y)
        await expect(tooltip).toBeVisible({timeout:5000})
        await page.mouse.move(x,y)
        if(image.priceCellTooltip===null)await expect(tooltip).toBeHidden({timeout:5000})
        else await expect(tooltip).toBeVisible({timeout:5000})
        const actualTooltip=await tooltip.isVisible()?await tooltip.innerText():null
        const item={id:image.id,backend,reference:image.sha256,price:logged[14],shares:logged[15],
          png_sha256:sha(bytes),measured,differences:compareTable(measured,expected,ref.inputs),actualTooltip}
        assert.equal(actualTooltip,image.priceCellTooltip)
        outputForBackend.push(item)
        console.log(backend,mode,item.differences.map(d=>d.name).join(',')||'matched')
      }
      assert.equal(outputForBackend[0].measured.grid_sha256,outputForBackend[1].measured.grid_sha256)
      assert.equal(outputForBackend[0].measured.grid_sha256,outputForBackend[3].measured.grid_sha256)
      report.charts.push(...outputForBackend)
      Object.assign(report,await renderedBuild(page))
    })
  }
  if(output)await writeFile(output,JSON.stringify(report)+'\n')
  if(!observe)for(const v of report.charts)assert.deepEqual(v.differences,[],v.id+' '+v.backend)
}

async function verifyTableIndexWorkspace(browser,base,cookie,renderedBuild) {
  const refs=await quoteReferences()
  const fixture='pine-tv-taiwan-table-indices-20261202.json', raw=await input(fixture),spec=JSON.parse(raw)
  const native=JSON.parse(gunzipSync(await verified(spec.observations)))
  const source=native.attempts.find(row=>row.id==='missing-row-bg').source
  const script=source.match(/indicator\("([^"]+)"/)[1]
  const report={fixture,fixture_sha256:sha(raw),charts:[]},output=process.env.PINE_TABLE_INDEX_RECEIPT
  await withStockTable(browser,base,cookie,{...refs,source,spec:{...refs.spec,script}},'canvas2d',
    {width:1280,height:900},async ({page,study})=>{
      const workspace=page.getByRole('dialog',{name:'進階分析',exact:true})
      const editor=workspace.getByRole('textbox',{name:'Pine Script 原始碼'})
      const apply=workspace.getByRole('button',{name:'套用到圖表',exact:true})
      for (const id of ['early-row','early-col','na-high-row']) {
        const entry=native.attempts.find(row=>row.id===id), expected=native.confirmed.find(row=>row.id===id)
        await editor.fill(entry.source)
        await apply.click()
        const alert=workspace.getByRole('alert').filter({hasText:expected.msg})
        await expect(alert).toContainText(expected.code)
        for (const frame of expected.stack) await expect(alert).toContainText(frame)
        assert.equal(await editor.inputValue(),entry.source)
      }
      await editor.fill(source)
      await apply.click()
      await expect(workspace.getByRole('alert').filter({hasText:'RE10040'})).toBeHidden()
      await expect(study).toBeVisible()
    })
  for (const backend of ['canvas2d','webgl2']) {
    const controls={}
    for (const id of ['origin-bg','inside-bg','missing-col-bg','missing-row-bg','skip-bg']) {
      const image=spec.images.find(row=>row.id===id),expected=blueTableCell(await verified(image),true)
      const source=native.attempts.find(row=>row.id===id).source
      const script=source.match(/indicator\("([^"]+)"/)[1]
      await withStockTable(browser,base,cookie,{...refs,source,spec:{...refs.spec,script}},backend,
        {width:1280,height:900},async ({page,canvas})=>{
          await pointerAway(page,canvas)
          let bytes,cell
          await expect(async()=>{
            bytes=await canvas.screenshot({animations:'disabled'})
            cell=blueTableCell(bytes)
            assert.equal(!!cell,!!expected)
            if(cell)assert.ok(cell.w>=20 && cell.h>=10)
            // The table can be there ahead of the volume and the zoom.
            await page.waitForTimeout(400)
            assert.ok(bytes.equals(await canvas.screenshot({animations:'disabled'})),'the chart is still settling')
          }).toPass({timeout:12000,intervals:[200,350]})
          if(output)await writeFile(join(dirname(output),'indices-'+backend+'-'+id+'.png'),bytes)
          if(id==='origin-bg'||id==='inside-bg')controls[id]={expected,cell}
          else if(id.startsWith('missing-')){
            assert.deepEqual(expected,controls['origin-bg'].expected)
            assert.deepEqual(cell,controls['origin-bg'].cell)
          }
          report.charts.push({backend,id,reference:image.sha256,png_sha256:sha(bytes),native:expected,site:cell})
          Object.assign(report,await renderedBuild(page))
        })
    }
    for(const side of ['expected','cell']){
      const a=controls['origin-bg'][side],b=controls['inside-bg'][side]
      assert.ok(a.x+a.w<=b.x && a.y+a.h<b.y)
    }
  }
  if(output)await writeFile(output,JSON.stringify(report)+'\n')
}

module.exports={verifyQuoteWorkspace,withStockTable,verifyTableIndexWorkspace}
