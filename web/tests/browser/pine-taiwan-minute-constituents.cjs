const assert = require('node:assert/strict')
const {writeFile} = require('node:fs/promises')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha, siteMarkets} = require('./pine-taiwan-market.cjs')
const {byTime, sameBar} = require('./pine-taiwan-financial-precision.cjs')
const {withPineBrowser, executeChart, parseChartExport, compareChartSeries} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-minute-constituents-20261128.json'
const bindingFixture = 'pine-tv-taiwan-minute-bindings-20261128.json'
const fields = ['time','closeTime','open','high','low','close','volume']
const key = (symbol,tf) => symbol+'/'+tf
const historySources = new Set(['short','long','ascending','descending'])
const controlSources = new Set(['control','extended'])
const priceTitle = / (?:HL2|HLC3|OHLC4|HLCC4)$/

async function original(c) {
  const raw = gunzipSync(await verified({file:c.file,sha256:c.packed_sha256}))
  assert.equal(sha(raw),c.csv_sha256,c.id)
  const rows = parseChartExport(raw,c.titles,{allowExtra:true,includeVolume:false,studyBlock:true})
  assert.equal(rows.length,c.exported)
  return rows
}

async function readCapture(c) {
  const all = await original(c)
  const rows = all.slice(-c.activeRows)
  assert.ok(all.slice(0,-c.activeRows).every(row=>row.values.every(value=>value===null)))
  assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time],[c.first,c.last])
  for(const [i,{bar,values}] of rows.entries()){
    const [ordinal,time,closeTime,volume]=values
    assert.equal(ordinal,c.firstOrdinal+i)
    assert.ok(time===bar.time && Number.isSafeInteger(closeTime) && closeTime>time && Number.isFinite(volume))
    Object.assign(bar,{closeTime,volume,forming:closeTime>Date.parse(c.downloaded_at)})
  }
  return rows
}

// The two native programs export seven actual minute fields at each lag.
// Their overlapping chart ranges and independent direct-minute exports anchor the ordinal.
async function minuteHistories(spec) {
  const minutes = new Map()
  for(const c of spec.historyControls){
    const bars=minutes.get(c.symbol)??new Map()
    minutes.set(c.symbol,bars)
    const rows=await original(c)
    for(const [rowIndex,{bar,values}] of rows.entries()){
      const ordinal=values[0]
      assert.equal(ordinal,3700+rowIndex)
      for(let i=1;i<values.length;i+=fields.length){
        const offset=Number(c.titles[i].match(/^MX (\d+) time$/)[1])
        assert.deepEqual(c.titles.slice(i,i+7),['time','time_close','open','high','low','close','volume'].map(field=>'MX '+offset+' '+field))
        const data=values.slice(i,i+7), at=ordinal-offset
        if(at<0){assert.ok(data.every(v=>v===null));continue}
        const candle=Object.fromEntries(fields.map((f,j)=>[f,data[j]]))
        assert.ok(data.every(Number.isFinite) && candle.time+60_000===candle.closeTime)
        if(!offset)for(const f of ['time','open','high','low','close'])assert.equal(candle[f],bar[f])
        if(bars.has(at))assert.deepEqual(bars.get(at),candle)
        bars.set(at,candle)
      }
    }
  }
  for(const [symbol,rows] of minutes){
    assert.equal(rows.size,4000)
    const list=Array.from({length:rows.size},(_,i)=>rows.get(i))
    assert.ok(list.every((b,i)=>b && (!i||list[i-1].closeTime<=b.time)))
    minutes.set(symbol,list)
  }
  return minutes
}

async function endpoint(ref,inputs,through) {
  const raw=gunzipSync(await verified(ref)), data=JSON.parse(raw)
  assert.equal(sha(raw),ref.response_sha256)
  assert.equal(data.input_sha256,sha(await verified(inputs)))
  assert.equal(data.cutoff,through)
  return data.minutes
}

