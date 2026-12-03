// node --experimental-strip-types scripts/pine-taiwan-nested-ltf.cjs <preview> <report>
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const {join}=require('node:path')
const {gunzipSync}=require('node:zlib')
const {withPineBrowser,executeChart,replayInputs}=require('../web/tests/browser/pine-test-browser.cjs')
const {messagesFromCSV,pineMessages}=require('../web/tests/browser/pine-logs.cjs')
const {siteHistory,secondaryDailyHistory,checkValue}=require('./pine-taiwan-inputs.cjs')
const {totals}=require('./pine-taiwan-earnings.cjs')

const fixtureFile='pine-tv-taiwan-nested-ltf-20261125.json'
const keys='time time_close open high low close volume bTime bClose bCount bSum bPrev xTime xClose xCount xSum xPrev aCount aSum pCount pSum inlineSum aheadSum rCount rOpen'.split(' ')
const arrayKeys=['blank.time','blank.close','blank.previous','explicit.time','explicit.close','explicit.previous']
const plots={'blank sum':'bSum','explicit sum':'xSum','prior month sum':'pSum','reverse open':'rOpen'}
const read=file=>readFile(join(replayInputs,file))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
function fingerprint(value){
  let hash=2166136261
  for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619)
  return (hash>>>0).toString(16).padStart(8,'0')
}
function number(text){
  if(/^(?:na|nan)$/i.test(text))return null
  const value=Number(text)
  assert.ok(text&&Number.isFinite(value),text)
  return value
}
function vector(text){
  assert.ok(text?.startsWith('[')&&text.endsWith(']'),text)
  const middle=text.slice(1,-1).trim()
  return middle===''?[]:middle.split(',').map(cell=>number(cell.trim()))
}
async function checked(info){
  const bytes=await read(info.file)
  assert.equal(sha(bytes),info.sha256,info.file)
  return bytes
}

function parseMessages(messages){
  const values=new Map(),arrays=new Map()
  for(const message of messages){
    const [tag,stamp,...rest]=message.split('|'),time=number(stamp)
    assert.ok(tag==='NLTV'||tag==='NLAR',message)
    const rows=tag==='NLTV'?values:arrays
    assert.ok(Number.isSafeInteger(time)&&!rows.has(time),message)
    if(tag==='NLTV'){
      const fields=[time,...rest.map(number)]
      assert.equal(fields.length,keys.length,message)
      values.set(time,Object.fromEntries(keys.map((key,i)=>[key,fields[i]])))
    }else{
      const fields=rest.flatMap(group=>group.split('/')).map(vector)
      assert.equal(fields.length,arrayKeys.length,message)
      arrays.set(time,Object.fromEntries(arrayKeys.map((key,i)=>[key,fields[i]])))
    }
  }
  return {values,arrays}
}

function checkNative(sample,spec,chart,secondary,fixture){
  assert.equal(sample.values.size,spec.rows)
  assert.equal(sample.arrays.size,spec.arrayRows)
  const range=fixture.window.map(d=>Date.parse(d+'T09:00:00+08:00'))
  const chartTimes=chart.bars.map(bar=>bar.time).filter(time=>time>=range[0]&&time<=range[1])
  assert.deepEqual([...sample.values.keys()],chartTimes)
  assert.deepEqual([...sample.arrays.keys()],range)
  for(const [time,row] of sample.values){
    const bar=chart.index.get(time)
    assert.ok(bar,String(time))
    assert.deepEqual(keys.slice(0,7).map(k=>row[k]),fixture.fields.chart.map(k=>bar[k]),String(time))
  }
  for(const [time,groups] of sample.arrays){
    for(const [name,input] of [['blank',spec.dynamic?secondary:chart],['explicit',chart]]){
      const times=groups[name+'.time'],close=groups[name+'.close'],previous=groups[name+'.previous']
      assert.equal(times.length,time===range[0]?20:19)
      const startMonth=sample.values.get(time)[name==='blank'?'bTime':'xTime']
      assert.equal(times[0],startMonth)
      const firstIndex=input.bars.findIndex(bar=>bar.time===times[0])
      assert.ok(firstIndex>0)
      assert.deepEqual(times,input.bars.slice(firstIndex,firstIndex+times.length).map(b=>b.time))
      assert.deepEqual(close,times.map(t=>input.index.get(t)?.close))
      assert.deepEqual(previous,input.bars.slice(firstIndex-1,firstIndex-1+times.length).map(b=>b.close))
    }
  }
}

