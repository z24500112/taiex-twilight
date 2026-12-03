// node --experimental-strip-types scripts/pine-taiwan-named-palette.cjs <preview> <report>
const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {withPineBrowser,executeChart} = require('../web/tests/browser/pine-test-browser.cjs')
const {capture,input,sha} = require('./pine-taiwan-price-sources.cjs')
const {index,inputAudit} = require('./pine-taiwan-volume-history.cjs')
const {sameBar,record,totals} = require('./pine-taiwan-earnings.cjs')
const {openHaltReplayFeed} = require('./pine-taiwan-halts.cjs')

const manifest = 'pine-tv-taiwan-named-palette-20261126.json'
const exact = (a,b)=>a===b

// Preserve all four channels when comparing the chart worker's chosen line style.
function rgba(value) {
  if (typeof value !== 'string') return null
  const hex = /^#([a-f0-9]{6})([a-f0-9]{2})?$/i.exec(value)
  if (hex) return (hex[1]+(hex[2]??'FF')).toUpperCase()
  const css = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value)
  if (!css) return null
  return [...css.slice(1,4).map(Number),Math.round(Number(css[4]??1)*255)]
    .map(channel=>channel.toString(16).padStart(2,'0')).join('').toUpperCase()
}

async function main() {
  const [preview,destination] = process.argv.slice(2)
  assert.ok(preview && destination)
  const bytes = await input(manifest), fixture = JSON.parse(bytes)
  const {feed,hashes} = await openHaltReplayFeed(fixture)
  try {
    assert.deepEqual(hashes,fixture.site)
    const sources = {}
    for(const [id,spec] of Object.entries(fixture.programs)) {
      const source = await input(spec.file)
      assert.equal(sha(source),spec.sha256,spec.file)
      sources[id]=source.toString('utf8')
    }
    const report={fixture:manifest,fixture_sha256:sha(bytes),site_sha256:hashes,cutoff:fixture.cutoff,inputs:{},cases:[]}
    const reference = new Map()
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const spec of fixture.captures) {
        const {timeframe,kind} = spec, columns=spec.programs.flatMap(id=>fixture.programs[id].columns)
        const market = {symbol:fixture.symbol,timeframe,session:fixture.session,symbolInfo:await feed.lookupSymbolInfo(fixture.symbol)}
        const [rows,site] = await Promise.all([capture({...spec,columns}),feed.loadRange(market,{})])
        const local = index(site)
        const vols = spec.programs.map(id=>columns.indexOf(id+'_volume')), end=columns.indexOf(kind+'6_end')
        const candles = rows.map(({bar,values})=>{
          const volume=values[vols[0]],closeTime=values[end]
          assert.ok(Number.isFinite(volume) && vols.every(i=>values[i]===volume) && closeTime>bar.time)
          return {...bar,volume,closeTime}
        })
        if(reference.has(timeframe)) assert.deepEqual(candles,reference.get(timeframe),'Input changed between native programs')
        else reference.set(timeframe,candles)
        const last=candles.at(-1),legend=fixture.legend.frames[timeframe]
        assert.deepEqual([last.close,last.volume,last.closeTime],[legend.close,legend.volume,legend.end])
        const paired=[]
        for(const [i,bar] of candles.entries()) {
          const other=local.bars[local.positions.get(bar.time)]
          if(sameBar(bar,other) && !other.forming) paired.push({bar:other,values:rows[i].values})
        }
        report.inputs[timeframe] = inputAudit(index(candles),local)
        assert.ok(paired.length && paired.some(r=>r.bar.close>=r.bar.open) && paired.some(r=>r.bar.close<r.bar.open))
        for(const id of spec.programs) {
          const program=fixture.programs[id],version=Number(id.slice(1))
          const run=await executeChart(page,sources[id],paired.map(r=>r.bar),market,false,program.columns,
            [],[],'static',{},[],{rendering:true,fullDiagnostic:true})
          const result={id,timeframe,status:run.status,checks:{},colors:{}}
          if(run.status!=='model')result.message=run.message
          else for(const name of program.columns) {
            const key=name.slice(id.length+1), i=fixture.colors.indexOf(key), col=columns.indexOf(name)
            const expected=i<0?null:fixture.legend.rgbByVersion[version][i]+'FF'
            const points=new Map((run.plots[name]??[]).map(p=>[p.time,p]))
            for(const {bar,values} of paired) {
              if(i>=0) {
                // Link the status-line observation to each native source output.
                const nativeValue=kind==='P'?bar.close+i:version<=3?1:parseInt(expected,16)
                assert.equal(values[col],nativeValue,'Native legend and export disagree: '+name)
              }
              const point=points.get(bar.time)
              record(result.checks,name,bar.time,values[col],point?.value,exact)
              if(kind==='P' && expected) {
                const style=point?.color??run.rendering?.styles?.[name]?.color
                record(result.colors,key,bar.time,expected,rgba(style),exact)
              }
            }
          }
          report.cases.push(result)
        }
      }
    })
    const tally=key=>totals(report.cases.flatMap(c=>Object.values(c[key])))
    report.summary={models:report.cases.filter(c=>c.status==='model').length,values:tally('checks'),colors:tally('colors')}
    await writeFile(destination,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify(report.summary))
    if(report.summary.models!==24 || report.summary.values.differences || report.summary.colors.differences)process.exitCode=1
  } finally {feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
