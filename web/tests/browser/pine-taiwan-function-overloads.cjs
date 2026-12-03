const assert = require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {messagesFromCSV,pineMessages}=require('./pine-logs.cjs')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const {quarterlySiteFeed,unpack}=require('./pine-taiwan-quarterly-sources.cjs')
const {fields,calls,observations}=require('./pine-function-logs.cjs')

const functionFixture='pine-tv-taiwan-function-history-20261203.json'
const methodFixture='pine-tv-taiwan-method-dispatch-20261203.json'
const hourlyFixture='pine-tv-taiwan-function-history-20261203-hourly.json'

function comparison(expected,model,tag,market,inputBars,pure){
  if(model.status!=='model')return {status:model.status,diagnostic:model.message}
  const lines=pineMessages(model.logs,new RegExp('^'+tag+'\\|')),actual=observations(lines,tag,market,false)
  const plot=new Map((model.plots['Host close']??[]).map(p=>[p.time,p.value]))
  const stats={},mismatches=[],compared=[],excluded=[],inputDifferences=[]
  let samePrefix=true, checks=0,missing=0
  for(const [i,[time,row]] of [...expected].entries()){
    const bar=inputBars[i]
    const unequal=!bar?['absent']:bar.forming||bar.missing?[bar.forming?'forming':'missing']:fields.filter(f=>row.bar[f]!==bar[f])
    if(unequal.length){inputDifferences.push({time,fields:unequal,site:bar?Object.fromEntries(fields.map(f=>[f,bar[f]])):null});samePrefix=false}
    if(calls[tag]?!samePrefix:unequal.length){excluded.push(time);continue}
    compared.push(time)
    const got=actual.get(time)
    const observed=got?.values??new Map()
    function check(key,expectedValue,actualValue){
      const s=stats[key]??={checks:0,missing:0,firstValid:null,differences:0}
      s.checks++;checks++
      if(expectedValue==='na'){s.missing++;missing++}
      else if(expectedValue!==undefined)s.firstValid??=time
      if(expectedValue!==actualValue){
        s.differences++
        mismatches.push({time,field:key,native:expectedValue??null,site:actualValue??null})
      }
    }
    check('plot(close)',row.bar.close,plot.get(time))
    for(const f of fields)check('host.'+f,row.bar[f],got?.bar[f])
    for(const key of new Set([...row.values.keys(),...observed.keys()]))check(key,row.values.get(key),observed.get(key))
  }
  const extra=[...actual.keys()].filter(t=>!expected.has(t))
  if(pure)assert.equal(compared.length,expected.size)
  return {status:model.status,rows:actual.size,checks,missing,compared,excluded,inputDifferences,stats,mismatches,extra,log_sha256:sha(JSON.stringify(lines))}
}

async function nativeFixtures(fixture){
  assert.ok([functionFixture,methodFixture].includes(fixture))
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const fixtureHash=sha(bytes),archive=await unpack(spec.exports)
  if(fixture===methodFixture)return {spec,fixtureHash,archive,captures:spec.captures}
  const repeated=await input(hourlyFixture),hourly=JSON.parse(repeated)
  assert.deepEqual(hourly.fixture,{file:fixture,sha256:fixtureHash})
  for(const key of ['layout','url','chart','timezone','session','adjustment','through','calcBarsCount'])assert.equal(hourly[key],spec[key])
  Object.assign(archive,await unpack(hourly.exports))
  return {spec,archive,captures:[...spec.captures,...hourly.captures],fixtureHash,hourlyRef:{file:hourlyFixture,sha256:sha(repeated)}}
}

