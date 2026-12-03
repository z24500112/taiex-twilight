const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { executeChart, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, pineMessages } = require('../web/tests/browser/pine-logs.cjs')
const { readCaptures, prepareSite } = require('./pine-taiwan-halts.cjs')
const { sameBar } = require('./pine-taiwan-earnings.cjs')

const historyManifest = 'pine-tv-taiwan-halts-20261124.json'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const read = name => readFile(join(replayInputs,name))
const quoteFields = ['time','closeTime','open','high','low','close','volume']

function observations(messages,quoteTag,valueTag) {
  const quotes=[],values=[]
  const valuePattern=new RegExp(`^${valueTag}~(\\d+)~([\\w-]+)~\\|([\\s\\S]*)\\|$`)
  for(const line of messages) {
    if(line.startsWith(quoteTag+'~')) {
      const cells=line.split('~').slice(1)
      assert.ok(cells.length===quoteFields.length && cells.every(cell=>cell!==''&&Number.isFinite(Number(cell))),line)
      quotes.push(Object.fromEntries(quoteFields.map((field,i)=>[field,Number(cells[i])])))
    } else {
      const match=valuePattern.exec(line)
      assert.ok(match,line)
      values.push({time:Number(match[1]),field:match[2],text:match[3]})
    }
  }
  return {quotes,values}
}

async function program(fixture,id) {
  const spec=fixture.sources[id]
  const bytes=await read(spec.file)
  assert.equal(digest(bytes),spec.sha256,id)
  const source=bytes.toString('utf8')
  assert.ok(source.startsWith('//@version='+spec.version+'\n'),id)
  return source
}

async function sample(fixture,spec,history,quoteTag,valueTag) {
  const [source,packed]=await Promise.all([program(fixture,spec.source),read(spec.file)])
  assert.equal(digest(packed),spec.packed_sha256)
  const raw=gunzipSync(packed)
  assert.equal(digest(raw),spec.csv_sha256)
  const messages=messagesFromCSV(raw.toString('utf8'))
  assert.equal(messages.length,spec.logs)
  const {quotes,values}=observations(messages,quoteTag,valueTag)
  assert.deepEqual([quotes.length,quotes[0].time,quotes.at(-1).time],[spec.bars,spec.first,spec.last])
  assert.deepEqual(values.map(row=>[row.time,row.field]),quotes.flatMap(bar=>spec.fields.map(field=>[bar.time,field])))
  const bars=quotes.map(quote=>{
    const native=history.captured[history.nativeIndex.get(quote.time)]
    const local=history.bars[history.siteIndex.get(quote.time)]
    assert.ok(native&&local&&!native.forming&&sameBar(native,quote)&&sameBar(local,quote),'Unpaired stock bar '+quote.time)
    return local
  })
  return {spec,source,bars,quotes,values}
}

async function compare(page,fixture,sample,market,calendars,{quoteTag,valueTag,plotTitle}) {
  const {spec,source,bars,quotes,values}=sample
  const tags=new RegExp(`^(?:${quoteTag}|${valueTag})~`)
  const execution=await executeChart(page,source,bars,market,false,[plotTitle],[],[],'static',{},[],{calendars,logs:true})
  const actual=observations(pineMessages(execution.logs,tags),quoteTag,valueTag)
  const fields=Object.fromEntries(spec.fields.map(field=>[field,{compared:0,differences:0}]))
  for(const [i,expected] of values.entries()) {
    const check=fields[expected.field]
    const value=actual.values[i]
    check.compared++
    if(value?.time===expected.time&&value.field===expected.field&&value.text===expected.text)continue
    check.differences++
    check.first??={expected,actual:value??null}
  }
  const result={id:spec.id,version:spec.version,source_sha256:fixture.sources[spec.source].sha256,csv_sha256:spec.csv_sha256,
    bars:bars.length,status:execution.status,message:execution.message,prepared:execution.prepared,rendered:execution.rendered,
    quoteMatch:JSON.stringify(actual.quotes)===JSON.stringify(quotes),valueCount:actual.values.length,
    extraValues:Math.max(0,actual.values.length-values.length),fields,compared:values.length,
    differences:Object.values(fields).reduce((count,row)=>count+row.differences,0)}
  return result
}

