// Replay the exported 5-minute chart from independent exchange candles and trades.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFile,writeFile} = require('node:fs/promises')
const path = require('node:path')
const {messagesFromCSV,parseLogs,pineMessages,sameValue} = require('./pine-logs.cjs')
const {executeChart,withPineBrowser,replayInputs} = require('./pine-test-browser.cjs')
const {replayNativeIntrabars,succeeded:intrabarParitySucceeded,
  replayNativeIntrabarGaps,gapsSucceeded}=require('./pine-native-intrabars.cjs')
const {replayNativeLiveIntrabars,liveIntrabarSucceeded}=require('./pine-native-live-intrabars.cjs')
const {replayNativeBoundary,boundarySucceeded}=require('./pine-native-intrabar-boundary.cjs')
const {replayTwseIntrabarRecheck}=require('./pine-twse-intrabar-recheck.cjs')
const {replayNativePriceCurrency}=require('./pine-native-price-currency.cjs')
const {replayNativeCalendarMerge,calendarMergeSucceeded}=require('./pine-native-calendar-merge.cjs')
const {replayNativeLegacyCalendar,legacyCalendarSucceeded}=require('./pine-native-legacy-calendar.cjs')
const {replayNativeLegacyRequestBudget}=require('./pine-native-legacy-request-budget.cjs')

const minute = 60_000
const day = 1440*minute, week = 7*day
const symbol = 'BINANCE:BTCUSDT'
const symbolInfo = {ticker:'BTCUSDT',tickerid:symbol,prefix:'BINANCE',currency:'USDT',basecurrency:'BTC',
  type:'crypto',pointvalue:1,mintick:0.01,timezone:'Etc/UTC',session:'24x7'}
const market = {symbol,timeframe:'5',symbolInfo}
const prefix = 'v5/parity/harness_security_tf'
const hash = data => createHash('sha256').update(data).digest('hex')
const fixedVolume = value => Math.round(value*1e8)/1e8
const inputHashes = {minuteCandles:'763376f87d38e0f8e9b4f22ca8f69ed5d79a725cf9c4c8b76028c3283156376b',
  aggregateTrades:'9a37644c220c551aa8ccd3816e0febd211c7aef86b0dba61af12546da1fb8738'}

async function pinned(file,expected) {
  const data = (await readFile(file,'utf8')).replaceAll('\r\n','\n')
  assert.equal(hash(data),expected,'Unexpected input: '+file)
  return data
}

function aggregate(input,minutes) {
  const span = minutes*minute
  return aggregateAt(input,time=>{
    const start=Math.floor(time/span)*span
    return [start,start+span]
  })
}

function aggregateAt(input,window) {
  const out = []
  for(const b of input){
    const [time,closeTime]=window(b.time)
    const last = out.at(-1)
    if(last?.time===time){
      last.high=Math.max(last.high,b.high)
      last.low=Math.min(last.low,b.low)
      last.close=b.close
      last.volume=fixedVolume(last.volume+b.volume)
      last.forming=!!b.forming
    }else out.push({...b,time,closeTime})
  }
  return out
}

const manualScript='v5/v5-error-messages-02.pine'
const manualSourceHash='94b3e4a6e13b2deda7620bffcd5af9546cae07615dca0bd2b851a6bdbe9daa31'
const countReference='https://www.tradingview.com/pine-script-docs/v5/error-messages/#script-requesting-too-many-securities'
const limitReference='https://www.tradingview.com/pine-script-docs/writing/limitations/#number-of-calls'
const completedClose=(bars,at)=>bars.findLast(bar=>bar.closeTime<=at)?.close??null
const feed=(timeframe,bars)=>({symbol,timeframe,bars})

function minuteFrame(input,resolution) {
  const span=resolution*minute
  return aggregateAt(input,time=>{
    const midnight=Math.floor(time/day)*day
    const start=midnight+Math.floor((time-midnight)/span)*span
    return [start,Math.min(start+span,midnight+day)]
  })
}

function weeklyFrame(input) {
  const anchor=input[0].time
  assert.equal(new Date(anchor).getUTCDay(),1)
  return aggregateAt(input,time=>{
    const start=anchor+Math.floor((time-anchor)/week)*week
    return [start,start+week]
  })
}

function priceCheck(points=[],bars,expected) {
  let differences=0, first
  for(const [i,bar] of bars.entries()){
    const point=points[i],value=expected(bar)
    if(point?.time===bar.time && (value===null?point.value===null:
      point.value!=null && Math.abs(point.value-value)<=1e-7))continue
    differences++
    first??={time:bar.time,expected:value,observed:point?.value??null}
  }
  return {compared:points.length,values:points.filter(p=>p.value!==null).length,
    distinct:new Set(points.filter(p=>p.value!==null).map(p=>p.value)).size,differences,...(first&&{first})}
}

