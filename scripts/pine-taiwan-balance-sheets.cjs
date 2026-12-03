// node --experimental-strip-types scripts/pine-taiwan-balance-sheets.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, sha} = require('./pine-taiwan-price-sources.cjs')
const {siteMarkets} = require('./pine-taiwan-exchange-volume.cjs')
const {parseChartExport, executeChart, compareChartSeries, withPineBrowser} = require('../web/tests/browser/pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-balance-sheets-20261128.json'
async function checked(ref) {
  const data = await input(ref.file)
  assert.equal(sha(data),ref.sha256,ref.file)
  return data
}

async function main() {
  const [dist,destination] = process.argv.slice(2)
  assert.ok(dist && destination)
  const manifest = await input(fixture), spec = JSON.parse(manifest)
  await checked(spec.financialInputs)
  const {financialReplaySourcesMatch}=await import('../web/scripts/pine-coverage.mjs')
  assert.ok(financialReplaySourcesMatch(spec.supportingSources))
  const [chart] = await siteMarkets(spec,spec.site,undefined,[{symbol:spec.chart,timeframe:spec.timeframe}])
  const candles = chart.bars.map(({time,open,high,low,close,closeTime,volume})=>[time,open,high,low,close,closeTime,volume])
  const report = {fixture,fixture_sha256:sha(manifest),chart:spec.chart,through:spec.through,site_sha256:spec.site.sha256,
    chart_inputs_sha256:sha(JSON.stringify(candles)),cases:[],history:[]}
  const sources = new Map(), native = new Map()
  for(const ref of [...spec.captures,...spec.componentCaptures]) {
    sources.set(ref.id,(await checked(ref.source)).toString('utf8'))
    const csv = gunzipSync(await checked(ref))
    assert.equal(sha(csv),ref.csv_sha256)
    const rows = parseChartExport(csv,ref.columns,{includeVolume:false,allowExtra:true})
    assert.deepEqual(rows.map(({bar,values})=>[bar.time,bar.open,bar.high,bar.low,bar.close,values[0],values[1]]),candles,ref.id)
    assert.equal(rows.length,ref.bars)
    assert.equal(rows[0].bar.time,ref.first)
    assert.equal(rows.at(-1).bar.time,ref.last)
    rows.forEach(({values},i)=>assert.equal(values[2],ref.firstOrdinal+i,ref.id))
    native.set(ref.id,rows)
  }
  const witness = spec.captures.find(ref=>ref.id==='timing')
  const timing = native.get(witness.id)
  const firstBar = timing[0].values[witness.columns.indexOf('First bar')]
  assert.ok(timing.every(row=>row.values[witness.columns.indexOf('First bar')]===firstBar))
  for(const ref of spec.captures.filter(r=>r.firstOrdinal>0)) {
    const compared = {id:ref.id,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,firstBar,
      firstOrdinal:ref.firstOrdinal,unavailableWarmupBars:ref.firstOrdinal,
      status:'pending',reason:'The site snapshot begins at the first exported bar. Earlier chart inputs are unavailable.'}
    const rows = native.get(ref.id)
    if(ref.id==='timing') {
      compared.lastCashUpdate = Object.fromEntries(ref.columns.flatMap((name,index)=>name.endsWith(' last update')?
        [[name.slice(0,-' last update'.length),rows.at(-1).values[index]]]:[]))
    } else {
      const short = native.get(ref.id.replace(/-history$/,''))
      compared.nativeFinancialValuesCompared=rows.length*(ref.columns.length-3)
      compared.historyDifferences=[]
      for(const [i,row] of rows.entries()) {
        for(let col=3;col<ref.columns.length;col++) {
          if(row.values[col]!==short[i].values[col]) compared.historyDifferences.push({
            time:row.bar.time,title:ref.columns[col],short:short[i].values[col],long:row.values[col]})
        }
      }
    }
    report.history.push(compared)
  }
  report.nativeRepeats=[]
  for(const ref of spec.componentCaptures) {
    const rows=native.get(ref.id)
    for(const period of ref.periods) {
      const old=spec.captures.find(c=>c.issuer===ref.issuer && c.period===period && c.firstOrdinal===0)
      const original=native.get(old.id), changes=[]
      let compared=0
      for(const field of spec.componentFields.filter(f=>spec.fields.includes(f))) {
        for(const [mode,gap] of [['carry','off'],['event','on']]) {
          const title=period+' '+field+' '+mode
          const a=old.columns.indexOf(field+' '+gap), b=ref.columns.indexOf(title)
          assert.ok(a>=0 && b>=0)
          rows.forEach(({bar,values},i)=>{
            compared++
            if(original[i].values[a]!==values[b]) changes.push({time:bar.time,title,previous:original[i].values[a],current:values[b]})
          })
        }
      }
      report.nativeRepeats.push({id:ref.id,period,previous_csv_sha256:old.csv_sha256,csv_sha256:ref.csv_sha256,compared,changes})
    }
  }
  async function replay(page,ref,stage,receipt,relevant) {
    const events=relevant.map(({ticker,field,period,status,body})=>({kind:'financial',ticker,field,period,
      ...(status===200?{dataset:{unit:body.unit,items:body.items}}:{error:{status,message:body.error}})}))
    const run=await executeChart(page,sources.get(ref.id),chart.bars,chart,false,ref.columns,[chart],events,'static',{},[],{seriesTitles:true,fullDiagnostic:true})
    const result={id:ref.id,stage,api_sha256:receipt.sha256,source_sha256:ref.source.sha256,csv_sha256:ref.csv_sha256,
      bars:ref.bars,status:run.status}
    if(run.status!=='model')return {...result,diagnostic:run.message}
    assert.deepEqual(run.seriesTitles,ref.columns)
    const rows=native.get(ref.id)
    result.outputs={}
    for(const [i,title] of ref.columns.entries()) {
      const points=run.plots[title]
      assert.equal(points?.length,rows.length,ref.id+' '+title)
      const check=compareChartSeries(points,rows,i,(a,b)=>a===b)
      result.outputs[title]={...check,replay_sha256:sha(JSON.stringify(points.map(({time,value})=>[time,value])))}
    }
    return result
  }
  report.components=[]
  await withPineBrowser(dist,async (page,hash)=>{
    report.runtime_sha256=hash
    for(const [stage,receipt] of Object.entries(spec.api)) {
      const queries=JSON.parse(gunzipSync(await checked(receipt)))
      for(const ref of spec.captures.filter(r=>r.firstOrdinal===0)) {
        const relevant=queries.filter(q=>q.ticker===ref.issuer && q.period===ref.period && q.end===spec.through)
        assert.deepEqual(relevant.map(q=>q.field),spec.fields,ref.id)
        const result=await replay(page,ref,stage,receipt,relevant)
        report.cases.push(result)
        if(stage==='after' && result.status==='model') {
          result.pending={}
          for(const field of spec.fields) {
            const count=result.outputs[field+' on'].differences+result.outputs[field+' off'].differences
            if(!count) continue
            const absentHistory=ref.period==='FH' && ['TWSE:2317','TPEX:6488'].includes(ref.issuer)
            const current=relevant.find(q=>q.field===field)
            result.pending[field]={differences:count,reason:absentHistory?
              'No site filing covers the historical half-year carried by the native series.':
              current.body.items?.length?'Filed site amounts and native standardized values differ.':
              'The site has no verified input for the native financial definition.'}
          }
        }
      }
    }
    for(const [stage,receipt] of Object.entries(spec.componentApi)) {
      const queries=JSON.parse(gunzipSync(await checked(receipt)))
      for(const ref of spec.componentCaptures) {
        const relevant=queries.filter(q=>q.ticker===ref.issuer && q.end===spec.through)
        assert.deepEqual(relevant.map(q=>[q.period,q.field]),ref.periods.flatMap(p=>spec.componentFields.map(f=>[p,f])))
        report.components.push(await replay(page,ref,stage,receipt,relevant))
      }
    }
  })
  report.totals={}
  for(const stage of Object.keys(spec.api)) {
    const group=report.cases.filter(c=>c.stage===stage)
    const checks=group.flatMap(c=>Object.values(c.outputs??{}))
    report.totals[stage]={compiled:group.filter(c=>c.status==='model').length,compared:checks.reduce((n,c)=>n+c.compared,0),
      differences:checks.reduce((n,c)=>n+c.differences,0)}
  }
  console.log(JSON.stringify(report.totals))
  await writeFile(destination,JSON.stringify(report,null,2)+'\n')
}
if(require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
