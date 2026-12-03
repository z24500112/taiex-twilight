const assert = require('node:assert/strict')
const {readFile, readdir, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input,verified,sha} = require('./pine-taiwan-market.cjs')
const {messagesFromCSV} = require('./pine-logs.cjs')
const {withPineBrowser,executeChart} = require('./pine-test-browser.cjs')
const {observations,compare,data,key,fields,lowerBound,sharesDirection} = require('./pine-taiwan-signed-volume.cjs')
const {sameBar,byTime} = require('./pine-taiwan-financial-precision.cjs')

const fixture='pine-tv-taiwan-footprint-rows-20261129.json'
const groupedFixture='pine-tv-taiwan-footprint-rows-20261129-grouped.json'
const siteTape='pine-site-taiwan-footprint-rows-20261129-tape.json'

async function classifiedRows(ref) {
  const raw=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
  assert.equal(sha(raw),ref.csv_sha256)
  const list=messagesFromCSV(raw.toString('utf8')).map(message=>{
    const [tag,symbol,tf,...values]=message.split('|')
    assert.deepEqual([tag,symbol,tf],[ref.ticks===3?'FPTAPE3':'FPTAPE',ref.symbol,ref.timeframe])
    assert.equal(values.length,9)
    const bar=Object.fromEntries(fields.map((field,i)=>[field,Number(values[i])]))
    const tick=Number(values[7])
    const levels=values[8].split(';').filter(Boolean).map(row=>{
      const [price,buyVolume,sellVolume]=row.split(',').map(Number)
      assert.ok(price>0 && buyVolume>=0 && sellVolume>=0)
      return {price,buyVolume,sellVolume}
    })
    assert.ok(tick>0 && levels.every((level,i)=>!i||level.price>levels[i-1].price))
    return {bar,tick,footprint:{openTime:bar.time,levels}}
  })
  assert.deepEqual([list.length,list[0].bar.time,list.at(-1).bar.time],[ref.activeRows,ref.first,ref.last])
  return list
}

async function load() {
  const raw=await input(fixture),spec=JSON.parse(raw), stock=await data(), tapes=new Map()
  assert.equal(sha(stock.raw),spec.marketFixture.sha256)
  const sources={}
  for(const [name,ref] of Object.entries(spec.sources))sources[name]=(await verified(ref)).toString('utf8')
  for(const ref of spec.captures.filter(r=>r.source==='levels')){
    const levels=await classifiedRows(ref), id=key(ref.symbol,ref.timeframe)
    if(ref.repeatOf)assert.deepEqual(levels,tapes.get(id))
    else tapes.set(id,levels)
  }
  const groupedBytes=await input(groupedFixture),groupedSpec=JSON.parse(groupedBytes),grouped=new Map()
  assert.deepEqual([groupedSpec.layout,groupedSpec.through,groupedSpec.session,groupedSpec.ticks],[spec.layout,spec.through,spec.session,3])
  await verified(groupedSpec.source)
  for(const ref of groupedSpec.captures){
    const levels=await classifiedRows(ref),id=key(ref.symbol,ref.timeframe)
    assert.ok(levels.every((r,i)=>sameBar(r.bar,tapes.get(id)[i].bar)&&r.tick===tapes.get(id)[i].tick),ref.id)
    if(ref.repeatOf)assert.deepEqual(levels,grouped.get(id))
    else grouped.set(id,levels)
  }
  assert.deepEqual([...grouped.keys()].sort(),[...tapes.keys()].sort())
  return {raw,spec,sources,stock,tapes,grouped,groupedRef:{file:groupedFixture,sha256:sha(groupedBytes)}}
}

function sliceWindow(bars,range){
  let selected=bars.slice(range.from==null?0:lowerBound(bars,range.from),range.to==null?bars.length:lowerBound(bars,range.to+1))
  if(range.limit!=null)selected=range.limit>0?selected.slice(-range.limit):[]
  return selected
}

function volumeRows(input){
  return new Map((input?.levels??[]).map(r=>[r.price,[r.buyVolume,r.sellVolume]]))
}

