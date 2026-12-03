const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {messagesFromCSV,pineMessages,sameNumericValue}=require('./pine-logs.cjs')
const {compareChartSeries,executeChart,replayInputs,withPineBrowser}=require('./pine-test-browser.cjs')
const {sourceOf}=require('./pine-native-company-events.cjs')

const fixtureName='pine-tv-price-currency-20261124.json'
const fixtureHash='0f3d34aa8484303a7588376ade8f38973406f6d29eaacd9a443df083b5caf530'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const stock='TWSE_DLY:2330',fx='FX_IDC:TWDUSD'
const afterWarmup=Date.UTC(2026,9,19)
const stringField=/(?:^want$|(?:currency|ccy|ticker|tickerid)$)/
const num=value=>{
  if(/^na(n)?$/i.test(value))return null
  assert.ok(value && Number.isFinite(Number(value)),value)
  return Number(value)
}
const comparable=(name,raw)=>stringField.test(name)?raw:num(raw)

function resultRows(messages,columns) {
  const records=Object.fromEntries(Object.keys(columns).map(tag=>[tag,[]]))
  for(const message of messages){
    const [tag,...cells]=message.split('|')
    const names=columns[tag]
    assert.ok(names && names.length===cells.length,'Bad '+tag+' record: '+message.slice(0,120))
    const values=Object.fromEntries(cells.map((cell,i)=>[names[i],tag==='FXMETA'?cell:comparable(names[i],cell)]))
    records[tag].push(values)
  }
  return records
}

async function readReferences(){
  const raw=(await readFile(path.join(replayInputs,fixtureName),'utf8')).replaceAll('\r\n','\n')
  assert.equal(sha(raw),fixtureHash)
  const fixture=JSON.parse(raw)
  const refs=await Promise.all(fixture.captures.map(async capture=>{
    const raw=await readFile(path.join(replayInputs,capture.file))
    assert.equal(sha(raw),capture.sha256,capture.file)
    const messages=messagesFromCSV(raw.toString('utf8'))
    assert.equal(messages.length,capture.rows,capture.file)
    const {id,version,symbol,timeframe,file,sha256,rows,source_sha256,columns}=capture
    const proof={id,version,symbol,timeframe,file,sha256,rows,source_sha256}
    return {proof,source:sourceOf(capture),columns,rows:resultRows(messages,columns)}
  }))
  return {fixture,refs}
}

function parentBar({time, time_close:closeTime,open,high,low,close,volume}) {
  return {time,closeTime,open,high,low,close,volume}
}

function sourceBar(row,prefix) {
  const cell=key=>row[prefix+'_'+key]
  return {time:cell('t'),closeTime:cell('tc'),open:cell('o'),high:cell('h'),low:cell('l'),close:cell('c'),volume:cell('vol')}
}

function candleSet(rows){
  const unique=new Map()
  for(const bar of rows){
    assert.ok(Number.isSafeInteger(bar.time) && bar.closeTime>bar.time,JSON.stringify(bar))
    if(unique.has(bar.time))assert.deepEqual(unique.get(bar.time),bar)
    else unique.set(bar.time,bar)
  }
  const result=[...unique.values()]
  assert.ok(result.every((bar,i)=>i===0||bar.time>=result[i-1].closeTime))
  return result
}

function marketFor(fixture,symbol,timeframe){
  return {symbol,timeframe,session:'regular',symbolInfo:{...fixture.chart[symbol],tickerid:symbol,pointvalue:1}}
}

function sourceData(fixture,byId){
  assert.deepEqual(byId.v5.rows,byId.v6.rows)
  const {CONVERT,INTRA}=byId.v6.rows
  const {FXBAR,FXMETA}=byId.fx.rows
  assert.deepEqual(FXMETA,[{ticker:fx,timezone:'Etc/UTC',quote:'USD',base:'TWD',mintick:'0.00001'}])
  // The native export includes a final tick on the still-open FX candle.
  // Use its historical snapshot for request alignment and the preceding closed
  // FX candles for the rate input.
  assert.equal(FXBAR.at(-1).time,FXBAR.at(-2).time)
  const fxBars=candleSet(FXBAR.slice(0,-1).map(parentBar))
  const rates=fxBars.slice(1).map((bar,i)=>({time:bar.time,value:fxBars[i].close}))
  const timeToIndex=new Map(fxBars.map(({time},i)=>[time,i]))
  for(const row of CONVERT){
    const previous=fxBars[timeToIndex.get(row.fx_open)-1]
    assert.deepEqual([previous.time,previous.closeTime,previous.close],[row.prev_fx_open,row.prev_fx_close,row.fx_value])
  }
  const daily=candleSet(CONVERT.map(row=>sourceBar(row,'d')))
  const hourly=candleSet(INTRA.map(row=>sourceBar(row,'l')))
  const weekly=candleSet(CONVERT.map(row=>sourceBar(row,'w')))
  assert.deepEqual(daily,byId.same.rows.FXSAME.map(parentBar))
  const feeds=[[stock,'1D',daily],[stock,'60',hourly],[stock,'1W',weekly],[fx,'1D',fxBars]].map(([symbol,timeframe,bars])=>
    ({symbol,timeframe,bars,symbolInfo:marketFor(fixture,symbol,timeframe).symbolInfo}))
  return {feeds,rates,events:[{kind:'currency_rate',ticker:'TWD',field:'USD',dataset:{unit:'USD/TWD',items:rates}}]}
}

