// node --experimental-strip-types web/tests/browser/pine-taiwan-balance-ratios.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-balance-ratios-20261128.json'
const candleFields = ['time','closeTime','open','high','low','close','volume']
const sum = (items, field) => items.reduce((total, item) => total + (item[field] ?? 0), 0)
const required = {
  CURRENT_RATIO:['TOTAL_CURRENT_ASSETS','TOTAL_CURRENT_LIABILITIES'],
  QUICK_RATIO:['TOTAL_CURRENT_ASSETS','TOTAL_CURRENT_LIABILITIES','TOTAL_INVENTORY'],
  EQUITY_TO_ASSET:['TOTAL_EQUITY','MINORITY_INTEREST','TOTAL_ASSETS']
}

async function chartRows(capture, columns) {
  const raw = gunzipSync(await verified({file:capture.file, sha256:capture.packed_sha256}))
  assert.equal(sha(raw), capture.csv_sha256)
  const exported = parseChartExport(raw, ['Plot', ...columns], {includeVolume:false})
  assert.equal(exported.length, capture.exported)
  assert.ok(exported.slice(0, -capture.calculatedBars).every(r=>r.values.every(v=>v===null)))
  const rows = exported.slice(-capture.calculatedBars)
  for (const [i, {bar, values}] of rows.entries()) {
    assert.equal(values.shift(), null)
    assert.equal(values[2], i)
    assert.ok(Number.isSafeInteger(values[0]) && values[0]>bar.time && Number.isFinite(values[1]))
    Object.assign(bar, {closeTime:values[0], volume:values[1]})
  }
  assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time], [capture.first,capture.last])
  return rows
}

function matchingCandles(rows, bars) {
  const site = new Map(bars.map((bar,i)=>[bar.time,{bar,i}]))
  const matching = new Set(), differences = {}
  for (const [i, {bar}] of rows.entries()) {
    const local = site.get(bar.time)
    // Each script also plots its ordinal. The calculation start is an input.
    const changed = local ? candleFields.filter(k=>bar[k]!==local.bar[k]) : ['candle']
    if (local && local.i!==i) changed.push('ordinal')
    if (!changed.length) matching.add(bar.time)
    for (const field of changed) {
      const diff = differences[field] ??= {count:0,first:{time:bar.time,
        native:field==='ordinal'?i:field==='candle'?bar:bar[field],
        site:field==='ordinal'?local.i:local?.bar[field]??null}}
      diff.count++
    }
  }
  return {matching, report:{nativeBars:rows.length,siteBars:bars.length,identical:matching.size,differences}}
}

function outputs(run, titles, rows) {
  if (run.status!=='model') return {status:run.status,message:run.message}
  assert.deepEqual(run.seriesTitles,titles)
  const columns={}
  for (const [i,title] of titles.entries()) {
    const points=new Map(run.plots[title].map(p=>[p.time,p]))
    const paired=rows.map(r=>points.get(r.bar.time))
    columns[title]={...compareChartSeries(paired,rows,i,(a,b)=>a===b),
      replay_sha256:sha(JSON.stringify(paired.map(p=>p?[p.time,p.value]:null))),
      native_sha256:sha(JSON.stringify(rows.map(r=>[r.bar.time,r.values[i]])))}
  }
  return {status:run.status,compared:sum(Object.values(columns),'compared'),
    differences:sum(Object.values(columns),'differences'),columns}
}

