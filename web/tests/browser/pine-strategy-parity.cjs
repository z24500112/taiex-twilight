// Usage: node tests/browser/pine-strategy-parity.cjs <OpenPineScript/conformance> <preview-dist> <report.json>
const { readFile, readdir, writeFile } = require('node:fs/promises')
const path = require('node:path')
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const { withPineBrowser, executeChart } = require('./pine-test-browser.cjs')
const {parseLogs,messagesFromCSV,pineMessages,sameValue}=require('./pine-logs.cjs')
const {replayNativeLiveBroker,liveBrokerReplaySucceeded}=require('./pine-native-live-broker.cjs')
const {replayNativeSecondaryBroker,secondaryBrokerReplaySucceeded}=require('./pine-native-secondary-broker.cjs')
const {replayNativeFillCallback,fillCallbackSucceeded}=require('./pine-native-fill-callback.cjs')
const {replayNativeConditionalOrders,conditionalOrdersSucceeded}=require('./pine-native-conditional-orders.cjs')
const {replayNativeFillRecalc,fillRecalcSucceeded}=require('./pine-native-fill-recalc.cjs')
const {replayNativeHistoricalFills,historicalFillsSucceeded}=require('./pine-native-historical-fills.cjs')

function parseCapture(text) {
  const lines = text.trim().split(/\r?\n/).slice(1).map(line =>
    line.slice(line.indexOf(',') + 1).replace(/^"|"$/g, '').replaceAll('""','"'))
  const meta = Object.fromEntries(lines.find(l => l.startsWith('OPSMETA|')).slice(8).split(',').map(s => s.split('=')))
  const fields = lines.find(l => l.startsWith('OPSHEAD|')).slice(8).split(',')
  const rows = lines.filter(l => l.startsWith('OPS|')).flatMap(l => l.slice(4).split('|'))
    .map(row => Object.fromEntries(row.split(',').map((v,i) => [fields[i],Number(v)])))
  const rawTrades=lines.filter(l=>l.startsWith('OPSCLOSED|')).flatMap(l=>l.split(';').slice(1).filter(Boolean).map(s=>s.split(':')))
  const trades=rawTrades.map(row=>row.slice(-6).map(Number))
  const totals = Object.fromEntries(lines.find(l => l.startsWith('OPSCOUNT|')).slice(9).split(',').map(s => s.split('=')))
  if (!rows.length || rows.some((r,i) => r.bar_index !== i) || trades.length !== Number(totals.closed)) {
    throw Error('Incomplete reference capture for '+meta.script)
  }
  return {meta,rows,trades,rawTrades}
}

function directionEvidence(rows,rawTrades,fills,plots){
  const position=plots.position_size
  // These call sites submit explicit directions in both pinned pyr0 scripts.
  // The two API consumers, opposite-side reversals and same-side additions
  // disambiguate the meaning of the enum independently of an order ID.
  return Object.fromEntries(Object.entries({
    long:{entry:[22,29],order:[42,43,44],orderId:'L',sign:1},
    short:{entry:[25],order:[47],orderId:'S',sign:-1},
  }).map(([name,probe])=>{
    const states={}
    for(const operation of ['entry','order']){
      states[operation]=probe[operation].map(bar=>{
        const expected=rows[bar].position_size-rows[bar-1].position_size
        const before=position?.[bar-1],after=position?.[bar]
        const actual=before?.time===rows[bar-1].time && after?.time===rows[bar].time ? after.value-before.value:null
        return {bar,expected,actual,match:Math.sign(expected)===probe.sign && actual===expected}
      })
    }
    // Match the original, uninstrumented ledger by entry id, time and side.
    const entries=probe.entry.map(i=>{
      const ref=rawTrades.find(r=>r[0]===probe.orderId && Number(r.at(-6))===i)
      const trade=fills.find(t=>t.entry.id===probe.orderId && t.entry.time===rows[i].time)
      return {bar:i,id:probe.orderId,matched:!!ref && Math.sign(Number(ref.at(-2)))===probe.sign && trade?.side===name}
    })
    return [name,{...states,entries}]
  }))
}