async function replayRequestCounts(page,directory,raw) {
  // Use only complete UTC days. The 42-minute bars restart each day and the
  // Monday-anchored weekly stream retains its real confirmation boundaries.
  const end=Math.floor(raw.at(-1).time/day)*day
  const input=raw.filter(bar=>bar.time<end)
  assert.ok(input.every((bar,i)=>!bar.forming&&bar.time===input[0].time+i*minute))
  const five=aggregate(input,5), daily=aggregate(input,1440), anchor=input[0].time
  const weekly=weeklyFrame(input)
  const periods=minuteFrame(input,42)
  const source=await pinned(path.resolve(directory,'../examples/v5/tradingview-docs',path.basename(manualScript)),manualSourceHash)
  const observe={series:true,reads:true}
  const v5=await executeChart(page,source,five,market,false,[],[feed('42',periods),feed('D',daily),feed('W',weekly)],
    [],'static',{},[],observe)
  const plotNames=['first42','first42Plus2','repeated42','daily','weekly']
  const options=[[periods,0],[periods,2],[periods,0],[daily,0],[weekly,0]]
  const plots=Object.fromEntries(plotNames.map((name,i)=>[name,priceCheck(v5.series?.[i],five,bar=>{
    const close=completedClose(options[i][0],bar.closeTime)
    return close===null?null:close+options[i][1]
  })]))
  const singleMinute={...market,timeframe:'1'}, chart=input.slice(1440,1444)
  const loop=(last,timeframe)=>[
    '//@version=6','indicator("Request limit replay")','float total = 0.0',
    'for i = 1 to '+last,'    total += request.security(syminfo.tickerid, '+timeframe+', close)','plot(total)',
  ].join('\n')
  const same=loop(50,'"1D"')
  const sameRun=await executeChart(page,same,chart,singleMinute,false,[],[feed('1D',daily)],[],'static',{},[],observe)
  const periodsByMinute=new Map(Array.from({length:64},(_,i)=>[i+2,minuteFrame(input.slice(0,1444),i+2)]))
  const feedList=[...periodsByMinute].map(([tf,bars])=>feed(String(tf),bars))
  async function distinctRequests(requestLimit,iterations) {
    const results=[]
    for(const count of iterations){
      const script=loop(count,'str.tostring(i)')
      const run=await executeChart(page,script,chart,singleMinute,false,[],feedList,[],'static',{},[],{...observe,requestLimit})
      const check=count<=requestLimit?priceCheck(run.series?.[0],chart,bar=>{
        let sum=bar.close
        for(let tf=2;tf<=count;tf++){
          const close=completedClose(periodsByMinute.get(tf),bar.closeTime)
          if(close===null)return null
          sum+=close
        }
        return sum
      }):undefined
      results.push({iterations:count,source_sha256:hash(script),status:run.status,reads:run.reads,
        ...(check?{check}:{message:run.message,rendered:run.rendered})})
    }
    return {requestLimit,results}
  }
  const standard=await distinctRequests(40,[40,41,50])
  const extended=await distinctRequests(64,[64,65])
  return {
    basis:'TradingView manual semantics evaluated on Binance minute candles',captureContainsScriptOutputs:false,
    minuteBars:input.length,first:anchor,end,
    v5:{reference:countReference,script:manualScript,source_sha256:hash(source),timeframe:'5',
      bars:five.length,status:v5.status,reads:v5.reads,plots},
    v6:{reference:limitReference,timeframe:'1',bars:chart.length,
      repeated:{iterations:50,source_sha256:hash(same),status:sameRun.status,reads:sameRun.reads,
        check:priceCheck(sameRun.series?.[0],chart,bar=>{
          const close=completedClose(daily,bar.closeTime)
          return close===null?null:50*close
        })},
      standard,extended},
  }
}

const requestSourceHashes={
  5:'d92254221484ec71c82b5ed4a491cebe0751ff2b96af317e23f7c6b01a25f65a',
  6:'4ae50f3b15cc730bf0c90492c10ed85013b2f0076539467dd52ccdcefa86aaa9',
  7:'b01e884dbf565b1380017796fd645ed9b4e460b7644a293f0df7a7139bcd6d4e',
  8:'2bac8d59a225720f119d5430ee5d7eef8f72b1c7a13e79cb42905f9060dfdae4',
  9:'0ad2a0bf9b47ae2beb2b644ab23926379b902357e1c02e6e73828b8a036927cd',
}
const requestedFeeds=run=>run.reads.filter(row=>row[0]==='bars').map(([,ticker,tf])=>[ticker,tf])

