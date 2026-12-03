const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {readFile,writeFile}=require('node:fs/promises')
const path=require('node:path')
const {parseLogs,messagesFromCSV,pineMessages,sameValue}=require('./pine-logs.cjs')
const {executeChart,withPineBrowser}=require('./pine-test-browser.cjs')
const {replayNativePaletteMerge}=require('./pine-native-palette-merge.cjs')
const {replayNativeRealtime}=require('./pine-native-realtime.cjs')
const {replayNativeSessionClocks}=require('./pine-native-session-clocks.cjs')

const base='v5/parity/harness_security_session'
const digest=s=>createHash('sha256').update(s).digest('hex')
const five=300000
function distinctBar(map,bar){
  const prior=map.get(bar.time)
  if(prior)assert.deepEqual(bar,prior,'Secondary input revised within the export')
  else map.set(bar.time,bar)
}
async function main(){
  const [dir,dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass the conformance directory, preview build and report path.')
  const script=base+'.pine', reference=base+'.AAPL.5.csv'
  const [source,csv]=await Promise.all([script,reference].map(async f=>(await readFile(path.join(dir,f),'utf8')).replaceAll('\r\n','\n')))
  const source_sha256=digest(source),reference_sha256=digest(csv)
  assert.equal(source_sha256,'680c28e2b6009934202b41241cd8b7904a07e771d35ba3ee1a1452bdeff764b5')
  assert.equal(reference_sha256,'9d5b7c92d033ef446c45e72bcb14dbc829e93bbac5fa7db1c9be86eae989bdcd')
  const messagesInExport=messagesFromCSV(csv)
  const ref=parseLogs(messagesInExport), confirmed=parseLogs(messagesInExport.filter(m=>m.startsWith('OPS|')))
  const bars=[],hourly=new Map(),daily=new Map()
  const rows=[...ref.rows.values()]
  const get=(row,name)=>Number(row[ref.header.indexOf(name)])
  const localIndexOffset=get(rows[0],'bar_index')
  const parts=(row,keys)=>Object.fromEntries(['time','open','high','low','close','volume'].map((key,i)=>[key,get(row,keys[i])]))
  for(const [i,row] of rows.entries()){
    assert.equal(get(row,'bar_index'),localIndexOffset+i)
    const bar=parts(row,['time','open','high','low','close','volume'])
    assert.deepEqual(confirmed.rows.get(bar.time),row,'Expected a confirmed historical bar')
    bars.push({...bar,closeTime:bar.time+five})
    const hour=parts(row,['t60','o60','hi60','l60','c60','v60'])
    distinctBar(hourly,{...hour,closeTime:get(row,'tc60')})
    const day=parts(row,['td','od','hid','ld','cd','vd'])
    // All captured sessions are full US equity sessions (09:30 to 16:00).
    // Their UTC opens change when US daylight-saving time ends.
    distinctBar(daily,{...day,closeTime:day.time+390*60000})
  }
  const firstHourClose=[...hourly.values()][0].closeTime, firstDayClose=[...daily.values()][0].closeTime
  const meta=ref.meta,symbol=meta.tickerid
  const market={symbol,timeframe:'5',session:'regular',symbolInfo:{ticker:'AAPL',prefix:'BATS',tickerid:symbol,timezone:meta.timezone,
    session:'0930-1600',type:meta.type,currency:'USD',mintick:Number(meta.mintick),pointvalue:1}}
  const feeds=[['5',bars],['60',[...hourly.values()]],['D',[...daily.values()]],['1D',[...daily.values()]]].map(([timeframe,bars])=>({symbol,timeframe,bars}))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const run=await executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],{logs:true})
    const messages=pineMessages(run.logs,/^OPS(?:META|HEAD|LAST)?\|/)
    const actual=parseLogs(messages),checks={}
    for(const [j,name] of ref.header.entries()){
      const metric=checks[name]={compared:0,differences:0}
      for(const [i,row] of rows.entries()){
        const bar=bars[i]
        // The initial preceding hourly/daily close is outside the saved inputs.
        if(name==='h60' && bar.closeTime<firstHourClose || name==='d1' && bar.closeTime<firstDayClose)continue
        metric.compared++
        const got=actual.rows.get(bar.time)?.[actual.header.indexOf(name)]
        const expected=name==='bar_index'?String(get(row,name)-localIndexOffset):row[j]
        if(!sameValue(got,expected)){metric.differences++;metric.first??={time:bar.time,expected,actual:got??null}}
      }
    }
    const capture={version:5,referenceVersion:5,script,reference,source_sha256,reference_sha256,status:run.status,message:run.message,bars:rows.length,
      headerExact:actual.header.join(',')===ref.header.join(','),loggedBars:actual.rows.size,checks}
    const captures=[capture]
    for(const version of [1,2,3,4]){
      const symbolExpr=version===4?'syminfo.tickerid':'tickerid'
      const lines=[...(version===1?[]:['//@version='+version]),'study("Session comparison")']
      const series=new Map()
      for(const [tf,developing,confirmedCol] of [['60','c60','h60'],['D','cd','d1']]){
        for(const mode of version<=2?['default']:['default','on','off']){
          const title='close_'+tf+'_'+mode
          const argument=mode==='default'?'':', lookahead=barmerge.lookahead_'+mode
          lines.push('plot(security('+symbolExpr+', "'+tf+'", close'+argument+'), title="'+title+'")')
          series.set(title,mode==='on'||mode==='default'&&version<=2?developing:confirmedCol)
        }
      }
      const code=lines.join('\n')
      const result=await executeChart(page,code,bars,market,false,[...series.keys()],feeds)
      const measured={}
      for(const [title,column] of series){
        const metric=measured[title]={referenceColumn:column,compared:0,differences:0}
        for(const [i,row] of rows.entries()){
          const bar=bars[i],point=result.plots?.[title]?.[i]
          if(column==='h60' && bar.closeTime<firstHourClose || column==='d1' && bar.closeTime<firstDayClose)continue
          metric.compared++
          if(point?.time===bar.time && point.value===get(row,column))continue
          metric.differences++;metric.first??={time:bar.time,expected:get(row,column),actual:point?.value??null}
        }
      }
      captures.push({version,referenceVersion:5,script:'v'+version+' regular-session security',code,source_sha256:digest(code),
        reference,reference_sha256,bars:rows.length,status:result.status,message:result.message,checks:measured})
    }
    const declarationTimeframes=[]
    const hourByClose=new Map([...hourly.values()].map(bar=>[bar.closeTime,bar.close]))
    const fiveByClose=new Map(bars.map(bar=>[bar.closeTime,bar.close]))
    const intrabarInputDifferences=[]
    for(const version of [4,5,6]){
      const declaration=version===4?'study':'indicator', period=version===4?'resolution':'timeframe'
      for(const gaps of version===4?[true,false,null]:[true,false]){
        const option=gaps===null?'':', '+period+'_gaps='+gaps
        const code='//@version='+version+'\n'+declaration+'("MTF", '+period+'="60"'+option+')\nplot(close,"value")'
        const result=await executeChart(page,code,bars,market,false,['value'],feeds)
        const metric={compared:0,differences:0}
        const sparse=gaps!==false
        for(const [i,bar] of bars.entries()){
          if(!sparse && bar.closeTime<firstHourClose)continue
          const expected=sparse?hourByClose.get(bar.closeTime)??null:get(rows[i],'h60')
          checkPlot(metric,result.plots?.value?.[i],bar.time,expected)
        }
        declarationTimeframes.push({version,gaps,source_sha256:digest(code),timeframe:'60',chartTimeframe:'5',
          status:result.status,message:result.message,referenceColumn:sparse?'tc60,c60':'h60',...metric})
      }
      const code='//@version='+version+'\n'+declaration+'("LTF", '+period+'="5")\nplot(close,"value")'
      const chart=[...hourly.values()].filter(bar=>bar.closeTime<=bars.at(-1).closeTime)
      const result=await executeChart(page,code,chart,{...market,timeframe:'60'},false,['value'],feeds)
      const metric={compared:0,differences:0}
      for(const [i,bar] of chart.entries()){
        const expected=fiveByClose.get(bar.closeTime)
        assert.ok(Number.isFinite(expected),'The saved five-minute inputs must include the last intrabar')
        if(version===4 && expected!==bar.close)intrabarInputDifferences.push({time:bar.time,fiveMinute:expected,hourly:bar.close})
        checkPlot(metric,result.plots?.value?.[i],bar.time,expected)
      }
      declarationTimeframes.push({version,source_sha256:digest(code),timeframe:'5',chartTimeframe:'60',
        status:result.status,message:result.message,referenceColumn:'close',...metric})
    }
    const lookaheadConstants=await compareLookahead(page,bars,market,feeds,rows,get,{firstHourClose,firstDayClose})
    const gapConstants=await compareGaps(page,bars,market,feeds,rows,get,{firstHourClose,firstDayClose})
    const nativePaletteMerge=await replayNativePaletteMerge(page)
    const nativeRealtime=await replayNativeRealtime(page)
    const nativeSessionClocks=await replayNativeSessionClocks(page)
    const fields=captures.flatMap(c=>Object.values(c.checks))
    const report={runtime_sha256,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      symbol,hourBars:hourly.size,dayBars:daily.size,localIndexOffset,firstHourClose,firstDayClose,declarationTimeframes,intrabarInputDifferences,lookaheadConstants,gapConstants,nativePaletteMerge,nativeRealtime,nativeSessionClocks,
      comparisons:fields.reduce((n,f)=>n+f.compared,0),differences:fields.reduce((n,f)=>n+f.differences,0),captures}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({status:run.status,message:run.message,bars:capture.loggedBars,differences:report.differences,
      first:Object.entries(checks).filter(([,m])=>m.differences).slice(0,10),declarationTimeframes,lookaheadConstants,gapConstants,
      nativePaletteMerge:{comparisons:nativePaletteMerge.comparisons,differences:nativePaletteMerge.differences},
      nativeRealtime:{comparisons:nativeRealtime.comparisons,differences:nativeRealtime.differences},
      nativeSessionClocks:{comparisons:nativeSessionClocks.comparisons,differences:nativeSessionClocks.differences}}))
    const {assertParityReport}=await import('../../scripts/pine-coverage.mjs')
    assertParityReport('session',report,runtime_sha256)
    if(captures.some(c=>c.status!=='model')||!capture.headerExact||capture.loggedBars!==1000||report.differences ||
      declarationTimeframes.some(c=>c.status!=='model'||!c.compared||c.differences) ||
      [lookaheadConstants,gapConstants].some(c=>c.status!=='model' || Object.values(c.checks).some(m=>!m.compared||m.differences)))process.exitCode=1
  })
}