const variables = {position_size:'position_size',avg_price:'position_avg_price',netprofit:'netprofit',opentrades:'opentrades',closedtrades:'closedtrades'}
function compareCloseTiming(rows,trades,fills){
  // In phases 7..10 each "L" entry is submitted at offset 1 and each
  // close at offset 6. Only phases 8 and 10 use an explicit true.
  return [7,8,9,10].map(phase=>{
    const entry=phase*20+2,signal=phase*20+6,immediate=phase%2===0,exit=immediate?signal:signal+1
    const trade=fills.find(t=>t.entry.id==='L' && t.entry.time===rows[entry].time)
    const ref=trades.find(r=>r[0]==='L' && Number(r.at(-6))===entry)
    const exitPrice=immediate?rows[exit].close:rows[exit].open
    const matched=!!ref && Number(ref.at(-5))===exit && Number(ref.at(-4))===rows[entry].open &&
      Number(ref.at(-3))===exitPrice && trade?.entry.price===rows[entry].open && trade?.exit?.time===rows[exit].time &&
      trade.exit.price===exitPrice
    return {entry,signal,exit,entryPrice:rows[entry].open,exitPrice,immediate,matched}
  })
}
async function compareDirectionTypes(page,version,bars,market) {
  const prefix='//@version='+version+'\nstrategy("Direction types")\n'
  const cases={
    booleanAssignment:['bool mismatch = strategy.short\nplot(mismatch ? 1 : 0)','strategy_direction'],
    booleanOrder:['strategy.order("S", false)','direction 需要'],
    booleanEntry:['strategy.entry("L", true)','direction 需要'],
    namedWhen:['strategy.entry("L", strategy.long, when=strategy.short)',version===6?'不接受 when':'strategy_direction'],
    conditionalAlias:['side = close > open ? strategy.long : strategy.short\nstrategy.order("both", side)',''],
    booleanWhen:['strategy.entry("long", strategy.long, when=true)',version===6?'不接受 when':''],
  }
  if(version===5)cases.positionalWhen=['strategy.close("Short", strategy.long)','strategy_direction']
  const results={}
  for(const [key,[body,diagnostic]] of Object.entries(cases)){
    const run=await executeChart(page,prefix+body,bars.slice(0,4),market)
    const matched=diagnostic?run.status==='diagnostic' && run.message.includes(diagnostic):run.status==='model'
    results[key]={status:run.status,matched,...(run.message&&{message:run.message})}
  }
  return results
}
function compare(rows, trades, observed, plots) {
  const checks = {}
  function check(field, index, actual, expected) {
    const item = checks[field] ||= {compared:0, differences:0}
    item.compared++
    if (actual === null && Number.isNaN(expected)) return
    if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.abs(actual-expected) > 1e-6) {
      item.differences++
      item.first ||= {index,expected,actual:actual??null}
    }
  }
  const index = new Map(rows.map((bar,i) => [bar.time,i]))
  const ledger = observed.map(t => ({
    entry:index.get(t.entry.time), exit:t.exit ? index.get(t.exit.time) : Infinity, price:t.entry.price,
    close:t.exit?.price, size:t.side==='short'?-t.qty:t.qty, profit:t.pnl,
  }))
  const closed = ledger.filter(t => t.exit!==Infinity)
  check('closed_count',0,closed.length,trades.length)
  for (const [i, expected] of trades.entries()) {
    const actual = closed[i] || {}
    for (const [j, field] of ['entry','exit','price','close','size','profit'].entries()) check(field,i,actual[field],expected[j])
  }
  for (const [i, bar] of rows.entries()) for (const field of Object.keys(variables)) {
    const point = plots[field]?.[i]
    check(field,i,point?.time===bar.time ? point.value : undefined,bar[field])
  }
  return checks
}