function compilerEntries(message='') {
  return message.split('\n').filter(Boolean).map(text=>{
    const located=/^第 (\d+) 行，第 (\d+) 欄：(.*)$/.exec(text)
    return {line:located?Number(located[1]):null,column:located?Number(located[2]):null,
      message:(located?located[3]:text).replace(/^Pine Script v[1-4] Error at @L\d+:C\d+: /,'')}
  })
}

async function replayLogCases(options) {
  const {manifest,quoteTag,valueTag}=options
  const [dist,out,beforePath]=process.argv.slice(2)
  assert.ok(dist&&out,'Pass the preview build and report path')
  const [bytes,rawHistory]=await Promise.all([read(manifest),read(historyManifest)])
  const fixture=JSON.parse(bytes), historyFixture=JSON.parse(rawHistory)
  const {native}=await readCaptures(historyFixture)
  const site=await prepareSite(historyFixture,native)
  const {symbol,timeframe,session}=fixture
  const history=site.series.get(symbol+'/'+timeframe)
  const market={symbol,timeframe,session,symbolInfo:history.symbolInfo}
  const samples=await Promise.all(fixture.captures.map(spec=>sample(fixture,spec,history,quoteTag,valueTag)))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[],diagnostics=[]
    for(const expected of samples) {
      const row=await compare(page,fixture,expected,market,site.calendars,options)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,quotes:row.quoteMatch,
        differences:Object.fromEntries(Object.entries(row.fields).filter(([,row])=>row.differences).map(([key,row])=>[key,row.first]))}))
    }
    for(const spec of fixture.diagnostics) {
      const source=await program(fixture,spec.source)
      const result=await executeChart(page,source,samples[0].bars.slice(0,2),market,false,[],[],[],'static',{},[],{fullDiagnostic:true})
      const actual=result.status==='diagnostic'?compilerEntries(result.message):[]
      const matched=result.status==='diagnostic'&&!result.prepared&&!result.rendered&&JSON.stringify(spec.entries)===JSON.stringify(actual)
      diagnostics.push({id:spec.id,source_sha256:fixture.sources[spec.source].sha256,status:result.status,
        phase:result.status==='diagnostic'?(result.prepared?'runtime':'compile'):null,native:spec,actual,matched})
      console.log(JSON.stringify({id:spec.id,status:result.status,matched,actual}))
    }
    const summary={bars:cases.reduce((n,row)=>n+row.bars,0),compared:cases.reduce((n,row)=>n+row.compared,0),
      differences:cases.reduce((n,row)=>n+row.differences,0),quotes:cases.filter(row=>row.quoteMatch).length,
      diagnostics:diagnostics.length,matched:diagnostics.filter(row=>row.matched).length,
      entries:diagnostics.reduce((n,row)=>n+row.native.entries.length,0),matchedEntries:diagnostics.filter(row=>row.matched)
        .reduce((n,row)=>n+row.actual.length,0)}
    const passed=cases.every(row=>row.status==='model'&&row.prepared&&row.rendered&&row.quoteMatch&&row.differences===0&&row.extraValues===0)&&
      summary.matched===summary.diagnostics
    const inputs={fixture:digest(bytes),halts:digest(rawHistory),stock:site.hashes.stock,calendar:site.hashes.calendar}
    const report={runtime_sha256,fixture:manifest,symbol,timeframe,inputs,cases,diagnostics,summary,passed}
    if(beforePath) {
      const prior=await readFile(beforePath),before=JSON.parse(prior)
      assert.deepEqual(before.inputs,inputs)
      report.baseline={sha256:digest(prior),runtime_sha256:before.runtime_sha256,summary:before.summary}
    }
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,passed}))
    if(beforePath&&!passed)process.exitCode=1
  })
}

module.exports={compilerEntries,replayLogCases}
if(require.main===module)replayLogCases({manifest:'pine-tv-taiwan-format-types-20261126.json',quoteTag:'PFMQ',valueTag:'PFMT',plotTitle:'PFMT Close'})
  .catch(error=>{console.error(error);process.exitCode=1})
