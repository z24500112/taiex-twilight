// Replay TradingView's two daily ZigZag projections and their v5 runtime errors.
// node --experimental-strip-types scripts/pine-taiwan-zigzag-projections.cjs <preview> <report> <site API log> [baseline]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { gunzipSync } = require('node:zlib')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')
const { record, totals } = require('./pine-taiwan-earnings.cjs')
const { executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, pineMessages } = require('../web/tests/browser/pine-logs.cjs')

const fixture = 'pine-tv-taiwan-zigzag-projections-20261125.json'
const chartFields = ['closeTime','open','high','low','close','volume']
const stateFields = ['first','last','history','realtime','new','confirmed','lastConfirmedHistory']
const pivotFields = ['high','start','startIndex','startPrice','end','endIndex','endPrice','volume',
  'x1','y1','x2','y2','labelX','labelY']
const prefix = /^TW(?:Z[BTFP]|BS|OF)~/
const read = file => readFile(join(replayInputs,file))
const sha = value => createHash('sha256').update(value).digest('hex')

function numbers(cells) {
  return cells.map(cell=>{
    if(cell==='NaN') return null
    assert.ok(cell!==''&&Number.isFinite(Number(cell)),cell)
    return Number(cell)
  })
}

function values(fields,cells) {
  assert.equal(fields.length,cells.length,fields.join('/'))
  return Object.fromEntries(fields.map((field,index)=>[field,cells[index]]))
}

function parse(messages) {
  return messages.map(message=>{
    const [tag,stamp,...cells] = message.split('~')
    const time=Number(stamp)
    assert.ok(Number.isSafeInteger(time),message)
    let key=tag+'/'+stamp, fields
    if(tag==='TWZB') {
      fields=values([...chartFields,'index',...stateFields,'previousHistory','lines','labels'],numbers(cells))
    } else if(tag==='TWZT') {
      key+='/'+cells.shift()
      fields=values(['changed','pivots','sum','projected','enabled'],numbers(cells))
    } else if(tag==='TWZP'||tag==='TWZF') {
      key+='/'+cells.shift()
      const index=cells.shift(), present=cells.shift()
      assert.ok(present==='1'||present==='0',message)
      key+='/'+index
      fields={present:Number(present),...values(present==='1'?pivotFields:[],numbers(cells))}
    } else if(tag==='TWBS') {
      fields=values([...chartFields,'index'],numbers(cells.slice(0,7)))
      for(const [i,slot] of ['current','prior','earlier'].entries()){
        const flags=cells[7+i]
        fields[slot+'.evaluated']=flags!=='-'
        if(flags==='-')continue
        assert.match(flags,/^[01N]{7}$/)
        for(const [j,flag] of Array.from(flags).entries())fields[slot+'.'+stateFields[j]]=flag==='N'?null:Number(flag)
      }
    } else {
      assert.equal(tag,'TWOF')
      fields=values(['ok','noPoint'],numbers(cells))
    }
    return {tag,key,time,fields}
  })
}

async function inputFile(file,digest,{packed}={}) {
  const bytes=await read(file)
  if(packed)assert.equal(sha(bytes),packed,file)
  const raw=packed ? gunzipSync(bytes) : bytes
  assert.equal(sha(raw),digest,file)
  return raw
}

function matchBars(nativeBars,siteBars,checks,prefix,columns) {
  record(checks,prefix+'.length',nativeBars[0].time,nativeBars.length,siteBars.length)
  const indexed=new Map(siteBars.map(bar=>[bar.time,bar]))
  for(const bar of nativeBars)for(const column of columns)
    record(checks,prefix+'.'+column,bar.time,bar[column],indexed.get(bar.time)?.[column])
}