async function compareOcaCancel(page,source,csv,rows,bars,market,original,logged,rawTrades){
  const first=100,last=119,pairedBar=106
  const ref=parseLogs(messagesFromCSV(csv)),actual=parseLogs(logged)
  const columns=['bar_index','tag','position_size','avg_price','opentrades','closedtrades','netprofit','open_ids']
  const phase=rows.slice(first,last+1)
  let comparisons=0,differences=0
  for(const bar of phase)for(const name of columns){
    const want=ref.rows.get(bar.time)[ref.header.indexOf(name)]
    const got=actual.rows.get(bar.time)?.[actual.header.indexOf(name)]
    comparisons++
    if(!sameValue(got,want))differences++
  }
  const index=new Map(rows.map((r,i)=>[r.time,i]))
  const referenceTrades=rawTrades.filter(r=>Number(r[2])>=first).map(r=>[r[0],r[1],Number(r[2]),Number(r[3]),Number(r[5])])
  const observed=original.filter(t=>index.get(t.entry.time)>=first).map(t=>[
    t.entry.id,t.exit?.id??null,index.get(t.entry.time),index.get(t.exit?.time)??null,t.exit?.price??null,
  ])
  // The original P is submitted while three entries are already open.
  // Raise the cap in both comparison runs so grouping alone changes the result.
  const extraSlot=source.replace('pyramiding = 3, commission_type','pyramiding = 4, commission_type')
  const differentGroup=extraSlot.replace(/(strategy\.entry\("P"[^\r\n]*oca_name\s*=\s*)"g"/,'$1"other"')
  assert.notEqual(extraSlot,source)
  assert.notEqual(differentGroup,extraSlot)
  const grouped=await executeChart(page,extraSlot,bars,market,true)
  const separate=await executeChart(page,differentGroup,bars,market,true)
  function findP(run){
    const trade=run.fills?.find(t=>t.entry.id==='P'||t.exit?.id==='P')
    const fill=trade?.entry.id==='P'?trade.entry:trade?.exit
    return {status:run.status,filled:!!fill,bar:fill&&index.get(fill.time),price:fill?.price}
  }
  return {first,last,pairedBar,columns,comparisons,differences,referenceTrades,observed,
    sameLedger:JSON.stringify(referenceTrades)===JSON.stringify(observed),
    paths:{open:rows[pairedBar].open,high:rows[pairedBar].high,low:rows[pairedBar].low},
    extraSlot:{grouped:findP(grouped),separate:findP(separate)}}
}

async function compareV4Ledger(page,directory) {
  const script='v5/parity/harness_strategy_v4_long.pine'
  const file='common/strategy_v4_trades_golden.test.ts'
  const inputs='v5/parity/harness_strategy_pyr3.BTCUSDT.1D.csv'
  async function readPinned(name,digest) {
    const text=(await readFile(path.join(directory,name),'utf8')).replaceAll('\r\n','\n')
    assert.equal(createHash('sha256').update(text).digest('hex'),digest,name)
    return text
  }
  const source_sha256='fb7a6ad1f55914cced884eee9b0d1a2c651b8834c587eadd56b91b4bd3982d38'
  const reference_sha256='ab9caeaeae11e2ff2939988c04df9bfca16e0ee8a746bca4e2900ea59f6bce4d'
  const inputs_sha256='ac543185c79d049d2032dc4a9f5972521266651362a3cfc3de41e3788d9904ee'
  const [source,reference,prices]=await Promise.all([readPinned(script,source_sha256),readPinned(file,reference_sha256),readPinned(inputs,inputs_sha256)])
  const table=reference.match(/^const TV:.*? = \[\n([\s\S]*?)^\];/m)[1]
  const expected=table.trim().split('\n').map(line=>JSON.parse(line.trim().replace(/,$/,'')))
  assert.equal(expected.length,9)
  const {meta,rows}=parseCapture(prices)
  const bars=rows.slice(0,300).map(({time,open,high,low,close,volume})=>({time,open,high,low,close,volume,closeTime:time+86400000}))
  assert.equal(bars.length,300)
  const market={symbol:meta.tickerid,timeframe:'1D',symbolInfo:{ticker:'BTCUSDT',prefix:'BINANCE',tickerid:meta.tickerid,
    timezone:meta.timezone,type:meta.type,mintick:Number(meta.mintick),session:'24x7',currency:'USDT',pointvalue:1}}
  const {fills=[],...run}=await executeChart(page,source,bars,market,true)
  const checks={}
  function check(name,index,actual,expected) {
    const field=checks[name]??={compared:0,differences:0}
    field.compared++
    if(actual!==expected){field.differences++;field.first??={index,actual:actual??null,expected}}
  }
  const closed=fills.filter(t=>t.exit)
  const boolOrders={true:[],false:[]}
  // These are the literal arguments and IDs of the nine entry fills in the
  // pinned strategy, in execution order. The external ledger supplies the side.
  const literalCalls=[['Long',true],['Short',false],['Short',false],['S2',false],['Long',true],
    ['Long',true],['S2',false],['O',false],['P',true]]
  const cents=value=>Number.isFinite(value)?Math.round(value*100):null
  check('closed_count',0,closed.length,expected.length)
  for(const [i,[side,entryDay,price,exitDay,exitPrice,profit]] of expected.entries()){
    const trade=closed[i]
    const [id,value]=literalCalls[i]
    boolOrders[value].push({id,day:entryDay,side,matched:trade?.side===side && side===(value?'long':'short') &&
      trade.entry.id===id && trade.entry.time===Date.parse(entryDay+'T00:00:00Z')})
    check('side',i,trade?.side,side)
    check('size',i,trade?.qty,1)
    check('entry',i,trade?.entry.time,Date.parse(entryDay+'T00:00:00Z'))
    check('exit',i,trade?.exit.time,Date.parse(exitDay+'T00:00:00Z'))
    check('price_cents',i,cents(trade?.entry.price),cents(price))
    check('close_cents',i,cents(trade?.exit.price),cents(exitPrice))
    check('profit_cents',i,cents(trade?.pnl),cents(profit))
  }
  return {file,script,inputs,source_sha256,reference_sha256,inputs_sha256,version:4,evidenceKind:'tv-list-of-trades',
    bars:bars.length,expectedTrades:expected.length,...run,checks,boolOrders}
}

async function compareTrailingExits(page,directory,version) {
  const base=version===5?'v5/parity/harness_release_notes_04':'v6/golden/harness_release_notes_04_v6'
  const script=base+'.pine',file=base+'.BTCUSDT.1D.csv'
  const [source,reference]=await Promise.all([script,file].map(name=>readFile(path.join(directory,name),'utf8')))
  const digest=text=>createHash('sha256').update(text.replaceAll('\r\n','\n')).digest('hex')
  const ref=parseLogs(messagesFromCSV(reference)), bars=[]
  const duration=86400000, checks={}
  for(const row of ref.rows.values()){
    const [time,open,high,low,close,volume,index]=row.slice(0,7).map(Number)
    assert.equal(index,bars.length)
    bars.push({time,closeTime:time+duration,open,high,low,close,volume})
  }
  const info=ref.meta
  const market={symbol:info.tickerid,timeframe:'1D',symbolInfo:{ticker:'BTCUSDT',tickerid:info.tickerid,prefix:'BINANCE',
    type:info.type,mintick:Number(info.mintick),pointvalue:1,timezone:info.timezone,session:'24x7',currency:'USDT'}}
  // Properties recorded in the capture author's strategy_harness_golden.test.ts.
  const properties=version===6?{initial_capital:100000}:{}
  const run=await executeChart(page,source,bars,market,false,[],[],[],'static',properties,[],{logs:true})
  const messages=pineMessages(run.logs,/^OPS(?:HEAD|LAST)?\|/)
  const observed=parseLogs(messages)
  for(const [i,name] of ref.header.entries()){
    const check=checks[name]={compared:0,differences:0}
    for(const [time,row] of ref.rows){
      const actual=observed.rows.get(time)?.[observed.header.indexOf(name)]
      check.compared++
      if(!sameValue(actual,row[i])){check.differences++;check.first??={time,expected:row[i],actual:actual??null}}
    }
  }
  return {script,file,version,properties,evidenceKind:'strategy-state-logs',source_sha256:digest(source),reference_sha256:digest(reference),
    bars:bars.length,status:run.status,message:run.message,loggedBars:observed.rows.size,
    headerExact:ref.header.join(',')===observed.header.join(','),checks}
}

async function main() {
  const [directory, dist, output] = process.argv.slice(2)
  if (!output) throw Error('Pass the conformance directory, preview build and report path.')
  const captures = []
  await withPineBrowser(dist,async (page,hash) => {
    captures.push(await compareV4Ledger(page,directory))
    for(const version of [5,6])captures.push(await compareTrailingExits(page,directory,version))
    for (const folder of ['v5/parity','v6/golden']) {
      for (const file of (await readdir(path.join(directory,folder))).sort()) {
        if (!/^harness_strategy_.*\.csv$/.test(file)) continue
        const script = file.split('.')[0] + '.pine'
        const source = await readFile(path.join(directory,folder,script),'utf8')
        const csv=await readFile(path.join(directory,folder,file),'utf8')
        const {meta,rows,trades,rawTrades} = parseCapture(csv)
        const [prefix,ticker] = meta.tickerid.split(':')
        const daily = ['1D','D'].includes(meta.timeframe)
        const duration = daily ? 86_400_000 : Number(meta.timeframe)*60_000
        const bars = rows.map(({time,open,high,low,close,volume}) => ({time,closeTime:time+duration,open,high,low,close,volume}))
        const market = {symbol:meta.tickerid,timeframe:daily?'1D':meta.timeframe,symbolInfo:{
          ticker, tickerid:meta.tickerid,prefix,currency:meta.type==='crypto'?'USDT':'USD',type:meta.type,
          mintick:Number(meta.mintick),pointvalue:1,timezone:meta.timezone,session:meta.type==='crypto'?'24x7':'0930-1600',
        }}
        const observeOca=script==='harness_strategy_exit_mix.pine'
        const original=await executeChart(page,source,bars,market,true,[],[],[],'static',{},[],{logs:observeOca})
        const {fills,logs,logFrames,...outcome}=original
        const ocaLogs=pineMessages(logs,/^OPS(?:HEAD|LAST)?\|/)
        // The ledger can include same-bar fills processed AFTER the script observed
        // position_size. Compare the original ledger directly, then observe script-time
        // state on a second run using read-only plots at the end of that same program.
        const plotsSource = Object.entries(variables).map(([name,v]) => 'plot(strategy.'+v+', "'+name+'")').join('\n')
        const instrumented = fills && await executeChart(page,source+'\n'+plotsSource,bars,market,false,Object.keys(variables))
        const checks = fills && compare(rows,trades,fills,instrumented.plots||{})
        const digest=text=>createHash('sha256').update(text.replaceAll('\r\n','\n')).digest('hex')
        const directions=/^harness_strategy_pyr0(?:_v6)?\.pine$/.test(script) && fills &&
          directionEvidence(rows,rawTrades,fills,instrumented.plots||{})
        const version=Number(folder[1])
        const typeChecks=directions && await compareDirectionTypes(page,version,bars,market)
        const ocaCancel=observeOca && fills && await compareOcaCancel(page,source,csv,rows,bars,market,fills,ocaLogs,rawTrades)
        captures.push({version,file:folder+'/'+file,script:folder+'/'+script,bars:rows.length,expectedTrades:trades.length,...outcome,
          ...(directions && {directions,typeChecks,closeTiming:compareCloseTiming(rows,rawTrades,fills)}),
          ...(ocaCancel && {ocaCancel}),
          ...((directions||ocaCancel) && {source_sha256:digest(source),reference_sha256:digest(csv)}),
          plotRun:instrumented?.status,checks})
      }
    }
    const nativeLiveBroker=await replayNativeLiveBroker(page)
    const nativeSecondaryBroker=await replayNativeSecondaryBroker(page)
    const nativeFillCallback=await replayNativeFillCallback(page)
    const nativeConditionalOrders=await replayNativeConditionalOrders(page)
    const nativeFillRecalc=await replayNativeFillRecalc(page)
    const nativeHistoricalFills=await replayNativeHistoricalFills(page)
    const metrics = captures.flatMap(c => Object.values(c.checks||{}))
    const report = {runtime_sha256:hash,
      source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      tolerance:1e-6, comparisons:metrics.reduce((a,m)=>a+m.compared,0), differences:metrics.reduce((a,m)=>a+m.differences,0), captures,
      nativeLiveBroker,nativeSecondaryBroker,nativeFillCallback,nativeConditionalOrders,nativeFillRecalc,nativeHistoricalFills}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({captures:captures.length,compared:report.comparisons,differences:report.differences,
      realtimeComparisons:nativeLiveBroker.comparisons,realtimeDifferences:nativeLiveBroker.differences,
      secondaryBrokerComparisons:nativeSecondaryBroker.comparisons,secondaryBrokerDifferences:nativeSecondaryBroker.differences,
      fillCallbackComparisons:nativeFillCallback.comparisons,fillCallbackDifferences:nativeFillCallback.differences,
      conditionalComparisons:nativeConditionalOrders.comparisons,conditionalDifferences:nativeConditionalOrders.differences,
      fillRecalcComparisons:nativeFillRecalc.comparisons,fillRecalcDifferences:nativeFillRecalc.differences,
      historicalFillComparisons:nativeHistoricalFills.comparisons,historicalFillDifferences:nativeHistoricalFills.differences}))
    const oca=captures.find(c=>c.ocaCancel)?.ocaCancel
    console.log(JSON.stringify(oca))
    if(report.differences || !liveBrokerReplaySucceeded(nativeLiveBroker) ||
      !secondaryBrokerReplaySucceeded(nativeSecondaryBroker) || !fillCallbackSucceeded(nativeFillCallback) ||
      !conditionalOrdersSucceeded(nativeConditionalOrders) ||
      !fillRecalcSucceeded(nativeFillRecalc) ||
      !historicalFillsSucceeded(nativeHistoricalFills) ||
      !oca?.sameLedger || oca.differences ||
      oca.extraSlot.grouped.status!=='model' || oca.extraSlot.grouped.filled || !oca.extraSlot.separate.filled ||
      captures.some(c=>c.status!=='model' || Object.values(c.typeChecks??{}).some(t=>!t.matched)))process.exitCode=1
  })
}
main().catch(error=>{ console.error(error);process.exitCode=1 })