async function replayDynamicRequests(page,directory,raw) {
  const examples=path.resolve(directory,'../examples/v5/tradingview-docs')
  const sources=Object.fromEntries(await Promise.all(Object.entries(requestSourceHashes).map(async ([n,sum])=>
    [n,await pinned(path.join(examples,'v5-concepts-other-timeframes-and-data-0'+n+'.pine'),sum)])))
  const chart=aggregate(raw.slice(1440,1440+24*5),5)
  const index=bar=>(bar.time-chart[0].time)/(5*minute)
  const search=['AMEX:SPY','NASDAQ:MSFT','NASDAQ:AMD','NASDAQ:INTC']
  const oanda=['EURUSD','USDJPY','GBPUSD','AUDUSD','USDCAD','USDCHF','NZDUSD','EURJPY','GBPJPY','EURGBP'].map(t=>'OANDA:'+t)
  function fixtures(tickers,type) {
    return tickers.map((ticker,j)=>({
      symbol:ticker,timeframe:'5',symbolInfo:{...market.symbolInfo,tickerid:ticker,prefix:ticker.split(':')[0],ticker:ticker.split(':')[1],type},
      bars:chart.map((bar,i)=>{
        const close=100+15*j+i/8
        return {...bar,open:close-1,high:close+2,low:close-2,close,volume:1000+10*j+7*i}
      }),
    }))
  }
  const stock=fixtures(search,'stock'), forex=fixtures(oanda,'forex')
  const observe={series:true,reads:true}
  const replay=(source,bars=chart,feeds=[],options=observe)=>executeChart(page,source,bars,market,false,[],feeds,[],'static',{},[],options)
  const withoutFlag=source=>source.replace(', dynamic_requests = true','')
  const v6=source=>withoutFlag(source).replace('//@version=5','//@version=6')
  const symbolCheck=point=>stock[Math.floor(index(point)/5)%4].bars[index(point)].close
  const switched=await replay(sources[5],chart,stock)
  const live=chart.slice(0,21)
  live[20]={...live[20],forming:true}
  const firstTick=await replay(sources[6],live,stock)
  const loops=[]
  for(const [version,source] of [[5,sources[7]],[6,v6(sources[7])]]){
    const run=await replay(source,chart,forex)
    const series=['Average volume','Highest volume','Lowest volume'].map((name,i)=>{
      const extra=[45,90,0][i]
      return [name,priceCheck(run.series?.[i],chart,bar=>1000+7*index(bar)+extra)]
    })
    loops.push({version,source_sha256:hash(source),status:run.status,reads:requestedFeeds(run),checks:Object.fromEntries(series)})
  }
  const invalid=[]
  for(const [version,reason,source] of [
    [5,'loop-expression',sources[8]],[6,'loop-expression',v6(sources[8])],
    [5,'fixed-loop',withoutFlag(sources[7])],[6,'fixed-loop',v6(sources[7]).replace('format =','dynamic_requests = false, format =')],
    [5,'fixed-series',withoutFlag(sources[5])],[6,'fixed-series',v6(sources[5]).replace('demo")','demo", dynamic_requests = false)')],
  ]){
    const run=await replay(source)
    invalid.push({version,reason,source_sha256:hash(source),prepared:run.prepared,rendered:run.rendered,
      status:run.status,message:run.message,reads:run.reads})
  }

  // Use real Binance candles for the published library's confirmed OHLC,
  // across the UTC Monday when the preceding weekly candle changes.
  const monday=14*1440
  const libraryChart=aggregate(raw.slice(monday-60,monday+60),5)
  const weekly=weeklyFrame(raw.filter(bar=>!bar.forming))
  const imports={...observe,libraries:[{author:'Manual',name:'DynamicRequests',version:1,source:sources[9]}]}
  const caller=(version,tf)=>[
    '//@version='+version,'import Manual/DynamicRequests/1 as htf','indicator("Library request replay")',
    '[o,h,l,c] = htf.htfPrices(syminfo.tickerid, "'+tf+'")','plot(o)','plot(h)','plot(l)','plot(c)',
  ].join('\n')
  const libChecks=[]
  for(const version of [5,6]){
    const source=caller(version,'W')
    const run=await replay(source,libraryChart,[feed('W',weekly)],imports)
    const checks=Object.fromEntries(['open','high','low','close'].map((field,i)=>[field,
      priceCheck(run.series?.[i],libraryChart,bar=>weekly.findLast(c=>c.closeTime<=bar.time)?.[field]??null)]))
    libChecks.push({version,source_sha256:hash(source),status:run.status,reads:run.reads,checks})
  }
  const guardSource=caller(5,'5')
  const guard=await replay(guardSource,libraryChart,[],imports)
  return {
    reference:'https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#dynamic-requests',
    v6Reference:'https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#dynamic-requests',
    captureContainsScriptOutputs:false,sourceHashes:requestSourceHashes,syntheticMultiSymbol:true,bars:chart.length,
    switching:{status:switched.status,reads:requestedFeeds(switched),check:priceCheck(switched.series?.[0],chart,symbolCheck)},
    realtime:{status:firstTick.status,prepared:firstTick.prepared,rendered:firstTick.rendered,historicalBars:20,
      formingTime:live[20].time,reads:requestedFeeds(firstTick),message:firstTick.message},
    loops,invalid,library:{source_sha256:hash(sources[9]),bars:libraryChart.length,
      first:libraryChart[0].time,last:libraryChart.at(-1).time,runs:libChecks,
      equalTimeframe:{source_sha256:hash(guardSource),prepared:guard.prepared,rendered:guard.rendered,
        status:guard.status,message:guard.message,reads:guard.reads}},
  }
}

