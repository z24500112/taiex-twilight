// node --experimental-strip-types scripts/pine-taiwan-session-flags.cjs <preview> <report>
const assert=require('node:assert/strict')
const {writeFile}=require('node:fs/promises')
const {capture,input,sha}=require('./pine-taiwan-price-sources.cjs')
const {siteFeed}=require('./pine-taiwan-true-range.cjs')
const {marketOf,sameBar,totals}=require('./pine-taiwan-earnings.cjs')
const {exactChecks}=require('./pine-taiwan-pivot-levels.cjs')
const {executeChart,withPineBrowser}=require('../web/tests/browser/pine-test-browser.cjs')

function candle(row){
  return {...row.bar,closeTime:row.values[0],volume:row.values[1]}
}

function pairedHourArray(row,hours,nativeHours) {
  const day=candle(row)
  const inside=hours.filter(h=>h.time>=day.time&&h.time<day.closeTime)
  const count=row.values[2]
  if(!inside.length||inside.length!==count)return false
  return inside.every((h,i)=>!h.forming&&h.time===row.values[3+i*6]&&sameBar(nativeHours.get(h.time)??{},h))
}

async function replayFrontier(page,spec,market,hours,nativeHours,ref){
  const code=await input(ref.program)
  assert.equal(sha(code),ref.source_sha256)
  const results=[],updates=[],nativeByEnd=new Map([...nativeHours.values()].map(b=>[b.closeTime,b]))
  const warmup=[...nativeHours.values()].filter(b=>b.closeTime<=spec.replay.beforeStartLegend[0]).slice(-12)
  assert.equal(warmup.at(-1).volume,spec.replay.beforeStartLegend[1])
  let stream=warmup
  for(const obs of spec.replay.observations){
    const [date,clock,open,high,low,close,closeTime,volume,...flags]=obs
    const closed=nativeByEnd.get(closeTime)
    assert.ok(closed)
    const time=closed.time
    assert.equal(new Date(time+8*3600000).toISOString().slice(11,16),clock)
    const native={time,closeTime,open,high,low,close,volume}
    const slot=hours.findIndex(b=>b.time===time)
    assert.ok(slot>0&&nativeHours.has(time))
    const values=[closeTime,volume,...flags]
    const forming=!sameBar(native,closed)
    const row={date,clock,time,volume,forming}
    stream=[...(stream.at(-1).time===time?stream.slice(0,-1):stream),{...native,forming}]
    updates.push({bars:stream,replayAt:forming?time:closeTime})
    // Each execution ends at the observed bar. A reference feed has no
    // future bar to announce whether the trading day actually ended here.
    for(const side of ['native','site']){
      if(side==='site'&&!sameBar(native,hours[slot])){
        row.site={status:'inputs',fields:Object.keys(native).filter(k=>hours[slot][k]!==native[k])}
        continue
      }
      const history=side==='site'?hours.slice(Math.max(0,slot-12),slot+1):
        [...[...nativeHours.values()].filter(b=>b.time<time).slice(-12),native]
      const run=await executeChart(page,code.toString('utf8'),history,{...market,timeframe:'60'},false,ref.columns)
      const checks=exactChecks(run,ref.columns,[{bar:native,values}])
      row[side]={status:run.status,message:run.message,checks,totals:totals(Object.values(checks))}
    }
    results.push(row)
  }
  const live=await executeChart(page,code.toString('utf8'),warmup,{...market,timeframe:'60'},false,ref.columns,[],[],'live',{},updates,
    {frames:true,replayStartAt:warmup.at(-1).closeTime})
  assert.equal(live.status,'model',live.message)
  assert.equal(live.frames.length,updates.length+1)
  for(const [i,row] of results.entries()){
    const plots=Object.fromEntries(ref.columns.map((name,j)=>[name,live.frames[i+1][j]]))
    const values=spec.replay.observations[i].slice(6)
    const checks=exactChecks({status:'model',plots},ref.columns,[{bar:{time:row.time},values}])
    row.stream={status:live.status,checks,totals:totals(Object.values(checks))}
  }
  return results
}

