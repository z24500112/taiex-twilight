const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV, pineMessages, sameNumericValue} = require('./pine-logs.cjs')
const {executeChart, parseChartExport, replayInputs, withPineBrowser} = require('./pine-test-browser.cjs')

const fixtureName = 'pine-tv-tsmc-fiscal-statements-20261124.json'
const fixtureHash = 'af91eedde026bd6a79a2dd5347b578b57e13a05566852125180cb7b86637ca74'
const issuerFile = 'internal/httpapi/pine_tsmc_filings.json'
const sha = value => createHash('sha256').update(value).digest('hex')
const datasetKey = ({field, period}) => field+'/'+period
const barKeys = ['time','closeTime','open','high','low','close','volume']

function logRow(message, columns) {
  const [tag, ...cells] = message.split('|')
  assert.equal(tag, 'FIN')
  assert.equal(cells.length, barKeys.length+columns.length)
  const numbers = cells.map(cell => cell==='NaN' ? null : Number(cell))
  assert.ok(cells.every(Boolean) && numbers.every(n => n===null || Number.isFinite(n)))
  const bar = Object.fromEntries(barKeys.map((key, i) => [key, numbers[i]]))
  assert.ok(barKeys.every(key => Number.isFinite(bar[key])) && Number.isSafeInteger(bar.time) &&
    Number.isSafeInteger(bar.closeTime) && bar.closeTime>bar.time)
  return {bar, values:numbers.slice(barKeys.length)}
}

async function readCapture(capture, fixture) {
  const raw = await readFile(path.join(replayInputs,capture.file))
  const source = capture.sourceLines.join('\n')
  assert.equal(sha(raw), capture.sha256)
  assert.equal(sha(source), capture.source_sha256)
  const titles = ['fin4_closeTime', ...capture.columns.map(c => 'fin4_'+c.column)]
  if (capture.format==='chart') {
    const rows = parseChartExport(raw, titles).map(({bar,values:[closeTime,...values]}) => ({bar:{...bar,closeTime},values}))
    assert.equal(rows.length,capture.rows)
    return {...capture,rows,source,titles,firstHistoryBar:null}
  }
  const csv = raw.toString('utf8')
  const [meta,...lines] = messagesFromCSV(csv)
  const info = fixture.market[capture.symbol]
  const frame = capture.version===5&&capture.timeframe==='1D' ? 'D' : capture.timeframe
  assert.equal(meta, ['FIN_META',capture.symbol,info.timezone,frame,info.currency].join('|'))
  assert.equal(lines.length+1,capture.rows)
  const stamps = csv.trim().split(/\r?\n/).slice(1).map(line=>Date.parse(line.slice(0,line.indexOf(','))))
  const rows = lines.map(line => logRow(line,capture.columns))
  assert.ok(rows.every(({bar},i) => bar.time===stamps[i+1] && bar.time>(rows[i-1]?.bar.time??0)))
  assert.ok(stamps[0]<=rows[0].bar.time)
  return {...capture,rows,source,meta,firstHistoryBar:stamps[0],titles:['fiscal revenue']}
}

function observedInputs(hour, fixture) {
  return hour.columns.flatMap((column,i) => {
    if (column.gap!=='on') return []
    const items = hour.rows.filter(row=>row.values[i]!==null).map(({bar,values})=>({time:bar.time,value:values[i]}))
    return [{kind:'financial',ticker:fixture.stock,field:column.field,period:column.period,dataset:{unit:'TWD',items}}]
  })
}

const filedMetrics = {
  TOTAL_REVENUE:['thousands_twd','Revenue'],
  GROSS_PROFIT:['thousands_twd','GrossProfit'],
  OPER_INCOME:['thousands_twd','OperatingIncome'],
  PRETAX_INCOME:['thousands_twd','PreTaxIncome'],
  TOTAL_NON_OPER_INCOME:['thousands_twd','TotalNonoperatingIncomeAndExpense'],
  INCOME_TAX_PAYABLE:['balance_thousands_twd','CurrentTaxLiabilities'],
  MINORITY_INTEREST:['balance_thousands_twd','NoncontrollingInterests'],
  TOTAL_LIABILITIES_SHRHLDRS_EQUITY:['balance_thousands_twd','TotalLiabilitiesEquity'],
  ADDITIONAL_PAID_IN_CAPITAL:['balance_thousands_twd','CapitalSurplus'],
  RETAINED_EARNINGS:['balance_thousands_twd','RetainedEarnings'],
  PPE_TOTAL_NET:['balance_thousands_twd','PropertyPlantAndEquipment','RightOfUseAssets'],
  COST_OF_GOODS:['income_thousands_twd','CostOfGoodsSold'],
  TOTAL_OPER_EXPENSE:['income_thousands_twd','CostOfGoodsSold','OperatingExpenses'],
}