function compare(run,titles,rows,keep=()=>true) {
  if(run.status!=='model')return {status:run.status,diagnostic:run.message}
  assert.deepEqual(run.seriesTitles,titles)
  const columns={}
  let compared=0,differences=0
  for(const [i,title] of titles.entries()){
    if(!keep(title))continue
    const points=byTime(run.plots[title]??[])
    const observed=rows.map(r=>points.get(r.bar.time))
    const check=compareChartSeries(observed,rows,i,(a,b)=>a===b)
    columns[title]={...check,native_sha256:sha(JSON.stringify(rows.map(r=>[r.bar.time,r.values[i]]))),
      replay_sha256:sha(JSON.stringify(observed.map(p=>p?[p.time,p.value]:null)))}
    compared+=check.compared
    differences+=check.differences
  }
  return {status:'model',compared,differences,columns}
}

const candlesMatch = (a,b) => sameBar(a,b) && !!a.forming===!!b.forming
function lowerBound(bars,time){
  let lo=0,hi=bars.length
  while(lo<hi){const mid=(lo+hi)>>>1;if(bars[mid].time<time)lo=mid+1;else hi=mid}
  return lo
}
function within(bars,parent) {
  const start=lowerBound(bars,parent.time)
  const end=lowerBound(bars,parent.closeTime)
  return {start,bars:bars.slice(start,end)}
}

function eligibleInputs(c,rows,nativeChart,siteChart,nativeMinutes,siteMinutes){
  const native=nativeChart.slice(-c.calculatedBars),site=siteChart.slice(-c.calculatedBars)
  const bindingColumn=c.titles.indexOf('MB Chart ID')
  const requestedCode=c.requestedCode??'2330'
  const sameMinute=c.timeframe==='1' && (bindingColumn>=0 ? rows[0].values[bindingColumn]===1 :
    c.symbol==='TWSE_DLY:'+requestedCode && c.source!=='input' && c.source!=='missing')
  const control=controlSources.has(c.source)
  let limit=c.countLimit??{main:800,audit:800,short:5,long:37,ascending:37,descending:37,input:5}[c.source]
  if(sameMinute)limit=c.calculatedBars
  const childA=limit===undefined?nativeMinutes:nativeMinutes.slice(-limit)
  const childB=limit===undefined?siteMinutes:siteMinutes.slice(-limit)
  const siteByTime=byTime(site), eligible=[], prices=[], reasons={},first={}
  for(const row of rows){
    const {bar,values:[ordinal]}=row
    assert.ok(candlesMatch(bar,native[ordinal]),c.id)
    const matchingParent=candlesMatch(bar,siteByTime.get(bar.time))
    if(matchingParent)prices.push(row)
    let reason
    if(!matchingParent)reason='parentOHLCV'
    else if(!candlesMatch(bar,site[ordinal]))reason='parentOrdinal'
    else if(control){
      const firstNeeded=Math.max(0,ordinal-4)
      if(native.slice(firstNeeded,ordinal).some((b,i)=>!candlesMatch(b,site[firstNeeded+i])))reason='parentHistory'
    }else{
      const a=within(childA,bar),b=within(childB,bar)
      if(a.bars.length!==b.bars.length||a.bars.some((minute,i)=>!candlesMatch(minute,b.bars[i])))reason='childOHLCV'
      else if(historySources.has(c.source)&&a.bars.length){
        if(a.start!==b.start)reason='childOrdinal'
        else{
          const start=Math.max(0,a.start-4)
          if(childA.slice(start,a.start).some((v,i)=>!candlesMatch(v,childB[start+i])))reason='childHistory'
        }
      }
    }
    if(reason){reasons[reason]=(reasons[reason]??0)+1;first[reason]??={ordinal,time:bar.time}}
    else eligible.push(row)
  }
  return {eligible,prices,reasons,first}
}

function constituents(spec,all,nativeMinutes,siteMinutes,siteFives) {
  const time=Date.parse('2026-11-27T09:55:00+08:00')
  const c=spec.captures.find(r=>r.id==='5')
  const {bar,values}=all.get(c.id).find(r=>r.bar.time===time)
  const value=title=>values[c.titles.indexOf('MR '+title)]
  const pack=b=>[b.time,b.volume]
  const count=value('Count'),listed=Array.from({length:count},(_,i)=>[value('Child '+i+' time'),value('Child '+i+' shares')])
  const a=within(nativeMinutes,bar).bars.map(pack),b=within(siteMinutes,bar).bars.map(pack)
  assert.deepEqual(listed,a)
  const sum=parts=>parts.reduce((v,item)=>v+item[1],0)
  assert.equal(sum(a),value('Array sum'))
  const local=siteFives.find(b=>b.time===time)
  assert.equal(sum(b),local.volume)
  return {time,closeTime:bar.closeTime,native:{bars:a,volume:bar.volume},site:{bars:b,volume:local.volume}}
}

