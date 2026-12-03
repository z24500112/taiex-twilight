const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha, verified} = require('./pine-taiwan-market.cjs')
const {quoteReferences} = require('./pine-taiwan-table-cells.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {executeChart, withPineBrowser} = require('./pine-test-browser.cjs')

const nativeFile = 'pine-tv-taiwan-quarterly-source-20261203.json'
const siteFile = 'pine-site-taiwan-quarterly-source-20261203.json'
const hostColumns = ['time','closeTime','open','high','low','close','volume']
const sourceColumns = ['time','time_close','open','high','low','close','volume','close[1]','sma2','bar_index']
const windowColumns = ['time','time_close','close','close[1]','sma2','bar_index','first source time']
const taiwanDay = time => new Date(time + 8 * 3600_000).toISOString().slice(0,10)

async function unpack(ref) {
  const raw = gunzipSync(await verified(ref))
  if (ref.response_sha256) assert.equal(sha(raw),ref.response_sha256)
  return JSON.parse(raw)
}

function byKey(rows, key) {
  const map = new Map(rows.map(row => [key(row),row]))
  assert.equal(map.size,rows.length,'duplicate log key')
  return map
}

function check(result, field, date, native, site, id) {
  result.checks++
  if (native === site) return
  const group = result.differences.find(d=>d.id===id && d.field===field && d.native===native && d.site===site)
  if (group) group.dates.push(date)
  else result.differences.push({id,field,native,site:site??null,dates:[date]})
}

function compareWindow(expected, actual, bars, plots, eligible, ref, scope) {
  const key = row => [row[3],row[10],row[11]].join('|')
  const got = byKey(actual,key)
  const points = new Map(plots['Host close'].map(p=>[p.time,p.value]))
  const result = {closedHosts:[],excludedHosts:[],checks:0,differences:[]}
  const checked = new Set(), excluded = new Set()
  for (const row of expected) {
    assert.equal(row.length,20)
    const time = Number(row[3]), bar = bars.get(time), day = taiwanDay(time)
    assert.equal(row[12],String(ref.depth))
    if (day < scope.verificationStart || day > scope.through || !bar || bar.forming ||
        !hostColumns.every((k,i)=>Number(row[i+3])===bar[k])) {
      excluded.add(time)
      continue
    }
    assert.ok(eligible.has(time),'unconfirmed host '+time)
    const found = got.get(key(row)), id = row[10]+' '+row[11]
    if (!checked.has(time)) {
      checked.add(time)
      check(result,'plot(close)',time,bar.close,points.get(time),'host')
    }
    if (!found) { check(result,'log',time,'present',null,id); continue }
    assert.deepEqual(found.slice(0,13),row.slice(0,13))
    windowColumns.forEach((k,i)=>check(result,k,time,row[i+13],found[i+13],id))
  }
  result.closedHosts = [...checked]
  result.excludedHosts = [...excluded]
  return result
}

function compareHistory(expected, actual, eligible, scope) {
  const got = byKey(actual,row=>row[4])
  const result = {checks:0,differences:[],series:[]}
  for (const row of expected) {
    const id = row[4], found = got.get(id)
    assert.ok(eligible.has(Number(row[3])),'unconfirmed last closed host')
    if (!found) { check(result,'log',Number(row[3]),'present',null,id); continue }
    assert.deepEqual(found.slice(0,5),row.slice(0,5))
    check(result,'symbol metadata',Number(row[3]),row[5],found[5],id)
    const history = value => value ? value.split(';').map(r=>r.split('~')) : []
    const native = history(row[6]), local = byKey(history(found[6]),r=>r[0])
    const firstSiteTime = local.size ? Math.min(...Array.from(local.keys(),Number)) : null
    const entry = {id,firstSiteDate:firstSiteTime===null?null:taiwanDay(firstSiteTime),
      sourceDates:[],beforeSiteStart:[],missingAtSite:[],extraAtSite:[]}
    const dates = new Set(native.map(r=>r[0]))
    for (const point of native) {
      assert.equal(point.length,sourceColumns.length)
      const time = Number(point[0]), date = taiwanDay(time)
      assert.ok(date>=scope.verificationStart && date<=scope.through)
      const site = local.get(point[0])
      if (!site) {
        if (firstSiteTime!==null && time<firstSiteTime) entry.beforeSiteStart.push(date)
        else entry.missingAtSite.push(date)
        continue
      }
      entry.sourceDates.push(date)
      for (const [i,name] of sourceColumns.entries()) check(result,name,time,point[i],site[i],id)
    }
    for (const date of local.keys()) if (!dates.has(date)) entry.extraAtSite.push(taiwanDay(Number(date)))
    result.series.push(entry)
  }
  return result
}

async function quarterlySiteFeed(ref,site) {
  assert.equal(site.through,ref.through)
  assert.equal(site.verificationStart,ref.verificationStart)
  const controls = JSON.parse(await verified(ref.priorHostControls)).hostInputComparison
  const quotes = await quoteReferences()
  assert.equal(controls.otherSiteInputs.sha256,quotes.fixture_sha256)
  const markets = await unpack(controls.siteMarkets)
  const responses = new Map(Object.entries({...quotes.responses,...markets.responses}).map(([url,body])=>[url,{status:200,body}]))
  const queries=await unpack(site.api)
  for (const q of queries) {
    assert.equal(q.end,site.through)
    const query = new URLSearchParams({function:'financial',field:q.field,end:q.end,period:q.period})
    responses.set('/pine-data/'+encodeURIComponent(q.ticker)+'?'+query,q)
  }
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const read = async url=>{
    const response = responses.get(url)
    assert.ok(response,'Uncaptured site request '+url)
    if (response.status!==200) throw Object.assign(Error(response.body.error),{status:response.status})
    return response.body
  }
  return {feed:createPineFeed(ref.through,read),controls,queries,read}
}

async function exposeQuarterlyFeed(page,feed) {
  await page.exposeFunction('readPineSiteData',async(resource,[id,timeframe,range])=>{
    try {
      return {value:resource==='symbol' ? await feed.lookupSymbolInfo(id) : await feed.loadRange({symbol:id,timeframe},range??{})}
    } catch (error) {
      if (error.code==='ERR_ASSERTION') throw error
      return {error:error.message,status:error.status}
    }
  })
}

async function main() {
  const [dist,output] = process.argv.slice(2)
  assert.ok(dist && output,'Usage: pine-taiwan-quarterly-sources.cjs PREVIEW REPORT')
  const nativeRaw = await input(nativeFile), ref = JSON.parse(nativeRaw)
  const siteRaw = await input(siteFile), site = JSON.parse(siteRaw)
  assert.equal(site.native.sha256,sha(nativeRaw))
  const {feed,controls}=await quarterlySiteFeed(ref,site)
  const sources = {}
  for (const [tag,source] of Object.entries(ref.sources)) sources[tag] = String(await verified(source))
  const logs = await unpack(ref.exports)
  const report = {native:{file:nativeFile,sha256:sha(nativeRaw)},site:{file:siteFile,sha256:sha(siteRaw)},
    verificationStart:ref.verificationStart,through:ref.through,captures:ref.captures.length,cases:[]}
  try {
    await withPineBrowser(dist,async(page,worker)=>{
      report.runtime_sha256 = worker
      await exposeQuarterlyFeed(page,feed)
      const symbolInfo = await feed.lookupSymbolInfo(ref.chart)
      const seen = new Set()
      let depthKey
      for (const c of ref.captures) {
        const csv = logs[c.csv_sha256]
        assert.equal(sha(csv),c.csv_sha256)
        if (seen.has(c.csv_sha256)) continue
        seen.add(c.csv_sha256)
        const expected = messagesFromCSV(csv).map(s=>s.split('|'))
        assert.equal(expected.length,c.rows)
        assert.ok(expected.every(r=>r[0]===c.tag && r[1]===ref.chart && r[2]===c.timeframe))
        const market = {symbol:ref.chart,timeframe:c.timeframe,symbolInfo,session:ref.session}
        const bars = await feed.loadRange(market,{})
        const eligible = new Set(controls.results.find(r=>r.timeframe===c.timeframe).matchedClosedBarTimes)
        const options = {hostData:true,logs:true,inputs:true,fullDiagnostic:true}
        if (c.tag==='QW' && c.depth!==19) {
          assert.ok(depthKey)
          options.initialInputs = {[depthKey]:c.depth}
        }
        const run = await executeChart(page,sources[c.tag],bars,market,false,['Host close'],[],[],'static',{},[],options)
        if (c.tag==='QW') depthKey ??= run.inputs?.find(i=>i.title==='Source bars')?.key
        const entry = {tag:c.tag,timeframe:c.timeframe,depth:c.depth,csv_sha256:c.csv_sha256,status:run.status}
        if (run.status==='model') {
          const actual = pineMessages(run.logs,new RegExp('^'+c.tag+'\\|')).map(s=>s.split('|'))
          entry.nativeRows = expected.length
          entry.siteRows = actual.length
          Object.assign(entry,c.tag==='QW' ? compareWindow(expected,actual,byKey(bars,b=>b.time),run.plots,eligible,c,ref) :
            compareHistory(expected,actual,eligible,ref))
        } else entry.diagnostic = run.message
        report.cases.push(entry)
        console.log(c.tag,c.timeframe,c.depth,entry.status,entry.checks??entry.diagnostic,
          entry.differences?.reduce((n,d)=>n+d.dates.length,0)??'')
      }
    })
  } finally { feed.destroy() }
  const differenceCount = c => c.differences?.reduce((n,d)=>n+d.dates.length,0)
  report.windows = [19,21,24].map(depth => {
    const cases = report.cases.filter(c=>c.tag==='QW' && c.depth===depth && c.status==='model')
    return {depth,frames:cases.map(c=>c.timeframe),closedHosts:cases.reduce((n,c)=>n+c.closedHosts.length,0),
      checks:cases.reduce((n,c)=>n+c.checks,0),differences:cases.reduce((n,c)=>n+differenceCount(c),0)}
  })
  await writeFile(output,JSON.stringify(report,null,2)+'\n')
  if (report.cases.some(c=>c.status!=='model' || c.nativeRows!==c.siteRows || c.differences.length ||
    c.series?.some(s=>s.missingAtSite.length || s.extraAtSite.length))) process.exitCode = 1
}

async function verifyQuarterlyWorkspace(browser,base,cookies,renderedBuild,output) {
  const {expect} = require('playwright/test')
  const raw = await input(nativeFile), ref = JSON.parse(raw)
  const source = String(await verified(ref.sources.QW)), archive = await unpack(ref.exports)
  const controls = JSON.parse(await verified(ref.priorHostControls)).hostInputComparison
  const context = await browser.newContext({viewport:{width:1440,height:900}})
  try {
    await context.addCookies(cookies)
    const page = await context.newPage(), logs = [], errors = []
    page.on('console',message=>logs.push({text:message.text()}))
    page.on('pageerror',error=>errors.push(error.message))
    await page.goto(base+'/?symbol=2330&mode=daily&date_mode=fixed&date='+ref.through)
    const open = page.getByRole('button',{name:'進階分析',exact:true})
    assert.equal(await open.evaluate(button=>button.nextElementSibling.textContent),'加入自選')
    await open.click()
    const panel = page.getByRole('dialog',{name:'進階分析',exact:true})
    await panel.getByText('分析截止 '+ref.through,{exact:true}).waitFor()
    const editor = panel.getByRole('textbox',{name:'Pine Script 原始碼'})
    await editor.fill(source)
    await panel.getByRole('button',{name:'套用到圖表',exact:true}).click()
    const charts = []
    for (const [frame,label,depth] of [['1D','日 K',19],['1W','週 K',19],['1M','月 K',19],['1D','日 K',21]]) {
      if (charts.length) await panel.getByRole('button',{name:label,exact:true}).click()
      if (depth===21) {
        await panel.getByRole('button',{name:'調整參數',exact:true}).click()
        const settings = page.locator('.vela-ind-dialog')
        await settings.getByText('Source bars',{exact:true}).waitFor()
        const field = settings.locator('input:visible').first()
        assert.equal(await field.inputValue(),'19')
        await field.fill('21')
        await field.press('Tab')
        await settings.getByRole('button',{name:'確定',exact:true}).click()
      }
      const capture = ref.captures.find(c=>c.tag==='QW' && c.timeframe===frame && c.depth===depth)
      const csv = archive[capture.csv_sha256]
      assert.equal(sha(csv),capture.csv_sha256)
      const native = messagesFromCSV(csv).map(m=>m.split('|'))
      const messages = ()=>pineMessages(logs,/^QW\|/).map(m=>m.split('|')).filter(row=>row[2]===frame && row[12]===String(depth))
      await expect.poll(()=>messages().length,{timeout:30000}).toBeGreaterThanOrEqual(native.length)
      const key = row=>[row[3],row[10],row[11]].join('|')
      const actual = messages().slice(-native.length), rows = byKey(actual,key)
      const closed = new Set(controls.results.find(r=>r.timeframe===frame).matchedClosedBarTimes)
      const hosts = new Set()
      let matched = 0
      for (const row of native) {
        const time = Number(row[3]), day=taiwanDay(time)
        if (!closed.has(time) || day<ref.verificationStart || day>ref.through) continue
        const local = rows.get(key(row))
        assert.equal(row[1],ref.chart)
        assert.equal(local?.[1],'TWSE:2330')
        assert.deepEqual([local[0],row[1],...local.slice(2)],row)
        hosts.add(time)
        matched+=windowColumns.length
      }
      assert.ok(hosts.size>0 && matched===hosts.size*4*windowColumns.length)
      assert.equal(await editor.inputValue(),source)
      charts.push({timeframe:frame,depth,closed:hosts.size,matched,native_csv_sha256:capture.csv_sha256,site_logs_sha256:sha(JSON.stringify(actual))})
    }
    assert.deepEqual(errors,[])
    await writeFile(output,JSON.stringify({native:{file:nativeFile,sha256:sha(raw)},source:ref.sources.QW,
      through:ref.through,verificationStart:ref.verificationStart,siteChart:'TWSE:2330',nativeChart:ref.chart,...await renderedBuild(page),charts},null,2)+'\n')
  } finally { await context.close() }
}

module.exports={verifyQuarterlyWorkspace,quarterlySiteFeed,exposeQuarterlyFeed,unpack}
if (require.main===module) main().catch(e=>{console.error(e);process.exitCode=1})
