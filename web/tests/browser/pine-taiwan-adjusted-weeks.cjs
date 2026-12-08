const assert = require('node:assert/strict')
const {readFile,writeFile} = require('node:fs/promises')
const {basename} = require('node:path')
const {gzipSync,gunzipSync} = require('node:zlib')
const {expect} = require('playwright/test')
const {input,sha,verified} = require('./pine-taiwan-market.cjs')
const {pineMessages} = require('./pine-logs.cjs')
const {executeChart,withPineBrowser} = require('./pine-test-browser.cjs')

const priceFields = ['time','closeTime','open','high','low','close','volume']
const frames = {'1D':'日 K','1W':'週 K','1M':'月 K','1':'1 分','5':'5 分','10':'10 分','15':'15 分','30':'30 分','60':'60 分'}
const storeBars = bars => bars.map(b=>[...priceFields.map(f=>b[f]),b.forming?'forming':b.missing?'missing':null])
const contract = ()=>import('../../scripts/pine-adjusted-weeks.mjs')

async function captureWorkspace(browser,base,cookies,renderedBuild,out,closedWindows=false) {
  const {fixture:weeksFixture,day,ticker}=await contract()
  const fixture=closedWindows?'pine-tv-taiwan-closed-windows-20261203.json':weeksFixture
  const tag=closedWindows?'CE6':'CW6'
  const raw = await input(fixture), spec = JSON.parse(raw), fileSource = await verified(spec.source)
  await verified(spec.siteInputs)
  const record = {fixture,fixture_sha256:sha(raw),inputs:spec.siteInputs,source_sha256:spec.source.sha256,
    verificationStart:spec.verificationStart,through:spec.through,charts:{},sources:{},symbolInfo:{}}
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const boundsOut=!closedWindows && process.env.PINE_WEEK_BOUNDS_RECEIPT
  const boundsFile='pine-tv-taiwan-week-replay-20261203.json'
  const replaySpec=boundsOut && JSON.parse(await input(boundsFile))
  const replayEditor=boundsOut && (await import('../../scripts/pine-week-replay.mjs')).replayEditorText
  const source=boundsOut?replayEditor(fileSource,'values',replaySpec):String(fileSource)
  const boundsSource=replaySpec && replayEditor(await verified(replaySpec.sources.bounds),'bounds',replaySpec)
  const boundsRows={}
  for (const id of ['2330','3321']) {
    const context = await browser.newContext({viewport:{width:1440,height:900}})
    await context.addCookies(cookies)
    const feed = createPineFeed(spec.through,async url=>{
      const response = await context.request.get(base+'/api/v1'+url)
      assert.ok(response.ok(),url+' HTTP '+response.status())
      return response.json()
    })
    try{
      const chart = 'TWSE:'+id
      record.symbolInfo[chart]=await feed.lookupSymbolInfo(chart)
      const symbols = id==='3321'?[ticker('none'),ticker('splits')]:[chart]
      for(const symbol of symbols)for(const timeframe of ['1D','1W']){
        record.sources[symbol+'|'+timeframe]=storeBars(await feed.loadRange({symbol,timeframe},{}))
      }
      const page = await context.newPage(), messages=[], errors=[]
      page.on('console',m=>{if(m.text().includes(tag+'|') || boundsOut && m.text().includes('WB6|'))messages.push({text:m.text()})})
      page.on('pageerror',e=>errors.push(e.message))
      await page.goto(base+'/?symbol='+id+'&mode=daily&date_mode=fixed&date='+spec.through)
      const open=page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(el=>el.nextElementSibling?.textContent),'加入自選')
      await open.click()
      const panel=page.getByRole('dialog',{name:'進階分析'})
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      await editor.fill(source)
      await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
      if(closedWindows){
        const applied=panel.getByRole('button',{name:'移除 TW v6 closed request windows',exact:true})
        const diagnostic=panel.getByRole('alert')
        await applied.or(diagnostic).first().waitFor({timeout:60000})
        if(await diagnostic.count())throw Error(id+' initial stock page: '+await diagnostic.innerText())
      }
      const cohort=spec.captures.filter(c=>c.symbol==='TWSE_DLY:'+id)
      assert.equal(cohort[0].timeframe,'1D')
      assert.equal(cohort[0].csv_sha256,cohort.at(-1).csv_sha256)
      for(const c of cohort.slice(0,-1)){
        const frame=c.timeframe
        if(frame!=='1D')await panel.getByRole('button',{name:frames[frame],exact:true}).click()
        const bars=storeBars(await feed.loadRange({symbol:chart,timeframe:frame},{}))
        const times=bars.slice(-spec.calcBarsCount).filter((b,i,all)=>day(b[0])>=spec.verificationStart &&
          (closedWindows ? day(b[1])<=spec.through || i===all.length-1 : day(b[1])<=spec.through && b[7]!=='forming')).map(b=>b[0])
        assert.ok(times.length)
        const pattern=new RegExp('^'+tag+'\\|TWSE:'+id+'\\|'+frame+'\\|')
        const read=()=>pineMessages(messages,pattern).slice(-times.length)
        const dates=()=>read().map(l=>Number(l.split('|')[3].split(',')[0]))
        await expect.poll(()=>sha(JSON.stringify(dates())),{timeout:60000,message:id+'/'+frame+' stock page logs'}).toBe(sha(JSON.stringify(times)))
        assert.equal(await editor.inputValue(),source)
        record.charts[id+'/'+frame]={bars,logs:read(),csv_sha256:c.csv_sha256}
      }
      if(boundsSource){
        await editor.fill(boundsSource)
        await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
        await panel.getByRole('button',{name:'移除 TW v6 replay request bounds',exact:true}).waitFor()
        for(const {timeframe:frame} of cohort.slice(0,-1)){
          await panel.getByRole('button',{name:frames[frame],exact:true}).click()
          const key=id+'/'+frame, chart=record.charts[key]
          const last=chart.bars.slice(-3).map(bar=>bar[0])
          const prefix=new RegExp('^WB6\\|TWSE:'+id+'\\|'+frame+'\\|')
          const read=()=>pineMessages(messages,prefix).slice(-3)
          await expect.poll(()=>read().map(line=>Number(line.split('|')[3].split(',')[0])),{timeout:60000,message:key+' request bounds'}).toEqual(last)
          assert.equal(await editor.inputValue(),boundsSource)
          boundsRows[key]={bounds:read(),rows:chart.logs.length,logs_sha256:sha(JSON.stringify(chart.logs))}
        }
        console.log(id+' request bounds matched all chart timestamps')
      }
      const build=await renderedBuild(page)
      if(record.build)assert.deepEqual(record.build,build)
      record.build=build
      assert.deepEqual(errors,[])
    }finally{feed.destroy();await context.close()}
  }
  const serialized=JSON.stringify(record)
  if(boundsOut){
    // The request bounds are read on the stock page the current build measured.
    const prior=JSON.parse(gunzipSync(await input('pine-site-taiwan-adjusted-weeks-20261208-workspace.json.gz')))
    for(const [key,chart] of Object.entries(record.charts)){
      assert.equal(sha(JSON.stringify(chart)),sha(JSON.stringify(prior.charts[key])),key+' stock-page inputs and values')
    }
    assert.equal(sha(JSON.stringify({...record,build:prior.build})),sha(JSON.stringify(prior)),'stock-page snapshot')
    await writeFile(boundsOut,JSON.stringify({fixture:boundsFile,fixture_sha256:sha(await input(boundsFile)),editor_sha256:{values:sha(source),bounds:sha(boundsSource)},
      ...record.build,charts:boundsRows},null,2)+'\n')
  }else if(out)await writeFile(out,gzipSync(serialized,{level:9}))
  else {
    const current='pine-site-taiwan-trade-minutes-20261203-'+(closedWindows?'closed':'weeks')+'-workspace.json.gz'
    const earlier=closedWindows?'pine-site-taiwan-closed-windows-20261203-workspace.json.gz':'pine-site-taiwan-adjusted-weeks-20261203-workspace.json.gz'
    const captures=await Promise.all([current,earlier].map(async file=>gunzipSync(await input(file))))
    assert.ok(captures.some(stored=>sha(stored)===sha(serialized)),'stock-page build, inputs or outputs differ from the saved captures')
  }
}

