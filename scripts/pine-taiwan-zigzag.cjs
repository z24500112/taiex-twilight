// Replay the original TradingView/ZigZag/9 import using the site's recorded candles.
// node --experimental-strip-types scripts/pine-taiwan-zigzag.cjs <preview> <report> <site API log> [--baseline | baseline report]
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFile, writeFile } = require('node:fs/promises')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')
const { loadStrategyInputs } = require('./pine-taiwan-strategy-replay.cjs')
const { candle } = require('./pine-taiwan-share-actions.cjs')
const { compareChartSeries, executeChart, parseChartExport, replayInputs, withPineBrowser } = require('../web/tests/browser/pine-test-browser.cjs')
const { messagesFromCSV, sameNumericValue } = require('../web/tests/browser/pine-logs.cjs')

const fixture = 'pine-tv-taiwan-zigzag-20261125.json'
const read = name => readFile(path.join(replayInputs,name))
const sha = value => createHash('sha256').update(value).digest('hex')
const fields = ['time','open','high','low','close','volume']
const within = ({time}, {first,last}) => time>=first&&time<=last

async function script(manifest, spec) {
  const program = manifest.sources[spec.id]
  const bytes = await read(program.file)
  assert.equal(sha(bytes),program.sha256,program.file)
  return { source:bytes.toString('utf8'), source_sha256:program.sha256 }
}

function compareInputs(expected, actual, columns) {
  const matches = new Map(actual.map(row=>[row.time,row]))
  const differences = []
  for (const bar of expected) {
    const current = matches.get(bar.time)
    if (!current || current.forming) {
      differences.push({ time:bar.time, field:'historical', tradingView:true, site:current ? !current.forming : null })
      continue
    }
    for (const field of columns) if (!Object.is(current[field],bar[field])) {
      differences.push({ time:bar.time, field, tradingView:bar[field], site:Number.isFinite(current[field])?current[field]:null })
    }
  }
  return differences
}

function compareDrawings(run, rows, plots) {
  const columns = Object.fromEntries(plots.map((name,index)=>[name.replace(/^TWZZ /,''),index]))
  const pivots = new Map()
  for (const { values } of rows) {
    const number=values[columns.Count]
    if (number>0) pivots.set(number,values)
  }
  const count=rows.at(-1)?.values[columns.Count]??0
  const unobserved=Array.from({length:count},(_,i)=>i+1).filter(number=>!pivots.has(number))
  const lines=run.drawings?.lines??[],labels=run.rendering?.labels??[]
  const failures=[]
  if (lines.length!==count||labels.length!==count)
    failures.push({ expectedCount:count, lineCount:lines.length, labelCount:labels.length })
  // The last pivot can advance twice on one bar. Keep the actual pivot index
  // and report which coordinates the per-bar export did not capture.
  for (const [number,values] of pivots) {
    if(number>count)continue
    const index=number-1
    const line=lines[index],label=labels[index]
    const wanted=['bar_time',values[columns.LineStart],values[columns.Before],values[columns.LineEnd],values[columns.LinePrice],
      'bar_time',values[columns.LabelTime],values[columns.LabelPrice]]
    const actual=[line?.xloc,line?.x1,line?.y1,line?.x2,line?.y2,label?.xloc,label?.x,label?.y]
    if (!wanted.every((value,i)=>value===actual[i])) failures.push({ pivot:number, wanted, actual })
  }
  return { pivots:count, lines:lines.length, labels:labels.length, differences:failures.length, failures,
    ...(unobserved.length&&{unobservedPivots:unobserved}) }
}