async function replayRequestedState(page,raw) {
  const five=aggregate(raw.slice(1440,1440+50),5)
  const daily=aggregate(raw.slice(0,10*1440),1440)
  const observe={series:true,reads:true}
  const checks=(series,bars,expected)=>Object.fromEntries(Object.entries(expected).map(([name,value],i)=>
    [name,priceCheck(series?.[i],bars,bar=>value((bar.time-bars[0].time)/(bars[0].closeTime-bars[0].time),bar))]))
  const script=(version,title,body)=>['//@version='+version,'indicator("'+title+'")',...body].join('\n')
  const runs=[]
  async function replay(name,version,body,expected,bars=five,timeframe='5'){
    const source=script(version,name,body)
    const run=await executeChart(page,source,bars,{...market,timeframe},false,[],[],[],'static',{},[],observe)
    runs.push({name,version,source_sha256:hash(source),status:run.status,reads:run.reads,
      checks:checks(run.series,bars,expected),...(run.message&&{message:run.message})})
  }
  const counterBody=['sampleCount() =>','    var int n = 0','    n += 1','    n']
  for(const version of [5,6]){
    if(version===5){
      await replay('function-counter',version,[
        ...counterBody,'var int counter = 0','counter += 2',
        'int requested = request.security(syminfo.tickerid, timeframe.period, sampleCount())',
        'plot(counter)','plot(requested)',
      ],{chart:i=>2*(i+1),requested:i=>i+1})
    }else{
      // The manual's v6 demo increments the chart counter after the request.
      await replay('counter',version,[
        'var int counter = 0',
        'int requested = request.security(syminfo.tickerid, timeframe.period, counter)',
        'counter += 1','plot(counter)','plot(requested)',
      ],{chart:i=>i+1,requested:()=>0})
    }
    await replay('lower-tuple',version,[
      ...counterBody.slice(0,-1),'    [n, close[1]]',
      '[a, b] = request.security_lower_tf("", "D", sampleCount())',
      '[current, previous] = sampleCount()',
      'plot(array.first(a))','plot(array.first(b))','plot(4 * current)',
    ],{counter:i=>i+1,previous:i=>daily[i-1]?.close??null,chart:i=>4*(i+1)},daily,'1D')
  }
  await replay('separate-prefixes',6,[
    'var int n = 0','n += 1',
    'a = request.security(expression = n, symbol = "", timeframe = "")','n += 2',
    'b = request.security("", "", n)','n += 3','plot(a)','plot(b)','plot(n)',
  ],{early:i=>i+1,late:i=>3*(i+1),chart:i=>6*(i+1)})
  const prefixes=Array.from({length:24},(_,i)=>i+1)
  await replay('independent-requests',6,[
    'var int n = 0',
    ...prefixes.flatMap(step=>['n += 1','r'+step+' = request.security("", "", n)','plot(r'+step+')']),
    'plot(n)',
  ],Object.fromEntries([...prefixes.map(step=>['r'+step,i=>step*(i+1)]),['chart',i=>prefixes.length*(i+1)]]))
  await replay('bounded-history',6,[
    'var int n = 0','n += 1',
    'r = request.security("", "", n, calc_bars_count = 3)',
    'n += 2','plot(r)','plot(n)',
  ],{requested:i=>i<7?null:i-6,chart:i=>3*(i+1)})
  await replay('nested-call-paths',6,[
    'inner(int step) =>','    var int n = 0','    n += step',
    '    r = request.security("", "", n)','    n += 10','    [n, r]',
    'outer(int step) => inner(step)',
    '[a, b] = outer(1)','[c, d] = outer(2)','plot(a)','plot(b)','plot(c)','plot(d)',
  ],{chart1:i=>11*(i+1),requested1:i=>i+1,chart2:i=>12*(i+1),requested2:i=>2*(i+1)})
  await replay('collection-snapshots',6,[
    'var array<int> pool = array.new<int>()','pool.push(bar_index)',
    'data = request.security("", "", pool)','saved = data.copy()','pool.push(-1)',
    'previous = saved[1]','plot(na(previous) ? na : previous.size())','plot(data.size())',
    'plot(data.last())','data.clear()','plot(pool.size())',
  ],{previous:i=>i||null,size:i=>i+1,last:i=>i,chart:i=>2*(i+1)})
  await replay('object-snapshots',6,[
    'type Packet','    float value = close','    array<int> history',
    'var Packet packet = Packet.new(history = array.new<int>())','packet.history.push(1)',
    'data = request.security("", "", packet)','packet.value += 10','packet.history.push(2)',
    'plot(data.value)','plot(data.history.size())','data.history.clear()','plot(packet.value)','plot(packet.history.size())',
  ],{value:()=>five[0].close,size:i=>i+1,chartValue:i=>five[0].close+10*(i+1),chartSize:i=>2*(i+1)})

  const source=script(6,'Realtime request state',[
    'type Counts','    int bars = 0','    varip int ticks = 0','varip Counts counters = Counts.new()',
    'var array<int> pool = array.new<int>()','varip array<int> tickPool = array.new<int>()',
    'var map<string,int> tally = map.new<string,int>()','var matrix<int> grid = matrix.new<int>(1, 1, 0)',
    'var int n = 0','varip int intrabar = 0','n += 1','intrabar += 1',
    'pool.push(1)','tickPool.push(1)','counters.bars += 1','counters.ticks += 1',
    'tally.put("n", nz(tally.get("n"), 0) + 1)','grid.set(0, 0, grid.get(0, 0) + 1)',
    '[r, ip, a, ap, c, m, g] = request.security("", "", [n, intrabar, pool, tickPool, counters, tally, grid])',
    'n += 9','intrabar += 10',
    'pool.push(2)','tickPool.push(2)','counters.bars += 4','counters.ticks += 6',
    'tally.put("n", tally.get("n") + 2)','grid.set(0, 0, grid.get(0, 0) + 2)',
    'plot(r)','plot(ip)','plot(n)','plot(intrabar)','plot(close)',
    'plot(a.size())','plot(ap.size())','plot(pool.size())','plot(tickPool.size())',
    'plot(c.bars)','plot(c.ticks)','plot(counters.bars)','plot(counters.ticks)',
    'plot(m.get("n"))','plot(g.get(0, 0))','plot(tally.get("n"))','plot(grid.get(0, 0))',
  ])
  const liveBars=[21,23,25,26,28].map(count=>{
    const bars=aggregate(raw.slice(1440,1440+count),5)
    bars.at(-1).forming=count%5!==0
    return bars
  })
  const live=await executeChart(page,source,liveBars[0],market,false,[],[],[],'live',{},
    liveBars.slice(1).map(bars=>({bars})),{reads:true,frames:true})
  const intrabarTails=[[5],[6],[7],[7,8],[7,9]]
  const frames=liveBars.map((bars,step)=>{
    const intrabar=i=>i<4?i+1:intrabarTails[step][i-4]
    return {bars:bars.length,forming:bars.at(-1).forming,checks:checks(live.frames?.[step],bars,{
      requested:i=>i+1,requestedIntrabar:intrabar,chart:i=>10*(i+1),
      chartIntrabar:i=>11*intrabar(i),close:(_,bar)=>bar.close,
      requestedArray:i=>i+1,requestedTickArray:intrabar,chartArray:i=>2*(i+1),chartTickArray:i=>2*intrabar(i),
      requestedBars:i=>i+1,requestedTicks:intrabar,chartBars:i=>5*(i+1),chartTicks:i=>7*intrabar(i),
      requestedMap:i=>i+1,requestedMatrix:i=>i+1,chartMap:i=>3*(i+1),chartMatrix:i=>3*(i+1),
    })}
  })
  const results=[...runs,...frames].flatMap(row=>Object.values(row.checks))
  return {
    reference:'https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#declared-variables',
    collectionReference:'https://www.tradingview.com/pine-script-docs/errors/RE10139/',
    intrabarReference:'https://www.tradingview.com/pine-script-docs/v5/concepts/other-timeframes-and-data/#requesting-intrabar-data',
    executionReference:'https://www.tradingview.com/pine-script-docs/language/execution-model/#executions-on-realtime-bars',
    objectsReference:'https://www.tradingview.com/pine-script-docs/language/objects/#creating-objects',
    captureContainsScriptOutputs:false,bars:five.length,runs,
    comparisons:results.reduce((sum,c)=>sum+c.compared,0),differences:results.reduce((sum,c)=>sum+c.differences,0),
    live:{source_sha256:hash(source),status:live.status,reads:live.reads,frames,...(live.message&&{message:live.message})},
  }
}

