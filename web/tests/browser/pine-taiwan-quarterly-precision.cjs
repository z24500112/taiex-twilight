const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {input,sha,verified}=require('./pine-taiwan-market.cjs')
const {pineMessages,messagesFromCSV}=require('./pine-logs.cjs')
const {withPineBrowser,executeChart}=require('./pine-test-browser.cjs')
const {quarterlySiteFeed,exposeQuarterlyFeed,unpack}=require('./pine-taiwan-quarterly-sources.cjs')

const nativeFile='pine-tv-taiwan-quarterly-precision-20261203.json'
const siteFile='pine-site-taiwan-quarterly-source-20261203.json'
const hostFields=['time','closeTime','open','high','low','close','volume']
const observable=['value','fractionalResidual']
const day=time=>new Date(Number(time)+8*3600_000).toISOString().slice(0,10)
const id=row=>row[4]
const eventKey=row=>[row[3],row[10],row[11]].join('|')
const recs=(rows,tag)=>rows.filter(row=>row[0]===tag)

function entries(rows,key){
  const result=new Map(rows.map(r=>[key(r),r]))
  assert.equal(result.size,rows.length,'duplicate log entry')
  return result
}

function comparePair(result,symbol,time,expected,actual){
  assert.equal(expected.length,2)
  assert.equal(actual.length,2)
  result.checks+=2
  for(const [i,name] of observable.entries())if(expected[i]!==actual[i])
    result.differences.push({symbol,date:day(time),time:Number(time),field:name,native:expected[i],site:actual[i]})
}

function compareHistory(expected,actual,eligible,scope){
  const output={series:[],checks:0,differences:[]}, site=entries(actual,id)
  assert.equal(expected.length,8)
  for(const row of expected){
    const match=site.get(id(row))
    assert.ok(eligible.has(+row[3]),'unverified final chart bar')
    assert.deepEqual(match?.slice(0,5),row.slice(0,5))
    const points=s=>s ? s.split(';').map(p=>p.split('~')) : []
    const local=entries(points(match[5]),p=>p[0])
    const native=points(row[5]), dates=entries(native,p=>p[0])
    const first=local.size?Math.min(...Array.from(local.keys(),Number)):null
    const series={symbol:id(row),firstSiteDate:first===null?null:day(first),matchedDates:[],beforeSiteStart:[],missing:[],extra:[]}
    for(const [time,n] of dates){
      const date=day(time)
      assert.ok(date>=scope.verificationStart && date<=scope.through)
      const s=local.get(time)
      if(!s){
        if(first!==null && +time<first)series.beforeSiteStart.push(date)
        else series.missing.push(date)
        continue
      }
      series.matchedDates.push(date)
      comparePair(output,id(row),time,n.slice(1),s.slice(1))
    }
    for(const time of local.keys())if(!dates.has(time))series.extra.push(day(time))
    output.series.push(series)
  }
  return output
}

function compareEvents(expected,actual,bars,scope,firstSourceTimes){
  const site=entries(actual,eventKey), native=entries(expected,eventKey)
  const output={matchingHosts:[],excludedHosts:[],matchedEvents:0,beforeSiteStart:[],missing:[],extra:[],checks:0,differences:[]}
  const matches=new Set(), excluded=new Map()
  for(const [key,row] of native){
    const time=Number(row[3]), bar=bars.get(time), date=day(time)
    assert.ok(date>=scope.verificationStart && date<=scope.through)
    const reason=!bar?'missing site chart bar':bar.forming?'forming site chart bar':
      hostFields.find((field,i)=>bar[field]!==Number(row[3+i]))
    if(reason){excluded.set(time,reason);continue}
    matches.add(time)
    const found=site.get(key)
    if(!found){
      const first=firstSourceTimes.get(row[10]+' '+row[11])
      if(first!==undefined && bar.closeTime<=first)output.beforeSiteStart.push(key)
      else output.missing.push(key)
      continue
    }
    assert.deepEqual(found.slice(0,12),row.slice(0,12))
    output.matchedEvents++
    comparePair(output,row[10]+' '+row[11],time,row[12].split('~'),found[12].split('~'))
  }
  for(const key of site.keys())if(!native.has(key))output.extra.push(key)
  output.matchingHosts=[...matches]
  output.excludedHosts=[...excluded].map(([time,reason])=>({time,reason}))
  return output
}

