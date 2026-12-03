const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gzipSync,gunzipSync} = require('node:zlib')
const {expect} = require('playwright/test')
const {input,sha,verified} = require('./pine-taiwan-market.cjs')
const {pineMessages} = require('./pine-logs.cjs')
const {frames,storeBars} = require('./pine-taiwan-adjusted-weeks.cjs')

function endsAt(logs,time) {
  const last=logs.at(-1)?.split('|')
  if(!last || Number(last[3].split(',')[0])!==time || last[5]!=='3321')return false
  return Number(last[7])+(last[8]?last[8].split(';').length:0)===Number(last[6])
}

async function captureDepth(panel,editor,messages,bars,chartTicker) {
  const fixture='pine-tv-taiwan-minute-request-depth-20261203.json', bytes=await input(fixture)
  const spec=JSON.parse(bytes), cases={}
  for(const [key,s] of Object.entries(spec.sources)){
    assert.equal(sha(s.text),s.sha256)
    await panel.getByRole('button',{name:frames['1D'],exact:true}).click()
    await editor.fill(s.text)
    await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
    for(const tf of ['1D','1']){
      if(tf==='1')await panel.getByRole('button',{name:frames[tf],exact:true}).click()
      const match=new RegExp('^TD6\\|'+key+'\\|'+chartTicker+'\\|'+tf+'\\|')
      const read=()=>pineMessages(messages,match)
      const end=bars['2330/'+tf].bars.at(-1)[0]
      await expect.poll(async()=>{
        const diagnostic=panel.getByRole('alert')
        if(await diagnostic.count())throw Error(await diagnostic.innerText())
        const row=read().at(-1)?.split('|')
        return row && Number(row[4].split(',')[0])===end && row[4].split(',').at(-1)===row[5].split(',')[1]
      },{timeout:45000,message:key+'/'+tf}).toBe(true)
      assert.equal(await editor.inputValue(),s.text)
      cases[key+'/'+tf]=read()
    }
  }
  return {fixture,fixture_sha256:sha(bytes),cases}
}

async function captureTradeMinutes(browser,base,cookies,renderedBuild) {
  const fixture='pine-tv-taiwan-trade-minutes-20261203.json'
  const bytes=await input(fixture), spec=JSON.parse(bytes)
  const source=String(await verified(spec.source))
  await verified(spec.siteInputs)
  const {createPineFeed}=await import('../../src/pine-feed.ts')
  const result={fixture,fixture_sha256:sha(bytes),source:spec.source,inputs:spec.siteInputs,through:spec.through,
    verificationStart:spec.verificationStart,charts:{}}
  for(const code of ['2330','3321']){
    const ctx=await browser.newContext({viewport:{width:1440,height:900}})
    await ctx.addCookies(cookies)
    const feed=createPineFeed(spec.through,async path=>{
      const response=await ctx.request.get(base+'/api/v1'+path)
      assert.ok(response.ok(),path+' HTTP '+response.status())
      return response.json()
    })
    try{
      const page=await ctx.newPage(), messages=[], errors=[]
      page.on('console',message=>{if(/T[MD]6\|/.test(message.text()))messages.push({text:message.text()})})
      page.on('pageerror',error=>errors.push(error.message))
      await page.goto(base+'/?symbol='+code+'&mode=daily&date_mode=fixed&date='+spec.through)
      const open=page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(el=>el.nextElementSibling?.textContent),'加入自選')
      await open.click()
      const panel=page.getByRole('dialog',{name:'進階分析'}), editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      const chartTicker=(process.env.PINE_TRADE_BASELINE?'TWSE:':'TWSE_DLY:')+code
      if(!process.env.PINE_TRADE_BASELINE){
        const selector=panel.getByRole('combobox',{name:'Pine 主圖代號'})
        await expect(selector).toHaveValue('TWSE:'+code)
        await selector.selectOption(chartTicker)
        await expect(selector).toHaveValue(chartTicker)
      }
      const error=panel.getByRole('alert'), applied=panel.getByRole('button',{name:'移除 TW v6 trade minutes',exact:true})
      await editor.fill(source)
      await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
      await applied.or(error).first().waitFor({timeout:60000})
      if(await error.count())throw Error(code+': '+await error.innerText())
      const captures=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+code)
      for(const {timeframe:tf,csv_sha256} of captures.slice(0,-1)){
        if(tf!=='1D')await panel.getByRole('button',{name:frames[tf],exact:true}).click()
        const series=await feed.loadRange({symbol:chartTicker,timeframe:tf},{})
        const bars=storeBars(series), match=new RegExp('^TM6\\|'+chartTicker+'\\|'+tf+'\\|')
        const read=()=>pineMessages(messages,match)
        await expect.poll(async()=>{
          if(await error.count())throw Error(code+'/'+tf+': '+await error.innerText())
          return endsAt(read(),bars.at(-1)[0])
        },{timeout:65000,message:code+'/'+tf+' complete stock page logs'}).toBe(true)
        const logs=read()
        assert.equal(await editor.inputValue(),source)
        result.charts[code+'/'+tf]={csv_sha256,bars,gapsBefore:series.filter(b=>b.gapBefore).map(b=>b.time),logs}
        console.log(code+'/'+tf,bars.length,'bars',logs.length,'log entries')
      }
      if(code==='2330' && !process.env.PINE_TRADE_BASELINE){
        result.depth=await captureDepth(panel,editor,messages,result.charts,chartTicker)
      }
      const build=await renderedBuild(page)
      if(result.build)assert.deepEqual(result.build,build)
      result.build=build
      assert.deepEqual(errors,[])
    }finally{feed.destroy();await ctx.close()}
  }
  const bytesOut=Buffer.from(JSON.stringify(result))
  const destination=process.env.PINE_TRADE_WORKSPACE_RECEIPT
  if(process.env.PINE_TRADE_BASELINE || !destination){
    const capture=process.env.PINE_TRADE_BASELINE?'workspace-before':'workspace'
    const saved=gunzipSync(await input('pine-site-taiwan-trade-minutes-20261203-'+capture+'.json.gz'))
    assert.equal(sha(bytesOut),sha(saved),'stock-page build, inputs or outputs differ from the saved '+capture)
  }
  if(destination)await writeFile(destination,gzipSync(bytesOut,{level:9}))
}

module.exports={captureTradeMinutes}
