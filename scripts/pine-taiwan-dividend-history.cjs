const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile} = require('node:fs/promises')
const path = require('node:path')
const {gunzipSync} = require('node:zlib')
const {executeChart,parseChartExport,replayInputs} = require('../web/tests/browser/pine-test-browser.cjs')
const {marketOf,record,sameBar,totals} = require('./pine-taiwan-earnings.cjs')

const manifest='pine-tv-taiwan-dividend-history-20261126.json'
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>readFile(path.join(replayInputs,file))
const fields=['gross','net'].flatMap(field=>['on','off'].flatMap(gaps=>['on','off'].map(ahead=>[field,gaps,ahead].join('_'))))

async function loadHistory(){
  const bytes=await read(manifest), fixture=JSON.parse(bytes), captures=[]
  for(const [frame,spec] of [...Object.entries(fixture.captures),['earlier',fixture.earlierDaily],['dated',fixture.datedDaily],
      ['first-week',fixture.firstWeekly],['limited',fixture.firstMonth],['limits',fixture.monthLimits]]){
    const limited=frame==='limited'||frame==='limits'
    const timeframe=limited?'1M':['earlier','dated'].includes(frame)?'1D':frame==='first-week'?'1W':frame
    const csv=gunzipSync(await read(spec.file))
    assert.equal(hash(csv),spec.csv_sha256)
    const programs=spec.sources??(['earlier','first-week'].includes(frame)?{6:fixture.sources[6]}:fixture.sources)
    const selected=Object.entries(programs)
    if(frame==='limits')selected.push(['6',fixture.sources[6]])
    for(const [v,program] of selected){
      const bounded=limited && !(frame==='limits' && v==='6')
      const source=await read(program.file)
      assert.equal(hash(source),program.sha256)
      const names=bounded?['gross','net','index','first','previous','close','volume']:[...fields,'volume','close_time']
      if(frame==='dated')names.push('gross_date','net_date')
      const titles=names.map(key=>(bounded?(frame==='limits'?'ML':'FM'):'EH')+v+'_'+key)
      const rows=parseChartExport(csv,titles,{includeVolume:false,allowExtra:true})
      assert.deepEqual([rows.length,rows[0].bar.time,rows.at(-1).bar.time],[spec.rows,spec.first,spec.last])
      for(const {bar,values} of rows){
        bar.volume=values[names.indexOf('volume')]
        bar.closeTime=values[names.indexOf(bounded?'close':'close_time')]
      }
      const id=frame==='limits'?(bounded?'v6-limit-'+v:'v6-repeat-1M'):'v'+v+'-'+frame
      captures.push({id,version:frame==='limits'?6:Number(v),source:source.toString(),timeframe,limited:bounded,names,titles,rows})
    }
  }
  const dated=captures.find(c=>c.id==='v6-dated'),days=dated.rows
  const events=['gross','net'].map((field,i)=>{
    const items=[]
    let carried=days[0].values[i*4+2]
    if(carried!==null){
      const date=days[0].values[dated.names.indexOf(field+'_date')]
      assert.ok(Number.isFinite(date)&&date<days[0].bar.time)
      items.push({time:date,openTime:date,availableAt:date,closeTime:date+16200000,value:carried})
    }
    for(const {bar,values} of days){
      const amount=values[i*4],next=values[i*4+2]
      if(amount!==null || carried!==null && next===null)
        items.push({time:bar.time,openTime:bar.time,closeTime:bar.time+16200000,availableAt:bar.time,value:amount})
      carried=next
    }
    return {kind:'dividends',field,ticker:fixture.requested,dataset:{unit:'TWD/share',items}}
  })
  return {fixture,hash:hash(bytes),captures,events}
}