function replayBars(sample,site,warmup) {
  const { spec,rows }=sample
  const tape=rows.filter(row=>row.tag===spec.tag)
  assert.equal(tape.length,spec.bars,spec.id)
  assert.deepEqual([tape[0].time,tape.at(-1).time],[spec.first,spec.last])
  const start=spec.tag==='TWZB' ? warmup[0].time : spec.first
  const known=site.filter(bar=>bar.time>=start&&bar.time<=spec.last)
  const checks={}
  matchBars(tape.map(row=>({time:row.time,...row.fields})),known.filter(bar=>bar.time>=spec.first),checks,'chart',['time',...chartFields])
  if(spec.tag==='TWZB'){
    matchBars(warmup,known.filter(bar=>bar.time<spec.first),checks,'warmup',['time',...chartFields.slice(1)])
  }
  const last=tape.at(-1).fields
  const state=spec.tag==='TWZB' ? stateFields.map(name=>last[name]) : stateFields.map(name=>last['current.'+name])
  assert.deepEqual(state,[0,1,1,0,1,0,0],spec.id+' replay tail')
  // Bar Replay initializes its last candle as historical and unconfirmed.
  // Keep the database OHLCV unchanged and pass the observed confirmation flag.
  assert.ok(known.every(bar=>!bar.forming),spec.id)
  const bars=known.map(bar=>bar.time===spec.last?{...bar,forming:true}:bar)
  return {bars,checks,totals:totals(Object.values(checks))}
}

function compareLogs(checks,expected,observed) {
  const actual=new Map(observed.map(row=>[row.key,row]))
  assert.equal(actual.size,observed.length)
  record(checks,'logOrder',expected.at(-1).time,expected.map(row=>row.key).join('\n'),observed.map(row=>row.key).join('\n'))
  for(const row of expected) {
    const seen=actual.get(row.key)?.fields
    for(const [name,value] of Object.entries(row.fields))
      record(checks,row.tag+'.'+name,row.time,value,seen?.[name])
  }
}

function compareDrawings(checks,run,sample) {
  const {rows,spec}=sample
  const last=spec.last
  const confirmed=rows.filter(row=>row.tag==='TWZT'&&row.time===last)
  const pivots=rows.filter(row=>row.tag==='TWZF')
  assert.equal(pivots.length,confirmed.reduce((count,row)=>count+row.fields.pivots,0))
  const lineKey=({xloc,x1,y1,x2,y2})=>JSON.stringify([xloc,x1,y1,x2,y2])
  const labelKey=({xloc,x,y})=>JSON.stringify([xloc,x,y])
  const lineKeys=pivots.map(({fields})=>lineKey({xloc:'bar_time',...fields})).sort()
  const labelKeys=pivots.map(({fields})=>labelKey({xloc:'bar_time',x:fields.labelX,y:fields.labelY})).sort()
  const compare=(kind,wanted,actual)=>{
    record(checks,kind+'.length',last,wanted.length,actual.length)
    for(const [i,key] of wanted.entries())record(checks,kind+'.coordinates',last,key,actual[i])
  }
  const lines=run.drawings?.lines??[], labels=run.rendering?.labels??[]
  compare('line',lineKeys,lines.map(lineKey).sort())
  compare('label',labelKeys,labels.map(labelKey).sort())
  const projected=confirmed.reduce((count,row)=>count+row.fields.projected,0)
  const dashed=lines.filter(line=>line.style==='dashed').length
  record(checks,'line.projections',last,projected,dashed)
  return {pivots:pivots.length,projected,dashed}
}