function rowDiff(actual,expected){
  const got=volumeRows(actual),wanted=volumeRows(expected)
  const changes=[]
  for(const price of [...new Set([...got.keys(),...wanted.keys()])].sort((a,b)=>a-b)){
    const a=got.get(price),b=wanted.get(price)
    if(!a||!b||a[0]!==b[0]||a[1]!==b[1])changes.push([price,b??null,a??null])
  }
  return changes
}

function minuteVolumeDifferences(nativeBars,siteBars){
  const native=byTime(nativeBars),site=byTime(siteBars)
  const nativeOnly=[],siteOnly=[],revised=[]
  for(const bar of nativeBars){
    const local=site.get(bar.time)
    if(!local)nativeOnly.push([bar.time,bar.volume])
    else if(local.volume!==bar.volume)revised.push([bar.time,bar.volume,local.volume])
  }
  for(const bar of siteBars)if(!native.has(bar.time))siteOnly.push([bar.time,bar.volume])
  return {nativeOnly,siteOnly,revised}
}

async function checkSources(state) {
  const {spec,tapes,stock,grouped}=state
  const {footprintSource,intrabarFootprints}=await import('../../src/pine-footprints.ts')
  const raw=await input(siteTape),receipt=JSON.parse(raw)
  assert.equal(receipt.through,spec.through)
  assert.deepEqual(receipt.result.map(r=>[r.symbol,r.records,r.first_date,r.last_date]),[['2317',0,null,null],['2330',0,null,null]])
  const emptySeconds=new Set(receipt.result.map(r=>'TWSE_DLY:'+r.symbol))
  const adapter={
    lookupSymbolInfo:async symbol=>stock.feeds.get(key(symbol,'1D')).symbolInfo,
    loadRange:async({symbol,timeframe},range)=>{
      if(timeframe==='1S'&&emptySeconds.has(symbol))return []
      const market=stock.feeds.get(key(symbol,timeframe))
      assert.ok(market,key(symbol,timeframe))
      return sliceWindow(market.bars,range)
    },
  }
  const site=footprintSource(spec.through,adapter,assert.fail,new AbortController().signal)
  const checks={},siteRows=new Map(),nativeChildren=new Map()
  for(const [id,records] of tapes){
    const market=stock.feeds.get(id), {symbol,timeframe}=market
    const widths=[1,3,100]
    const generated={}
    for(const ticksPerRow of widths)generated[ticksPerRow]=await site(symbol,timeframe,{ticksPerRow})
    siteRows.set(id,generated)
    const rowsByTime=new Map(generated[1].map(r=>[r.openTime,r]))
    const siteWide=new Map(generated[3].map(r=>[r.openTime,r]))
    const chartByTime=byTime(market.bars)
    const frame=['1W','1M'].includes(timeframe)?'60':'1'
    const daily=timeframe==='1D', hourly=frame==='60'
    const nativeLower=stock.nativeMarkets.get(key(symbol,frame)), siteLower=stock.feeds.get(key(symbol,frame)).bars
    const first=lowerBound(nativeLower,records[0].bar.time)
    const computed={}
    for(const ticks of widths)computed[ticks]=intrabarFootprints(records.map(r=>r.bar),nativeLower.slice(first),records[0].tick,nativeLower.slice(0,first),ticks)
    nativeChildren.set(id,computed)
    const rawRows=new Map(computed[1].map(r=>[r.openTime,r]))
    const rawWide=new Map(computed[3].map(r=>[r.openTime,r]))
    const bars=records.map(({bar,footprint},i)=>{
      const nativeStart=lowerBound(nativeLower,bar.time),siteStart=lowerBound(siteLower,bar.time)
      const n=nativeLower.slice(nativeStart,lowerBound(nativeLower,bar.closeTime))
      const s=siteLower.slice(siteStart,lowerBound(siteLower,bar.closeTime))
      const sameLower=n.length>0 && n.length===s.length && n.every((r,i)=>sameBar(r,s[i])&&!s[i].missing&&!s[i].forming)
      const direction=sameLower && sharesDirection(nativeLower,siteLower,nativeStart,siteStart)
      const nativeChanges=rowDiff(rawRows.get(bar.time),footprint),siteChanges=rowDiff(rowsByTime.get(bar.time),footprint)
      const wantedWide=grouped.get(id)[i].footprint
      const nativeGroupedChanges=rowDiff(rawWide.get(bar.time),wantedWide),siteGroupedChanges=rowDiff(siteWide.get(bar.time),wantedWide)
      const nativeWindow=bar.time>=nativeLower[0].time && bar.closeTime<=nativeLower.at(-1).closeTime
      const siteWindow=bar.time>=siteLower[0].time && bar.closeTime<=siteLower.at(-1).closeTime
      const host=chartByTime.get(bar.time),sameChart=sameBar(bar,host)&&!host.forming
      // Native intraday resolution (tick / second / minute) is absent from the
      // CSV. Equal sums alone cannot establish which source was used.
      const sameInputs=(daily||hourly)&&nativeWindow&&siteWindow&&sameChart&&sameLower&&direction&&
        footprint.levels.length>0&&!nativeChanges.length
      return {time:bar.time,nativeCount:n.length,siteCount:s.length,nativeWindow,siteWindow,sameChart,sameLower,direction,
        nativeChanges,siteChanges,nativeGroupedChanges,siteGroupedChanges,sameInputs,
        ...(daily&&nativeWindow&&siteWindow?{minuteVolumes:minuteVolumeDifferences(n,s)}:{})}
    })
    checks[id]={sourceTimeframe:frame,siteFootprints:generated[1].length,bars}
  }
  return {checks,siteRows,nativeChildren,tapeReceipt:{file:siteTape,sha256:sha(raw)}}
}

