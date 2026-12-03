const assert=require('node:assert/strict')
const path=require('node:path')
const {readFile,writeFile}=require('node:fs/promises')
const {gunzipSync}=require('node:zlib')
const {expect}=require('playwright/test')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {observations}=require('./pine-taiwan-signed-volume.cjs')

async function verifyFootprintWorkspace(browser,base,cookie,renderedBuild) {
  const fixture='pine-tv-taiwan-footprint-rows-20261129.json',raw=await input(fixture),spec=JSON.parse(raw)
  const captures=JSON.parse(await verified(spec.marketFixture)),stocks=new Map()
  for(const [code,ref] of Object.entries(captures.sites)){
    const stock=JSON.parse(gunzipSync(await verified(ref))).instruments.find(s=>s.symbol===code)
    const response=JSON.parse(gunzipSync(await verified(captures.minuteSources[code].endpoint)))
    stocks.set(code,{stock,minutes:response.minutes})
  }
  const report=JSON.parse(await readFile(path.join(__dirname,'../../../reports/pine-taiwan-footprint-rows.json')))
  const calendar=JSON.parse(await verified(captures.calendar))
  const tape=JSON.parse(await verified(report.tapeReceipt))
  assert.equal(tape.through,spec.through)
  const context=await browser.newContext({viewport:{width:1600,height:1000}})
  try{
    await context.addCookies(cookie)
    const page=await context.newPage(),errors=[],reads=new Set()
    page.on('pageerror',e=>errors.push(e.message))
    // Replay the saved site responses through the authenticated stock page.
    // The daily window contains the script's 36 bars plus 12 warm-up bars.
    await page.route(url=>url.pathname.startsWith('/api/v1/'),async route=>{
      const url=new URL(route.request().url()),q=url.searchParams
      const [,resource,code,sub]=decodeURIComponent(url.pathname).replace('/api/v1','').split('/')
      const entry=stocks.get(code)
      const done=json=>route.fulfill({json})
      if(resource==='instruments'&&entry&&q.get('date')===spec.through){
        const {bars,adjustments,...listing}=entry.stock
        return done(listing)
      }
      if(resource==='prices'&&entry&&q.get('volume_basis')==='twse_non_block'){
        assert.equal(q.get('end'),spec.through)
        return done({items:entry.stock.bars.slice(-48)})
      }
      if(resource==='pine-calendar')return done({items:calendar.filter(d=>d.date>=q.get('from')&&d.date<=q.get('to'))})
      if(resource==='realtime'&&code==='candles'&&stocks.has(sub)&&q.get('date')){
        const date=q.get('date'),minutes=stocks.get(sub).minutes
        assert.ok(date<=spec.through,date)
        if(url.pathname.endsWith('/date')){
          const earlier=minutes['1'].filter(r=>r.date<=date)
          return done({date:earlier.at(-1)?.date??null})
        }
        if(q.get('include_closing_auction')==='false'){
          const tf=q.get('interval'),rows=minutes[tf]
          assert.ok(rows,tf)
          reads.add(sub+'/'+tf)
          const start=new Date(Date.parse(date+'T00:00:00Z')-90*86400000).toISOString().slice(0,10)
          return done({items:rows.filter(r=>r.date>=start&&r.date<=date)})
        }
      }
      if(resource==='pine-tape'){
        assert.equal(q.get('group'),'dates')
        assert.ok(tape.result.some(r=>'TWSE:'+r.symbol===code&&r.records===0),code)
        reads.add(code+'/seconds')
        return done({items:[]})
      }
      return route.continue()
    })
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
    await page.getByRole('button',{name:'進階分析',exact:true}).click()
    const work=page.getByRole('dialog',{name:'進階分析'}),editor=work.getByRole('textbox',{name:'Pine Script 原始碼'})
    const study=title=>work.locator('.pine-studies').getByText(title,{exact:true}).locator('..')
    const source=async name=>{
      const code=(await verified(spec.sources[name])).toString('utf8')
      await editor.fill(code)
      await work.getByRole('button',{name:'套用到圖表'}).click()
      await expect(editor).toHaveValue(code)
    }
    const direct='TW v6 footprint price rows', peer='TW v6 peer daily footprint'
    const width=async n=>{
      await study(direct).getByRole('button',{name:'調整參數'}).click()
      const dialog=page.locator('.vela-ind-dialog'),field=dialog.getByLabel('Ticks per price row',{exact:true})
      await field.fill(String(n))
      await field.press('Tab')
      await dialog.getByRole('button',{name:'確定',exact:true}).click()
    }
    const receipt={fixture,fixture_sha256:sha(raw),charts:[]}
    const check=async(id,title)=>{
      const ref=spec.captures.find(c=>c.id===id),titles=spec.titles[ref.source]
      const rows=await observations(ref,titles),row=rows.at(-1),lane=report.cases.find(c=>c.id===id).site
      const expected=titles.map((t,i)=>{
        const change=lane.columns[t].changes?.find(d=>d[0]===rows.length-1)
        const actual=change?change[1]:row.values[i]
        return actual==null?null:Number(actual.toFixed(6))
      })
      const legend=work.locator('.pine-canvas').getByText(title,{exact:true}).locator('xpath=../..').locator('span[dir="ltr"]')
      const view=async()=>(await legend.allTextContents()).map(v=>v.trim()==='∅'?null:Number(v.replaceAll(',','').replace('−','-')))
      await expect.poll(view,{timeout:20000,message:id}).toEqual(expected)
      receipt.charts.push({id,csv_sha256:ref.csv_sha256,time:row.bar.time,values:await view()})
    }
    await source('chart')
    await width(1)
    await check('chart-2330-1D-1',direct)
    await width(3)
    await check('chart-2330-1D-3',direct)
    await work.getByRole('button',{name:'30 分',exact:true}).click()
    await check('chart-2330-30-3',direct)
    await source('peer')
    await check('peer-2330-30-3',peer)
    receipt.reads=[...reads].sort()
    assert.ok(['2330/1','2317/1','2330/30','TWSE:2330/seconds'].every(s=>reads.has(s)))
    assert.deepEqual(errors,[])
    Object.assign(receipt,await renderedBuild(page))
    if(process.env.PINE_FOOTPRINT_RECEIPT)await writeFile(process.env.PINE_FOOTPRINT_RECEIPT,JSON.stringify(receipt)+'\n')
    console.log('Taiwan v6 footprint on the stock page:',receipt.charts.length,'chart readings and widths')
  }finally{await context.close()}
}

module.exports={verifyFootprintWorkspace}