async function compareLookahead(page,bars,market,feeds,rows,get,{firstHourClose,firstDayClose}){
  const fields=[['60','on','c60'],['60','off','h60',firstHourClose],['D','on','cd'],['D','off','d1',firstDayClose]]
  const lines=['//@version=5','indicator("Explicit lookahead")']
  for(const [tf,mode,column] of fields)
    lines.push('plot(request.security(syminfo.tickerid, "'+tf+'", close, lookahead=barmerge.lookahead_'+mode+'), "'+column+'")')
  const code=lines.join('\n')
  const result=await executeChart(page,code,bars,market,false,fields.map(([, ,column])=>column),feeds)
  const checks={}
  for(const [tf,mode,column,firstClose] of fields){
    const metric=checks[column]={timeframe:tf,mode,compared:0,differences:0}
    for(const [i,bar] of bars.entries()){
      if(firstClose!==undefined && bar.closeTime<firstClose)continue
      checkPlot(metric,result.plots?.[column]?.[i],bar.time,get(rows[i],column))
    }
  }
  const distinct=(on,off,first)=>bars.filter((bar,i)=>bar.closeTime>=first && get(rows[i],on)!==get(rows[i],off)).length
  return {version:5,source_sha256:digest(code),status:result.status,message:result.message,
    distinct:{hour:distinct('c60','h60',firstHourClose),day:distinct('cd','d1',firstDayClose)},checks}
}