async function replayRequestOperands(page,raw) {
  const offset=1440, chart=aggregate(raw.slice(offset,offset+50),5)
  const index=bar=>(bar.time-chart[0].time)/(5*minute)
  const observe={series:true,reads:true}
  const runs=[], diagnostics=[]
  const script=(version,title,body,options='')=>['//@version='+version,'indicator("'+title+'"'+options+')',...body].join('\n')
  async function replay(name,version,body,expected,feeds=[],options=''){
    const source=script(version,name,body,options)
    const run=await executeChart(page,source,chart,market,false,[],feeds,[],'static',{},[],observe)
    const checks=Object.fromEntries(Object.entries(expected).map(([key,value],i)=>
      [key,priceCheck(run.series?.[i],chart,bar=>value(index(bar),bar))]))
    runs.push({name,version,source_sha256:hash(source),status:run.status,reads:run.reads,checks,...(run.message&&{message:run.message})})
  }
  const tuple=['sample() => [close, volume]',
    '[p, v] = request.security_lower_tf("", "1", sample())','plot(p.size())','plot(v.size())']
  const intrabars=raw.slice(offset,offset+50).filter((_,i)=>Math.floor(i/5)%3!==0)
  const samples=bar=>intrabars.filter(row=>row.time>=bar.time&&row.time<bar.closeTime)
  const wrapped=['type Packet','    array<float> values',
    'data = array.from(close, open)','boxes = request.security_lower_tf("", "", Packet.new(data))',
    'packet = boxes.first()','plot(packet.values.first())',
    'sizes = request.security_lower_tf("", "", array.size(data))','plot(sizes.first())']
  for(const version of [5,6]){
    await replay('sparse-tuple',version,[...tuple,'plot(p.size() == 0 ? na : p.last())'],{
      closeSize:(_,b)=>samples(b).length,volumeSize:(_,b)=>samples(b).length,last:(_,b)=>samples(b).at(-1)?.close??null,
    },[feed('1',intrabars)])
    await replay('empty-tuple',version,tuple,{closeSize:()=>0,volumeSize:()=>0},[feed('1',[])])
    await replay('wrapped-collection',version,wrapped,{close:(_,bar)=>bar.close,size:()=>2})
    for(const [name,body] of [
      ['mutable-tuple',['var int n = 0','n += 1','[a, b] = request.security_lower_tf("", "", [n, close])','plot(a.size())']],
      ['mutable-read',['var int n = 0','n += 1','a = request.security_lower_tf("", "", n + 1)','plot(a.size())']],
      ['collection-alias',['data = array.from(close)','alias = data','a = request.security_lower_tf("", "", alias)','plot(a.size())']],
      ['collection-return',['data() => array.from(close)','a = request.security_lower_tf("", "", data())','plot(a.size())']],
      ['collection-field',['type Packet','    array<float> prices','packet = Packet.new(array.from(close))',
        'a = request.security_lower_tf("", "", packet.prices)','plot(a.size())']],
    ]){
      const source=script(version,name,body)
      const run=await executeChart(page,source,chart,market,false,[],[],[],'static',{},[],observe)
      diagnostics.push({name,version,source_sha256:hash(source),status:run.status,prepared:run.prepared,rendered:run.rendered,
        reads:run.reads,message:run.message})
    }
  }
  const higher=aggregate(raw.slice(offset-15,offset+60),15)
  await replay('source-timeframe',6,[
    'if timeframe.in_seconds() >= 900','    runtime.error("Chart must use the lower timeframe")',
    'calculate(float src) =>',
    '    if timeframe.in_seconds() < 900','        runtime.error("Expression evaluated on the chart")',
    '    src + 1',
    'plot(request.security(syminfo.tickerid, "15", calculate(close)))',
  ],{value:(_,bar)=>completedClose(higher,bar.closeTime)+1},[feed('15',higher)])
  const other='NASDAQ:CONTEXT'
  const foreign={symbol:other,timeframe:'5',bars:chart,
    symbolInfo:{...market.symbolInfo,prefix:'NASDAQ',ticker:'CONTEXT',tickerid:other}}
  const nested=['contextPrice() => syminfo.tickerid == "NASDAQ:CONTEXT" ? 50 : 20',
    'sample() => request.security("", "", contextPrice())',
    'plot(request.security("NASDAQ:CONTEXT", "", sample()))']
  for(const [version,name,flags,result] of [
    [5,'fixed-nested','',20],[6,'fixed-nested',', dynamic_requests=false',20],[6,'dynamic-nested','',50],
  ])await replay(name,version,nested,{result:()=>result},[foreign],flags)
  const metrics=runs.flatMap(run=>Object.values(run.checks))
  return {reference:'https://www.tradingview.com/pine-script-docs/writing/profiling-and-optimization/#when-requesting-other-contexts',
    staticReference:'https://www.tradingview.com/pine-script-docs/concepts/other-timeframes-and-data/#nested-requests',
    intrabarReferences:[5,6].map(version=>'https://www.tradingview.com/pine-script-docs/'+
      (version===5?'v5/':'')+'concepts/other-timeframes-and-data/#requesting-intrabar-data'),
    captureContainsScriptOutputs:false,syntheticForeignTicker:other,bars:chart.length,
    comparisons:metrics.reduce((n,c)=>n+c.compared,0),differences:metrics.reduce((n,c)=>n+c.differences,0),
    runs,diagnostics}
}