async function main(){
  const [dist,output,study='functions']=process.argv.slice(2)
  assert.ok(dist&&output&&['functions','methods'].includes(study),'Usage: pine-taiwan-function-overloads.cjs PREVIEW REPORT [functions|methods]')
  const fixture=study==='methods'?methodFixture:functionFixture
  const {spec,archive,captures,fixtureHash,hourlyRef}=await nativeFixtures(fixture)
  const site=JSON.parse(await verified(spec.site)),base=JSON.parse(await verified(site.native))
  const {feed}=await quarterlySiteFeed(base,site)
  const sources=Object.fromEntries(await Promise.all(Object.entries(spec.sources).map(async([tag,source])=>[tag,String(await verified(source))])))
  const report={fixture,fixture_sha256:fixtureHash,hourly:hourlyRef,site:spec.site,through:spec.through,verificationStart:spec.verificationStart,cases:[]}
  try{
    await withPineBrowser(dist,async(page,worker)=>{
      report.runtime_sha256=worker
      const symbolInfo=await feed.lookupSymbolInfo(spec.chart)
      const unique=new Set()
      for(const c of captures){
        const csv=archive[c.csv_sha256]
        assert.equal(sha(csv),c.csv_sha256)
        if(unique.has(c.csv_sha256))continue
        unique.add(c.csv_sha256)
        const lines=messagesFromCSV(csv)
        assert.ok(lines.every(s=>s.startsWith(c.tag+'|'+spec.chart+'|'+c.timeframe+'|')))
        const market={symbol:spec.chart,timeframe:c.timeframe,session:spec.session,symbolInfo}
        const expected=observations(lines,c.tag,market,true)
        assert.equal(expected.size,c.rows)
        const bars=[...expected.values()].map(r=>r.bar), siteBars=await feed.loadRange(market,{})
        assert.ok(bars.every(b=>{const d=new Date(b.time+28800000).toISOString().slice(0,10);return d>=spec.verificationStart && d<=spec.through}))
        const run=input=>executeChart(page,sources[c.tag],input,market,false,['Host close'],[],[],'static',{},[],{logs:true,fullDiagnostic:true})
        const native=comparison(expected,await run(bars),c.tag,market,bars,true)
        const siteResult=comparison(expected,await run(siteBars),c.tag,market,siteBars.slice(-spec.calcBarsCount),false)
        const entry={tag:c.tag,timeframe:c.timeframe,csv_sha256:c.csv_sha256,rows:c.rows,native,site:siteResult}
        report.cases.push(entry)
        console.log(c.tag,c.timeframe,native.mismatches?.length??native.diagnostic,siteResult.checks,siteResult.mismatches?.length??siteResult.diagnostic)
      }
    })
  }finally{feed.destroy()}
  await writeFile(output,JSON.stringify(report,null,2)+'\n')
  if(report.cases.some(c=>[c.native,c.site].some(r=>r.status!=='model'||r.mismatches.length||r.extra.length)))process.exitCode=1
}
async function verifyFunctionHistoryWorkspace(browser,base,cookies,renderedBuild,reference,output){
  const {expect}=require('playwright/test')
  const replay=JSON.parse(await readFile(reference))
  const fixture=replay.fixture
  const {spec,archive,fixtureHash,hourlyRef}=await nativeFixtures(fixture)
  assert.equal(replay.fixture_sha256,fixtureHash)
  assert.deepEqual(replay.hourly,hourlyRef)
  const labels={'1D':'日 K','1W':'週 K','1M':'月 K','1':'1 分','5':'5 分','10':'10 分','15':'15 分','30':'30 分','60':'60 分'}
  const charts=[]
  let build
  for(const [tag,ref] of Object.entries(spec.sources)){
    const source=String(await verified(ref))
    const context=await browser.newContext({viewport:{width:1440,height:900}})
    try{
      await context.addCookies(cookies)
      const page=await context.newPage(), logs=[], errors=[]
      page.on('console',m=>logs.push({text:m.text()}))
      page.on('pageerror',e=>errors.push(e.message))
      await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+spec.through)
      const open=page.getByRole('button',{name:'進階分析',exact:true})
      assert.equal(await open.evaluate(b=>b.nextElementSibling.textContent),'加入自選')
      await open.click()
      const panel=page.getByRole('dialog',{name:'進階分析',exact:true})
      await panel.getByText('分析截止 '+spec.through,{exact:true}).waitFor()
      const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
      await editor.fill(source)
      await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
      let displayedFrame='1D'
      for(const c of replay.cases.filter(c=>c.tag===tag)){
        assert.equal(c.site.status,'model')
        if(c.timeframe!==displayedFrame)await panel.getByRole('button',{name:labels[c.timeframe],exact:true}).click()
        displayedFrame=c.timeframe
        const prefix=tag+'|TWSE:2330|'+c.timeframe+'|'
        const comparable=new Set(c.site.compared)
        const matched=lines=>lines.filter(m=>comparable.has(Number(m.split('|')[3])))
        const csv=archive[c.csv_sha256]
        assert.equal(sha(csv),c.csv_sha256)
        const expectedNative=matched(messagesFromCSV(csv))
        assert.equal(expectedNative.length,comparable.size)
        function observation(){
          const rows=pineMessages(logs,new RegExp('^'+tag+'\\|')).filter(m=>m.startsWith(prefix)).slice(-c.site.rows)
          const normalized=rows.map(m=>m.replace('|TWSE:2330|','|'+spec.chart+'|'))
          const common=matched(normalized)
          return {rows:rows.length,sha256:sha(JSON.stringify(normalized)),matchedRows:common.length,matched_sha256:sha(JSON.stringify(common))}
        }
        await expect.poll(observation,{timeout:30000,message:tag+' '+c.timeframe}).toEqual({rows:c.site.rows,sha256:c.site.log_sha256,
          matchedRows:comparable.size,matched_sha256:sha(JSON.stringify(expectedNative))})
        assert.equal(await editor.inputValue(),source)
        charts.push({tag,timeframe:c.timeframe,source_sha256:ref.sha256,native_csv_sha256:c.csv_sha256,...observation()})
      }
      assert.deepEqual(errors,[])
      const rendered=await renderedBuild(page)
      if(build)assert.deepEqual(rendered,build)
      build=rendered
    }finally{await context.close()}
  }
  assert.equal(build.runtime_sha256,replay.runtime_sha256)
  await writeFile(output,JSON.stringify({fixture,fixture_sha256:fixtureHash,hourly:hourlyRef,site:spec.site,through:spec.through,
    verificationStart:spec.verificationStart,siteChart:'TWSE:2330',nativeChart:spec.chart,...build,charts},null,2)+'\n')
}

module.exports={verifyFunctionHistoryWorkspace}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
