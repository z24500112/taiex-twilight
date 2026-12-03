const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync, gzipSync} = require('node:zlib')
const {PNG} = require('playwright-core/lib/utilsBundle')
const {input, verified, sha} = require('./pine-taiwan-market.cjs')
const {quoteReferences, matchingChartBars} = require('./pine-taiwan-table-cells.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {withPineBrowser, executeChart} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-table-indices-20261202.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const blue = 0x2962ff

function barsFromMessages(lines, native, id) {
  assert.equal(lines.length, native.calcBarsCount)
  return lines.map((line, i) => {
    const [tag, symbol, frame, ordinal, ...data] = line.split('|')
    assert.deepEqual([tag,symbol,frame,Number(ordinal)], ['GRID',native.chart,native.timeframe,i])
    assert.deepEqual(data.slice(8), id === 'control-base' ? [] : [id])
    const bar = Object.fromEntries(fields.map((key,j) => [key,Number(data[j])]))
    assert.ok(Object.values(bar).every(Number.isFinite) && bar.time < bar.closeTime)
    assert.equal(data[7], bar.close.toFixed(2))
    return bar
  })
}

// Compare the painted blue pixels on the second chart. The two control scripts
// locate the origin and opposite cell. The skipped setter measures the chart background.
async function nativeBlueCells(images) {
  const masks = new Map()
  for (const ref of images) {
    const {width,height,data} = PNG.sync.read(await verified(ref))
    const pixels = []
    for (let y=30; y<height-40; y++) {
      for (let x=Math.ceil(width/2); x<width-60; x++) {
        const offset = y*width+x
        if (data.readUIntBE(4*offset,3) === blue) pixels.push(offset)
      }
    }
    masks.set(ref.id,{width,height,pixels})
  }
  const origin = masks.get('origin-bg'), inside = masks.get('inside-bg'), skipped = masks.get('skip-bg')
  assert.ok(origin.pixels.length>100 && inside.pixels.length>100)
  assert.deepEqual(skipped.pixels,[])
  assert.ok(origin.pixels.at(-1)<inside.pixels[0])
  const controls = [[origin.pixels,[[0,0]]],[inside.pixels,[[1,2]]],[skipped.pixels,[]]]
  return Object.fromEntries([...masks].map(([id,mask]) => {
    assert.deepEqual([mask.width,mask.height],[origin.width,origin.height])
    const match = controls.find(([p]) => p.length===mask.pixels.length && p.every((v,i)=>v===mask.pixels[i]))
    assert.ok(match,'Native fill did not match a control for '+id)
    return [id,{pixels:mask.pixels.length,cells:match[1]}]
  }))
}

function compare(model, messages, diagnostic, paint) {
  const differences = []
  const result = {status:model.status,differences}
  if (diagnostic) {
    result.message = model.message ?? null
    if (model.status!=='diagnostic' || !model.message?.includes(diagnostic.code+' · '+diagnostic.msg) ||
        !diagnostic.stack.every(frame=>model.message.includes(frame))) differences.push('diagnostic')
    return result
  }
  if (model.status!=='model') return {...result,message:model.message,differences:['model']}
  const actual = pineMessages(model.logs,/^GRID\|/), points = model.plots.Quote ?? []
  result.rows = messages.length
  result.output_sha256 = sha(JSON.stringify(actual))
  result.plot_sha256 = sha(JSON.stringify(points.map(p=>[p.time,p.value])))
  if (actual.length!==messages.length || points.length!==messages.length) differences.push('row count')
  for (const [i,line] of messages.entries()) {
    const parts = line.split('|')
    if (actual[i]!==line || points[i]?.time!==Number(parts[4]) || points[i]?.value!==Number(parts[9]))
      differences.push(Number(parts[4]))
  }
  if (paint) {
    const table = model.tables.find(t=>t.columns===2 && t.rows===3)
    const cells = table?.cells.flatMap((row,y)=>row.flatMap((cell,x)=>
      /^#2962ff(?:ff)?$/i.test(cell?.bgColor) ? [[x,y]] : []))
    result.blueCells = cells ?? null
    if (!table || JSON.stringify(cells)!==JSON.stringify(paint.cells)) differences.push('painted cell')
  }
  return result
}

async function main() {
  const [dist,output,mode] = process.argv.slice(2)
  assert.ok(dist && output,'Usage: pine-taiwan-table-indices.cjs PREVIEW REPORT [--observe]')
  const raw = await input(fixture), spec = JSON.parse(raw)
  const native = JSON.parse(gunzipSync(await verified(spec.observations)))
  const csv = JSON.parse(gunzipSync(await verified(spec.logs)))
  const quotes = await quoteReferences()
  assert.equal(quotes.fixture_sha256,spec.marketReference.sha256)
  assert.equal(quotes.fixture,spec.marketReference.file)
  assert.equal(quotes.spec.through,native.through)
  const paint = await nativeBlueCells(spec.images)
  const confirmed = new Map(native.confirmed.map(d=>[d.id,d]))
  assert.equal(confirmed.size,native.confirmed.length)
  const reference = barsFromMessages(messagesFromCSV(csv[spec.csvByCase['control-base']]),native,'control-base')
  const {createPineFeed} = await import('../../src/pine-feed.ts')
  const feed = createPineFeed(native.through,async path=>{
    assert.ok(Object.hasOwn(quotes.responses,path),'Uncaptured site request '+path)
    return quotes.responses[path]
  })
  const report = {fixture,fixture_sha256:sha(raw),images:paint,cases:[]}
  try {
    const market = {symbol:native.chart,timeframe:native.timeframe,session:native.session,
      symbolInfo:await feed.lookupSymbolInfo(native.chart)}
    const chart = await feed.loadRange(market,{})
    report.siteInput = matchingChartBars(reference,chart,{rows:reference.length,downloaded:native.confirmed[0].at},true)
    assert.equal(report.siteInput.excluded.length,0)
    assert.equal(report.siteInput.compared.length,native.calcBarsCount)
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256 = hash
      for (const entry of native.attempts) {
        const diagnostic = confirmed.get(entry.id), digest = spec.csvByCase[entry.id]
        assert.ok(Boolean(diagnostic)!==Boolean(digest),entry.id)
        let messages
        if (diagnostic) {
          assert.equal(diagnostic.editorFNV,entry.editorFNV)
        } else {
          assert.equal(sha(csv[digest]),digest)
          messages = messagesFromCSV(csv[digest])
          assert.deepEqual(barsFromMessages(messages,native,entry.id),reference)
        }
        const record = {id:entry.id,source_sha256:sha(entry.source)}
        if (diagnostic) record.nativeDiagnostic = {code:diagnostic.code,msg:diagnostic.msg,stack:diagnostic.stack}
        else record.csv_sha256 = digest
        for (const [key,bars] of [['control',reference],['site',chart]]) {
          const model = await executeChart(page,entry.source,bars,market,false,['Quote'],[],[],'static',{},[],
            {logs:true,tables:true,fullDiagnostic:true})
          record[key] = compare(model,messages,diagnostic,paint[entry.id])
        }
        report.cases.push(record)
      }
    })
  } finally {feed.destroy()}
  const json = JSON.stringify(report)+'\n'
  await writeFile(output,output.endsWith('.gz') ? gzipSync(json,{level:9}) : json)
  for (const key of ['control','site']) {
    const different = report.cases.filter(row=>row[key].differences.length)
    console.log(key,{cases:report.cases.length,different:different.map(row=>row.id)})
    if (mode!=='--observe' && different.length) process.exitCode=1
  }
}

if (require.main===module) main().catch(err=>{console.error(err);process.exitCode=1})
