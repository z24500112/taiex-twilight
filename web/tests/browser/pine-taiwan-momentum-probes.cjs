const assert=require('node:assert/strict')
const {gunzipSync}=require('node:zlib')
const {input,verified,sha}=require('./pine-taiwan-market.cjs')
const {messagesFromCSV}=require('./pine-logs.cjs')

const fixture='pine-tv-taiwan-momentum-probes-20261129.json'
const compiler='pine-tv-taiwan-momentum-compiler-20261129.json'
const peer='TWSE_DLY:2317'
const fields=['time','closeTime','open','high','low','close','volume']

function packet(text) {
  if(text==='~')return
  const [symbol,frame,index,...values]=text.split('|')
  assert.equal(values.length,fields.length)
  return {symbol,frame,index:Number(index),bar:Object.fromEntries(fields.map((name,i)=>[name,Number(values[i])]))}
}

function grid(a,b) {
  return a.length===b.length && a.every((v,i)=>v.time===b[i].time&&v.closeTime===b[i].closeTime&&
    !b[i].forming&&!b[i].missing&&fields.every(k=>Number.isFinite(b[i][k])))
}

// packet() reads only the K bar selected by the merge. Confirm the time grid
// for the whole originating dataset, including the positions of empty results.
function siteChecks(ref,expected,actual,host,nativeBars,weekly,weeklySite,sameBar) {
  const local=host.bars.slice(-expected.length), main=nativeBars.slice(-expected.length)
  const ticker=host.symbol
  const hostGrid=grid(main,local)
  const weeklyGrids=weekly.map((feed,i)=>grid(feed.bars,weeklySite[i].bars.slice(-48)))
  const returned=new Map(actual.map(s=>{
    const [,own,...results]=s.split(';')
    return [packet(own).bar.time,[own,...results]]
  }))
  const aligned=[],mismatches=[]
  for(const [i,line] of expected.entries()){
    const [,own,...results]=line.split(';'), hostBar=packet(own)
    assert.deepEqual([hostBar.symbol,hostBar.frame,hostBar.index,hostBar.bar],[ticker,ref.timeframe,i,main[i]])
    const cells=[own,...results], result=returned.get(hostBar.bar.time)
    function compare(slot) {
      aligned.push([i,slot])
      if(cells[slot]!==result?.[slot])mismatches.push([i,slot,result?.[slot]??null])
    }
    if(!hostGrid||!sameBar(hostBar.bar,local[i]))continue
    compare(0)
    for(let slot=1;slot<cells.length;slot++){
      if(ref.source==='only'&&(slot===1||slot===3))continue
      const stock=slot<=2?0:1,value=packet(cells[slot])
      if(value){
        assert.equal(value.symbol,weekly[stock].symbol)
        assert.equal(value.frame,'1W')
        assert.deepEqual(value.bar,weekly[stock].bars[value.index])
      }
      if(weeklyGrids[stock]&&(!value||sameBar(value.bar,weeklySite[stock].bars.at(value.index-48))))compare(slot)
    }
  }
  return {aligned,mismatches}
}

function runtimeRef(record) {
  const text=record.native.filter(l=>l.startsWith('- generic: ')).map(l=>l.slice('- generic: '.length).replace(/^"|"$/g,''))
  const frames=record.native.flatMap((line,i,all)=>{
    const name=line.match(/^- generic: "?(#?\w+\(\))"?$/)?.[1],number=all[i+1]?.match(/^- text: :(\d+)$/)?.[1]
    return name&&number?[name+':'+number]:[]
  })
  assert.ok(frames.length)
  return {id:record.id,stage:'runtime',title:text.find(l=>l.startsWith('Runtime error:')),
    message:text.find(l=>l.startsWith('Error on bar ')),at:frames[0],nativeStack:record.native}
}

async function replayMomentumProbes({run,site,primary,cases,diagnosticResult,lane,sameBar}) {
  const bytes=await input(fixture),spec=JSON.parse(bytes),compilerBytes=await input(compiler)
  const diagnosticSpec=JSON.parse(compilerBytes)
  assert.equal(spec.parent.sha256,sha(await input(spec.parent.file)))
  assert.deepEqual(diagnosticSpec.parent,{file:fixture,sha256:sha(bytes)})
  const report={fixture,fixture_sha256:sha(bytes),compiler,compiler_sha256:sha(compilerBytes),cases:[],diagnostics:[],compilerDiagnostics:[]}
  const market=await site.market(spec.symbol,spec.probeTimeframe)
  for(const record of spec.diagnostics){
    const result=await run(spec.sources[record.id],market.bars,market,[])
    report.diagnostics.push(diagnosticResult(runtimeRef(record),result))
  }
  const transitioning=new Set(diagnosticSpec.transitions.map(t=>t.index))
  const stable=diagnosticSpec.captures.filter((_,i)=>!transitioning.has(i))
  for(const [id,observations] of Object.entries(Object.groupBy(stable,r=>r.id))){
    const original=observations[0].source
    const markers=observations.map(({source,raw})=>{
      assert.equal(source,original)
      const position=raw[0].match(/, Error at (\d+:\d+)\."?:$/)[1]
      return {position:'Error at '+position+'.',message:raw[2].slice(8)+' '+raw[3].slice(11)}
    })
    report.compilerDiagnostics.push(diagnosticResult({id,markers,stage:'compile'},await run(original,market.bars,market,[])))
  }
  function quotes(symbol,frame){
    const anchor=primary.captures.find(r=>r.symbol===symbol&&r.timeframe===frame&&r.source==='market'&&r.count===48)
    assert.ok(anchor)
    return cases.get(anchor.id).quotes
  }
  const weeklySite=await Promise.all([spec.symbol,peer].map(symbol=>site.market(symbol,'1W')))
  const weekly=weeklySite.map(feed=>({...feed,bars:quotes(feed.symbol,'1W')}))
  for(const ref of spec.captures){
    const raw=gunzipSync(await verified(ref))
    assert.equal(sha(raw),ref.csv_sha256)
    const lines=messagesFromCSV(raw.toString('utf8'))
    assert.equal(lines.length,ref.rows)
    assert.deepEqual([lines[0],lines.at(-1)].map(l=>packet(l.split(';')[1]).bar.time),[ref.first,ref.last])
    const host=await site.market(spec.symbol,ref.timeframe), hostQuotes=quotes(spec.symbol,ref.timeframe)
    const source=spec.sources[ref.source]
    // Use each original declaration's own calculation range on both lanes.
    const {messages,...native}=lane(await run(source,hostQuotes,host,weekly),lines,/^MWB;/)
    native.changes=native.differences.map(i=>({record:i,expected:lines[i]??null,actual:messages[i]??null}))
    const {messages:local,...outcome}=lane(await run(source,host.bars,host,weeklySite),lines,/^MWB;/)
    report.cases.push({id:ref.id,csv_sha256:ref.csv_sha256,native,site:{...outcome,
      ...siteChecks(ref,lines,local,host,hostQuotes,weekly,weeklySite,sameBar)}})
  }
  return report
}

module.exports={replayMomentumProbes}