const nativeArgumentsFixture='pine-tv-request-arguments-20261123.json'
const nativeArgumentsHash='3b41d3f4298d98bca429ca3229b5fa2423e1f5154990e90aac68c73226c6f2ed'

async function replayTradingViewRequestArguments(page) {
  const fixture=JSON.parse(await pinned(path.join(replayInputs,nativeArgumentsFixture),nativeArgumentsHash))
  const {chart,requestedSymbol}=fixture
  const components=['time','closeTime','open','high','low','close','volume']
  const candles=part=>Object.fromEntries(part.split('/').map((value,index)=>[components[index],Number(value)]))
  const first=fixture.captures[0].logs.map(line=>line.split('|'))
  const chartBars=first.map(row=>candles(row[3])), requestedBars=first.map(row=>candles(row[4]))
  const info=(tickerid)=>({ticker:tickerid.split(':')[1],tickerid,prefix:'TWSE',
    currency:'TWD',timezone:chart.timezone,mintick:0.05,type:'stock',pointvalue:1,session:'0900-1330:23456'})
  const market={symbol:chart.symbol,symbolInfo:info(chart.symbol),timeframe:chart.timeframe}
  const feeds=['1D','D'].flatMap(timeframe=>[
    {symbol:chart.symbol,timeframe,symbolInfo:info(chart.symbol),bars:chartBars},
    {symbol:requestedSymbol,timeframe,symbolInfo:info(requestedSymbol),bars:requestedBars},
  ])
  const pairFields=['chartSymbol','timeframe',
    ...components.map(key=>'chart_'+key),...components.map(key=>'requested_'+key),
    'nestedCount','chartCount','innerClose']
  const additional=['plainCount','plainChartCount','lowerCount','lowerChartCount']
  const cases=[]
  for(const capture of fixture.captures.filter(capture=>capture.id!=='v6-weekly-guard')){
    const source=capture.sourceLines.join('\n')
    const pair=capture.tag.startsWith('PINEPAIR')
    const version=Number(source.match(/^\/\/@version=(\d+)/)[1])
    const fields=pair?[...pairFields,...(version===6?additional:[])]:['time','ordinary','requested','chartCount','discardedCount']
    const run=await executeChart(page,source,chartBars,market,false,[],feeds,[],'static',{},[],{reads:true,logs:true})
    const logs=pineMessages(run.logs,/^PINE(?:PAIR[56](?:S|D)?|EFFECT6)\|/).filter(line=>line.startsWith(capture.tag+'|'))
    const split=line=>(line??'').split('|').slice(1).flatMap(part=>part.split('/'))
    const checks=Object.fromEntries(fields.map(field=>[field,{compared:0,differences:0}]))
    for(const [index,line] of capture.logs.entries()){
      const expected=split(line),actual=split(logs[index])
      assert.equal(expected.length,fields.length)
      for(const [i,field] of fields.entries()){
        const check=checks[field]
        check.compared++
        if(sameValue(actual[i],expected[i]))continue
        check.differences++
        check.first??={bar:chartBars[index].time,expected:expected[i],actual:actual[i]??null}
      }
    }
    cases.push({id:capture.id,version,source_sha256:hash(source),reference_sha256:hash(capture.logs.join('\n')),
      status:run.status,rows:capture.logs.length,loggedRows:logs.length,
      shapeExact:logs.every(line=>split(line).length===fields.length),reads:run.reads,checks,
      ...(run.message&&{message:run.message})})
  }
  const checks=cases.flatMap(test=>Object.values(test.checks))
  return {fixture:'testdata/'+nativeArgumentsFixture,fixture_sha256:nativeArgumentsHash,source:fixture.source,
    capturedDate:fixture.recordedDate,firstSession:fixture.firstSession,lastSession:fixture.lastSession,
    captureContainsScriptOutputs:true,chart,requestedSymbol,cases,
    comparisons:checks.reduce((sum,check)=>sum+check.compared,0),
    differences:checks.reduce((sum,check)=>sum+check.differences,0)}
}