async function main() {
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist && out)
  const file=await input(fixture), spec=JSON.parse(file)
  const {financialReplaySourcesMatch}=await import('../../scripts/pine-coverage.mjs')
  assert.ok(financialReplaySourcesMatch(spec.supportingSources))
  const siteInputs=JSON.parse(gunzipSync(await verified(spec.siteFinancials)))
  assert.equal(siteInputs.cutoff,spec.through)
  assert.equal(siteInputs.registered_overrides,0)
  const sources={}, feeds={}, native=new Map()
  for (const [key,ref] of Object.entries(spec.sources)) sources[key]=(await verified(ref)).toString('utf8')
  for (const [key,ref] of Object.entries(spec.api)) {
    const raw=gunzipSync(await verified(ref))
    assert.equal(sha(raw),ref.response_sha256)
    feeds[key]=JSON.parse(raw).filter(r=>r.end===spec.through).map(q=>({kind:'financial',ticker:q.ticker,field:q.field,
      period:q.period,...(q.status===200?{dataset:q.body}:{error:{message:q.body.error,status:q.status}})}))
  }
  assert.deepEqual(Object.keys(feeds),['before','after'])
  const minuteRaw=gunzipSync(await verified(spec.minuteAPI)), minutes=JSON.parse(minuteRaw)
  assert.equal(sha(minuteRaw),spec.minuteAPI.response_sha256)
  assert.equal(minutes.input_sha256,sha(await verified(spec.minuteInputs)))
  assert.equal(minutes.cutoff,spec.through)
  const frames=[...new Set(spec.captures.map(c=>c.timeframe))]
  const snapshots=await siteMarkets(spec,spec.site,undefined,frames.map(timeframe=>({symbol:spec.chart,timeframe})),
    {calendar:JSON.parse(await verified(spec.calendar)),minutes:{2330:minutes.minutes},allowForming:true})
  const markets=new Map(snapshots.map(m=>[m.timeframe,m]))
  for (const c of spec.captures) {
    native.set(c.id,await chartRows(c,spec.columns[c.source]))
    if (c.repeatOf) {
      const original=spec.captures.find(i=>i.id===c.repeatOf)
      assert.equal(original.csv_sha256===c.csv_sha256,c.byteIdentical)
    }
  }
  const report={fixture,fixture_sha256:sha(file),api:spec.api,siteFinancials:spec.siteFinancials,cases:[],diagnostics:[]}
  await withPineBrowser(dist, async(page,hash)=>{
    report.runtime_sha256=hash
    const keys={}
    for (const [program,source] of Object.entries(sources)) {
      const m=markets.get('1D')
      const schema=await executeChart(page,source,m.bars,m,false,[],[m],feeds.after,'static',{},[],{inputs:true})
      keys[program]=Object.fromEntries(schema.inputs.map(i=>[i.title,i.key]))
      assert.ok(keys[program]['計算根數'] && keys[program][program==='invalid'?'Metric':'Issuer'])
    }
    function run(c, stage, bars, diagnostic=false) {
      const m=markets.get(c.timeframe), k=keys[c.source]
      const params={[k['計算根數']]:c.calculatedBars}
      if (c.source==='invalid') {
        params[k.Metric]=c.metric
        params[k['Ignore invalid symbols']]=!diagnostic
      } else {
        params[k.Issuer]=c.ticker
        if (c.source==='strict') params[k['Fiscal period']]=c.period
      }
      return executeChart(page,sources[c.source],bars,m,false,spec.columns[c.source],[m],feeds[stage],'static',{},[],
        {initialInputs:params,fullDiagnostic:true,seriesTitles:true})
    }
    for (const c of spec.captures) {
      const rows=native.get(c.id), m=markets.get(c.timeframe), columns=spec.columns[c.source]
      const {matching,report:priceInputs}=matchingCandles(rows,m.bars.slice(-c.calculatedBars))
      const item={id:c.id,source:c.source,ticker:c.ticker,timeframe:c.timeframe,calculatedBars:c.calculatedBars,
        csv_sha256:c.csv_sha256,priceInputs}
      const before=await run(c,'before',m.bars)
      item.before=outputs(before,columns,rows)
      const after=await run(c,'after',m.bars)
      item.after=outputs(after,columns,rows)
      item.sameCandles=matching.size===rows.length ? {compared:item.after.compared,differences:item.after.differences} :
        outputs(after,columns,rows.filter(r=>matching.has(r.bar.time)))
      if (matching.size!==rows.length) {
        const nativeBars=rows.map(r=>r.bar)
        item.nativeCandlesWithSiteFinancials=outputs(await run(c,'after',nativeBars),columns,rows)
      }
      report.cases.push(item)
    }
    for (const d of spec.diagnostics) {
      const m=markets.get(d.timeframe), results={}
      for (const stage of ['before','after']) {
        const actual=await run(d,stage,m.bars,true)
        results[stage]={status:actual.status,message:actual.message,
          matches:actual.status==='diagnostic' && actual.message===d.message}
      }
      report.diagnostics.push({...d,...results})
    }
  })
  const cases=report.cases
  // Keep the independent statement inputs alongside each daily field claim.
  // Repeats and shorter exports are checked above but do not multiply this count.
  report.dailyFields=[]
  for (const c of cases.filter(c=>c.source==='ratios' && c.timeframe==='1D' && c.calculatedBars===300 && !c.id.endsWith('-repeat'))) {
    if (c.after.status!=='model') continue
    for (const field of spec.fields) for (const period of spec.periods) {
      const data=required[field].map(k=>c.after.columns[k+' '+period+' off'])
      const on=c.after.columns[field+' '+period+' on'], off=c.after.columns[field+' '+period+' off']
      const matched=c.priceInputs.identical===c.calculatedBars && [on,off,...data].every(x=>x.differences===0)
      report.dailyFields.push({ticker:c.ticker,field,period,compared:on.compared+off.compared,
        differences:on.differences+off.differences,componentDifferences:sum(data,'differences'),
        status:matched?(off.missing===off.compared?'matched-missing':'matched-values'):'pending'})
    }
  }
  report.totals={chartExports:cases.length,beforeDiagnostics:cases.filter(c=>c.before.status==='diagnostic').length,
    afterModels:cases.filter(c=>c.after.status==='model').length,compared:sum(cases.map(c=>c.after),'compared'),
    differences:sum(cases.map(c=>c.after),'differences'),sameCandleCompared:sum(cases.map(c=>c.sameCandles),'compared'),
    sameCandleDifferences:sum(cases.map(c=>c.sameCandles),'differences'),diagnosticsCompared:report.diagnostics.length,
    diagnosticsMatched:report.diagnostics.filter(d=>d.after.matches).length}
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report.totals))
  if (cases.some(c=>c.after.status!=='model'||c.priceInputs.nativeBars!==c.priceInputs.identical||c.after.differences) ||
      report.diagnostics.some(d=>!d.after.matches)) process.exitCode=1
}
main().catch(e=>{console.error(e);process.exitCode=1})
