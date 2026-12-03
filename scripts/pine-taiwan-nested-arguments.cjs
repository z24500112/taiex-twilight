// node --experimental-strip-types scripts/pine-taiwan-nested-arguments.cjs <preview> <report>
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const {join} = require('node:path')
const {gunzipSync} = require('node:zlib')
const {withPineBrowser,executeChart,replayInputs} = require('../web/tests/browser/pine-test-browser.cjs')
const {siteHistory,secondaryDailyHistory,checkValue} = require('./pine-taiwan-inputs.cjs')
const {totals} = require('./pine-taiwan-earnings.cjs')

const fixtureFile='pine-tv-taiwan-nested-arguments-20261126.json'
const read=file=>readFile(join(replayInputs,file))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const settings=['symbol','timeframe','session','timezone','adjustment','window']
const inputFields={AT:'time',AO:'open',AH:'high',AL:'low',AC:'close'}
const standardFields='AT AO AH AL AC AM AR AI AF AP AB AY AW AX'.split(' ')

async function checked(spec){
  const bytes=await read(spec.file)
  assert.equal(sha(bytes),spec.sha256,spec.file)
  return bytes
}

function editorFingerprint(source){
  const original=source.replaceAll('\n','\r\n')
  let hash=2166136261
  for(let i=0;i<original.length;i++)hash=Math.imul(hash^original.charCodeAt(i),16777619)
  return (hash>>>0).toString(16).padStart(8,'0')
}

function checkInputs(packet,chart,foreign,window){
  const bounds=window.map(date=>Date.parse(date+'T09:00:00+08:00'))
  const source=chart.bars.filter(bar=>bar.time>=bounds[0]&&bar.time<=bounds[1])
  assert.deepEqual([source.length,source[0].time,source.at(-1).time],[12,...bounds])
  const fields={early:standardFields,fixed:standardFields,dynamic:[...standardFields,'AS','AD'],
    lexical:'AT AC A1 A2 A3 A4 A5 A6 A7'.split(' ')}
  assert.deepEqual(Object.keys(packet.matrices),Object.keys(fields))
  for(const [group,{columns,rows}] of Object.entries(packet.matrices)){
    assert.deepEqual(columns,fields[group])
    assert.equal(rows.length,source.length,group)
    for(const [i,row] of rows.entries()){
      const bar=source[i]
      assert.equal(row.length,columns.length,group)
      assert.ok(row.every(Number.isFinite),group+' '+bar.time)
      for(const [title,field] of Object.entries(inputFields)){
        const index=columns.indexOf(title)
        if(index>=0)assert.equal(row[index],bar[field],`${group}/${title} ${bar.time}`)
      }
      if(group==='dynamic')assert.equal(row.at(-1),foreign.index.get(bar.time)?.close,`Foreign daily close ${bar.time}`)
    }
  }
}

async function compare(page,fixture,packet,spec,chart,feeds){
  const file=fixture.sources[spec.id],source=(await checked(file)).toString()
  assert.equal(editorFingerprint(source),spec.readbackFNV,spec.id)
  const {rows,columns:fields}=packet.matrices[spec.observations]
  const {symbol,timeframe,session,symbolInfo,bars,calendars}=chart
  const model=await executeChart(page,source,bars,{symbol,timeframe,session,symbolInfo},false,fields,feeds,[],'static',{},[],{calendars,reads:true})
  const plots=Object.fromEntries(Object.entries(model.plots??{}).map(([title,points])=>[title,new Map(points.map(p=>[p.time,p.value]))]))
  const checks={}
  for(const row of rows){
    const time=row[0]
    for(const [i,field] of fields.entries())checkValue(checks,field,time,row[i],plots[field]?.get(time))
  }
  return {id:spec.id,version:spec.version,mode:spec.mode,observations:spec.observations,
    source_sha256:file.sha256,rows:rows.length,status:model.status,...(model.message&&{message:model.message}),
    reads:model.reads.filter(([kind])=>kind==='bars'),checks,totals:totals(Object.values(checks))}
}

async function main(){
  const [dist,output]=process.argv.slice(2)
  assert.ok(dist&&output,'Pass a preview and report path')
  const manifest=await read(fixtureFile),fixture=JSON.parse(manifest)
  const [history,foreign,packed]=await Promise.all([siteHistory(fixture),secondaryDailyHistory(fixture),checked(fixture.raw)])
  const bytes=gunzipSync(packed),packet=JSON.parse(bytes)
  assert.equal(sha(bytes),fixture.raw.raw_sha256)
  assert.deepEqual(settings.map(key=>packet[key]),settings.map(key=>fixture[key]))
  assert.deepEqual(packet.captures,fixture.captures)
  const [chart]=history,series=[...history,foreign]
  checkInputs(packet,chart,foreign,fixture.window)
  const feeds=series.flatMap(({symbol,timeframe,bars,symbolInfo})=>
    [timeframe,timeframe.slice(1)].map(frame=>({symbol,timeframe:frame,bars,symbolInfo})))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[]
    for(const spec of fixture.captures)cases.push(await compare(page,fixture,packet,spec,chart,feeds))
    const summary={...totals(cases.map(row=>row.totals)),cases:cases.length,rows:cases.reduce((n,row)=>n+row.rows,0),
      inputs:Object.fromEntries(series.map(row=>[row.symbol+'/'+row.timeframe,row.bars.length]))}
    const inputs={native:sha(manifest),tape:fixture.raw.sha256,site:fixture.site.sha256,daily:fixture.dailyHistory.sha256,
      higher:fixture.higherHistory.sha256,foreignManifest:fixture.secondaryDaily.manifest.sha256,foreign:fixture.secondaryDaily.input.sha256}
    const passed=summary.cases===9&&summary.compared===1500&&summary.differences===0&&cases.every(row=>row.status==='model')
    const report={fixture:fixtureFile,method:'nested-symbol-timeframe-function-replay',runtime_sha256,inputs,cases,summary,passed}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,cases:cases.map(({id,status,checks,message})=>({id,status,message,differences:Object.fromEntries(
      Object.entries(checks).filter(([,check])=>check.differences).map(([field,check])=>[field,check.differences]))}))}))
    if(!passed)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
