const assert=require('node:assert/strict')
const {expect}=require('playwright/test')
const {writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {observations}=require('./pine-taiwan-signed-volume.cjs')

async function routeInputMarkets(page,spec) {
  const stocks=JSON.parse(gunzipSync(await verified(spec.market))).instruments
  const data=JSON.parse(await verified(spec.marketFixture)),calendar=JSON.parse(await verified(data.calendar))
  await page.route(url=>/^\/api\/v1\/prices\/(2330|2317)$/.test(url.pathname)&&url.searchParams.get('volume_basis')==='twse_non_block',route=>{
    const url=new URL(route.request().url())
    assert.equal(url.searchParams.get('end'),spec.through)
    return route.fulfill({json:{items:stocks.find(s=>s.symbol===url.pathname.split('/').pop()).bars}})
  })
  await page.route(url=>/^\/api\/v1\/instruments\/(2330|2317)$/.test(url.pathname)&&url.searchParams.get('date')===spec.through,route=>{
    const {bars,adjustments,...listing}=stocks.find(s=>s.symbol===new URL(route.request().url()).pathname.split('/').pop())
    return route.fulfill({json:listing})
  })
  await page.route(url=>url.pathname==='/api/v1/pine-calendar',route=>{
    const q=new URL(route.request().url()).searchParams
    return route.fulfill({json:{items:calendar.filter(d=>d.date>=q.get('from')&&d.date<=q.get('to'))}})
  })
}

async function verifyEnumWorkspace(browser,base,cookie,renderedBuild) {
  const fixture='pine-tv-taiwan-enum-inputs-20261129.json', raw=await input(fixture), spec=JSON.parse(raw)
  const source=(await verified(spec.source)).toString('utf8'), title='TW v6 enum price basis'
  const context=await browser.newContext({viewport:{width:1440,height:1000}})
  try{
    await context.addCookies(cookie)
    const page=await context.newPage(), errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await routeInputMarkets(page,spec)
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'進階分析',exact:true})
    const editor=dialog.getByRole('textbox',{name:'Pine Script 原始碼'}),apply=dialog.getByRole('button',{name:'套用到圖表'})
    await editor.fill(source)
    await apply.click()
    const study=dialog.locator('.pine-studies').getByText(title,{exact:true}).locator('..')
    const legend=dialog.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
    const readings=async()=>(await legend.allTextContents()).map(v=>v.trim()==='∅'?null:Number(v.replaceAll(',','').replace('−','-')))
    const report={fixture,fixture_sha256:sha(raw),menus:[],cases:[],diagnostics:[]}
    const cases=[spec.captures.find(c=>c.id==='default-2330-1D'),...spec.captures.filter(c=>c.id.startsWith('choice-')),
      spec.captures.find(c=>c.id==='default-2330-1D-repeat')]
    let previous=spec.menus.map(m=>m.default)
    for(const [i,ref] of cases.entries()){
      const expected=(await observations(ref,spec.titles)).at(-1).values
      await study.getByRole('button',{name:'調整參數'}).click()
      const settings=page.locator('.vela-ind-dialog')
      for(const [index,{title:label,options}] of spec.menus.entries()){
        const select=settings.getByLabel(label,{exact:true})
        if(i===0||ref.settings[index]!==previous[index]){
          assert.equal((await select.innerText()).trim(),previous[index],label)
          await select.click()
          const choices=page.locator('[role="option"]:visible')
          assert.deepEqual(await choices.allTextContents(),options)
          if(i===0)report.menus.push({title:label,options:await choices.allTextContents(),default:previous[index]})
          await page.getByRole('option',{name:ref.settings[index],exact:true}).click()
        }
      }
      await settings.getByRole('button',{name:'確定',exact:true}).click()
      // Include all fields in the wait. The renderer can briefly display the
      // previous parameter values before the remote expression is available.
      await expect.poll(readings,{timeout:20000}).toEqual(expected)
      const values=await readings()
      assert.equal(await editor.inputValue(),source)
      report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,settings:ref.settings,values})
      previous=ref.settings
    }
    for(const ref of spec.diagnostics){
      const invalid=(await verified(ref.source)).toString('utf8')
      await editor.fill(invalid)
      await apply.click()
      const message=`第 ${ref.line} 行，第 ${ref.column} 欄：${ref.message} (${ref.code})`
      const alert=dialog.getByRole('alert').filter({hasText:message})
      await alert.waitFor()
      assert.equal(await editor.inputValue(),invalid)
      assert.ok(await study.isVisible())
      report.diagnostics.push({code:ref.code,message})
    }
    Object.assign(report,await renderedBuild(page))
    assert.deepEqual(errors,[])
    if(process.env.PINE_ENUM_RECEIPT)await writeFile(process.env.PINE_ENUM_RECEIPT,JSON.stringify(report)+'\n')
    console.log('Taiwan v6 enum inputs',report.cases.length,'stock chart readings,',report.diagnostics.length,'compiler diagnostics')
  }finally{await context.close()}
}
module.exports={verifyEnumWorkspace,routeInputMarkets}