function selectInputs(rows,titles,ref,market,secondary,requestedChecks,result){
  const peer=ref.source==='peer'
  const eligible=new Map(titles.map(t=>[t,[]])),classified=new Map(titles.map(t=>[t,[]])), reasons={},alignment=[]
  const hostBars=byTime(market.bars),peerBars=byTime(secondary.bars),verified=new Map(requestedChecks.bars.map(b=>[b.time,b]))
  const merged=peer?byTime(result.plots?.[titles[4]]??[]):null
  for(const row of rows){
    const start=Math.max(0,market.bars.length-36)
    const inWindow=row.bar.time>=market.bars[start].time
    const local=hostBars.get(row.bar.time),host=inWindow&&sameBar(row.bar,local)&&!local.forming&&!row.bar.forming
    const ordinal=host&&market.bars[start+row.values[0]]?.time===row.bar.time
    const target=peer?row.values[4]:row.bar.time
    const secondaryBar=peerBars.get(target)
    const aligned=host&&(!peer||(merged.get(row.bar.time)?.value===target&&secondaryBar&&!secondaryBar.forming&&
      fields.every((k,i)=>secondaryBar[k]===row.values[i+4])))
    const evidence=verified.get(target)
    const verifiedSource=aligned&&evidence?.sameInputs
    const changes=ref.ticks===1?evidence?.siteChanges:ref.ticks===3?evidence?.siteGroupedChanges:undefined
    const sameLevels=aligned&&evidence?.siteCount>0&&changes?.length===0
    const reason=!inWindow?'outsideCalculationWindow':!host?'chartOHLCVOrTime':!aligned?'requestedOHLCVOrMerge':!verifiedSource?'intrabarInputs':'matched'
    reasons[reason]=(reasons[reason]??0)+1
    alignment.push({time:row.bar.time,target,host,ordinal,aligned:!!aligned,sameInputs:!!verifiedSource,sameLevels:!!sameLevels,reason})
    for(const [i,title] of titles.entries()){
      const ok=i===0?ordinal:i<4?host:peer&&i<=11?aligned:!peer&&i===4?host:verifiedSource
      if(ok)eligible.get(title).push(row)
      if(sameLevels&&(i!==0||ordinal))classified.get(title).push(row)
    }
  }
  return {eligible,classified,reasons,alignment}
}