async function marketInputs(dir,terminal) {
  const candles=await pinned(path.join(dir,'minutes.csv'),inputHashes.minuteCandles)
  const tape=await pinned(path.join(dir,'last-hour-trades.csv'),inputHashes.aggregateTrades)
  const [open,,,,,size]=terminal.map(Number)
  // The export records the live bar volume. Positive trade sizes identify a
  // unique point in the tape without using any requested series as inputs.
  let shares=0, snapshot
  const trades=[]
  for(const row of tape.trimEnd().split('\n').slice(1)){
    const [micros,price,quantity]=row.split(',').map(Number)
    const time=Math.floor(micros/1000)
    if(time<open) continue
    if(time>=open+5*minute) break
    trades.push({time,open:price,high:price,low:price,close:price,volume:quantity})
    shares+=Math.round(quantity*1e8)
    if(shares>=Math.round(size*1e8)){snapshot=micros;break}
  }
  assert.equal(shares,Math.round(size*1e8),'Live snapshot falls between recorded trades')
  const partial=aggregate(trades,1)
  partial.at(-1).forming=true
  const lower=candles.trimEnd().split('\n').slice(1).map(row=>{
    const [time,open,high,low,close,volume]=row.split(',').map(Number)
    return {time,closeTime:time+minute,open,high,low,close,volume}
  }).filter(b=>b.time<open).concat(partial)
  return {lower,main:aggregate(lower,5),hourly:aggregate(lower,60),snapshot}
}

function alignRecordedInputs(reference,{main,hourly,lower}) {
  const hours=new Map(hourly.map(b=>[b.time,b]))
  const minuteBars=new Map(lower.map(b=>[b.time,b]))
  const fields=['open','high','low','close','volume']
  const revisions=[]
  const seen=new Map()
  function input(tf,b,key,expected){
    const id=[tf,b.time,key].join('/')
    if(seen.has(id))assert.equal(seen.get(id),expected,'Inconsistent recorded input '+id)
    seen.set(id,expected)
    if(b[key]===expected)return
    revisions.push({timeframe:tf,time:b.time,field:key,exchange:b[key],capture:expected})
    b[key]=expected
  }
  for(const row of reference.rows.values()){
    const values=Object.fromEntries(reference.header.map((name,i)=>[name,row[i]]))
    const bar=main[Number(values.bar_index)], hour=hours.get(Number(values.ht))
    assert.equal(bar.time,Number(values.time))
    assert.equal(hour.time,Math.floor(bar.time/(60*minute))*60*minute)
    for(const key of fields){
      input('5',bar,key,Number(values[key]))
      input('60',hour,key,Number(values['h'+key[0]]))
    }
    const [size,times]=values.lt.split(':'), [count,prices]=values.lc.split(':')
    const clocks=times.split('/').map(Number),closes=prices.split('/').map(Number)
    assert.equal(clocks.length,Number(size))
    assert.equal(closes.length,Number(count))
    assert.equal(clocks.length,closes.length)
    clocks.forEach((t,i)=>{
      assert.equal(t,bar.time+i*minute)
      input('1',minuteBars.get(t),'close',closes[i])
    })
  }
  return {comparedSourceFields:seen.size, revisions}
}