async function main(){
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist&&out,'Usage: pine-taiwan-quarterly-precision.cjs PREVIEW REPORT')
  const raw=await input(nativeFile), ref=JSON.parse(raw)
  const base=JSON.parse(await verified(ref.previous)), siteBytes=await input(siteFile), site=JSON.parse(siteBytes)
  assert.deepEqual(site.native,ref.previous)
  const source=String(await verified(ref.source)), logs=await unpack(ref.exports)
  const {feed,controls,queries,read}=await quarterlySiteFeed(base,site)
  const {loadPineEventDataset}=await import('../../src/pine-events.ts')
  const events=await Promise.all(queries.map(async q=>({kind:'financial',ticker:q.ticker,field:q.field,period:q.period,
    dataset:await loadPineEventDataset('financial',q.ticker,q.field,q.period,ref.through,read)})))
  const firstSourceTimes=new Map(events.map(e=>[e.ticker+' '+e.field,e.dataset.items[0]?.time]))
  const report={native:{file:nativeFile,sha256:sha(raw)},site:{file:siteFile,sha256:sha(siteBytes)},
    source:ref.source,verificationStart:ref.verificationStart,through:ref.through,cases:[]}
  try{
    await withPineBrowser(dist,async(page,worker)=>{
      report.runtime_sha256=worker
      await exposeQuarterlyFeed(page,feed)
      const symbolInfo=await feed.lookupSymbolInfo(ref.chart), seen=new Set()
      for(const c of ref.captures){
        const csv=logs[c.csv_sha256]
        assert.equal(sha(csv),c.csv_sha256)
        if(c.tag!=='QP' || seen.has(c.csv_sha256))continue
        seen.add(c.csv_sha256)
        const native=messagesFromCSV(csv).map(m=>m.split('|'))
        assert.ok(native.every(r=>r[1]===ref.chart && r[2]===c.timeframe))
        const cfg={symbol:ref.chart,timeframe:c.timeframe,symbolInfo,session:ref.session}
        const bars=await feed.loadRange(cfg,{})
        const model=await executeChart(page,source,bars,cfg,false,['Host close'],[],events,'static',{},[],
          {hostData:true,logs:true,fullDiagnostic:true})
        const result={timeframe:c.timeframe,csv_sha256:c.csv_sha256,status:model.status,firstSiteHost:bars[0]?.time}
        if(model.status==='model'){
          const messages=pineMessages(model.logs,/^QP[CRF]\|/), actual=messages.map(m=>m.split('|'))
          result.siteRows=messages.length
          result.siteLogs_sha256=sha(JSON.stringify(messages))
          const eligible=new Set(controls.results.find(r=>r.timeframe===c.timeframe).matchedClosedBarTimes)
          const constants=recs(native,'QPC')[0], received=recs(actual,'QPC')
          assert.equal(received.length,1)
          assert.ok(eligible.has(+constants[3]))
          assert.deepEqual(received[0].slice(0,4),constants.slice(0,4))
          result.literals={checks:0,differences:[]}
          for(let i=4;i<constants.length;i++)comparePair(result.literals,'literal '+(i-3),constants[3],
            constants[i].split('~'),received[0][i].split('~'))
          result.sources=compareHistory(recs(native,'QPR'),recs(actual,'QPR'),eligible,ref)
          result.financial=compareEvents(recs(native,'QPF'),recs(actual,'QPF'),entries(bars,b=>b.time),ref,firstSourceTimes)
        }else result.diagnostic=model.message
        report.cases.push(result)
        console.log(c.timeframe,result.status,result.diagnostic??[result.sources.checks,result.sources.differences.length,
          result.financial.checks,result.financial.differences.length,result.financial.missing.length])
      }
    })
  }finally{feed.destroy()}
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  if(report.cases.some(c=>c.status!=='model' || c.literals.differences.length || c.sources.differences.length ||
    c.sources.series.some(s=>s.missing.length||s.extra.length) || c.financial.differences.length || c.financial.missing.length ||
    c.financial.extra.length))process.exitCode=1
}

