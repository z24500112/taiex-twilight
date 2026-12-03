// Usage: node --experimental-strip-types scripts/pine-taiwan-clock-boundaries.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages} = require('../web/tests/browser/pine-logs.cjs')
const {marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')

const fixtureName = 'pine-tv-taiwan-clock-boundaries-20261126.json'
const barFields = ['time','closeTime','open','high','low','close','volume']
const sha = data => createHash('sha256').update(data).digest('hex')

function values(text, length) {
  const cells=text.split(',')
  assert.equal(cells.length,length,text)
  return cells.map(cell=>{
    if(/^NaN?$/i.test(cell))return null
    assert.ok(cell && Number.isFinite(Number(cell)),text)
    return Number(cell)
  })
}

function parseRows(messages, program) {
  const byTime=new Map()
  const groupSizes=program.groups.map(([,offsets])=>offsets.length*2)
  const combined=program.tag==='CPQ'
  for(const message of messages.filter(text=>text.startsWith(program.tag+'~'))) {
    const [quote,...groups]=message.slice(4).split('|')
    const barValues=values(quote,barFields.length)
    const bar=Object.fromEntries(barFields.map((key,i)=>[key,barValues[i]]))
    assert.ok(bar.closeTime>bar.time && !byTime.has(bar.time),bar.time)
    assert.equal(groups.length,combined?groupSizes.length:groupSizes.reduce((sum,n)=>sum+n,0)/2)
    const times=combined?groups.flatMap((group,i)=>values(group,groupSizes[i]))
      :groups.flatMap(group=>values(group,2))
    byTime.set(bar.time,{bar,times})
  }
  return byTime
}

async function readCapture(fixture,spec) {
  const program=fixture.programs[spec.program]
  const [source,packed]=await Promise.all([
    readFile(path.join(replayInputs,program.file),'utf8'),
    readFile(path.join(replayInputs,spec.file)),
  ])
  assert.ok(source.startsWith(`//@version=${program.version}\n`),program.file)
  assert.equal(sha(source),program.sha256,program.file)
  let fingerprint=2166136261
  for(let i=0;i<source.length;i++)fingerprint=Math.imul(fingerprint^source.charCodeAt(i),16777619)
  assert.equal((fingerprint>>>0).toString(16).padStart(8,'0'),program.editor_fingerprint,program.file)
  assert.equal(sha(packed),spec.packed_sha256,spec.file)
  const csv=gunzipSync(packed)
  assert.equal(sha(csv),spec.csv_sha256,spec.file)
  const messages=messagesFromCSV(csv.toString('utf8'))
  const metaTag=program.metaTag??'CPM'
  assert.deepEqual(messages.filter(text=>text.startsWith(metaTag+'~')),[spec.nativeMeta],spec.id)
  const [,symbol,frame,session,zone,last]=spec.nativeMeta.split(/[~|]/)
  const ticker=spec.mode==='bar-replay'?JSON.parse(symbol.slice(1)).symbol:symbol
  assert.deepEqual([ticker,frame==='D'?'1D':frame,session,zone],
    [fixture.symbol,spec.timeframe,fixture.session,fixture.timezone],spec.id)
  assert.ok(spec.mode==='bar-replay'?Number(last)===spec.last:Number(last)>=spec.last,spec.id)
  const rows=parseRows(messages,program)
  assert.equal(messages.length,spec.rows+1,spec.id)
  assert.equal(rows.size,spec.rows,spec.id)
  assert.equal(rows.keys().next().value,spec.first,spec.id)
  assert.equal([...rows.keys()].at(-1),spec.last,spec.id)
  const columns=program.groups.flatMap(([frame,offsets])=>offsets.flatMap(offset=>['time','time_close']
    .map(field=>frame+'/'+offset+'/'+field)))
  return {spec,program,source,rows,columns}
}

function selectSiteRows(rows,bars) {
  const byTime=new Map(bars.map(bar=>[bar.time,bar]))
  const matched=new Map(), excluded={different:0,unavailable:0,examples:[]}
  for(const [time,row] of rows) {
    const site=byTime.get(time)
    if(sameBar(row.bar,site))matched.set(time,row)
    else {
      excluded[site?'different':'unavailable']++
      if(excluded.examples.length<6)excluded.examples.push({time,native:row.bar,site:site??null})
    }
  }
  return {matched,excluded}
}

async function replay(page,capture,chart,rows,market,calendars,replayStartAt) {
  if(!chart.length)return {status:'unavailable',checks:{}}
  const run=await executeChart(page,capture.source,chart,market,false,[],[],[],'static',{},[],
    {logs:true,reads:true,calendars,replayStartAt,fullDiagnostic:true})
  const result={status:run.status,reads:run.reads,checks:{}}
  if(run.status!=='model')return {...result,message:run.message??null}
  const actual=parseRows(pineMessages(run.logs,/^(CP[QR]|WOQ)~/),capture.program)
  for(const [time,{bar,times}] of rows) {
    const seen=actual.get(time)
    assert.ok(sameBar(bar,seen?.bar),'Replay did not use the recorded chart candle at '+time)
    for(const [i,key] of capture.columns.entries())record(result.checks,key,time,times[i],seen.times[i])
  }
  return result
}

function summarize(captures,lane) {
  const values=captures.flatMap(c=>Object.entries(c[lane].checks))
  return {
    models:captures.filter(c=>c[lane].status==='model').length,
    current:totals(values.filter(([key])=>key.split('/')[1]==='0').map(([,check])=>check)),
    offset:totals(values.filter(([key])=>key.split('/')[1]!=='0').map(([,check])=>check)),
  }
}

async function main() {
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist && output,'Pass a preview directory and a report destination')
  const bytes=await readFile(path.join(replayInputs,fixtureName)), fixture=JSON.parse(bytes)
  const replayStartAt=Date.parse(fixture.observed_on+'T12:00:00+08:00')
  const [captures,{feed,calendar,hashes}]=await Promise.all([
    Promise.all(fixture.captures.map(spec=>readCapture(fixture,spec))),openHaltReplayFeed(fixture),
  ])
  try {
    assert.deepEqual(hashes,fixture.site)
    const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
    const timeframes=[...new Set(captures.map(c=>c.spec.timeframe))]
    const [symbolInfo,series]=await Promise.all([feed.lookupSymbolInfo(fixture.symbol),
      Promise.all(timeframes.map(async timeframe=>[timeframe,
        await feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{})]))])
    const siteBars=Object.fromEntries(series)
    const nativeBars=Object.fromEntries(captures.filter(c=>c.spec.program==='v6')
      .map(c=>[c.spec.timeframe,[...c.rows.values()].map(row=>row.bar)]))
    const report={fixture:fixtureName,fixture_sha256:sha(bytes),site_sha256:hashes,cutoff:fixture.cutoff,cases:[]}
    await withPineBrowser(dist,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const capture of captures) {
        const {spec,rows:allRows,program}=capture
        const market=marketOf({...fixture,timeframe:spec.timeframe})
        const isReplay=spec.mode==='bar-replay'
        const from=spec.replayFrom?Date.parse(spec.replayFrom+'T00:00:00+08:00'):-Infinity
        const rows=spec.replayFrom?new Map([...allRows].filter(([time])=>time>=from)):allRows
        const chart=siteBars[spec.timeframe].filter(bar=>bar.time>=from&&(!isReplay||bar.time<=spec.last))
        const recorded=isReplay||spec.replayFrom?[...rows.values()].map(row=>row.bar):nativeBars[spec.timeframe]
        const {matched,excluded}=selectSiteRows(rows,chart)
        const native=await replay(page,capture,recorded,rows,market,calendars,replayStartAt)
        const site=await replay(page,capture,chart,matched,{...market,symbolInfo},calendars,replayStartAt)
        report.cases.push({id:spec.id,version:program.version,timeframe:spec.timeframe,nativeRows:allRows.size,
          ...(spec.replayFrom?{replayFrom:spec.replayFrom,rowsBeforeReplay:allRows.size-rows.size}:{}),
          siteInput:{matched:matched.size,...excluded},native,site})
        console.log(JSON.stringify({id:spec.id,matched:matched.size,native:native.status,site:site.status,
          differences:[native,site].map(lane=>totals(Object.values(lane.checks)).differences),
          ...(native.message?{nativeMessage:native.message}:{}),...(site.message?{siteMessage:site.message}:{})}))
      }
    })
    report.summary={native:summarize(report.cases,'native'),site:summarize(report.cases,'site')}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
  } finally {
    feed.destroy()
  }
}

main().catch(error=>{console.error(error);process.exitCode=1})
