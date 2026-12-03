const assert = require('node:assert/strict')
const {readFile, readdir, writeFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {input, verified, sha} = require('./pine-taiwan-market.cjs')
const {messagesFromCSV, pineMessages} = require('./pine-logs.cjs')
const {siteData} = require('./pine-taiwan-resolution-units.cjs')
const {withPineBrowser, executeChart} = require('./pine-test-browser.cjs')

const fixture = 'pine-tv-taiwan-history-buffers-20261129.json'
const peer = 'TWSE_DLY:2317'
const fields = ['time','closeTime','open','high','low','close','volume']
const digest = rows => sha(JSON.stringify(rows))
const sameBar = (a,b) => a && b && !b.forming && !b.missing && fields.every(k=>a[k]===b[k])
const chartKey = (symbol,tf) => symbol+'/'+tf

function records(lines,ref) {
  assert.equal(lines.length,ref.rows)
  return lines.map((line,i)=>{
    const cells=line.split('|'),contract=cells[0]==='HBC',start=contract?2:3
    if(contract)assert.equal(cells[1],ref.source)
    else assert.deepEqual(cells.slice(1,3),[ref.symbol,ref.timeframe])
    assert.equal(Number(cells[start]),i)
    const bar=Object.fromEntries(fields.map((key,j)=>[key,Number(cells[start+1+j])]))
    assert.ok(fields.every(key=>Number.isFinite(bar[key]))&&bar.time<bar.closeTime)
    return {line,bar,values:cells.slice(start+8)}
  })
}

function comparison(reference,actual) {
  const changes=[]
  for(let i=0;i<Math.max(reference.length,actual.length);i++){
    if(reference[i]!==actual[i])changes.push([i,actual[i]??null])
  }
  return {expected:reference.length,count:actual.length,reference:digest(reference),replay:digest(actual),changes}
}

function diagnosticMatch(ref,run) {
  const message=run.message??''
  if(run.status!=='diagnostic')return false
  if(ref.stage==='runtime'){
    const code=ref.title.match(/RE\d+/)[0],line=ref.at.split(':').at(-1)
    return run.prepared && message.includes(code) && message.includes(ref.message) &&
      (message.includes(ref.at)||message.includes('（第 '+line+' 行）'))
  }
  const [,line,col]=ref.position.match(/Error at (\d+):(\d+)\./)
  const original=ref.message.replace(/\s*\((CE\d+)\)$/,' ($1)')
  return message.includes('第 '+line+' 行，第 '+col+' 欄') && message.includes(original)
}

// The remote script reads bar_index and uses it to select a second candle.
// Equal timestamps with different calculation origins cannot certify that read.
function sameRequestedHistory(native,local,index,offset){
  return !!sameBar(native[index],local[index]) && (index<offset||!!sameBar(native[index-offset],local[index-offset]))
}

function sameIntrabars(row,native,local,period){
  const inside=b=>row.bar.time<=b.time&&b.time<row.bar.closeTime
  const ns=native.flatMap((b,i)=>inside(b)?[i]:[]),ss=local.flatMap((b,i)=>inside(b)?[i]:[])
  const [size,detail]=row.values,entries=detail?detail.split(';'):[]
  if(Number(size)!==ns.length||ns.length!==ss.length||entries.length!==ns.length)return false
  return ns.every((i,j)=>{
    const parts=entries[j].split(':')
    return i===ss[j]&&Number(parts[7])===i&&Number(parts[8])===i%period&&Number(parts[0])===native[i].time&&
      sameRequestedHistory(native,local,i,Number(parts[8]))
  })
}

function sameRemoteSlot(row,previous,native,local,slot,period){
  const index=native.findLastIndex(b=>b.closeTime<=row.bar.closeTime)
  const localIndex=local.findLastIndex(b=>b.closeTime<=row.bar.closeTime)
  if(index<0||index!==localIndex)return false
  // A gaps_on value also depends on which requested close occurred after
  // the previous chart bar. Check its timestamp before checking the output.
  if(previous&&slot===2&&!sameBar(previous.native,previous.site))return false
  const expected=row.values[slot]
  const offset=(index+(slot===0?0:3))%period
  if(!sameRequestedHistory(native,local,index,offset))return false
  if(expected==='~')return slot===2&&!!previous&&native[index].closeTime<=previous.native.closeTime
  const parts=expected.split(':')
  return Number(parts[0])===index&&Number(parts[1])===native[index].time&&Number(parts[8])===offset
}

async function main(){
  const [dist,output,filter]=process.argv.slice(2)
  assert.ok(dist&&output,'Usage: pine-taiwan-history-buffers.cjs DIST REPORT [id prefix]')
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const sources=new Map(),captureData=new Map(),referenceMarkets=new Map()
  for(const [key,ref] of Object.entries(spec.sources))sources.set(key,(await verified(ref)).toString('utf8'))
  for(const ref of spec.captures){
    const csv=gunzipSync(await verified({file:ref.file,sha256:ref.packed_sha256}))
    assert.equal(sha(csv),ref.csv_sha256)
    const rows=records(messagesFromCSV(csv.toString('utf8')),ref)
    assert.deepEqual([rows[0].bar.time,rows.at(-1).bar.time],[ref.first,ref.last])
    captureData.set(ref.id,rows)
    if(ref.source==='local'&&ref.depth===37&&ref.count===300&&!ref.repeatOf)
      referenceMarkets.set(chartKey(ref.symbol,ref.timeframe),rows.map(r=>r.bar))
  }
  const assets=path.join(dist,'assets')
  const chunks=(await readdir(assets)).filter(name=>/^PineWorkspace-[\w-]+\.js$/.test(name))
  assert.equal(chunks.length,1)
  const site=await siteData(spec),report={fixture,fixture_sha256:sha(bytes),
    renderer_sha256:sha(await readFile(path.join(assets,chunks[0]))),cases:[],diagnostics:[]}
  const siteBars=new Map()
  async function market(symbol,tf){
    const key=chartKey(symbol,tf)
    if(!siteBars.has(key))siteBars.set(key,await site.market(symbol,tf))
    return siteBars.get(key)
  }
  try {
    await withPineBrowser(dist,async(page,hash)=>{
      report.runtime_sha256=hash
      async function run(source,bars,host,feeds,initialInputs){
        return executeChart(page,sources.get(source),bars,host,false,[],feeds,[],'static',{},[],{
          initialInputs,logs:true,fullDiagnostic:true,calendars:site.calendars,
        })
      }
      for(const ref of spec.captures.filter(r=>!filter||r.id.startsWith(filter))){
        const rows=captureData.get(ref.id),quotes=rows.map(r=>r.bar),expected=rows.map(r=>r.line)
        const {bars,...host}=await market(ref.symbol,ref.timeframe),local=bars.slice(-ref.count)
        const family=ref.source.replace(/-short$/,''),requestedBars=ref.requestCount??300,period=ref.offsetPeriod??38
        const tfs=family==='remote'?[...new Set([ref.timeframe,'1W'])]:family==='lower'?['1']:[]
        const nativeFeeds=[],siteFeeds=[]
        for(const tf of tfs){
          const feed=await market(peer,tf),native=referenceMarkets.get(chartKey(peer,tf))
          assert.ok(native)
          nativeFeeds.push({...feed,bars:native.slice(-requestedBars)})
          siteFeeds.push(feed)
        }
        const inputs={'@pine/calc_bars_count':ref.count,...(ref.depth===undefined?{}:{depth:ref.depth})}
        const native=await run(ref.source,quotes,host,nativeFeeds,inputs)
        const onSite=await run(ref.source,bars,host,siteFeeds,inputs)
        const actual=r=>pineMessages(r.logs,/^HB[CRL]?\|/)
        const outcome=r=>({status:r.status,...(r.message&&{message:r.message}),...comparison(expected,actual(r))})
        const localOutput=new Map(actual(onSite).map(line=>{
          const cells=line.split('|')
          return [Number(cells[cells[0]==='HBC'?3:4]),line]
        }))
        const windows=new Map(nativeFeeds.map((feed,j)=>[feed.timeframe,{native:feed.bars,site:siteFeeds[j].bars.slice(-requestedBars)}]))
        const remoteSlots=Object.fromEntries(['peer','weekly','sparse'].map(k=>[k,{aligned:[],differences:[]}]))
        const aligned=[],differences=[],reasons={}
        for(const [i,row] of rows.entries()){
          let reason
          const sameAt=index=>index<0||sameBar(quotes[index],local[index])
          if(!sameAt(i))reason='host-candle-or-index'
          else if(family==='remote'){
            const localValues=localOutput.get(row.bar.time)?.split('|').slice(11)
            for(const [slot,key] of ['peer','weekly','sparse'].entries()){
              const feed=windows.get(slot===0?ref.timeframe:'1W')
              const previous=i?{native:quotes[i-1],site:local[i-1]}:null
              if(!sameRemoteSlot(row,previous,feed.native,feed.site,slot,period)){reason='requested-history';continue}
              remoteSlots[key].aligned.push(i)
              if(localValues?.[slot]!==row.values[slot]||localValues?.[slot+3]!==row.values[slot+3])
                remoteSlots[key].differences.push([i,localValues?.[slot]??null,localValues?.[slot+3]??null])
            }
          }else if(family==='lower'){
            const feed=windows.get('1')
            if(!sameIntrabars(row,feed.native,feed.site,period))reason='intrabar-sequence-or-history'
          }
          else if(ref.source==='local'){
            const [depth,offset]=row.values.map(Number)
            if(!sameAt(i-depth)||!sameAt(i-offset))reason='referenced-candle'
          }else if(!tfs.length&&!quotes.slice(0,i+1).every((b,j)=>sameBar(b,local[j])))reason='prior-candles'
          if(reason){reasons[reason]=(reasons[reason]??0)+1;continue}
          aligned.push(i)
          if(localOutput.get(row.bar.time)!==row.line)differences.push([i,localOutput.get(row.bar.time)??null])
        }
        const record={id:ref.id,csv_sha256:ref.csv_sha256,native:outcome(native),site:outcome(onSite),aligned,differences,reasons,
          ...(family==='remote'&&{remoteSlots})}
        report.cases.push(record)
        console.log(ref.id,native.status,record.native.changes.length,'same inputs',aligned.length,'differences',differences.length,native.message??'')
      }
      const host=await market('TWSE_DLY:2330','1D')
      for(const ref of spec.diagnostics.filter(r=>!filter||('diagnostic-'+r.source).startsWith(filter))){
        const result=await run(ref.source,host.bars,host,[],{})
        report.diagnostics.push({source:ref.source,status:result.status,prepared:result.prepared,
          message:result.message??null,matched:diagnosticMatch(ref,result)})
      }
    })
  }finally{site.close()}
  assert.ok(report.cases.length+report.diagnostics.length)
  await writeFile(output,JSON.stringify(report)+'\n')
  console.log('Native diagnostics matched',report.diagnostics.filter(r=>r.matched).length,'of',report.diagnostics.length)
  if(report.diagnostics.some(item=>!item.matched)||report.cases.some(c=>c.native.status!=='model'||c.site.status!=='model'||
    c.native.changes.length||c.differences.length||Object.values(c.remoteSlots??{}).some(slot=>slot.differences.length)))process.exitCode=1
}

if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
