const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync,gzipSync} = require('node:zlib')
const {expect} = require('playwright/test')
const {input,sha,verified} = require('./pine-taiwan-market.cjs')
const {frames,storeBars} = require('./pine-taiwan-adjusted-weeks.cjs')
const {pineMessages} = require('./pine-logs.cjs')

async function captureGroupedFills(browser,base,cookies,renderedBuild) {
  const fixture='pine-tv-taiwan-oca-fills-20261203.json'
  const manifest=await input(fixture),spec=JSON.parse(manifest)
  const source=String(await verified(spec.source))
  const prices=JSON.parse(gunzipSync(await verified(spec.prices)))
  assert.deepEqual(prices.inputs,spec.siteInputs)
  const output={fixture,fixture_sha256:sha(manifest),prices:spec.prices,through:spec.through,cases:{}}
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const date=stamp=>new Date(stamp+8*3600000).toISOString().slice(0,10)
  for(const code of ['2330','3321']){
    const ctx=await browser.newContext({viewport:{width:1440,height:900}})
    await ctx.addCookies(cookies)
    const feed=createPineFeed(spec.through,async path=>{
      const response=await ctx.request.get(base+'/api/v1'+path)
      assert.ok(response.ok(),path+' HTTP '+response.status())
      return response.json()
    })
    try{
      const page=await ctx.newPage(),errors=[]
      let messages=[]
      page.on('pageerror',e=>errors.push(e.message))
      page.on('console',entry=>{const text=entry.text();if(text.includes('OG6|'))messages.push({text})})
      await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+spec.through)
      const open=page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(el=>el.nextElementSibling?.textContent),'加入自選')
      await open.click()
      const panel=page.getByRole('dialog',{name:'進階分析'})
      const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      const symbol='TWSE_DLY:'+code
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      await panel.getByRole('combobox',{name:'Pine 主圖代號'}).selectOption(symbol)
      await editor.fill(source)
      await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
      for(const frame of new Set(spec.captures.filter(c=>c.symbol===symbol).map(c=>c.frame))){
        if(frame!=='1D'){
          messages=[]
          await panel.getByRole('button',{name:frames[frame],exact:true}).click()
        }
        const key=code+'/'+frame
        const bars=storeBars(await feed.loadRange({symbol,timeframe:frame},{})).map(b=>b.map(v=>Number.isNaN(v)?null:v))
        assert.deepEqual(bars,prices.charts[key].bars,key+' stock page price inputs')
        const start=/^\d+$/.test(frame)?spec.minuteWindowStart:spec.verificationStart
        const expected=bars.filter(b=>date(b[0])>=start&&date(b[0])<=spec.through)
        const read=()=>pineMessages(messages,new RegExp('^OG6\\|'+symbol+'\\|'+frame+'\\|'))
        await expect.poll(async()=>{
          const alert=panel.getByRole('alert')
          if(await alert.count())throw Error(await alert.innerText())
          return read().length
        },{timeout:120000,message:key+' strategy run'}).toBeGreaterThanOrEqual(expected.length)
        const logs=read().slice(-expected.length)
        assert.deepEqual(logs.map(s=>Number(s.split('|')[3].split(',')[0])),expected.map(b=>b[0]))
        assert.equal(await editor.inputValue(),source)
        const ledger=panel.getByRole('region',{name:'TW v6 grouped order fills交易明細'})
        await ledger.locator('h3 small').waitFor({timeout:60000})
        const rows=await ledger.locator('tbody tr').evaluateAll(tr=>tr.map(r=>[...r.cells].map(c=>c.textContent)))
        assert.equal(Number((await ledger.locator('h3 small').innerText()).match(/\d+/)[0]),rows.length)
        assert.ok(rows.length>0 && rows.every(row=>row.length===12))
        output.cases[key]={logs,rows}
        console.log(key,logs.length+' bars',rows.length+' trades')
      }
      const build=await renderedBuild(page)
      if(output.build)assert.deepEqual(output.build,build)
      output.build=build
      assert.deepEqual(errors,[])
    }finally{feed.destroy();await ctx.close()}
  }
  const raw=Buffer.from(JSON.stringify(output)),file=process.env.PINE_OCA_WORKSPACE_RECEIPT
  if(file)await writeFile(file,gzipSync(raw,{level:9}))
  else assert.equal(sha(raw),sha(gunzipSync(await input('pine-site-taiwan-oca-fills-20261203-workspace.json.gz'))))
}

module.exports={captureGroupedFills}