async function main() {
  const [preview,out,...ids]=process.argv.slice(2)
  assert.ok(preview && out)
  const raw=await input(fixture),spec=JSON.parse(raw),programs={},all=new Map(),markets=new Map()
  const bindingBytes=await input(bindingFixture),bindings=JSON.parse(bindingBytes)
  assert.equal(bindings.layout,spec.layout)
  assert.equal(bindings.through,spec.through)
  Object.assign(spec.sources,bindings.sources)
  spec.captures.push(...bindings.captures)
  for(const [name,ref] of Object.entries(spec.sources))programs[name]=(await verified(ref)).toString('utf8')
  for(const c of [...spec.captures,...spec.historyControls].filter(c=>c.repeatOf)){
    const initial=[...spec.captures,...spec.historyControls].find(r=>r.id===c.repeatOf)
    assert.equal(c.csv_sha256===initial.csv_sha256,c.byteIdentical)
  }
  const history=await minuteHistories(spec)
  const options={calendar:JSON.parse(await verified(spec.calendar)),minutes:{
    '2330':await endpoint(spec.minuteAPI,spec.minuteInputs,spec.through),
    '2317':await endpoint(spec.peerMinuteAPI,spec.peerMinuteInputs,spec.through)},allowForming:true}
  for(const [code,ref] of Object.entries(spec.sites)){
    const symbol='TWSE_DLY:'+code
    const requests=[...new Set(spec.captures.filter(c=>c.symbol===symbol).map(c=>c.timeframe))].map(timeframe=>({symbol,timeframe}))
    const data=await siteMarkets(spec,ref,null,requests,options)
    for(const m of data)markets.set(key(symbol,m.timeframe),m)
  }
  const alias='TWSE_DLY:2330'
  const regular=new Map()
  for(const [code,ref] of Object.entries(spec.sites)){
    const [market]=await siteMarkets(spec,ref,null,[{symbol:'TWSE:'+code,timeframe:'1'}],options)
    const delayed=markets.get(key('TWSE_DLY:'+code,'1'))
    assert.ok(market.bars.length===delayed.bars.length && market.bars.every((b,i)=>candlesMatch(b,delayed.bars[i])))
    regular.set(code,market)
  }
  const requested=regular.get('2330')
  for(const c of spec.captures){
    const rows=await readCapture(c)
    all.set(c.id,rows)
    if(c.timeframe==='1'){
      const bars=history.get(c.symbol).slice(-c.calculatedBars)
      assert.ok(rows.every(r=>candlesMatch(r.bar,bars[r.values[0]])),c.id)
    }
  }
  const nativeMinutes=history.get(alias)
  const stats=Object.fromEntries([...history].map(([symbol,bars])=>[symbol,{bars:bars.length,first:bars[0].time,last:bars.at(-1).time,sha256:sha(JSON.stringify(bars))}]))
  // Multiple temporary indicators can export columns with the same title.
  // Accept their earlier observations only when the isolated run confirms
  // every timestamp, price and plot. Count only the isolated run in the totals.
  const earlier=[]
  for(const c of bindings.earlierExports){
    const isolated=bindings.captures.find(one=>one.id===c.isolated),host=all.get(c.isolated)
    const csv=gunzipSync(await verified({file:c.file,sha256:c.packed_sha256}))
    assert.equal(sha(csv),c.csv_sha256)
    const [header,...rows]=csv.toString('utf8').trimEnd().split(/\r?\n/).map(line=>line.split(','))
    const starts=header.flatMap((_,j)=>isolated.titles.every((title,i)=>header[j+i]===title)?[j]:[])
    assert.equal(rows.length,c.exported)
    assert.equal(starts.length,c.studyBlocks)
    for(const j of c.matchingColumnStarts){
      assert.ok(starts.includes(j))
      assert.ok(rows.slice(0,-host.length).every(row=>row.slice(j,j+isolated.titles.length).every(value=>value==='')))
      assert.ok(rows.slice(-host.length).every((row,i)=>{
        const {bar,values}=host[i]
        return Number(row[0])*1000===bar.time && ['open','high','low','close'].every((f,k)=>Number(row[k+1])===bar[f]) &&
          values.every((v,k)=>v===(row[j+k]===''?null:Number(row[j+k])))
      }))
    }
    assert.ok(c.matchingColumnStarts.length)
    earlier.push({id:c.id,isolated:c.isolated,csv_sha256:c.csv_sha256,matchingColumnStarts:c.matchingColumnStarts})
  }
  const report={fixture,fixture_sha256:sha(raw),bindingFixture,binding_sha256:sha(bindingBytes),earlier,histories:stats,
    volume:constituents(spec,all,nativeMinutes,requested.bars,markets.get(key(alias,'5')).bars),cases:[],diagnostics:[]}
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    const selected=ids.length?spec.captures.filter(c=>ids.includes(c.id)):spec.captures
    assert.ok(ids.every(id=>selected.some(c=>c.id===id)))
    for(const c of selected){
      const rows=all.get(c.id),chart=markets.get(key(c.symbol,c.timeframe))
      const native=c.timeframe==='1'?history.get(c.symbol):rows.map(r=>r.bar)
      const code=c.requestedCode??'2330', target='TWSE_DLY:'+code
      const requestedNative=history.get(target), requestedSite=regular.get(code)
      const {eligible,prices,reasons,first}=eligibleInputs(c,rows,native,chart.bars,requestedNative,requestedSite.bars)
      const entry={id:c.id,source_sha256:spec.sources[c.source].sha256,csv_sha256:c.csv_sha256,
        inputs:{eligible:eligible.map(r=>r.bar.time),excluded:reasons,firstExcluded:first}}
      report.cases.push(entry)
      for(const lane of ['native','site']){
        const bars=lane==='native'?native:chart.bars
        const child=lane==='native'?requestedNative:requestedSite.bars
        const feeds=[{...requestedSite,bars:child},{...markets.get(key(target,'1')),bars:child},{...chart,bars}]
        const run=await executeChart(page,programs[c.source],bars,chart,false,c.titles,feeds,[],'static',{},[],{seriesTitles:true,fullDiagnostic:true})
        entry[lane]=compare(run,c.titles,rows)
        if(lane==='site'){
          entry.sameInputs=compare(run,c.titles,eligible)
          if(c.titles.some(t=>priceTitle.test(t)))entry.sameBarPrices=compare(run,c.titles,prices,t=>priceTitle.test(t))
        }
      }
    }
    for(const d of spec.diagnostics){
      const chart=markets.get(key(alias,d.timeframe??'1D')), source=programs[d.source]
      const run=await executeChart(page,source,chart.bars,chart,false,[],[requested,chart],[],'static',{},[],{fullDiagnostic:true})
      const msg=run.message??'', phase=run.prepared?'runtime':'compile'
      const position=d.line===undefined||msg.includes('第 '+d.line+' 行，第 '+d.column+' 欄')
      report.diagnostics.push({source:d.source,source_sha256:spec.sources[d.source].sha256,status:run.status,phase,message:msg,
        matched:run.status==='diagnostic'&&phase===d.phase&&position&&msg.includes(d.code)&&msg.includes(d.message)})
    }
  })
  report.totals={}
  for(const lane of ['native','site','sameInputs','sameBarPrices']){
    const runs=report.cases.map(c=>c[lane]).filter(Boolean)
    report.totals[lane]={models:runs.filter(r=>r.status==='model').length,compared:runs.reduce((n,r)=>n+(r.compared??0),0),
      differences:runs.reduce((n,r)=>n+(r.differences??0),0)}
  }
  await writeFile(out,JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify({totals:report.totals,diagnostics:report.diagnostics.map(d=>[d.source,d.matched])}))
  if(report.cases.some(c=>c.native.status!=='model'||c.native.differences||c.sameInputs.status!=='model'||c.sameInputs.differences||c.sameBarPrices?.differences)||
    report.diagnostics.some(d=>!d.matched))process.exitCode=1
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