async function main(){
  const [directory,inputs,dist,output]=process.argv.slice(2)
  if(!output)throw Error('Pass conformance, prepared market data, preview and output paths.')
  const script=prefix+'.pine', reference=prefix+'.BTCUSDT.5.csv'
  const source=await pinned(path.join(directory,script),'699d71ddbe3812556c0d44610dd4cc2f15195f926a2f00172f97e9e4217fb530')
  const csv=await pinned(path.join(directory,reference),'e70cbf723970ed8df916ff7dfc7ac056021edf65177166da2df3f99e80d825cc')
  const expected=messagesFromCSV(csv),ref=parseLogs(expected)
  assert.equal(ref.rows.size,1000)
  const data=await marketInputs(inputs,[...ref.rows.values()].at(-1))
  const documentedInputs=data.lower.map(bar=>({...bar}))
  const inputsCompared=alignRecordedInputs(ref,data)
  const feeds=[['1',data.lower],['5',data.main],['60',data.hourly]].map(([timeframe,bars])=>({symbol,timeframe,bars}))
  await withPineBrowser(dist,async(page,runtime_sha256)=>{
    const run=await executeChart(page,source,data.main,market,false,[],feeds,[],'live',{},[],{logs:true})
    const log=pineMessages(run.logs,/^OPS(?:HEAD|META|LAST|SUM)?\|/)
    const actual=parseLogs(log), checks={}
    for(const [i,name] of ref.header.entries()){
      const check=checks[name]={compared:0,differences:0}
      for(const [time,row] of ref.rows){
        check.compared++
        const got=actual.rows.get(time)?.[actual.header.indexOf(name)]
        if(!sameValue(got,row[i])){
          check.differences++
          check.first??={time,expected:row[i],actual:got??null}
        }
      }
    }
    const summary=expected.find(l=>l.startsWith('OPSSUM|'))
    const capture={script,reference,source_sha256:hash(source),reference_sha256:hash(csv),status:run.status,message:run.message,
      bars:ref.rows.size,loggedBars:actual.rows.size,headerExact:ref.header.join(',')===actual.header.join(','),
      summaryExact:log.includes(summary),checks}
    const results=Object.values(checks)
    const requestCounts=await replayRequestCounts(page,directory,documentedInputs)
    const dynamicRequests=await replayDynamicRequests(page,directory,documentedInputs)
    const requestedState=await replayRequestedState(page,documentedInputs)
    const requestOperands=await replayRequestOperands(page,documentedInputs)
    const tradingViewArguments=await replayTradingViewRequestArguments(page)
    const nativeIntrabars=await replayNativeIntrabars(page)
    const nativeIntrabarGaps=await replayNativeIntrabarGaps(page)
    const nativeLiveIntrabars=await replayNativeLiveIntrabars(page)
    const nativeV5Boundary=await replayNativeBoundary(page,5)
    const nativeV6Boundary=await replayNativeBoundary(page,6)
    const twseIntrabarRecheck=await replayTwseIntrabarRecheck(page)
    const nativePriceCurrency=await replayNativePriceCurrency(page)
    const nativeCalendarMerge=await replayNativeCalendarMerge(page)
    const nativeLegacyCalendar=await replayNativeLegacyCalendar(page)
    const nativeLegacyRequestBudget=await replayNativeLegacyRequestBudget(page)
    const report={runtime_sha256,source:'https://github.com/be-thomas/OpenPineScript/tree/a796015632c9b1120fe55f285616adbb924f754e/conformance',
      session:'24x7',symbol,inputSource:'Binance spot klines and aggregate trades',inputHashes,mainBars:data.main.length,
      minuteBars:data.lower.length,matchedInputBars:ref.rows.size,lastTradeMicroseconds:data.snapshot,...inputsCompared,
      comparisons:results.reduce((n,c)=>n+c.compared,0),differences:results.reduce((n,c)=>n+c.differences,0),
      captures:[capture],requestCounts,dynamicRequests,requestedState,requestOperands,tradingViewArguments,
      nativeIntrabars,nativeIntrabarGaps,nativeLiveIntrabars,nativeV5Boundary,nativeV6Boundary,twseIntrabarRecheck,
      nativePriceCurrency,nativeCalendarMerge,nativeLegacyCalendar,nativeLegacyRequestBudget}
    await writeFile(output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({status:run.status,diagnostic:run.message,logged:actual.rows.size,differences:report.differences,
      headerExact:capture.headerExact,summaryExact:capture.summaryExact,failed:results.filter(c=>c.first).slice(0,3),
      tradingViewArguments:{comparisons:tradingViewArguments.comparisons,differences:tradingViewArguments.differences},
      nativeIntrabars:{comparisons:nativeIntrabars.comparisons,differences:nativeIntrabars.differences},
      nativeIntrabarGaps:{comparisons:nativeIntrabarGaps.comparisons,differences:nativeIntrabarGaps.differences,
        mismatchedInput:nativeIntrabarGaps.mismatchedInput},
      nativeLiveIntrabars:{comparisons:nativeLiveIntrabars.comparisons,differences:nativeLiveIntrabars.differences},
      nativeV5Boundary:{comparisons:nativeV5Boundary.comparisons,differences:nativeV5Boundary.differences},
      nativeV6Boundary:{comparisons:nativeV6Boundary.comparisons,differences:nativeV6Boundary.differences},
      twseIntrabarRecheck:{comparisons:twseIntrabarRecheck.comparisons,differences:twseIntrabarRecheck.differences},
      nativePriceCurrency:{comparisons:nativePriceCurrency.comparisons,differences:nativePriceCurrency.differences},
      nativeCalendarMerge:{comparisons:nativeCalendarMerge.comparisons,differences:nativeCalendarMerge.differences,
        v5CurrencyConstants:nativeCalendarMerge.currency.matched?Object.keys(nativeCalendarMerge.currency.values).length:0},
      nativeLegacyCalendar:{comparisons:nativeLegacyCalendar.comparisons,differences:nativeLegacyCalendar.differences,
        diagnostics:nativeLegacyCalendar.diagnostics.filter(d=>d.matched).length},
      nativeLegacyRequestBudget:{comparisons:nativeLegacyRequestBudget.comparisons,differences:nativeLegacyRequestBudget.differences,
        compilations:nativeLegacyRequestBudget.compilations.filter(c=>c.matched).length},
      nativeLegacyRequestScopes:{comparisons:nativeLegacyRequestBudget.scopes.comparisons,
        differences:nativeLegacyRequestBudget.scopes.differences,
        compilations:nativeLegacyRequestBudget.scopes.compilations.filter(c=>c.matched).length},
      nativeLegacyLoopTransfers:{comparisons:nativeLegacyRequestBudget.transfers.comparisons,
        differences:nativeLegacyRequestBudget.transfers.differences,
        compilations:nativeLegacyRequestBudget.transfers.compilations.filter(c=>c.matched).length,
        runtimeErrors:nativeLegacyRequestBudget.transfers.runtimeErrors.filter(c=>c.matched).length},
      nativeLegacyRequestExtraction:{comparisons:nativeLegacyRequestBudget.extraction.comparisons,
        differences:nativeLegacyRequestBudget.extraction.differences,
        runtimeErrors:nativeLegacyRequestBudget.extraction.runtimeErrors.filter(c=>c.matched).length,
        compilations:nativeLegacyRequestBudget.extraction.compilations.filter(c=>c.matched).length},
      nativeRequestTuples:{comparisons:nativeLegacyRequestBudget.tuples.comparisons,differences:nativeLegacyRequestBudget.tuples.differences,
        compilations:nativeLegacyRequestBudget.tuples.compilations.filter(c=>c.matched).length}}))
    if(report.differences||run.status!=='model'||!capture.summaryExact||!capture.headerExact||actual.rows.size!==ref.rows.size ||
       !intrabarParitySucceeded(nativeIntrabars)||!gapsSucceeded(nativeIntrabarGaps)||
       !liveIntrabarSucceeded(nativeLiveIntrabars)||!boundarySucceeded(nativeV5Boundary)||!boundarySucceeded(nativeV6Boundary)||
       twseIntrabarRecheck.status!=='model'||twseIntrabarRecheck.differences||!calendarMergeSucceeded(nativeCalendarMerge)||
       !legacyCalendarSucceeded(nativeLegacyCalendar))process.exitCode=1
    const {assertParityReport}=await import('../../scripts/pine-coverage.mjs')
    assertParityReport('security',report,runtime_sha256)
  })
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1})
module.exports={aggregate,hash,inputHashes,market,pinned,symbol,replayTradingViewRequestArguments}