async function replayHistory(page,history,siteFeed,siteEvents,frames){
  const results=[]
  const monthly=history.captures.find(c=>c.id==='v6-1M').rows
  for(const c of history.captures){
    const market=marketOf({...history.fixture.chart,timeframe:c.timeframe})
    const originals=frames.get(c.timeframe)
    const nativeBars=c.limited?monthly.map(r=>r.bar):c.rows.map(r=>r.bar)
    const siteBars=await siteFeed.loadRange({symbol:market.symbol,timeframe:c.timeframe},{})
    const site=new Map(siteBars.map(bar=>[bar.time,bar]))
    const initialDaily=history.fixture.datedDaily.first
    const nativeRows=c.rows.filter(r=>c.limited?r.values[2]!==null:r.bar.time>=initialDaily)
    const excludedNative=c.rows.length-nativeRows.length
    const repeat={paired:0,changedBars:0,checks:{}}
    if(!c.limited)for(const {bar,values} of nativeRows){
      const old=originals.get(bar.time)
      if(!old)continue
      if(!sameBar(bar,old.bar)){repeat.changedBars++;continue}
      repeat.paired++
      for(const [i,key] of fields.entries())record(repeat.checks,key,bar.time,old.values[i],values[i],(a,b)=>a===b)
    }
    const siteChecks={},nativeChecks={},missingChartHistory={native:{},site:{}}
    const inputs=[{bars:nativeBars,events:history.events,checks:nativeChecks}]
    const window=siteBars.slice(-nativeRows.length)
    const matchingWindow=!c.limited || (window.length===nativeRows.length && window.every((bar,i)=>bar.time===nativeRows[i].bar.time))
    const unpaired={missing:0,different:0,firstDifferent:null}
    if(matchingWindow)inputs.push({bars:siteBars,events:siteEvents,checks:siteChecks})
    for(const input of inputs){
      const run=await executeChart(page,c.source,input.bars,market,false,c.titles,[],input.events)
      assert.equal(run.status,'model',run.message)
      const plots=c.titles.map(title=>new Map(run.plots[title].map(p=>[p.time,p.value])))
      for(const {bar,values} of nativeRows){
        if(input.checks===siteChecks&&!sameBar(bar,site.get(bar.time))){
          const other=site.get(bar.time)
          if(!other)unpaired.missing++
          else{
            unpaired.different++
            unpaired.firstDifferent??={time:bar.time,fields:Object.keys(bar).filter(key=>bar[key]!==other[key])
              .map(key=>({key,native:bar[key],site:other[key]??null}))}
          }
          continue
        }
        for(const [i,name] of c.names.entries()){
          if(input.checks===siteChecks&&name.startsWith('net'))continue
          // valuewhen() can only observe an ex-date when its chart bar is present.
          if(name.endsWith('_date') && values[i]!==null && values[i]<input.bars[0].time){
            const pending=missingChartHistory[input.checks===siteChecks?'site':'native']
            pending[name]=(pending[name]??0)+1
            continue
          }
          record(input.checks,name,bar.time,values[i],plots[i].get(bar.time),(a,b)=>a===b)
        }
      }
    }
    const repeatedId={'v6-earlier':'v6-1D','v6-repeat-1M':'v6-1M','v6-first-week':'v6-1W'}[c.id]
    let sameSource
    if(repeatedId){
      const previous=history.captures.find(sample=>sample.id===repeatedId)
      assert.equal(c.source,previous.source)
      const old=new Map(previous.rows.map(row=>[row.bar.time,row]))
      sameSource={previous:repeatedId,paired:0,changedInputs:[],checks:{}}
      for(const {bar,values} of c.rows){
        const pair=old.get(bar.time)
        if(!pair)continue
        if(!sameBar(bar,pair.bar)){
          const fields=Object.keys(bar).filter(key=>bar[key]!==pair.bar[key]).map(key=>({key,before:pair.bar[key],after:bar[key]}))
          sameSource.changedInputs.push({time:bar.time,fields})
          continue
        }
        sameSource.paired++
        for(const [i,key] of c.names.entries())record(sameSource.checks,key,bar.time,pair.values[i],values[i],(a,b)=>a===b)
      }
    }
    results.push({id:c.id,version:c.version,nativeRows:nativeRows.length,excludedNative,excludedReason:excludedNative?
      (c.limited?'超出原稿指定的計算根數':'早於可逐日核對的股利事件區間'):undefined,
      priorRequests:repeat,sameSource,missingChartHistory,unpaired,siteUnavailable:matchingWindow?undefined:'本站價格快照未涵蓋相同的計算視窗',
      native:nativeChecks,site:siteChecks,
      nativeTotals:totals(Object.values(nativeChecks)),siteTotals:totals(Object.values(siteChecks))})
  }
  return results
}

module.exports={loadHistory,replayHistory}
