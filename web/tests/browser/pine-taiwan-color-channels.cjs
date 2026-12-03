const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync,gzipSync} = require('node:zlib')
const {expect} = require('playwright/test')
const {input,sha,verified} = require('./pine-taiwan-market.cjs')
const {frames,storeBars} = require('./pine-taiwan-adjusted-weeks.cjs')
const {pineMessages} = require('./pine-logs.cjs')

async function captureColorChannels(browser,base,cookies,renderedBuild) {
  const fixture='pine-tv-taiwan-color-channels-20261203.json'
  const manifest=await input(fixture), spec=JSON.parse(manifest)
  const prices={file:'pine-site-taiwan-trade-minutes-20261203-workspace.json.gz',sha256:'d7646978ee09184e10109f465c8b08fddfdd9754b715bccef101e862e90585d7'}
  const stockPage=JSON.parse(gunzipSync(await verified(prices)))
  assert.deepEqual(stockPage.inputs,spec.siteInputs)
  assert.equal(stockPage.through,spec.through)
  const sources={}
  for(const [key,ref] of Object.entries(spec.sources))sources[key]=String(await verified(ref))
  const output={fixture,fixture_sha256:sha(manifest),prices,inputs:spec.siteInputs,through:spec.through,cases:{}}
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const day=t=>new Date(t+8*3600000).toISOString().slice(0,10)
  for(const code of ['2330','3321']){
    const ctx=await browser.newContext({viewport:{width:1440,height:900}})
    await ctx.addCookies(cookies)
    const feed=createPineFeed(spec.through,async url=>{
      const response=await ctx.request.get(base+'/api/v1'+url)
      assert.ok(response.ok(),url+' HTTP '+response.status())
      return response.json()
    })
    try{
      const page=await ctx.newPage(),errors=[]
      let messages=[]
      page.on('console',msg=>{const text=msg.text();if(/P[CXAO]6\|/.test(text))messages.push({text})})
      page.on('pageerror',e=>errors.push(e.message))
      await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+spec.through)
      const open=page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(el=>el.nextElementSibling?.textContent),'加入自選')
      await open.click()
      const panel=page.getByRole('dialog',{name:'進階分析'}),editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      const symbol='TWSE_DLY:'+code, selector=panel.getByRole('combobox',{name:'Pine 主圖代號'})
      await expect(selector).toHaveValue('TWSE:'+code)
      await selector.selectOption(symbol)
      await expect(selector).toHaveValue(symbol)
      const error=panel.getByRole('alert')
      for(const [key,source] of Object.entries(sources)){
        const captures=spec.captures.filter(c=>c.source===key&&c.symbol===symbol)
        if(!captures.length)continue
        await panel.getByRole('button',{name:frames['1D'],exact:true}).click()
        await editor.fill(source)
        messages=[]
        await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
        for(const tf of new Set(captures.map(c=>c.timeframe))){
          if(tf!=='1D'){
            messages=[]
            await panel.getByRole('button',{name:frames[tf],exact:true}).click()
          }
          // The archived HTTP snapshot encodes missing numeric fields as JSON null.
          const bars=storeBars(await feed.loadRange({symbol,timeframe:tf},{})).map(row=>row.map(v=>Number.isNaN(v)?null:v))
          const saved=stockPage.charts[code+'/'+tf].bars
          assert.equal(bars.length,saved.length,code+'/'+tf+' stock-page bar count')
          for(let i=0;i<bars.length;i++)assert.deepEqual(bars[i],saved[i],code+'/'+tf+' input at '+saved[i][0])
          const eligible=bars.filter(b=>day(b[0])>=(/^\d+$/.test(tf)?spec.minuteWindowStart:spec.verificationStart)&&day(b[0])<=spec.through)
          const count=key==='channels'?eligible.length:captures.find(c=>c.timeframe===tf).rows
          const prefix=spec.sources[key].tag+'|'+symbol+'|'+tf+'|'
          const read=()=>pineMessages(messages,new RegExp('^'+prefix.replaceAll('|','\\|')))
          await expect.poll(async()=>{
            if(await error.count())throw Error(await error.innerText())
            return read().length
          },{timeout:90000,message:key+' '+code+'/'+tf}).toBeGreaterThanOrEqual(count)
          const logs=read().slice(-count), hostTime=row=>Number(row.split('|')[3].split(',')[0])
          if(key==='channels')assert.deepEqual(logs.map(hostTime),eligible.map(b=>b[0]))
          else assert.ok(logs.every(l=>hostTime(l)===bars.at(-1)[0]))
          assert.equal(await editor.inputValue(),source)
          output.cases[[key,code,tf].join('/')]=logs
        }
        console.log(code,key,[...new Set(captures.map(c=>c.timeframe))].length+' charts')
      }
      const build=await renderedBuild(page)
      if(output.build)assert.deepEqual(output.build,build)
      output.build=build
      assert.deepEqual(errors,[])
    }finally{feed.destroy();await ctx.close()}
  }
  const raw=Buffer.from(JSON.stringify(output)),dest=process.env.PINE_COLOR_WORKSPACE_RECEIPT
  if(dest)await writeFile(dest,gzipSync(raw,{level:9}))
  else assert.equal(sha(raw),sha(gunzipSync(await input(process.env.PINE_COLOR_REFERENCE??'pine-site-taiwan-color-channels-20261203-workspace.json.gz'))))
}

module.exports={captureColorChannels}