const titles=['TSMC weekly SMA 20','United printed weekly SMA 20']
async function reference() {
  const {fixture,nativeCases}=await contract()
  const bytes=await input(fixture), spec=JSON.parse(bytes)
  const source=String(await verified(spec.source)), archive=JSON.parse(gunzipSync(await verified(spec.exports)))
  return {spec,source,cases:nativeCases(spec,archive),fixture_sha256:sha(bytes)}
}

const chartBar=a=>({...Object.fromEntries(priceFields.map((f,i)=>[f,a[i]??NaN])),forming:a[7]==='forming',missing:a[7]==='missing'})
function workerFeeds(sources,info) {
  return Object.entries(sources).flatMap(([key,values])=>{
    const [symbol,timeframe]=key.split('|'),base=symbol.startsWith('=')?JSON.parse(symbol.slice(1)).symbol:symbol
    const bars=values.map(chartBar), symbolInfo=info[base]
    return [...new Set([symbol,symbol.replace(',"session":"regular"','')])].map(id=>({
      symbol:id,timeframe,bars,symbolInfo:{...symbolInfo,tickerid:id}
    }))
  })
}

async function replay() {
  const {fixture,nativeSources}=await contract()
  const [dist,workspace,out,mode]=process.argv.slice(2)
  assert.ok(dist&&workspace&&out&&['before','after'].includes(mode),'PREVIEW WORKSPACE.json.gz RESULT.json.gz before|after')
  const ref=await reference(), bytes=await readFile(workspace), site=JSON.parse(gunzipSync(bytes))
  const calendar=JSON.parse(await verified(ref.spec.site.calendar))
  const calendars=Object.groupBy(calendar,d=>d.date.slice(0,4))
  assert.equal(site.fixture_sha256,ref.fixture_sha256)
  const result={fixture,fixture_sha256:ref.fixture_sha256,workspace:{file:basename(workspace),sha256:sha(bytes)},outputs:{}}
  const native=workerFeeds(nativeSources(ref.cases),site.symbolInfo), independent=workerFeeds(site.sources,site.symbolInfo)
  await withPineBrowser(dist,async(page,hash)=>{
    result.runtime_sha256=hash
    if(mode==='after')assert.equal(hash,site.build.runtime_sha256)
    for(const [key,{c,rows}] of ref.cases){
      const symbol=c.symbol.replace('TWSE_DLY:','TWSE:'), chart=site.charts[key]
      const run=async(bars,feeds,tickerid)=>{
        const market={symbol:tickerid,timeframe:c.timeframe,session:ref.spec.session,
          symbolInfo:{...site.symbolInfo[symbol],tickerid,prefix:tickerid.split(':')[0]}}
        const model=await executeChart(page,ref.source,bars.map(chartBar),market,false,titles,feeds,[],'static',{},[],{logs:true,calendars,fullDiagnostic:true})
        assert.equal(model.status,'model',key+' '+(model.message??model.status))
        return {logs:pineMessages(model.logs,/^CW6\|/),
          plots:titles.map(title=>(model.plots[title]??[]).map(p=>[p.time,p.value]))}
      }
      const control=await run(rows.map(r=>r.numbers[0]),native,c.symbol)
      const local=await run(chart.bars,independent,symbol)
      if(mode==='after'){
        assert.equal(local.logs.length,chart.logs.length,key+' stock page/worker row count')
        const different=local.logs.findIndex((line,i)=>line!==chart.logs[i])
        if(different>=0)assert.equal(local.logs[different],chart.logs[different],key+' stock page/worker row '+different)
      }
      result.outputs[key]={control,site:local}
      console.log(key,control.logs.length,local.logs.length)
    }
  })
  await writeFile(out,gzipSync(JSON.stringify(result),{level:9}))
}

module.exports={captureWorkspace,chartBar,workerFeeds,frames,storeBars}
if(require.main===module)replay().catch(e=>{console.error(e);process.exitCode=1})
