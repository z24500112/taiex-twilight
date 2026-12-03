// node --experimental-strip-types scripts/pine-taiwan-price-sources.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart,parseChartExport,replayInputs,withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')
const {marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')

const fixtureName='pine-tv-taiwan-price-sources-20261126.json'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const input=file=>readFile(path.join(replayInputs,file))
const sameOHLC=(a,b)=>b&&['time','open','high','low','close'].every(k=>a[k]===b[k])

async function capture(spec) {
  const packed=await input(spec.file),raw=gunzipSync(packed)
  assert.equal(sha(packed),spec.packed_sha256,spec.file)
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  const rows=parseChartExport(raw,spec.columns,{includeVolume:false})
  assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last])
  return rows
}

function compareOutput(run,columns,rows,scope) {
  if(run.status!=='model')return {status:run.status,message:run.message}
  const checks={},excluded={}
  for(const [columnIndex,name] of columns.entries()){
    const previous=name.endsWith('_prev')
    const actual=new Map(run.plots[name]?.map(p=>[p.time,p.value]))
    for(const row of rows){
      const reason=scope(row,previous)
      if(reason){excluded[reason]=(excluded[reason]??0)+1;continue}
      assert.ok(actual.has(row.bar.time),'Missing plotted point '+name+' '+row.bar.time)
      record(checks,name,row.bar.time,row.values[columnIndex],actual.get(row.bar.time))
    }
  }
  return {status:'model',checks,excluded,totals:totals(Object.values(checks))}
}

async function main() {
  const [preview,destination]=process.argv.slice(2)
  assert.ok(preview&&destination)
  const bytes=await input(fixtureName),fixture=JSON.parse(bytes)
  const {feed,hashes}=await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes,fixture.site)
    const sources={}
    for(const [version,program] of Object.entries(fixture.programs)){
      const source=await input(program.file)
      assert.equal(sha(source),program.sha256)
      sources[version]=source.toString('utf8')
    }
    const report={fixture:fixtureName,fixture_sha256:sha(bytes),site_sha256:hashes,cutoff:fixture.cutoff,cases:[],repeats:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of fixture.captures){
        const {timeframe}=spec
        const [rows,clock,independent,symbolInfo]=await Promise.all([capture(spec.output),capture(spec.clock),
          feed.loadRange({symbol:fixture.symbol,timeframe,session:fixture.session},{}),feed.lookupSymbolInfo(fixture.symbol)])
        const chart=clock.map(({bar,values:[closeTime,volume]})=>{
          assert.ok(Number.isSafeInteger(closeTime)&&closeTime>bar.time&&Number.isFinite(volume))
          return {...bar,closeTime,volume}
        })
        const sourceIndex=new Map(chart.map((b,i)=>[b.time,i]))
        const siteIndex=new Map(independent.map((b,i)=>[b.time,i]))
        const comparisons=new Map(rows.map(r=>[r.bar.time,r]))
        const market=marketOf({...fixture,timeframe})
        const sourceScope=(row,previous)=>{
          const i=sourceIndex.get(row.bar.time)
          if(i===undefined)return 'outside native input export'
          if(!sameOHLC(row.bar,chart[i]))return 'different native input'
          if(previous&&!chart[i-1])return 'preceding native bar unavailable'
        }
        const siteScope=(row,previous)=>{
          const nativeReason=sourceScope(row,previous)
          if(nativeReason)return nativeReason
          const ni=sourceIndex.get(row.bar.time),si=siteIndex.get(row.bar.time),bar=independent[si]
          if(!bar)return 'outside site history'
          if(bar.forming)return 'forming site bar'
          if(!sameBar(chart[ni],bar))return 'different site OHLCV or session bounds'
          if(previous&&!sameBar(chart[ni-1],independent[si-1]))return 'different preceding site bar'
        }
        for(const repeat of fixture.preliminary.filter(c=>c.timeframe===timeframe)){
          const alternate=await capture(repeat),indices=repeat.columns.map(name=>spec.output.columns.indexOf(name))
          assert.ok(indices.every(i=>i>=0),repeat.file)
          let quotes=0,outputValues=0,differentQuotes=0,differences=0
          for(const row of alternate){
            const main=comparisons.get(row.bar.time)
            if(!main)continue
            if(!sameOHLC(row.bar,main.bar)){differentQuotes++;continue}
            quotes++
            for(const [i,column] of indices.entries()){
              outputValues++
              if(row.values[i]!==main.values[column])differences++
            }
          }
          report.repeats.push({file:repeat.file,quotes,differentQuotes,outputValues,differences})
        }
        for(let version=1;version<=6;version++){
          const {columns}=fixture.programs[version]
          const indexes=columns.map(name=>spec.output.columns.indexOf(name))
          assert.ok(indexes.every(i=>i>=0))
          const expected=rows.map(r=>({bar:r.bar,values:indexes.map(i=>r.values[i])}))
          const native=await executeChart(page,sources[version],chart,market,false,columns)
          const site=await executeChart(page,sources[version],independent,{...market,symbolInfo},false,columns)
          const result={version,timeframe,native:compareOutput(native,columns,expected,sourceScope),
            site:compareOutput(site,columns,expected,siteScope)}
          report.cases.push(result)
          console.log(version,timeframe,JSON.stringify([result.native.totals??result.native,result.site.totals??result.site]))
        }
      }
    })
    report.summary=Object.fromEntries(['native','site'].map(lane=>[lane,{
      models:report.cases.filter(row=>row[lane].status==='model').length,
      ...totals(report.cases.flatMap(row=>Object.values(row[lane].checks??{})))
    }]))
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
  } finally {feed.destroy()}
}
module.exports={capture,input,sameOHLC,sha}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