async function compareIssuerFilings(events) {
  const raw = (await readFile(path.resolve(replayInputs,'..',issuerFile),'utf8')).replaceAll('\r\n','\n')
  const filings = JSON.parse(raw).filter(report => report.symbol==='2330'&&report.balance_thousands_twd&&
    report.period>='2025-03-31'&&report.period<='2026-09-30')
  assert.deepEqual(filings.map(f=>f.period), ['2025-03-31','2025-06-30','2025-09-30','2025-12-31',
    '2026-03-31','2026-06-30','2026-09-30'])
  const rows = []
  for (const {field,period,dataset} of events) {
    const [group,...components] = filedMetrics[field]
    const expense = group==='income_thousands_twd'
    const nativeByDay = new Map(dataset.items.map(({time,value})=>[new Date(time).toISOString().slice(0,10),{time,value}]))
    for (const [i,filing] of filings.entries()) {
      const day = filing.period
      if (period==='FY'&&!day.endsWith('-12-31') || period==='FH'&&!/-(06-30|12-31)$/.test(day)) continue
      const quarters = expense ? {FQ:1,FH:2,FY:4,TTM:4}[period] : 1
      if (i+1<quarters) continue
      const window = filings.slice(i-quarters+1,i+1)
      const documented = window.flatMap(report=>components.map(component=>report[group]?.[component]))
      if (!documented.every(Number.isSafeInteger)) continue
      const filedAmount = documented.reduce((total,amount)=>total+amount,0)*1000*(expense?-1:1)
      const native = nativeByDay.get(day), tradingViewAmount = native?.value??null
      rows.push({field,period,fiscalEnd:day,filedAmount,tradingViewAmount,tradingViewTime:native?.time??null,
        status:sameNumericValue(filedAmount,tradingViewAmount)?'same':native?'different-amount':'missing-in-tradingview',
        sources:window.map(report=>group==='thousands_twd'?report.board_statement:report.statement)})
    }
  }
  const count = status => rows.filter(row=>row.status===status).length
  return {file:issuerFile,filings_sha256:sha(JSON.stringify(filings)),unit:'TWD',rows,matched:count('same'),differences:count('different-amount'),
    missingInTradingView:count('missing-in-tradingview')}
}