async function main(){
  const [preview,output]=process.argv.slice(2)
  assert.ok(preview&&output)
  const fixture='pine-tv-taiwan-session-flags-20261127.json'
  const bytes=await input(fixture),spec=JSON.parse(bytes)
  const site=await input(spec.site_fixture.file)
  assert.equal(sha(site),spec.site_fixture.sha256)
  const source=JSON.parse(site),feed=await siteFeed(source)
  const cutoff=Date.parse(source.cutoff+'T23:59:59.999+08:00')
  try{
    const market={...marketOf(spec),symbolInfo:await feed.lookupSymbolInfo(spec.symbol)}
    const frames=new Map()
    for(const frame of new Set(spec.captures.map(ref=>ref.timeframe))){
      frames.set(frame,await feed.loadRange({...market,timeframe:frame},{}))
    }
    const hours=frames.get('60')
    const nativeHours=new Map((await capture(spec.captures.find(ref=>ref.timeframe==='60'&&ref.version===6))).map(row=>[row.bar.time,candle(row)]))
    const report={fixture,fixture_sha256:sha(bytes),site_fixture:spec.site_fixture,cutoff:source.cutoff,cases:[],diagnostics:[]}
    await withPineBrowser(preview,async(page,runtime)=>{
      report.runtime_sha256=runtime
      for(const ref of spec.captures){
        const [code,rows]=await Promise.all([input(ref.program),capture(ref)])
        assert.equal(sha(code),ref.source_sha256)
        const full=frames.get(ref.timeframe)
        // A chart export is a display window. Keep earlier site bars so its left
        // edge is not mistaken for the first execution of the indicator.
        const prior=full.filter(b=>b.time<ref.first).slice(-12)
        const bars=[...prior,...full.filter(b=>b.time>=ref.first&&b.time<=ref.last)]
        const local=new Map(bars.map(b=>[b.time,b]))
        const lower=ref.kind==='lower'
        const matched=[],excluded={}
        const history=ref.kind==='history',scoped=ref.kind==='scoped',limited=history&&ref.version>=5
        const start=limited?rows.length-12:0
        if(limited)assert.deepEqual(bars.slice(-12).map(b=>b.time),rows.slice(start).map(r=>r.bar.time))
        let lastSelected
        const previousCall=new Map()
        if(scoped){
          const origin=Date.parse((ref.timeframe==='1'?'2026-11-25T13:00':'2026-11-20T09:00')+':00+08:00')
          let previous
          for(const bar of bars){
            const localTime=new Date(bar.time+8*3600000)
            if(bar.time<origin||(localTime.getUTCHours()+localTime.getUTCMinutes())%3===0)continue
            previousCall.set(bar.time,previous)
            previous=bar.time
          }
        }
        for(const [i,row] of rows.entries()){
          const actual=local.get(row.bar.time),native=candle(row)
          let reason
          if(i<start){
            assert.ok(row.values.every(value=>value===null))
            reason='before native calculation window'
          }
          else if(native.closeTime>cutoff||actual?.forming)reason='period not closed at cutoff'
          else if(!actual)reason='site bar unavailable'
          else if(!sameBar(native,actual))reason='different site OHLCV or session'
          else if(history&&!(limited&&i===start)&&(!i||!sameBar(candle(rows[i-1]),local.get(rows[i-1].bar.time))||
                  bars[bars.indexOf(actual)-1]?.time!==rows[i-1].bar.time))reason='preceding input unpaired'
          else if(scoped&&row.values[2]===1&&(!i||!sameBar(candle(rows[i-1]),local.get(rows[i-1].bar.time))||
                  bars[bars.indexOf(actual)-1]?.time!==rows[i-1].bar.time||previousCall.get(native.time)!==lastSelected?.bar.time||
                  lastSelected&&!sameBar(candle(lastSelected),local.get(lastSelected.bar.time))))reason='preceding input unpaired'
          else if(lower&&!pairedHourArray(row,hours,nativeHours))reason='hourly inputs unpaired'
          if(reason)excluded[reason]=(excluded[reason]??0)+1
          else matched.push(row)
          if(scoped&&row.values[2]===1)lastSelected=row
        }
        const feeds=lower?[{symbol:spec.symbol,timeframe:'60',symbolInfo:market.symbolInfo,bars:hours}]:[]
        const run=await executeChart(page,code.toString('utf8'),bars,{...market,timeframe:ref.timeframe},false,ref.columns,feeds,[],'static',{},[],{reads:true})
        const checks=exactChecks(run,ref.columns,matched)
        const beforeWindow=limited&&run.status==='model'?Object.fromEntries(ref.columns.map(name=>[name,
          run.plots[name].filter(p=>p.time<rows[start].bar.time&&p.value!=null).length])):undefined
        const counts=Object.fromEntries(ref.columns.slice(2).filter(name=>!lower||/^(Market|First|Last|RF|RL)\d+$/.test(name)).map(name=>{
          const i=ref.columns.indexOf(name)
          return [name,matched.filter(row=>row.values[i]===1).length]
        }))
        report.cases.push({program:ref.program,timeframe:ref.timeframe,kind:ref.kind,version:ref.version,status:run.status,message:run.message,
          paired:matched.length,first:matched[0]?.bar.time,last:matched.at(-1)?.bar.time,excluded,counts,checks,totals:totals(Object.values(checks)),beforeWindow,...(lower&&{reads:run.reads})})
      }
      report.replay=await replayFrontier(page,spec,market,hours,nativeHours,spec.captures.find(r=>r.kind==='chart'&&r.timeframe==='60'&&r.version===6))
      for(const ref of spec.diagnostics){
        const code=await input(ref.program)
        assert.equal(sha(code),ref.source_sha256)
        const run=await executeChart(page,code.toString('utf8'),hours.slice(-5),{...market,timeframe:'60'},false,[],[],[],'static',{},[],{fullDiagnostic:true})
        const expected='第 '+ref.line+' 行，第 '+ref.column+' 欄：Pine Script v'+ref.version+
          ' Error at @L'+ref.line+':C'+(ref.column-1)+': '+ref.message
        report.diagnostics.push({program:ref.program,status:run.status,prepared:run.prepared,message:run.message,
          matched:run.status==='diagnostic'&&!run.prepared&&run.message===expected})
      }
    })
    report.totals=totals(report.cases.map(c=>c.totals))
    const frontier=report.replay.flatMap(r=>[r.native,r.stream,...(r.site.status==='inputs'?[]:[r.site])])
    report.replayTotals=totals(frontier.map(r=>r.totals))
    report.passed=report.cases.every((r,i)=>r.status==='model'&&r.paired>0&&r.totals.compared===r.paired*spec.captures[i].columns.length&&r.totals.differences===0&&
      Object.values(r.beforeWindow??{}).every(n=>n===0))&&report.diagnostics.every(d=>d.matched)&&
      frontier.every(r=>r.status==='model'&&r.totals.compared===9&&!r.totals.differences)
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({passed:report.passed,totals:report.totals,diagnostics:report.diagnostics.filter(d=>d.matched).length}))
    if(!report.passed)process.exitCode=1
  }finally{feed.destroy()}
}
main().catch(error=>{console.error(error);process.exitCode=1})