async function verifyPrecisionWorkspace(browser,base,cookies,renderedBuild,reference,output){
  const {readFile}=require('node:fs/promises')
  const {expect}=require('playwright/test')
  const raw=await input(nativeFile), ref=JSON.parse(raw), replay=JSON.parse(await readFile(reference))
  assert.deepEqual(replay.native,{file:nativeFile,sha256:sha(raw)})
  const source=String(await verified(ref.source)), site=JSON.parse(await verified(replay.site))
  const api=await unpack(site.api)
  const context=await browser.newContext({viewport:{width:1440,height:900}})
  try{
    await context.addCookies(cookies)
    const page=await context.newPage(), logs=[], errors=[], responses=[]
    page.on('console',m=>logs.push({text:m.text()}))
    page.on('pageerror',e=>errors.push(e.message))
    page.on('response',r=>{if(r.url().startsWith(base+'/api/v1/pine-data/'))responses.push(r)})
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+ref.through)
    const open=page.getByRole('button',{name:'進階分析',exact:true})
    assert.equal(await open.evaluate(b=>b.nextElementSibling.textContent),'加入自選')
    await open.click()
    const panel=page.getByRole('dialog',{name:'進階分析',exact:true})
    const editor=panel.getByRole('textbox',{name:'Pine Script 原始碼'})
    await panel.getByText('分析截止 '+ref.through,{exact:true}).waitFor()
    await editor.fill(source)
    await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
    const charts=[]
    for(const [frame,label] of [['1D','日 K'],['1W','週 K'],['1M','月 K']]){
      if(frame!=='1D')await panel.getByRole('button',{name:label,exact:true}).click()
      const expected=replay.cases.find(c=>c.timeframe===frame)
      assert.equal(expected.status,'model')
      const rows=()=>pineMessages(logs,/^QP[CRF]\|/).map(m=>m.split('|')).filter(r=>r[2]===frame)
      await expect.poll(()=>rows().length,{timeout:35000}).toBeGreaterThanOrEqual(expected.siteRows)
      const actual=rows().slice(-expected.siteRows)
      assert.ok(actual.every(r=>r[1]==='TWSE:2330'))
      const normalized=actual.map(r=>[r[0],ref.chart,...r.slice(2)].join('|'))
      assert.equal(sha(JSON.stringify(normalized)),expected.siteLogs_sha256,frame)
      assert.equal(await editor.inputValue(),source)
      charts.push({timeframe:frame,siteRows:actual.length,native_csv_sha256:expected.csv_sha256,
        siteLogs_sha256:sha(JSON.stringify(actual.map(r=>r.join('|')))),normalizedLogs_sha256:expected.siteLogs_sha256})
    }
    const matched=new Set()
    for(const response of responses){
      const url=new URL(response.url()), ticker=decodeURIComponent(url.pathname.split('/').pop())
      const q=api.find(q=>q.ticker===ticker && q.field===url.searchParams.get('field') && q.period===url.searchParams.get('period') && q.end===url.searchParams.get('end'))
      assert.ok(q && q.status===response.status(),response.url())
      assert.deepEqual(await response.json(),q.body)
      matched.add(ticker+' '+q.field)
    }
    assert.equal(matched.size,8)
    assert.deepEqual(errors,[])
    const build=await renderedBuild(page)
    assert.equal(build.runtime_sha256,replay.runtime_sha256)
    await writeFile(output,JSON.stringify({native:replay.native,site:replay.site,source:ref.source,through:ref.through,verificationStart:ref.verificationStart,
      nativeChart:ref.chart,siteChart:'TWSE:2330',...build,charts,api:[...matched].sort()},null,2)+'\n')
  }finally{await context.close()}
}

module.exports={verifyPrecisionWorkspace}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