async function compareGaps(page,bars,market,feeds,rows,get,{firstHourClose,firstDayClose}){
  const tests=[
    {title:'hour_ff',tf:'60',gaps:'off',look:'off',column:'h60',first:firstHourClose},
    {title:'daily_ff',tf:'D',gaps:'off',look:'off',column:'d1',first:firstDayClose},
    {title:'hour_open',tf:'60',gaps:'on',look:'on',column:'c60',edge:'t60'},
    {title:'hour_close',tf:'60',gaps:'on',look:'off',column:'c60',edge:'tc60'},
  ]
  const code=['//@version=5','indicator("Explicit gaps")',...tests.map(spec=>
    'plot(request.security(syminfo.tickerid, "'+spec.tf+'", close, barmerge.gaps_'+spec.gaps+', barmerge.lookahead_'+spec.look+'), "'+spec.title+'")')].join('\n')
  const result=await executeChart(page,code,bars,market,false,tests.map(spec=>spec.title),feeds)
  const checks={}
  for(const {title,tf,gaps,look,column,first,edge} of tests){
    const metric=checks[title]={timeframe:tf,gaps,lookahead:look,referenceColumn:column,edge,compared:0,values:0,differences:0}
    for(const [i,bar] of bars.entries()){
      if(first!==undefined && bar.closeTime<first)continue
      const slot=look==='on'?bar.time:bar.closeTime
      const expected=edge && get(rows[i],edge)!==slot?null:get(rows[i],column)
      if(expected!==null)metric.values++
      checkPlot(metric,result.plots?.[title]?.[i],bar.time,expected)
    }
  }
  return {version:5,source_sha256:digest(code),status:result.status,message:result.message,checks}
}

function checkPlot(metric,point,time,expected){
  metric.compared++
  if(point?.time===time && point.value===expected)return
  metric.differences++
  metric.first??={time,expected,actual:point?.value??null}
}
main().catch(e=>{console.error(e);process.exitCode=1})