function recordedObjects(messages,period,last) {
  const lines=[],labels=[]
  const meta=messages.filter(text=>text.startsWith('ZZOBJECTS~'))
  for(const text of messages){
    const [tag,index,...cells]=text.split('~')
    if(tag==='ZZLINE'){
      const [x1,y1,x2,y2]=cells.map(Number)
      assert.ok(cells.length===4&&cells.every(value=>value!==''&&Number.isFinite(Number(value))),text)
      assert.equal(Number(index),lines.length)
      lines.push({xloc:'bar_time',x1,y1,x2,y2})
    }else if(tag==='ZZLABEL'){
      const [x,y]=cells.slice(0,2).map(Number)
      assert.ok(cells.length>=3&&Number.isFinite(x)&&Number.isFinite(y),text)
      assert.equal(Number(index),labels.length)
      labels.push({xloc:'bar_time',x,y,text:cells.slice(2).join('~').replaceAll('<NL>','\n')})
    }
  }
  assert.deepEqual(meta,[`ZZOBJECTS~${period}~${last}~${lines.length}~${labels.length}`])
  return {lines,labels}
}

function compareRecordedObjects(run,expected) {
  const lines=run.drawings?.lines??[], labels=run.rendering?.labels??[]
  const geometry={compared:0,differences:[]}, text={compared:0,differences:[]}
  function compare(bucket,kind,index,field,native,site){
    bucket.compared++
    if(native!==site)bucket.differences.push({kind,index,field,native,site:site??null})
  }
  for(const [kind,native,site] of [['line',expected.lines,lines],['label',expected.labels,labels]]){
    compare(geometry,kind,null,'count',native.length,site.length)
    for(const [i,row] of native.entries())for(const [field,value] of Object.entries(row))
      compare(field==='text'?text:geometry,kind,i,field,value,site[i]?.[field])
  }
  return {lines:lines.length,labels:labels.length,geometry,text}
}

async function replay(page, manifest, spec, site, market, calendars, libraries, feeds) {
  const { source, source_sha256 } = await script(manifest,spec)
  const raw = gunzipSync(await read(spec.file))
  assert.equal(sha(raw),spec.csv_sha256,spec.file)
  const exported = parseChartExport(raw,spec.plots,{allowExtra:true})
  assert.deepEqual([exported.length,exported[0].bar.time,exported.at(-1).bar.time],[spec.exportRows,spec.exportFirst,spec.exportLast])
  const rows = exported.filter(row=>within(row.bar,spec))
  assert.equal(rows.length,spec.rows,spec.id)
  const start = exported.findIndex(row=>row.bar.time===spec.first)
  assert.ok(start>=spec.warmup,spec.id)
  const window = exported.slice(start-spec.warmup,start+rows.length).map((row,i)=>
    i<spec.warmup ? row.bar : { ...row.bar, closeTime:row.values[0] })
  const siteBars=site.lookup.get('2330-'+spec.timeframe).filter(bar=>bar.time>=window[0].time&&bar.time<=spec.last)
  const inputs = [
    ...compareInputs(window,siteBars,fields),
    ...compareInputs(window.slice(spec.warmup),siteBars,['closeTime']),
  ]
  if (siteBars.length!==window.length) inputs.push({ field:'length', tradingView:window.length, site:siteBars.length })
  const evidence={ id:spec.id, version:spec.version, variant:spec.variant, timeframe:spec.timeframe, source_sha256,
    csv_sha256:spec.csv_sha256, chartBars:rows.length, warmup:spec.warmup }
  if (inputs.length) return { ...evidence, status:'inputs', inputs }
  const isCross=spec.variant==='cross-type'
  const run = await executeChart(page,source,siteBars,{...market,timeframe:spec.timeframe},false,spec.plots,
    isCross?feeds:[],[],'static',{},[],{ libraries,calendars,drawings:true,rendering:true })
  const result={ ...evidence, status:run.status, prepared:run.prepared, message:run.message }
  if (run.status!=='model') return result
  const checks=Object.fromEntries(spec.plots.map((name,index)=>[name,
    compareChartSeries(run.plots[name]?.filter(point=>within(point,spec)),rows,index,sameNumericValue)]))
  const compared=Object.values(checks).reduce((sum,check)=>sum+check.compared,0)
  const differences=Object.values(checks).reduce((sum,check)=>sum+check.differences,0)
  const drawings=spec.variant.startsWith('trend')?compareDrawings(run,rows,spec.plots):undefined
  return { ...result, compared,differences,checks,
    ...(drawings&&{drawings}) }
}

