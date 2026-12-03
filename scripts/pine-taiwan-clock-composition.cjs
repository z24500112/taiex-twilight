// Usage: node --experimental-strip-types scripts/pine-taiwan-clock-composition.cjs <preview> <report>
const assert=require('node:assert/strict')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {gunzipSync}=require('node:zlib')
const {executeChart,replayInputs,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages}=require('../web/tests/browser/pine-logs.cjs')
const {marketOf,record,sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed}=require('./pine-taiwan-halts.cjs')
const fixtureName='pine-tv-taiwan-clock-boundaries-20261126-composition.json'
const fields=['time','closeTime','open','high','low','close','volume']
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

function parse(messages,size) {
  const quotes=new Map(),rows=new Map()
  for(const message of messages) {
    if(!/^(CBQ|CBO)~/.test(message))continue
    const [quote,...pairs]=message.slice(4).split('|')
    const numbers=quote.split(',').map(n=>/^NaN?$/.test(n)?null:Number(n))
    assert.ok(numbers.length===7 && numbers.every(n=>n===null||Number.isFinite(n)),message.slice(0,240))
    const bar=Object.fromEntries(fields.map((field,i)=>[field,numbers[i]]))
    assert.ok(bar.closeTime>bar.time)
    if(message.startsWith('CBQ~')) {
      assert.ok(!quotes.has(bar.time));quotes.set(bar.time,bar)
    } else {
      const values=pairs.flatMap(pair=>pair.split(',').map(n=>/^NaN?$/.test(n)?null:Number(n)))
      assert.ok(values.length===size&&values.every(n=>n===null||Number.isSafeInteger(n)))
      assert.ok(!rows.has(bar.time));rows.set(bar.time,{bar,values})
    }
  }
  for(const [time,{bar}] of rows)assert.ok(sameBar(bar,quotes.get(time)))
  assert.deepEqual([...quotes.keys()],[...quotes.keys()].sort((a,b)=>a-b))
  return {quotes,rows}
}

async function run(page,source,chart,rows,columns,market,calendars,replayStartAt) {
  const result=await executeChart(page,source,chart,market,false,[],[],[],'static',{},[],
    {logs:true,calendars,replayStartAt,fullDiagnostic:true})
  const output={status:result.status,checks:{}}
  if(result.status!=='model')return {...output,message:result.message??null}
  const actual=parse(pineMessages(result.logs,/^CB[QO]~/),columns.length)
  for(const [time,row] of rows) {
    const seen=actual.rows.get(time)
    assert.ok(sameBar(row.bar,seen?.bar),'Missing same-input output '+time)
    for(const [i,column] of columns.entries())record(output.checks,column,time,row.values[i],seen.values[i])
  }
  output.totals=totals(Object.values(output.checks))
  return output
}