function compareCapture(capture,run,events) {
  const chart = capture.format==='chart'
  const messages = pineMessages(run.logs,/^FIN(?:_META)?\|/)
  const active = chart ? [] : messages.slice(1).map(message=>logRow(message,capture.columns))
  const eventMap = new Map(events.map(event=>[datasetKey(event),event.dataset.items]))
  const checks = Object.fromEntries(capture.columns.map(column => [column.column,{
    field:column.field,period:column.period,gap:column.gap,compared:0,missing:0,skipped:0,differences:0,
    firstValid:null,lastValid:null,
  }]))
  let barDifferences = 0, plotDifferences = 0, firstBarDifference
  const start = capture.rows[0].bar.time
  for (const [n,{bar,values}] of capture.rows.entries()) {
    const actual = active[n]
    const wrongBar = chart
      ? run.plots[capture.titles[0]]?.[n]?.value!==bar.closeTime || run.plots[capture.titles[0]]?.[n]?.time!==bar.time
      : !barKeys.every(key=>sameNumericValue(actual?.bar[key],bar[key]))
    if (wrongBar) {
      barDifferences++
      firstBarDifference ??= {expected:bar,actual:actual?.bar??run.plots[capture.titles[0]]?.[n]??null}
    }
    for (const [i,column] of capture.columns.entries()) {
      const check = checks[column.column]
      const samples = eventMap.get(datasetKey(column)), expected = values[i]
      const firstSample = samples[0]?.time??Infinity
      // Carrying a value into the window requires the earlier source event.
      const unavailablePrior = column.gap==='off'&&expected!==null&&bar.closeTime<=firstSample
      // A sliced chart starts after the first bar that seeded the native series.
      const truncatedStart = column.gap==='on'&&n===0&&capture.firstHistoryBar!==start&&expected===null&&firstSample<start
      if (unavailablePrior||truncatedStart) {
        check.skipped++
        continue
      }
      const point = chart ? run.plots[capture.titles[i+1]]?.[n] : undefined
      const value = chart ? point?.value : actual?.values[i]
      check.compared++
      if (expected===null) check.missing++
      else {
        check.firstValid ??= bar.time
        check.lastValid = bar.time
      }
      if (!sameNumericValue(value,expected) || (chart&&point?.time!==bar.time)) {
        check.differences++
        check.first ??= {time:bar.time,expected,actual:value??null}
      }
      if (!chart&&column.column==='revenueDense') {
        const plot = run.plots['fiscal revenue']?.[n]
        if (plot?.time!==bar.time||!sameNumericValue(plot.value,expected)) plotDifferences++
      }
    }
  }
  const sum = key => Object.values(checks).reduce((total,check)=>total+check[key],0)
  return {id:capture.id,version:capture.version,symbol:capture.symbol,timeframe:capture.timeframe,status:run.status,
    source_sha256:capture.source_sha256,file:capture.file,export_sha256:capture.sha256,rows:capture.rows.length,
    firstHistoryBar:capture.firstHistoryBar,firstBar:start,lastBar:capture.rows.at(-1).bar.time,reads:run.reads,
    checks,comparisons:sum('compared'),missing:sum('missing'),skipped:sum('skipped'),differences:sum('differences'),
    barDifferences,plotDifferences,logRows:active.length,logMetaMatches:chart||messages[0]===capture.meta,
    ...(firstBarDifference&&{firstBarDifference})}
}

async function replayNativeFiscalStatements(page) {
  const raw = (await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture = JSON.parse(raw)
  const captures = await Promise.all(fixture.captures.map(capture=>readCapture(capture,fixture)))
  const hour = captures.find(capture=>capture.id==='hour-v6')
  const events = observedInputs(hour,fixture)
  assert.equal(events.length,fixture.pairs.length)
  const issuer = await compareIssuerFilings(events)
  const results = []
  for (const capture of captures) {
    const {symbol,timeframe,source,rows,titles} = capture
    const market = {symbol,timeframe,symbolInfo:fixture.market[symbol],session:'regular'}
    const run = await executeChart(page,source,rows.map(({bar})=>bar),market,false,titles,[],events,
      'static',{},[],{logs:true,reads:true})
    assert.equal(run.status,'model',capture.id+': '+(run.message??run.status))
    results.push(compareCapture(capture,run,events))
  }
  const sum = key => results.reduce((total,capture)=>total+capture[key],0)
  return {source:fixture.source,fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,
    observedInputCapture:hour.id,updates:events.map(event=>({field:event.field,period:event.period,
      timestamps:event.dataset.items.map(point=>point.time)})),issuer,captures:results,bars:sum('rows'),
    comparisons:sum('comparisons'),missing:sum('missing'),skipped:sum('skipped'),differences:sum('differences'),
    barDifferences:sum('barDifferences'),plotDifferences:sum('plotDifferences')}
}

function fiscalStatementsSucceeded(report) {
  return report.differences===0 && report.barDifferences===0 && report.plotDifferences===0 &&
    report.captures.every(c=>c.logMetaMatches&&c.logRows===(c.version===4?0:c.rows))
}

async function main() {
  const [dist,output] = process.argv.slice(2)
  if (!output) throw Error('Pass the preview build and output report path.')
  await withPineBrowser(dist,async (page,runtime_sha256)=>{
    const report = await replayNativeFiscalStatements(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    const {captures,bars,comparisons,missing,skipped,differences,barDifferences,plotDifferences,issuer} = report
    console.log(JSON.stringify({bars,comparisons,missing,skipped,differences,barDifferences,plotDifferences,
      issuer:{matched:issuer.matched,differences:issuer.differences,missingInTradingView:issuer.missingInTradingView},
      captures:captures.map(({id,differences,barDifferences,plotDifferences,logMetaMatches})=>
        ({id,differences,barDifferences,plotDifferences,logMetaMatches}))}))
    if (!fiscalStatementsSucceeded(report)) process.exitCode=1
  })
}

module.exports = {replayNativeFiscalStatements,fiscalStatementsSucceeded}
if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1})