async function main(){
  const [dist,out,receipt,baselineFile]=process.argv.slice(2)
  assert.ok(dist&&out&&receipt,'Pass the preview build, report and site API receipt')
  const {inputs,site,market,calendars}=await loadStrategyInputs(fixture,receipt)
  const native=JSON.parse(await read(fixture))
  const library=await inputFile(native.library.file,native.library.sha256)
  inputs.library=sha(library)
  const libraries=[{...native.library,source:library.toString('utf8')}]
  const programs=new Map(await Promise.all(Object.entries(native.sources).map(async ([name,program])=>[name,
    {...program,source:(await inputFile(program.file,program.sha256)).toString('utf8')} ])))
  const rawWarmup=await read(native.warmup.file)
  const warmupCSV=gunzipSync(rawWarmup)
  inputs.warmup=sha(warmupCSV)
  assert.equal(inputs.warmup,native.warmup.csv_sha256)
  const dailyRows=parseChartExport(warmupCSV,native.warmup.plots,{allowExtra:true})
  const first=dailyRows.findIndex(({bar})=>bar.time===native.captures[0].first)
  assert.ok(first>=native.warmup.bars)
  const warmup=dailyRows.slice(first-native.warmup.bars,first).map(row=>row.bar)
  const daily=site.lookup.get('2330-1D')
  const samples=await Promise.all(native.captures.map(async spec=>{
    const bytes=await inputFile(spec.file,spec.csv_sha256,{packed:spec.packed_sha256})
    const rows=parse(messagesFromCSV(bytes.toString('utf8')))
    assert.equal(rows.length,spec.logs,spec.id)
    return {spec,rows}
  }))
  const tape=new Map(samples.filter(s=>s.spec.tag!=='TWOF').map(s=>[s.spec.id,replayBars(s,daily,warmup)]))
  const execute=(page,program,chart)=>executeChart(page,program.source,chart.bars,market,false,[],[],[],
    'live',{},[],{libraries,calendars,logs:true,drawings:true,rendering:true})
  const before=baselineFile&&JSON.parse(await readFile(baselineFile,'utf8'))
  if(before)assert.deepEqual(before.inputs,inputs)
  await withPineBrowser(dist,async (page,runtime_sha256)=>{
    const cases=[],diagnostics=[]
    for(const sample of samples){
      const {spec,rows}=sample, program=programs.get(spec.source)
      const chart=tape.get(spec.id)??tape.get('history-v6')
      const identity={id:spec.id,version:program.version,source_sha256:program.sha256,csv_sha256:spec.csv_sha256,
        bars:spec.bars,first:spec.first,last:spec.last,inputs:chart.totals}
      if(chart.totals.differences){
        cases.push({...identity,status:'inputs',inputChecks:chart.checks})
        continue
      }
      const run=await execute(page,program,chart)
      const row={...identity,status:run.status,message:run.message}
      if(run.status==='model'){
        const actual=parse(pineMessages(run.logs,prefix))
        const checks={}
        compareLogs(checks,rows,actual)
        if(spec.tag==='TWZB')row.drawing=compareDrawings(checks,run,sample)
        Object.assign(row,{logs:rows.length,checks,totals:totals(Object.values(checks))})
      }
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,totals:row.totals,
        differences:Object.entries(row.checks??{}).filter(([,check])=>check.differences).map(([name,check])=>[name,check.examples])}))
    }
    for(const spec of native.diagnostics){
      const program=programs.get(spec.source), chart=tape.get(spec.inputs)
      const run=chart.totals.differences?{status:'inputs'}:await execute(page,program,chart)
      const match=/Error on bar (\d+): (.*)/.exec(run.message??'')
      const time=match&&chart.bars[Number(match[1])]?.time
      const phase=run.prepared?'runtime':'compile'
      const result={id:spec.id,source_sha256:program.sha256,
        native:{phase:spec.phase,bar:spec.bar,time:spec.time,line:spec.line,column:spec.column,message:spec.message,stack:spec.stack},
        site:{status:run.status,phase,time,message:run.message},
        matched:run.status==='diagnostic'&&phase===spec.phase&&time===spec.time&&match?.[2]===spec.message}
      diagnostics.push(result)
      console.log(JSON.stringify({id:result.id,site:result.site,matched:result.matched}))
    }
    const summary={...totals(cases.flatMap(row=>row.totals??[])),
      passed:cases.filter(row=>row.status==='model'&&row.totals?.differences===0).length,
      pivots:cases.reduce((sum,row)=>sum+(row.drawing?.pivots??0),0),
      projected:cases.reduce((sum,row)=>sum+(row.drawing?.projected??0),0),
      diagnostics:diagnostics.filter(row=>row.matched).length}
    const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary,
      cases:before.cases.map(({id,status,totals,message})=>({id,status,totals,message})),
      diagnostics:before.diagnostics.map(({id,site,matched})=>({id,site,matched}))}
    await writeFile(out,JSON.stringify({runtime_sha256,fixture,inputs,symbol:native.symbol,summary,cases,diagnostics,baseline},null,2)+'\n')
    console.log(JSON.stringify(summary))
    if(summary.passed!==cases.length||summary.diagnostics!==diagnostics.length)process.exitCode=1
  })
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})

module.exports={chartFields,compareDrawings,compareLogs,inputFile,matchBars,parse}