async function main() {
  const [dist,destination]=process.argv.slice(2)
  assert.ok(dist&&destination)
  const bytes=await readFile(path.join(replayInputs,fixtureName)),fixture=JSON.parse(bytes)
  const {feed,calendar,hashes}=await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes,fixture.site)
    const calendars=Object.groupBy(calendar,row=>row.date.slice(0,4))
    const sources={}
    for(const [id,program] of Object.entries(fixture.programs)) {
      const source=await readFile(path.join(replayInputs,program.file),'utf8')
      assert.equal(sha(source),program.sha256)
      assert.ok(source.startsWith('//@version='+program.version+'\n'))
      let fp=2166136261;for(let i=0;i<source.length;i++)fp=Math.imul(fp^source.charCodeAt(i),16777619)
      assert.equal((fp>>>0).toString(16).padStart(8,'0'),program.editor_fingerprint)
      sources[id]=source
    }
    const info=await feed.lookupSymbolInfo(fixture.symbol),siteBars={}
    for(const timeframe of new Set(fixture.captures.map(c=>c.timeframe)))
      siteBars[timeframe]=await feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{})
    const report={fixture:fixtureName,fixture_sha256:sha(bytes),site_sha256:hashes,cutoff:fixture.cutoff,cases:[],diagnostics:[]}
    await withPineBrowser(dist,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of fixture.captures) {
        const program=fixture.programs[spec.program],source=sources[spec.program]
        const packed=await readFile(path.join(replayInputs,spec.file));assert.equal(sha(packed),spec.packed_sha256)
        const raw=gunzipSync(packed);assert.equal(sha(raw),spec.csv_sha256)
        const messages=messagesFromCSV(raw.toString('utf8'))
        assert.deepEqual(messages.filter(m=>m.startsWith('CBM~')),[spec.nativeMeta])
        const [,symbol,tf,session,zone]=spec.nativeMeta.split(/[~|]/)
        assert.deepEqual([symbol,/^[DWM]$/.test(tf)?'1'+tf:tf,session,zone],[fixture.symbol,spec.timeframe,fixture.session,fixture.timezone])
        const columns=(program.frames??fixture.frames).flatMap(tf=>(program.chartOffsets??fixture.chartOffsets).flatMap(cb=>program.timeframeOffsets.flatMap(tb=>
          ['time','time_close'].map(field=>[tf,cb,tb,field].join('/')))))
        const {quotes,rows}=parse(messages,columns.length),nativeChart=[...quotes.values()]
        assert.deepEqual([quotes.size,rows.size,nativeChart[0].time,nativeChart.at(-1).time,messages.length],
          [spec.quotes,spec.rows,spec.first,spec.last,spec.quotes+spec.rows+1])
        const chart=siteBars[spec.timeframe].filter(b=>b.time>=spec.first&&b.time<=spec.last)
        const siteIndexes=new Map(chart.map((b,i)=>[b.time,i]))
        const nativeIndexes=new Map(nativeChart.map((b,i)=>[b.time,i]))
        const matched=new Map(),excluded={different:0,unavailable:0,examples:[]}
        for(const [time,row] of rows) {
          const at=siteIndexes.get(time),index=nativeIndexes.get(time)
          // Positive bars_back reads chart history, so validate the preceding bars too.
          const mismatch=[0,1,2].find(back=>!sameBar(nativeChart[index-back],at===undefined?undefined:chart[at-back]))
          if(mismatch===undefined)matched.set(time,row)
          else {
            const native=nativeChart[index-mismatch],site=at===undefined?undefined:chart[at-mismatch]
            excluded[site?'different':'unavailable']++
            if(excluded.examples.length<6)excluded.examples.push({time,bars_back:mismatch,native,site:site??null})
          }
        }
        const market=marketOf({...fixture,timeframe:spec.timeframe}),replayAt=Date.parse(fixture.observed_on+'T12:00:00+08:00')
        const native=await run(page,source,nativeChart,rows,columns,market,calendars,replayAt)
        const site=await run(page,source,chart,matched,columns,{...market,symbolInfo:info},calendars,replayAt)
        const entry={id:spec.id,version:program.version,timeframe:spec.timeframe,nativeRows:rows.size,chartRows:quotes.size,
          siteInput:{matched:matched.size,...excluded},native,site}
        report.cases.push(entry)
        console.log(JSON.stringify({id:spec.id,matched:matched.size,native:native.totals??native,site:site.totals??site}))
      }
      for(const expected of fixture.diagnostics) {
        const market=marketOf({...fixture,timeframe:expected.timeframe})
        const result=await executeChart(page,sources[expected.program],siteBars[expected.timeframe],market,false,[],[],[],'static',{},[],
          {calendars,fullDiagnostic:true})
        report.diagnostics.push({program:expected.program,expected:expected.message,status:result.status,message:result.message??null,
          matched:result.status==='diagnostic'&&result.message?.replace(/^第 \d+ 行，第 \d+ 欄：/,'')===expected.message})
      }
    })
    report.summary=Object.fromEntries(['native','site'].map(lane=>[lane,{models:report.cases.filter(c=>c[lane].status==='model').length,
      ...totals(report.cases.flatMap(c=>Object.values(c[lane].checks)))}]))
    const baselineFile='pine-site-taiwan-clock-composition-20261126-before.json'
    const baselineBytes=await readFile(path.join(replayInputs,baselineFile)),before=JSON.parse(baselineBytes)
    report.baseline={file:baselineFile,sha256:sha(baselineBytes),runtime_sha256:before.runtime_sha256,
      summary:before.summary,diagnosticsMatched:before.diagnostics.filter(d=>d.matched).length}
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary:report.summary,diagnostics:report.diagnostics}))
  } finally {feed.destroy()}
}
main().catch(e=>{console.error(e);process.exitCode=1})
