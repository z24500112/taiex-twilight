const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {dirname,join} = require('node:path')
const {expect} = require('playwright/test')
const {verified,sha} = require('./pine-taiwan-market.cjs')
const {pointerAway} = require('./pine-pointer-away.cjs')
const {rowReferences} = require('./pine-taiwan-table-rows.cjs')
const {withStockTable} = require('./pine-quote-workspace.cjs')
const {tableTextRows,compareTextRows,tableBorderRows,compareBorderRows} = require('../../scripts/pine-table-text-pixels.cjs')

async function verifyTableRowWorkspace(browser,base,cookie,renderedBuild,observe=false) {
  const references = await rowReferences()
  const {fixture,fixture_sha256,spec} = references
  const report = {fixture,fixture_sha256,charts:[],borders:[]}, output = process.env.PINE_TABLE_ROWS_RECEIPT
  for (const backend of ['canvas2d','webgl2']) {
    for (const width of [1280,1050]) {
      await withStockTable(browser,base,cookie,references,backend,{width,height:900},async ({page,canvas,study,settings}) => {
        const images = spec.images.filter(image => image.source==='chart' && image.viewport[0]===width)
        assert.equal(images.length,3)
        for (const image of images) {
          const {sample} = spec.captures.find(ref => ref.id===image.capture)
          if (sample!=='Standard') {
            await study.getByRole('button',{name:'調整參數',exact:true}).click()
            await settings.getByLabel('Text sample',{exact:true}).click()
            await page.getByRole('option',{name:sample,exact:true}).click()
            await settings.getByRole('button',{name:'確定',exact:true}).click()
          }
          const native = tableTextRows(await verified(image))
          const scale = await page.evaluate(()=>devicePixelRatio)
          assert.equal(image.canvas[0]/image.pane[0],scale)
          // The numeric text width is 18% of the chart space between margins.
          // This independently checks the pixel scale of the native export.
          assert.ok(Math.abs(native[0][1].width-(image.pane[0]-20)*0.18*scale)<=2)
          await pointerAway(page,canvas)
          let bytes,measured
          await expect(async () => {
            bytes = await canvas.screenshot({animations:'disabled'})
            measured = tableTextRows(bytes)
            // Wait for this native input, even when identical backgrounds from
            // the preceding run are still visible while the worker finishes.
            assert.equal(measured[0][2].ink.length===0,sample==='Empty lines')
            assert.equal(measured[0][5].height>measured[0][2].height*2.5,sample==='Extended')
          }).toPass({timeout:15000,intervals:[150,300]})
          const differences = compareTextRows(measured,native,sample)
          if (output) await writeFile(join(dirname(output),'rows-'+backend+'-'+image.id+'.png'),bytes)
          report.charts.push({id:image.id,backend,sample,scale,reference:image.sha256,png_sha256:sha(bytes),measured,differences})
          console.log(backend,width,sample,differences.length+' row differences')
        }
        Object.assign(report,await renderedBuild(page))
      })
      const ref = {...references,source:references.borderSource,spec:{...spec,script:spec.borders.script}}
      const image = spec.borders.images.find(i=>i.maximized && i.viewport[0]===width)
      await withStockTable(browser,base,cookie,ref,backend,{width,height:900},async ({page,canvas})=>{
        const native = tableBorderRows(await verified(image))
        assert.equal(image.canvases[0].pixelWidth/image.canvases[0].width,await page.evaluate(()=>devicePixelRatio))
        // The stock page's expanded HTML legend covers the entire top row of
        // the first narrow table. Fold it using the normal chart control.
        const fold=canvas.getByRole('button',{name:'隱藏指標圖例',exact:true})
        if(await fold.isVisible())await fold.click()
        await pointerAway(page,canvas)
        let bytes,measured
        try {
          await expect(async ()=>{
            bytes=await canvas.screenshot({animations:'disabled'})
            measured=tableBorderRows(bytes)
          }).toPass({timeout:15000,intervals:[150,300]})
        } finally {
          if(output && bytes)await writeFile(join(dirname(output),'rows-'+backend+'-'+image.id+'.png'),bytes)
        }
        const differences = compareBorderRows(measured,native)
        report.borders.push({id:image.id,backend,reference:image.sha256,png_sha256:sha(bytes),measured,differences})
        console.log(backend,width,differences.length+' border differences')
      })
    }
  }
  if (output) await writeFile(output,JSON.stringify(report)+'\n')
  if (!observe) for (const chart of [...report.charts,...report.borders]) assert.deepEqual(chart.differences,[],chart.id+' '+chart.backend)
}

module.exports = {verifyTableRowWorkspace}