async function main(){
  const [dist,out]=process.argv.slice(2)
  assert.ok(dist&&out,'Pass a preview and report path')
  const manifest=await read(fixtureFile),fixture=JSON.parse(manifest)
  const [history,secondary]=await Promise.all([siteHistory(fixture),secondaryDailyHistory(fixture)])
  const [chart]=history,feeds=[...history,secondary].flatMap(({symbol,timeframe,bars,symbolInfo})=>
    [timeframe,timeframe.slice(1)].map(frame=>({symbol,timeframe:frame,bars,symbolInfo})))
  const {symbol,timeframe,session,symbolInfo,calendars,bars}=chart,market={symbol,timeframe,session,symbolInfo}
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const cases=[]
    for(const spec of fixture.captures){
      const [program,raw]=await Promise.all([checked(spec.program),checked(spec).then(gunzipSync)])
      assert.equal(fingerprint(program.toString()),spec.program.readbackFNV)
      assert.equal(sha(raw),spec.csv_sha256,spec.id)
      const native=parseMessages(messagesFromCSV(raw.toString()))
      checkNative(native,spec,chart,secondary,fixture)
      const model=await executeChart(page,program.toString(),bars,market,false,Object.keys(plots),feeds,[],'static',{},[],{logs:true,reads:true,calendars})
      const messages=pineMessages(model.logs,/^NL(?:TV|AR)\|/)
      let logError,actual={values:new Map(),arrays:new Map()}
      try{actual=parseMessages(messages)}catch(error){logError=error.message}
      const drawn=Object.fromEntries(Object.entries(model.plots??{}).map(([title,rows])=>[title,new Map(rows.map(row=>[row.time,row.value]))]))
      const checks={}
      for(const [time,row] of native.values){
        for(const [field,value] of Object.entries(row))checkValue(checks,field,time,value,actual.values.get(time)?.[field])
        for(const [name,key] of Object.entries(plots))checkValue(checks,'plot.'+name,time,row[key],drawn[name]?.get(time))
      }
      for(const [time,groups] of native.arrays)for(const [key,values] of Object.entries(groups)){
        const replay=actual.arrays.get(time)?.[key]
        checkValue(checks,key+'.length',time,values.length,replay?.length)
        for(const [i,value] of values.entries()){
          checkValue(checks,key,time,value,replay?.[i])
          const first=checks[key].firstDifference
          if(first&&first.index===undefined)first.index=i
        }
      }
      cases.push({id:spec.id,version:spec.version,mode:spec.mode,status:model.status,source_sha256:spec.program.sha256,
        rows:native.values.size,arrayRows:native.arrays.size,replayedRows:actual.values.size,replayedArrays:actual.arrays.size,
        ...(model.message&&{message:model.message}),...(logError&&{logError}),reads:model.reads.filter(row=>row[0]==='bars'),
        checks,totals:totals(Object.values(checks))})
    }
    const summary={...totals(cases.map(c=>c.totals)),cases:cases.length,rows:cases.reduce((sum,c)=>sum+c.rows,0),
      arrayRows:cases.reduce((sum,c)=>sum+c.arrayRows,0),inputs:Object.fromEntries([...history,secondary].map(r=>[r.symbol+'/'+r.timeframe,r.bars.length]))}
    const inputs={native:sha(manifest),site:fixture.site.sha256,daily:fixture.dailyHistory.sha256,higher:fixture.higherHistory.sha256,
      foreignManifest:fixture.secondaryDaily.manifest.sha256,foreign:fixture.secondaryDaily.input.sha256}
    const passed=summary.cases===4&&summary.compared===2376&&summary.missing===0&&summary.differences===0&&
      cases.every(c=>c.status==='model'&&c.rows===c.replayedRows&&c.arrayRows===c.replayedArrays)
    const report={fixture:fixtureFile,method:'nested-lower-timeframe-array-replay',runtime_sha256,inputs,cases,summary,passed}
    await writeFile(out,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({summary,cases:cases.map(c=>({id:c.id,status:c.status,message:c.message,logError:c.logError,
      rows:[c.replayedRows,c.replayedArrays],differences:Object.keys(c.checks).filter(k=>c.checks[k].differences)}))}))
    if(!passed)process.exitCode=1
  })
}
main().catch(error=>{console.error(error);process.exitCode=1})