const rowKey=(row,tag)=>tag==='INTRA'?row.parent+'/'+row.index:String(row.time)
function compareRows(expected,actual,columns,tag) {
  const map=new Map(actual.map(row=>[rowKey(row,tag),row]))
  const chronological=expected.map(row=>rowKey(row,tag)).join(',')===actual.map(row=>rowKey(row,tag)).join(',')
  const checks=Object.fromEntries(columns.map(name=>{
    const check={compared:expected.length,differences:0,missing:0}
    for(const row of expected){
      const time=rowKey(row,tag),got=map.get(time)?.[name],want=row[name]
      if(want===null)check.missing++
      if(sameNumericValue(got,want))continue
      check.differences++
      check.first??={time,expected:want,actual:got??null,present:got!==undefined}
    }
    return [name,check]
  }))
  return {rows:expected.length,emitted:actual.length,chronological,checks}
}

function plotReferences(ref){
  if(ref.proof.id==='same')return {currency_series:'u_close',currency_scalar:'scalar',currency_lower:'l_close'}
  return {daily_usd:'u_c',daily_sma_usd:'u_sma',week_usd:'wu_c',hour_last_usd:'last_hour'}
}

async function replay(page,fixture,ref,inputs) {
  const {proof,source,rows,columns}=ref
  const cross=proof.id!=='same'
  const dailyTag=cross?'CONVERT':'FXSAME'
  const begin=cross?afterWarmup:0
  const bars=rows[dailyTag].map(parentBar)
  const plots=plotReferences(ref)
  const chart=marketFor(fixture,proof.symbol,proof.timeframe)
  const run=await executeChart(page,source,bars,chart,false,Object.keys(plots),inputs.feeds,inputs.events,
    'static',{},[],{reads:true,logs:true})
  const actual=resultRows(pineMessages(run.logs,/^(CONVERT|INTRA|FXSAME)\|/),columns)
  const lastHour=new Map((rows.INTRA??[]).map(row=>[row.parent,row.lu_c]))
  const checkedLogs=Object.fromEntries(Object.entries(columns).map(([tag,names])=>{
    const input=row=>(row.time??row.parent)>=begin
    return [tag,compareRows(rows[tag].filter(input),actual[tag].filter(input),names,tag)]
  }))
  const checkedPlots=Object.fromEntries(Object.entries(plots).map(([id,name])=>{
    const rowsForPlot=rows[dailyTag].filter(row=>row.time>=begin).map(row=>({
      bar:parentBar(row),values:{v:name==='last_hour'?lastHour.get(row.time)??null:row[name]},
    }))
    return [id,compareChartSeries(run.plots?.[id]?.filter(item=>item.time>=begin),rowsForPlot,'v',sameNumericValue)]
  }))
  return {...proof,status:run.status,...(run.message&&{message:run.message}),reads:run.reads,
    inputChartBars:bars.length,warmupChartBars:bars.filter(bar=>bar.time<begin).length,logs:checkedLogs,plots:checkedPlots}
}

async function replayNativePriceCurrency(page){
  const {fixture,refs}=await readReferences()
  const byId=Object.fromEntries(refs.map(ref=>[ref.proof.id,ref]))
  const inputs=sourceData(fixture,byId)
  const captures=[]
  for(const id of ['v5','v6','same'])captures.push(await replay(page,fixture,byId[id],inputs))
  const expected=fixture.diagnostic
  const [stockBars]=inputs.feeds
  const run=await executeChart(page,sourceOf(expected),stockBars.bars,marketFor(fixture,stock,'1D'))
  const diagnostic={...expected,status:run.status,prepared:run.prepared,message:run.message,
    matched:run.status==='diagnostic'&&/currency/i.test(run.message??'')}
  delete diagnostic.sourceLines
  const values=byId.context.rows.FXCTX[0]
  const observed={forex:{...byId.fx.proof,uniqueBars:inputs.feeds.find(f=>f.symbol===fx).bars.length},
    context:{...byId.context.proof,metadata:Object.fromEntries(['orig','same','empty','usd','jpy','eur','inner'].map(name=>
      [name,['tickerid','currency','mintick','pricescale','minmove','pointvalue'].map(key=>values[name+'_'+key])]))}}
  const checks=captures.flatMap(c=>[...Object.values(c.logs).flatMap(log=>Object.values(log.checks)),...Object.values(c.plots)])
  const sum=key=>checks.reduce((n,c)=>n+c[key],0)
  return {fixture:'testdata/'+fixtureName,fixture_sha256:fixtureHash,sourceBars:inputs.feeds.map(f=>[f.symbol,f.timeframe,f.bars.length]),
    rateSamples:inputs.rates.length,sourceInputs_sha256:sha(JSON.stringify({feeds:inputs.feeds,rates:inputs.rates})),
    observed,captures,diagnostic,comparisons:sum('compared'),differences:sum('differences'),missing:sum('missing')}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const report=await replayNativePriceCurrency(page)
    await writeFile(output,JSON.stringify({runtime_sha256,...report},null,2)+'\n')
    const {comparisons,differences,missing,captures,diagnostic}=report
    console.log(JSON.stringify({comparisons,differences,missing,diagnostic,
      captures:captures.map(c=>({id:c.id,status:c.status,message:c.message,
        logs:Object.fromEntries(Object.entries(c.logs).map(([tag,log])=>[tag,{rows:log.rows,emitted:log.emitted,
          differences:Object.fromEntries(Object.entries(log.checks).filter(([,check])=>check.differences))}])),
        plots:Object.fromEntries(Object.entries(c.plots).filter(([,check])=>check.differences))}))},null,2))
    if(differences||!diagnostic.matched||captures.some(c=>c.status!=='model'))process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={replayNativePriceCurrency}