async function main() {
  const [dist,out,receipt,prior] = process.argv.slice(2)
  assert.ok(dist&&out&&receipt,'Pass the preview build, report path and site API receipt')
  const { native, inputs, site, bars, market, calendars } = await loadStrategyInputs(fixture,receipt)
  const library = await read(native.library.file)
  assert.equal(inputs.library=sha(library),native.library.sha256)
  const libraries=[{ ...native.library, source:library.toString('utf8') }]
  const cross=await read(native.nativeInputs.cross.file)
  assert.equal(inputs.cross=sha(cross),native.nativeInputs.cross.packed_sha256)
  const other=site.lookup.get('3321-1D').filter(bar=>within(bar,native))
  const nativeOther=messagesFromCSV(gunzipSync(cross).toString()).filter(row=>row.startsWith('TWSELF~'))
    .map(row=>candle(row.split('~')[2])).filter(row=>row&&within(row,native))
  assert.equal(nativeOther.length,other.length)
  assert.deepEqual(compareInputs(nativeOther,other,['time','closeTime','open','close']),[])
  const feeds=['1D','D'].map(timeframe=>({ symbol:'TWSE:3321', timeframe, bars:other,
    symbolInfo:{ ...site.info.get('3321'),tickerid:'TWSE:3321',prefix:'TWSE' } }))
  const before=prior&&prior!=='--baseline'?JSON.parse(await readFile(prior,'utf8')):null
  if(before) assert.deepEqual(before.inputs,inputs)
  await withPineBrowser(dist,async (page,runtime_sha256)=>{
    const cases=[],diagnostics=[]
    for (const spec of native.captures) {
      const row=await replay(page,native,spec,site,market,calendars,libraries,feeds)
      cases.push(row)
      console.log(JSON.stringify({id:row.id,status:row.status,message:row.message,differences:row.differences,
        drawings:row.drawings&&{pivots:row.drawings.pivots,differences:row.drawings.differences},inputs:row.inputs?.slice(0,6)}))
    }
    for (const spec of native.diagnostics) {
      const { source,source_sha256 }=await script(native,spec)
      const run=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{libraries,calendars})
      const phase=run.prepared?'runtime':'compile'
      const result={id:spec.id,version:spec.version,source_sha256,expected:{phase:spec.phase,line:spec.line,col:spec.col,
        code:spec.code,message:spec.message},site:{phase,status:run.status,message:run.message},
        matched:run.status==='diagnostic'&&phase===spec.phase&&run.message.includes(spec.message)}
      diagnostics.push(result)
      console.log(JSON.stringify({id:result.id,matched:result.matched,...result.site}))
    }
    const summary={ rendered:cases.filter(r=>r.status==='model'&&r.differences===0&&!r.drawings?.differences).length,
      compared:cases.reduce((sum,r)=>sum+(r.compared??0),0),differences:cases.reduce((sum,r)=>sum+(r.differences??0),0),
      drawnPivots:cases.reduce((sum,r)=>sum+(r.drawings?.pivots??0),0),drawingDifferences:cases.reduce((sum,r)=>sum+(r.drawings?.differences??0),0),
      matchedDiagnostics:diagnostics.filter(r=>r.matched).length,crossBars:other.length }
    const baseline=before&&{runtime_sha256:before.runtime_sha256,summary:before.summary,
      cases:before.cases.map(({id,status,message,differences,inputs})=>({id,status,message,differences,inputs})),
      diagnostics:before.diagnostics.map(({id,matched,site})=>({id,matched,site}))}
    await writeFile(out,JSON.stringify({runtime_sha256,fixture,inputs,symbol:native.symbol,summary,cases,diagnostics,baseline},null,2)+'\n')
    console.log(JSON.stringify(summary))
    if(prior!=='--baseline'&&(summary.rendered!==cases.length||summary.matchedDiagnostics!==diagnostics.length))process.exitCode=1
  })
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
module.exports={compareInputs,compareDrawings,recordedObjects,compareRecordedObjects}