async function main(){
  const [preview,out]=process.argv.slice(2)
  assert.ok(preview&&out)
  const state=await load(),{raw,spec,sources,stock,tapes,grouped,groupedRef}=state
  const {checks,siteRows,nativeChildren,tapeReceipt}=await checkSources(state)
  const assets=path.join(preview,'assets'),chunks=(await readdir(assets)).filter(f=>/^PineWorkspace-.*\.js$/.test(f))
  assert.equal(chunks.length,1)
  const report={fixture,fixture_sha256:sha(raw),tapeReceipt,groupedRef,
    renderer_sha256:sha(await readFile(path.join(assets,chunks[0]))),sourceChecks:checks,cases:[]}
  await withPineBrowser(preview,async(page,runtime)=>{
    report.runtime_sha256=runtime
    for(const ref of spec.captures.filter(r=>r.source!=='levels')){
      const peer=ref.source==='peer', id=key(ref.symbol,ref.timeframe), other=peer?key(spec.requested,'1D'):id
      const market=stock.feeds.get(id),secondary=stock.feeds.get(other)
      const titles=spec.titles[ref.source], rows=await observations(ref,titles)
      const tape=tapes.get(id), requested=tapes.get(other)
      const nativeChart=rows.map(r=>r.bar)
      assert.ok(tape.every((r,i)=>sameBar(r.bar,nativeChart[i])),ref.id)
      const nativeFootprints=requested.filter(r=>r.footprint.levels.length).map(r=>r.footprint)
      const opts={seriesTitles:true,reads:true,inputs:true,fullDiagnostic:true,plotRange:[ref.first,ref.last],calendars:stock.calendars}
      const chartFeed={...secondary,bars:requested.map(r=>r.bar),footprints:nativeFootprints}
      const run=(bars,feed,inputs)=>executeChart(page,sources[ref.source],bars,market,false,titles,[feed],[],'static',{},[],{...opts,initialInputs:inputs})
      let inputs={}
      let result=await run(nativeChart,chartFeed,inputs)
      if(!peer&&result.inputs && ref.ticks!==100){
        const ticks=result.inputs.find(i=>i.title==='Ticks per price row')
        assert.ok(ticks,ref.id)
        inputs={[ticks.key]:ref.ticks}
        result=await run(nativeChart,chartFeed,inputs)
      }
      const native=compare(result,titles,rows)
      const groupedRun=ref.ticks===3?await run(nativeChart,{...chartFeed,
        footprints:grouped.get(other).map(r=>r.footprint).filter(r=>r.levels.length)},inputs):result
      const matchedWidth=compare(groupedRun,titles,rows)
      const fromChildren=await run(nativeChart,{...secondary,bars:requested.map(r=>r.bar),footprintsByTicks:nativeChildren.get(other)},inputs)
      assert.equal(fromChildren.status,'model',ref.id)
      const exactChildren=new Set(checks[other].bars.filter(b=>b.nativeWindow&&b.nativeCount>0&&
        ['1D','1W','1M'].includes(secondary.timeframe)&&
        (ref.ticks===1?!b.nativeChanges.length:ref.ticks===3&&!b.nativeGroupedChanges.length)).map(b=>b.time))
      const sourceRows=rows.filter(r=>exactChildren.has(peer?r.values[4]:r.bar.time))
      const childSelection=new Map(titles.map(t=>[t,sourceRows]))
      const siteResult=await run(market.bars,{...secondary,footprintsByTicks:siteRows.get(other)},inputs)
      assert.equal(siteResult.status,'model',ref.id)
      const {eligible,classified,reasons,alignment}=selectInputs(rows,titles,ref,market,secondary,checks[other],siteResult)
      report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,source_sha256:spec.sources[ref.source].sha256,
        native,matchedWidth,fromChildren:compare(fromChildren,titles,rows),
        matchedChildren:compare(fromChildren,titles,rows,childSelection),site:compare(siteResult,titles,rows),
        sameInputs:compare(siteResult,titles,rows,eligible),sameClassifiedRows:compare(siteResult,titles,rows,classified),reasons,alignment})
      console.log(ref.id,matchedWidth.status,matchedWidth.differences??matchedWidth.message)
    }
  })
  await writeFile(out,JSON.stringify(report)+'\n')
}
module.exports={fixture,classifiedRows,load,checkSources}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
