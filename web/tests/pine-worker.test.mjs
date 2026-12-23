import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {readFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {workerBundle} from '../pine-worker-build.ts'
import {createPineFeed} from '../src/pine-feed.ts'
import {pineLog} from '../src/pine-numbers.ts'
import {atrBoxSize,confirmedAtr,lineBreak,priceColumns,traditionalRenko} from '../src/pine-tickers.ts'

let bundle
before(async()=>{ bundle=new TextDecoder().decode(await workerBundle()) })
const day=86_400_000, open=Date.UTC(2025,1,3,1)
const bars=Array.from({length:8},(_,i)=>({
  time:open+i*day,closeTime:open+i*day+4.5*3600_000,
  open:i+1,high:i+2,low:i,close:i+1,volume:500
}))
function run(source,{resources=()=>{throw Error('unexpected data request')},options={},updates,lookupSymbol,clockStep}={}) {
  return new Promise((resolve,reject)=>{
    const clock=clockStep===undefined?'':`let now=0;global.performance={now:()=>now+=${clockStep}};`
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+clock+bundle,{eval:true,stdout:true})
    worker.stdout.resume()
    const timer=setTimeout(()=>finish(Error('worker timed out')),15_000)
    let model
    const frames=[], logs=[]
    function finish(error,result) {clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(result)}
    worker.on('error',finish)
    worker.on('message',async m=>{
      if(m.kind==='logs')logs.push(...m.value)
      if(m.kind==='error'||m.kind==='fatal')finish(Error(m.message))
      if(m.kind==='model'){
        model=m.value
        if(updates){
          frames.push(model)
          const tick=updates[frames.length-1]
          // Several messages at once arrive while the first is calculated.
          if(tick?.messages)for(const message of tick.messages)worker.postMessage(message)
          else if(tick)worker.postMessage(Array.isArray(tick)?{kind:'bars',bars:tick}:tick)
          else finish(null,{model,frames})
        }
      }
      if(m.kind==='done'&&!updates) worker.postMessage({kind:'context',id:99,select:['trades','plots']})
      if(m.kind==='reply'&&m.id===99)finish(null,{model,context:m.value,logs})
      if(m.kind==='read'){
        try {
          const ticker=m.args[0]
          const value=m.resource==='symbol'?(lookupSymbol?await lookupSymbol(ticker):{ticker:ticker.split(':').at(-1),tickerid:ticker,prefix:ticker.split(':')[0],type:'stock',currency:'TWD',timezone:'Asia/Taipei',session:'0900-1330'}):await resources(m.resource,m.args)
          worker.postMessage({kind:'data',id:m.id,value})
        }
        catch(error){worker.postMessage({kind:'data',id:m.id,error:error.message,status:error.status})}
      }
    })
    worker.postMessage({kind:'execute',source,instanceId:'demo',request:{
      market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}},
      mode:'static',bars,...options}})
  })
}
function values(model){return model.series[0].points.map(p=>p.value)}

test('v6 for-in writes and bounds diagnostics reproduce the Taiwan originals',async()=>{
  const {fixture,priceFields,nativeLoopRows}=await import('../scripts/pine-collection-loops.mjs')
  const {pineMessages}=await import('./browser/pine-logs.cjs')
  const input=file=>readFileSync(new URL('../../testdata/'+file,import.meta.url))
  const spec=JSON.parse(input(fixture)),archive=JSON.parse(gunzipSync(input(spec.exports.file)))
  for(const [tag,source] of Object.entries(spec.sources)){
    const c=spec.captures.find(c=>c.tag===tag&&c.timeframe==='1D')
    const rows=nativeLoopRows(archive[c.csv_sha256],spec,c).slice(0,2)
    const candles=rows.map(({prices})=>Object.fromEntries(priceFields.map((key,i)=>[key,prices[i]])))
    const {logs}=await run(input(source.file).toString(),{options:{bars:candles}})
    assert.deepEqual(pineMessages(logs,new RegExp('^'+tag)).map(s=>s.replace('|TWSE:2330|','|TWSE_DLY:2330|')),rows.map(r=>r.line),tag)
  }
  const {source,message,code,stack}=spec.diagnostic
  const original=input(source.file).toString()
  for(const script of [original,original.replace('prices.set(99, high)','array.set(value=high, id=prices, index=99)')]){
    await assert.rejects(run(script),error=>[message,code,stack].every(s=>error.message.includes(s)))
  }
})

test('v6 for-in preserves persistent arrays, escaped references and effectful arguments',async()=>{
  const source='//@version=6\nindicator("Observable array state")\n'
  for(const setup of ['var prices = array.from(open,close)','prices = array.from(open,close)\nview = prices.slice(0,1)']){
    const script=source+setup+'\nfor [i,v] in prices\n    if i == 0\n        prices.set(99, high)\nplot(close)'
    await assert.rejects(run(script),/Index 99 is out of bounds/)
  }
  const script=source+'side() =>\n    log.info("array argument")\n    high\nprices = array.from(open, close)\nfloat total = 0\nfor [i, v] in prices\n    if i == 0\n        prices.push(side())\n    total += v\nplot(total)'
  const {logs}=await run(script)
  assert.equal(logs.filter(m=>m.text.includes('array argument')).length,bars.length)
})

test('Taiwan v6 conditional change calls reproduce the native daily history from the first bar',async()=>{
  const {parseChartExport}=await import('./browser/pine-test-browser.cjs')
  const input=name=>readFileSync(new URL('../../testdata/'+name,import.meta.url))
  const spec=JSON.parse(input('pine-tv-taiwan-change-history-20261129.json'))
  const capture=spec.captures.find(c=>c.id==='change-2330-1D')
  const rows=parseChartExport(gunzipSync(input(capture.file)),spec.titles,{includeVolume:false,allowExtra:true,studyBlock:true})
    .filter(r=>r.values[spec.titles.indexOf('CH index')]!==null)
  const candles=rows.map(({bar,values})=>({...bar,closeTime:values[spec.titles.indexOf('CH end')],
    volume:values[spec.titles.indexOf('CH shares')]}))
  const {model}=await run(input(spec.source.file).toString('utf8'),{options:{bars:candles}})
  assert.equal(rows.length,48)
  assert.deepEqual(model.series.map(s=>s.title),spec.titles)
  for(const [i,series] of model.series.entries()){
    assert.deepEqual(series.points.map(p=>[p.time,p.value]),rows.map(r=>[r.bar.time,r.values[i]]),series.title)
  }
})

test('a v6 library reads the chart mode and its constants without changing string literals',async()=>{
  const caller='//@version=6\nimport test/Modes/2 as M\nindicator("Library chart mode")\nplot(M.inChart() ? close : na, "runtime.calculation.mode.alert")'
  const {model}=await run(caller,{resources:(kind,args)=>{
    assert.equal(kind,'library')
    assert.deepEqual(args,['test','Modes',2])
    return '//@version=6\nlibrary("Modes")\nexport inChart() => runtime.calculation.mode == runtime.calculation.mode.chart and runtime.calculation.mode != runtime.calculation.mode.alert'
  }})
  assert.equal(model.series[0].title,'runtime.calculation.mode.alert')
  assert.deepEqual(values(model),bars.map(b=>b.close))
})

test('a Taiwan v6 strategy settles foreign fills even without an explicit FX request',async()=>{
  const code=['//@version=6','strategy("FX settlement", currency=currency.USD)',
    'if bar_index == 0','    strategy.entry("buy",strategy.long,qty=2)',
    'if bar_index == 2','    strategy.close("buy")','plot(strategy.openprofit)','plot(strategy.netprofit)'].join('\n')
  const reads=[]
  const resources=(resource,args)=>{
    reads.push([resource,...args])
    return {unit:'USD/TWD',items:[{time:bars[0].time,value:0.5},{time:bars[3].time,value:0.25}]}
  }
  const {model,context}=await run(code,{resources})
  assert.deepEqual(reads,[['events','currency_rate','TWD','USD',undefined]])
  assert.deepEqual(values(model),[0,0,1,0,0,0,0,0])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[0,0,0,1,1,1,1,1])
  assert.equal(context.trades[0].pnl,1)
  await assert.rejects(run(code,{resources:()=>{throw Object.assign(Error('本站尚無對應的總經或匯率資料集'),{status:422})}}),/本站尚無對應/)
})

test('strategy conversions use one daily rate and its reciprocal, including the first missing days',async()=>{
  const code=['//@version=6','strategy("FX direction", currency=currency.USD)',
    'plot(strategy.convert_to_account(6))','plot(strategy.convert_to_symbol(6))',
    'plot(strategy.convert_to_account(0))','plot(strategy.convert_to_symbol(0))',
    'plot(request.currency_rate("USD","TWD"))'].join('\n')
  const {model}=await run(code,{resources:(_,[kind,from,to])=>{
    assert.equal(kind,'currency_rate')
    return {unit:to+'/'+from,items:[{time:bars[2].time,value:from==='TWD'?0.03:32.9}]}
  }})
  const dated=value=>[null,null,...Array(6).fill(value)]
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    dated(6*0.03),dated(6/0.03),Array(8).fill(0),dated(0),dated(32.9)])
})

test('direct and named account-currency operands preserve the declared NONE separately from chart TWD',async()=>{
  for(const declaration of ['',' ,currency=currency.NONE']){
    const header='//@version=6\nstrategy("Account operand"'+declaration+')\n'
    const {model}=await run(header+['account = strategy.account_currency',
      'plot(account == "TWD" ? 1 : 0)',
      'plot(request.currency_rate(to=strategy.account_currency, from="TWD", ignore_invalid_currency=true))',
      'plot(request.currency_rate(to=account, from="TWD"))',
      'plot(request.currency_rate(strategy.account_currency+"", "TWD"))'].join('\n'))
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[1,null,1,1].map(v=>bars.map(()=>v)))
    await assert.rejects(run(header+'plot(request.currency_rate(from="TWD",to=strategy.account_currency))'),
      /Symbol resolve error: =\{"base-currency-id":"TWD","currency-id":"NONE"\}/)
  }
})

test('tuple requests inside returned and assigned switch blocks use the requested symbol', async()=>{
  const other = bars.map(bar=>({...bar, open:bar.open+20, close:bar.close+30, high:bar.high+35, low:bar.low+15}))
  const source = `//@version=6
indicator("Switch tuple requests")
pair() => [open + 1, close * 3]
returned(bool enabled) =>
    [left, right] = pair()
    switch
        enabled =>
            [a, b] = request.security("TWSE:2317", timeframe.period, [left, right])
            [a, b]
        => [right, left]
assigned(bool enabled) =>
    [left, right] = pair()
    [one, two] = switch
        enabled =>
            [a, b] = request.security("TWSE:2317", timeframe.period, [left, right])
            [a, b]
        => [right, left]
    [two, one]
[a, b] = returned(true)
[c, d] = assigned(true)
[e, f] = returned(false)
plot(a)
plot(b)
plot(c)
plot(d)
plot(e)
plot(f)`
  const {model} = await run(source, {resources: (kind, args)=>{
    assert.equal(kind, 'bars')
    assert.equal(args[0], 'TWSE:2317')
    return other
  }})
  const fromOpen = sourceBars=>sourceBars.map(bar=>bar.open+1)
  const fromClose = sourceBars=>sourceBars.map(bar=>bar.close*3)
  assert.deepEqual(model.series.map(series=>series.points.map(point=>point.value)),
    [fromOpen(other),fromClose(other),fromClose(other),fromOpen(other),fromClose(bars),fromOpen(bars)])
})

test('saved cash sizing and commission settings survive the change to native enum strings',async()=>{
  const market={symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',type:'stock',
    currency:'TWD',timezone:'Asia/Taipei',mintick:0.01,mincontract:1,pointvalue:1}}
  for(const v of [3,4,5,6]){
    const entry=v===6?'if time == '+open+'\n    strategy.entry("L", strategy.long)':'strategy.entry("L", strategy.long, when=time == '+open+')'
    const script=['//@version='+v,'strategy("Saved settings", initial_capital=10000)',entry,'plot(strategy.position_size)'].join('\n')
    const props={default_qty_value:7.75,commission_value:2}
    const saved={...props,default_qty_type:v<=4?'strategy.cash':'cash',commission_type:v<=4?'commission.cash_per_order':'cash_per_order'}
    const native={...props,default_qty_type:'cash_per_order',commission_type:'cash_per_order'}
    const previous=await run(script,{options:{market,props:saved}})
    const current=await run(script,{options:{market,props:native}})
    assert.deepEqual(values(previous.model),values(current.model))
    assert.deepEqual(values(current.model),[0,7,7,7,7,7,7,7])
    assert.deepEqual(previous.context.trades,current.context.trades)
  }
})

test('the original Pine version determines the daily multiplier, flags and period spelling',async()=>{
  for(const v of [1,2,3,4,5,6]){
    const ns=v<4?'':'timeframe.'
    const multiplier=v<4?'interval':'timeframe.multiplier'
    const code='//@version='+v+'\n'+(v<5?'study':'indicator')+'("Daily context")\n'+
      'plot(('+ns+'isdwm and '+ns+'isdaily and not '+ns+'isintraday and not '+ns+'isseconds and not '+ns+'isminutes) ? '+multiplier+' : 0)\n'+
      'plot('+ns+'period == "'+(v===6?'1D':'D')+'" ? 1 : 0)'+(v===6?'\nplot(timeframe.main_period == "1D" ? 1 : 0)':'')
    const {model}=await run(code)
    for(const series of model.series)assert.deepEqual(series.points.map(p=>p.value),bars.map(()=>1),'v'+v)
  }
  await assert.rejects(run('//@version=4\nstudy("Tick flag")\nplot(timeframe.isticks ? 1 : 0)'),/Undeclared identifier 'timeframe\.isticks'/)
})

test('early Pine versions report the native merge identifier and source position',async()=>{
  const fixture=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-taiwan-legacy-merge-options-20261126.json',import.meta.url)))
  const calendar=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-legacy-calendar-20261124.json',import.meta.url)))
  for(const ref of [...fixture.diagnostics,...calendar.diagnostics]){
    const expected=`第 ${ref.line} 行，第 ${ref.column} 欄：Pine Script v${ref.version} Error at @L${ref.line}:C${ref.column-1}: ${ref.message??ref.compilerMessage}`
    await assert.rejects(run(ref.sourceLines.join('\n')),error=>error.message===expected)
  }
})

test('grouped line wrapping follows the original Pine version', async()=>{
  const call=`indicator(
    "Indented call")`
  const index=`previous = close[
    1
]`
  await assert.rejects(run('//@version=5\n'+call+'\nplot(close)'),/第 2 行，第 11 欄：Mismatched input/)
  await assert.rejects(run('//@version=5\nindicator("Index")\n'+index+'\nplot(previous)'),/第 3 行，第 18 欄：Syntax error/)
  const v5=await run(`//@version=5
indicator(
  "Wrapped call")
previous = close[
  1]
plot(previous)`)
  const v6=await run('//@version=6\n'+call+'\n'+index+'\nplot(previous)')
  assert.deepEqual(values(v5.model),[null,...bars.slice(0,-1).map(bar=>bar.close)])
  assert.deepEqual(values(v6.model),values(v5.model))
})

test('chart.bg_color and chart.fg_color give the stock chart colours of Vela\'s theme the site shows', async()=>{
  const {model}=await run(`//@version=6
indicator("Chart colours")
plot(color.r(chart.bg_color))
plot(color.g(chart.bg_color))
plot(color.b(chart.bg_color))
plot(color.t(chart.bg_color))
plot(color.r(chart.fg_color))
plot(color.g(chart.fg_color))
plot(color.b(chart.fg_color))`)
  assert.deepEqual(model.series.map(series=>series.points.at(-1).value),[0x15,0x16,0x19,0,0xb2,0xb5,0xbe])
  // The stock page creates its chart with the site's theme, and the request
  // carries it: Vela's light theme gives white and its text colour.
  const vela=readFileSync(new URL('../node_modules/@luxalgo/vela/dist/vela.global.min.js',import.meta.url),'utf8')
  assert.match(vela,/background:"#151619",textColor:"#b2b5be"/)
  assert.match(vela,/background:"#ffffff",textColor:"#1e293b"/)
  assert.match(readFileSync(new URL('../src/components/PineWorkspace.tsx',import.meta.url),'utf8'),/theme: themeNow\.current/)
  const light=await run(`//@version=6
indicator("Chart colours")
plot(color.r(chart.bg_color))
plot(color.g(chart.bg_color))
plot(color.b(chart.bg_color))
plot(color.r(chart.fg_color))
plot(color.g(chart.fg_color))
plot(color.b(chart.fg_color))`,{options:{chartTheme:'light'}})
  assert.deepEqual(light.model.series.map(series=>series.points.at(-1).value),[0xff,0xff,0xff,0x1e,0x29,0x3b])
})

test('Pine v6 aggressor constants are integers and unavailable side stays missing', async()=>{
  const chart=await run(`//@version=6
indicator("Aggressor")
int buy = input.int(aggressor.buy)
array<int> side = request.security_lower_tf("TWSE:3321", "60", aggressor_side)
plot(buy + aggressor.sell)
plot(aggressor_side[1])
plot(side.size() == 1 and na(side.first()) ? 1 : 0)`,{
    resources:()=>bars.map(bar=>({...bar,closeTime:bar.time+3600_000})),
  })
  assert.deepEqual(chart.model.series.map(series=>series.points.map(point=>point.value)),
    [bars.map(()=>3),bars.map(()=>null),bars.map(()=>1)])
  await assert.rejects(run('//@version=5\nindicator("Earlier version")\nplot(aggressor_side)'),/Undeclared identifier 'aggressor_side'/)
  const previous=await run(`//@version=5
indicator("Earlier user symbols")
type Trade
    int buy
    int aggressor_side
Trade aggressor = Trade.new(2, 3)
int aggressor_side = 4
plot(aggressor.buy + aggressor.aggressor_side + aggressor_side)`)
  assert.deepEqual(values(previous.model),bars.map(()=>9))
  const custom=await run(`//@version=5
indicator("Earlier user function")
aggressor_side(int value) => value + 1
plot(aggressor_side(3))`)
  assert.deepEqual(values(custom.model),bars.map(()=>4))
  const library=await run(`//@version=5
indicator("Earlier user alias")
import PineTester/Validation/1 as aggressor
plot(aggressor.number(3))`,{
    resources:(kind,args)=>{
      assert.deepEqual([kind,...args],['library','PineTester','Validation',1])
      return '//@version=5\nlibrary("Validation")\nexport number(int value) => value + 1'
    },
  })
  assert.deepEqual(values(library.model),bars.map(()=>4))
})

test('cross-timeframe tuples with bare time and time_close read each source once', async()=>{
  const feeds = Object.fromEntries([2,3,5].map(length=>[length+'D',bars.flatMap((bar,i)=>{
    if(i%length!==0)return []
    const last=bars[Math.min(i+length-1,bars.length-1)]
    return [{...bar,closeTime:last.closeTime,close:last.close}]
  })]))
  for(const version of [5,6]){
    const reads=[]
    const source=`//@version=${version}
indicator("Requested candle boundaries")
[a, b, c] = request.security(syminfo.tickerid, "2D", [time, time_close, close], lookahead=barmerge.lookahead_on)
d = request.security(syminfo.tickerid, "3D", time, lookahead=barmerge.lookahead_on)
[e, f] = request.security(syminfo.tickerid, "5D", [time_close, volume], lookahead=barmerge.lookahead_on)
plot(b - a + c + d + e + f)`
    const {model}=await run(source,{resources:(kind,[symbol,frame])=>{
      assert.equal(kind,'bars')
      reads.push(frame)
      return feeds[frame]
    }})
    assert.deepEqual(reads,['2D','3D','5D'])
    assert.deepEqual(values(model),bars.map((_,i)=>{
      const twoDays=feeds['2D'][Math.floor(i/2)]
      const threeDays=feeds['3D'][Math.floor(i/3)]
      const fiveDays=feeds['5D'][Math.floor(i/5)]
      return twoDays.closeTime-twoDays.time+twoDays.close+threeDays.time+fiveDays.closeTime+fiveDays.volume
    }))
  }
})

test('a recalculation on a shorter history reuses requests that read nothing about the last bar', async()=>{
  // Four hourly bars inside each daily session.
  const hourly=bars.flatMap((bar,i)=>Array.from({length:4},(_,h)=>({
    time:bar.time+h*3600_000,closeTime:bar.time+(h+1)*3600_000,
    open:i*10+h,high:i*10+h+2,low:i*10+h-1,close:i*10+h+1,volume:100+h
  })))
  const source=`//@version=6
indicator("Kept requests")
steady = request.security(syminfo.tickerid, "60", ta.sma(close, 3))
edge = request.security(syminfo.tickerid, "60", barstate.islast ? close * 2 : close)
plot(steady, "steady")
plot(edge, "edge")`
  const reads=[]
  const resources=(kind,[symbol,frame,range])=>{
    assert.equal(kind,'bars')
    reads.push(frame)
    return hourly.filter(b=>(range?.from==null||b.time>=range.from)&&(range?.to==null||b.time<=range.to))
  }
  const shorter=bars.slice(0,5)
  const {frames}=await run(source,{resources,updates:[shorter]})
  // The first calculation opens both secondary contexts; the second reopens
  // only the one that reads barstate.islast.
  assert.deepEqual(reads,['60','60','60'])
  const fresh=(await run(source,{resources:(kind,args)=>resources(kind,args),options:{bars:shorter}})).model
  assert.deepEqual(frames[1].series.map(s=>s.points),fresh.series.map(s=>s.points))
  assert.equal(frames[1].series[0].points.length,5)
})

test('bars revealed after a calculation continue it as new bars, as bar replay does on TradingView', async()=>{
  const source=`//@version=6
indicator("Replay continuation")
var float total = 0
total += close
if barstate.islast
    label.new(bar_index, high, str.tostring(total))
plot(total)`
  const {frames}=await run(source,{updates:[bars.slice(0,5),bars.slice(0,6),bars.slice(0,7),bars]})
  const totals=n=>bars.slice(0,n).reduce((sum,bar)=>[...sum,(sum.at(-1)??0)+bar.close],[])
  // The plotted history is the same as a calculation from the first bar.
  for(const [frame,n] of [[2,6],[3,7],[4,8]])assert.deepEqual(values(frames[frame]),totals(n))
  // A cut-short history starts over; each revealed bar then runs as the new
  // last bar, and the labels drawn on the bars that were last stay.
  assert.deepEqual(frames[1].labels.map(l=>l.text),[String(totals(5)[4])])
  assert.deepEqual(frames[4].labels.map(l=>l.text),[5,6,7,8].map(n=>String(totals(n)[n-1])))
})

test('inputs changed during a calculation calculate afresh instead of continuing the one before', async()=>{
  // The requested context reads barstate.islast, so each calculation waits
  // for the requested bars; the new input arrives meanwhile.
  const hourly=bars.flatMap((bar,i)=>Array.from({length:4},(_,h)=>({
    time:bar.time+h*3600_000,closeTime:bar.time+(h+1)*3600_000,
    open:i*10+h,high:i*10+h+2,low:i*10+h-1,close:i*10+h+1,volume:100+h
  })))
  const source=`//@version=6
indicator("Input during a calculation")
k = input.int(1, "Multiplier")
peer = request.security(syminfo.tickerid, "60", barstate.islast ? close : close)
plot(close * k + peer * 0)`
  const resources=(kind,[symbol,frame,range])=>
    hourly.filter(b=>(range?.from==null||b.time>=range.from)&&(range?.to==null||b.time<=range.to))
  const shorter=bars.slice(0,7)
  const {frames}=await run(source,{resources,updates:[
    {messages:[{kind:'bars',bars:shorter},{kind:'update',inputs:{Multiplier:3}}]},{messages:[]}]})
  // The calculation on the shorter history shows the first input; the one
  // after it shows the new input on every bar.
  assert.deepEqual(values(frames[1]),shorter.map(bar=>bar.close))
  assert.deepEqual(values(frames[2]),shorter.map(bar=>bar.close*3))
})

test('Pine v5 and v6 omit unused reads but still evaluate reads used by plots',async()=>{
  for(const version of [5,6]){
    const header='//@version='+version+'\nindicator("Array result dependencies")\n'
    const {model}=await run(header+`
pick(array<int> a) =>
    unused = a.get(99)
    anotherUnused = unused * 2
    a.get(0)
array<int> a = array.from(7, 9)
dead = array.get(a, 99)
if bar_index == 3
    deadLocal = array.get(a, 99)
plot(pick(a))`)
    assert.deepEqual(values(model),bars.map(()=>7))

    const used=header+`
a = array.from(7, 9)
var int chosen = 0
if bar_index == 3
    chosen := array.get(a, 99)
plot(chosen)`
    assert.deepEqual(values((await run(used,{options:{bars:bars.slice(0,3)}})).model),[0,0,0])
    await assert.rejects(run(used,{options:{bars:bars.slice(0,4)}}),/Index 99 is out of bounds/)
  }
})

test('unused loops consume no deadline and live loops retain break and continue',async()=>{
  const {model}=await run(`//@version=6
indicator("Loop output dependencies")
length = input.int(1000, "Unused loop length")
count = 0
while count < length
    count += 1
for i = 1 to length by 2
    count += i
for i = 1 to math.min(length, 1000)
    count += i
total = 0
for [i, price] in array.from(8, 9, 10, 11)
    if i == 0
        continue
    if i == 3
        break
    total += price
plot(total)`,{clockStep:10})
  assert.deepEqual(values(model),bars.map(()=>19))
})

test('unused calculations preserve mutations, drawing calls and syntax checks',async()=>{
  const header='//@version=6\nindicator("Observable effects")\n'
  const {model}=await run(header+`
show() =>
    label.new(bar_index, high, "used effect")
    1
a = array.from(4)
discard = a.pop()
unusedReturn = show()
plot(a.size())`)
  assert.deepEqual(values(model),bars.map(()=>0))
  assert.equal(model.labels?.filter(label=>label.text==='used effect').length,bars.length)
  await assert.rejects(run(header+'a = array.from(4)\ndiscard = array.get(a, missingName)\nplot(close)'),
    /Undeclared identifier "missingName"/)
})

// Multi-day candles of the daily test bars, as a feed answers them.
const multiDay=Object.fromEntries([2,3].map(length=>[length+'D',bars.flatMap((bar,i)=>{
  if(i%length!==0)return []
  const last=bars[Math.min(i+length-1,bars.length-1)]
  return [{...bar,closeTime:last.closeTime,close:last.close,high:Math.max(...bars.slice(i,i+length).map(b=>b.high))}]
})]))
async function requested(source) {
  const reads=[]
  const {model}=await run(source,{resources:(kind,[,frame])=>{reads.push(frame);return multiDay[frame]}})
  return {reads,plotted:values(model)}
}

test('a secondary context opens only the requests its expression reads',async()=>{
  const header='//@version=6\nindicator("Separate requests", dynamic_requests=true)\nfa() => close * 2\nfb() => close + 100\n'
  const a='a = request.security(syminfo.tickerid, "2D", fa())\n', b='b = request.security(syminfo.tickerid, "3D", fb())\n'
  const both=await requested(header+a+b+'plot(a + b)')
  // Each context once: the 2D context does not replay the 3D request, nor the reverse.
  assert.deepEqual(both.reads,['2D','3D'])
  const [alone,other]=[await requested(header+a+'plot(a)'),await requested(header+b+'plot(b)')]
  assert.deepEqual(both.plotted,alone.plotted.map((value,i)=>value===null||other.plotted[i]===null?null:value+other.plotted[i]))
})

test('a request a secondary expression depends on through a condition still runs there',async()=>{
  const conditional=await requested(`//@version=6
indicator("Conditional input", dynamic_requests=true)
x = 0.0
if request.security(syminfo.tickerid, "2D", close) > 4
    x := 1.0
y = request.security(syminfo.tickerid, "3D", x)
plot(y)`)
  const enclosed=await requested(`//@version=6
indicator("Enclosed input", dynamic_requests=true)
f() =>
    x = 0.0
    if request.security(syminfo.tickerid, "2D", close) > 4
        x := 1.0
    x
y = request.security(syminfo.tickerid, "3D", f())
plot(y)`)
  assert.ok(conditional.plotted.includes(1))
  assert.deepEqual(conditional.plotted,enclosed.plotted)
})

test('a nested request site inside an enclosing request expression is captured in its own context',async()=>{
  const nested=`//@version=6
indicator("Nested site", dynamic_requests=true)
inner() => request.security(syminfo.tickerid, "2D", close * 3)
outer() => inner() + 1
z = request.security(syminfo.tickerid, "3D", outer())
`
  const plain=await requested(nested+'plot(z)')
  const unrelated=await requested(nested+'w = request.security(syminfo.tickerid, "2D", high)\nplot(z)\nplot(w, display=display.none)')
  assert.ok(plain.plotted.some(Number.isFinite))
  assert.deepEqual(unrelated.plotted,plain.plotted)
})

test('an unobserved Pine request does not fetch data or create a secondary call site',async()=>{
  const requests=[]
  const {model}=await run(`//@version=6
indicator("Observable datasets")
a = request.security("TWSE:8888", "1D", close)
[o,h] = request.security("TWSE:8887", "1D", [open,high])
request.security_lower_tf("TWSE:8886", "1", close)
request.dividends("TWSE:8885", dividends.gross)
[_, used] = request.security("TWSE:2317", timeframe.period, [open,high])
plot(used)`,{resources(kind,[ticker]){
    requests.push([kind,ticker])
    assert.deepEqual([kind,ticker],['bars','TWSE:2317'])
    return bars.map(b=>({...b,high:b.high+10}))
  }})
  assert.deepEqual(requests,[['bars','TWSE:2317']])
  assert.deepEqual(values(model),bars.map(b=>b.high+10))
})

test('array indices follow the version for both namespace and method calls',async()=>{
  const start='indicator("Array indexing")\na = array.from(10, 20, 30)\n'
  for(const operation of [
    'plot(array.get(a, index=-1))',
    'a.set(-1, 2)\nplot(a.first())',
    'array.insert(a, index=-1, value=2)\nplot(a.first())',
    'plot(a.remove(-1))',
  ]){
    await assert.rejects(run('//@version=5\n'+start+operation),/Index -1 is out of bounds, array size is 3/)
  }
  const {model}=await run('//@version=6\n'+start+`
first = array.get(a, -a.size())
last = a.get(-1)
a.set(index=-2, value=25)
array.insert(a, index=-1, value=27)
removed = array.remove(a, index=-1)
plot(first)
plot(last)
plot(a.get(-2))
plot(a.get(-1))
plot(removed)`)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[10,30,25,27,30].map(n=>bars.map(()=>n)))
  await assert.rejects(run('//@version=6\n'+start+'plot(a.get(-4))'),/Index -4 is out of bounds, array size is 3/)
})

test('v6 user methods named after a drawing method leave drawing receivers to the built-in method',async()=>{
  // testdata/pine-tv-taiwan-runtime-locations-20261126-v6-control.pine: on
  // TradingView sample.get_price(bar_index) is line.get_price, both
  // positional and named, while the UDT receiver takes the user method.
  const {model}=await run(`//@version=6
indicator("Drawing method names")
type Sample
    float value
method get_price(Sample self, float extra) =>
    self.value + extra
probe = Sample.new(close)
sample = line.new(bar_index - 1, open, bar_index + 1, close)
copied = sample.copy()
plot(sample.get_price(bar_index), "positional")
plot(sample.get_price(x=bar_index), "named")
plot(copied.get_price(bar_index), "copied")
plot(probe.get_price(5.0), "custom")
line.delete(sample)
line.delete(copied)`)
  const series=Object.fromEntries(model.series.map(s=>[s.title,s.points.map(p=>p.value)]))
  assert.deepEqual(series.positional,bars.map(bar=>(bar.open+bar.close)/2))
  assert.deepEqual(series.named,series.positional)
  assert.deepEqual(series.copied,series.positional)
  assert.deepEqual(series.custom,bars.map(bar=>bar.close+5))
})

test('built-in collection methods diagnose missing IDs and preserve user-defined methods',async()=>{
  for(const version of [5,6]){
    const header='//@version='+version+'\nindicator("Collection ID")\n'
    // v6 stops with TradingView's runtime error at the call's line
    // (testdata/pine-tv-taiwan-v6-na-*-20261204.json).
    const naArray=version===6?/RE10052 · Error on bar 0: Cannot call array methods when id of array is na\.（第 4 行）$/:/array\.push.*array ID that is 'na'/
    const naMatrix=version===6?/RE10053 · Error on bar 0: Cannot call matrix methods when id of matrix is na\.（第 4 行）$/:/matrix\.copy.*matrix ID that is 'na'/
    for(const operation of ['array.push(a, 1)','a.push(1)']){
      await assert.rejects(run(header+'array<int> a = na\n'+operation+'\nplot(array.size(a))'),naArray)
    }
    for(const operation of ['m.copy()','matrix.copy(id=m)']){
      await assert.rejects(run(header+'matrix<int> m = na\ncopy = '+operation+'\nplot(copy.rows())'),naMatrix)
    }
    const {model}=await run(header+`method emptySize(array<int> a) =>
    na(a) ? 20 : a.size()
array<int> a = na
array<int> empty = array.new<int>(0)
plot(a.emptySize() + empty.size())`)
    assert.deepEqual(values(model),bars.map(()=>20))
    await assert.rejects(run(header+'array<int> history = array.from(1)\nplot(history[1].size())'),
      version===6?/RE10052 · Error on bar 0: Cannot call array methods when id of array is na\.（第 4 行）$/:/array\.size.*array ID that is 'na'/)
  }
  // A v6 map: size() of an na map is 0, and its other methods stop the script.
  const mapHeader='//@version=6\nindicator("Map ID")\nmap<string, float> m = na\n'
  for(const size of ['m.size()','map.size(m)']){
    const {model}=await run(mapHeader+'plot('+size+')')
    assert.deepEqual(values(model),bars.map(()=>0))
  }
  for(const operation of ['m.get("a")','map.get(m, "a")'])
    await assert.rejects(run(mapHeader+'plot('+operation+')'),/RE10037 · Error on bar 0: Cannot call map methods when id of map is na\.（第 4 行）$/)
})

test('array capacity includes items added through nested slices',async()=>{
  const header='//@version=6\nindicator("Array size")\n'
  for(const constructor of ['array.new<float>(-1)','array.new_int(-1)']){
    await assert.rejects(run(header+'a = '+constructor+'\nplot(a.size())'),/size cannot be negative/)
  }
  const setup=header+'a = array.new<int>(100000, 0)\n'
  for(const operation of ['a.push(1)','array.unshift(a, 1)','a.insert(0, 1)','a.concat(array.from(1))']){
    await assert.rejects(run(setup+operation+'\nplot(a.size())'),/100000 element limit/)
  }
  const slice='b = a.slice(1, 3)\nc = b.slice(0, 1)\nc.push(1)\nplot(a.size())'
  await assert.rejects(run(setup+slice),/100000 element limit/)
  assert.deepEqual(values((await run(setup.replace('100000','99999')+slice)).model),bars.map(()=>100000))
  assert.deepEqual(values((await run(header+'a = array.from(1, 2)\na.concat(a)\nplot(a.size()*10 + a.last())')).model),bars.map(()=>42))
})

test('slice reads reject stale parent bounds and continue to share valid elements',async()=>{
  const setup='//@version=5\nindicator("Array view")\na = array.from(1, 2, 3, 4)\nb = a.slice(2, 4)\nc = b.slice(0, 2)\n'
  assert.deepEqual(values((await run(setup+'c.set(1,8)\nplot(a.get(3))')).model),bars.map(()=>8))
  await assert.rejects(run(setup+'a.pop()\nplot(array.indexof(c,2))'),/out of bounds of the parent array/)
})

test('submatrix uses omitted endpoints and retains the source values independently',async()=>{
  for(const version of [5,6]){
    const {model}=await run(`//@version=${version}
indicator("Submatrix defaults")
m = matrix.new<float>(2, 3, 10)
m.set(1, 1, na)
m.set(1, 2, bar_index)
selection = m.submatrix(from_row=1, from_column=1)
full = matrix.submatrix(id=m)
m.set(1, 1, 99)
plot(selection.rows())
plot(selection.columns())
plot(selection.get(0, 0))
plot(selection.get(0, 1))
plot(full.elements_count())
plot(full.get(1, 1))`)
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),
      [1,2,null,undefined,6,null].map(expected=>bars.map((_,i)=>expected===undefined?i:expected)))
  }
  const {model}=await run(`//@version=5
indicator("Submatrix references")
type Cell
    float value
item = Cell.new(1.0)
m = matrix.new<Cell>(2, 2, item)
sub = m.submatrix(from_row=1, from_column=1)
Cell referenced = sub.get(0, 0)
referenced.value := 3.0
sub.set(0, 0, Cell.new(5.0))
Cell original = m.get(1, 1)
Cell replacement = sub.get(0, 0)
plot(original.value)
plot(replacement.value)`)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[3,5].map(n=>bars.map(()=>n)))
})

test('matrix operations reject incompatible dimensions at the operation',async()=>{
  const header='//@version=6\nindicator("Matrix bounds")\nm = matrix.new<float>(2, 3, 10)\n'
  for(const [expression,error] of [
    ['m.submatrix(from_row=1, to_row=1).rows()',/Invalid row range/],
    ['matrix.submatrix(m, to_column=4).rows()',/Invalid column range/],
    ['m.submatrix(from_column=-1).columns()',/Invalid column range/],
    ['m.mult(array.from(1, 2)).size()',/column count in id1/],
    ['matrix.mult(m, m).rows()',/column count in id1/],
    ['matrix.sum(m, matrix.new<float>(2, 4, 2)).rows()',/matrix.sum requires matrices with the same dimensions/],
    ['m.diff(matrix.new<float>(3, 3, 2)).rows()',/matrix.diff requires matrices with the same dimensions/],
    ['matrix.mult(matrix.new<float>(501, 1), matrix.new<float>(1, 500)).rows()',/100000 element limit/],
    ['m.det()',/matrix.det requires a square matrix/],
  ]){
    await assert.rejects(run(header+'plot('+expression+')'),error)
  }
  const {model}=await run(header+`
vector = m.mult(array.from(1, 2, 3))
matrixProduct = m.mult(matrix.new<float>(3, 2, 2))
scaled = m.mult(0.5)
plot(vector.get(1))
plot(matrixProduct.get(1, 1))
plot(scaled.get(0, 2))
plot(m.sum(3).get(0, 0))
plot(m.diff(matrix.new<float>(2, 3, 4)).get(1, 2))`)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[60,60,5,13,6].map(n=>bars.map(()=>n)))
})

test('matrix insertion and concat validate the full shape before mutating',async()=>{
  const header='//@version=5\nindicator("Matrix mutation")\n'
  const setup=header+'m = matrix.new<int>(2, 3, 1)\n'
  for(const [call,error] of [
    ['m.add_col(3, array.from(1, 2, 3))',/array size must match/],
    ['m.add_row(2, array.from(1, 2))',/array size must match/],
    ['m.add_col(-1, array.from(1, 2))',/Index -1 is out of bounds/],
    ['m.add_row(4, array.from(1, 2, 3))',/Index 4 is out of bounds/],
    ['m.concat(matrix.new<int>(2, 2, 1))',/equal column counts/],
  ]){
    await assert.rejects(run(setup+call+'\nplot(m.elements_count())'),error)
  }
  for(const [shape,operation] of [
    ['1000,100','m.add_row()'],['100,1000','m.add_col()'],
    ['1000,51','m.concat(m)'],
  ]){
    await assert.rejects(run(header+'m = matrix.new<int>('+shape+')\n'+operation+'\nplot(m.elements_count())'),/100000 element limit/)
  }
  const {model}=await run(setup+`
empty = matrix.new<int>()
joined = matrix.concat(empty, m)
joined.set(0, 0, 9)
joined.add_row()
same = joined.concat(joined)
plot(empty.rows())
plot(same.get(3, 0))
plot(m.get(0, 0))
plot(same.get(5, 2))`)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[6,9,1,null].map(n=>bars.map(()=>n)))
})

test('numeric for loops require v2 or later, including when the version is omitted',async()=>{
  const source='study("First version")\ns = for i = 1 to 2\n    i\nplot(s)'
  for(const directive of ['', '//@version=1\n']){
    await assert.rejects(run(directive+source),/for requires Pine Script v2 or later/)
  }
})

test('loop deadlines restart on every loop and every bar',async()=>{
  for(const version of [2,3,4,5,6]){
    const header=`//@version=${version}\n${version<5?'study':'indicator'}("Loop deadlines")\n`
    const independent=`s = 0
for i = 1 to 30
    s := s + i
for j = 1 to 30
    s := s - 1
plot(s)`
    const {model}=await run(header+independent,{clockStep:10})
    assert.deepEqual(values(model),bars.map(()=>435),'v'+version)
    const nested=`s = 0
for i = 1 to 10
    for j = 1 to 10
        s := s + 1
plot(s)`
    await assert.rejects(run(header+nested,{clockStep:10}),/Loop is too long \(> 500 ms\)/,'v'+version)
  }
})

test('loop deadlines include while and for-in, plus the work before a break',async()=>{
  const header='//@version=6\nindicator("Loop deadline")\ns=0\n'
  for(const loop of [
    'while s < 100\n    s := s + 1',
    'for v in array.new<int>(100, 1)\n    s := s + v',
    'for i = 1 to 1\n    s := s + 1\n    break',
  ]){
    const clockStep=loop.startsWith('for i')?300:10
    await assert.rejects(run(header+loop+'\nplot(s)',{clockStep}),/Loop is too long \(> 500 ms\)/)
  }
  for(const loop of [
    'int result = while s < 100\n    s += 1\n    s',
    'int result = for v in array.new<int>(100, 1)\n    s += v\n    s',
  ])await assert.rejects(run(header+loop+'\nplot(result)',{clockStep:10}),/Loop is too long \(> 500 ms\)/)
})

test('a loop deadline excludes time awaiting a gateway data response',async()=>{
  const result=await run(`//@version=6
indicator("Data request in a loop")
float result = na
for i = 1 to 1
    result := request.security("TWSE:2317", timeframe.period, close)
plot(result)`,{resources:async(kind,[ticker])=>{
    assert.deepEqual([kind,ticker],['bars','TWSE:2317'])
    await new Promise(resolve=>setTimeout(resolve,600))
    return bars.map(b=>({...b,close:b.close+2}))
  }})
  assert.deepEqual(values(result.model),bars.map(b=>b.close+2))
})

test('a v6 numeric loop can use a cross-symbol request as its dynamic end',async()=>{
  const source=`//@version=6
indicator("Requested loop bound")
int last = for i = 0 to int(request.security("TWSE:2317", timeframe.period, close))
    i
plot(last)`
  const reads=[]
  const {model}=await run(source,{resources:(kind,[ticker])=>{
    reads.push([kind,ticker])
    return bars.map(bar=>({...bar,close:bar.close+1}))
  }})
  assert.deepEqual(reads,[['bars','TWSE:2317']])
  assert.deepEqual(values(model),bars.map(bar=>bar.close+1))
})

test('request.security gives its secondary dataset a separate per-bar loop deadline',async()=>{
  const source=`//@version=6
indicator("Secondary loop deadline")
countBars() =>
    int result = 0
    for i = 1 to 30
        result := result + 1
    result
float result = na
for i = 1 to 1
    result := request.security("TWSE:2317", timeframe.period, countBars())
plot(result)`
  const options={clockStep:10,resources:(kind,[ticker])=>{
    assert.deepEqual([kind,ticker],['bars','TWSE:2317'])
    return bars
  }}
  const {model}=await run(source,options)
  assert.deepEqual(values(model),bars.map(()=>30))
  await assert.rejects(run(source.replace('i = 1 to 30','i = 1 to 60'),options),/Loop is too long \(> 500 ms\)/)
})

test('timestamp date strings use UTC by default and preserve explicit offsets',async()=>{
  for(const version of [5,6]){
    const {model}=await run(`//@version=${version}
indicator("Timestamp overloads")
plot(timestamp("2025-02-03T09:00:00"))
plot(input.time(timestamp("3 Feb 2025 09:00")))
plot(timestamp("3 Feb 2025 09:00 GMT+0800"))
plot(timestamp("2025-02-03T09:00:00.125"))
plot(timestamp(2025,2,3,9,0))
int matches = 0
for i = 0 to 8
    if timestamp(2025,2,3+i%2,9,0) <= time and time < timestamp(2025,2,6-i%2,9,0)
        matches := matches + 1
plot(matches)`)
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
      bars.map(()=>open+8*3600_000),bars.map(()=>open+8*3600_000),bars.map(()=>open),
      bars.map(()=>open+8*3600_000+125),bars.map(()=>open),[5,9,5,0,0,0,0,0],
    ],'v'+version)
  }
})

test('v6 numeric timestamps handle missing dates and resolve each DST overlap to the later instant',async()=>{
  const prefix='//@version=6\nindicator("Taiwan calendar")\n'
  const {model}=await run(prefix+[
    'plot(timestamp("America/New_York",2026,11,1,1,30))',
    'plot(timestamp("Europe/Berlin",2026,3,29,2,30))',
    'plot(timestamp("Australia/Lord_Howe",2026,10,4,2,15))',
    'plot(timestamp("UTC",50,1,1))',
    'plot(timestamp("Asia/Taipei",2026,11,int(na),9,0))',
  ].join('\n'))
  const native=[1793514600000,1774747800000,1791042300000,-60589468800000,1793408400000]
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),native.map(value=>bars.map(()=>value)))
  await assert.rejects(run(prefix+'plot(timestamp("2026-11-27T09:00:00Z"))'),/第 3 行，第 16 欄.*CE10275/)
  await assert.rejects(run(prefix+'plot(timestamp("Not/A_Zone",2026,11,27))'),/RE10133.*Error on bar 0.*Not\/A_Zone/)
})

// The native fills probe (2330 daily, 2021-07) holds L, L2, L2 and then fills
// a fourth entry "L" placed while two were open, although pyramiding is 3.
test('pyramiding limits entries when they are placed, not when a pending entry fills',async()=>{
  const chart=[[100,101,99,100],[100,101,99,100],[100,101,99,100],[100,101,89,95],[95,96,94,95],[95,96,94,95]]
    .map(([open,high,low,close],i)=>({...bars[i],open,high,low,close}))
  const {context}=await run(`//@version=6
strategy("Pyramiding at placement", pyramiding=2)
if bar_index==0
    strategy.entry("A", strategy.long, qty=1)
if bar_index==1
    strategy.entry("B", strategy.long, qty=1, limit=90)
    strategy.entry("C", strategy.long, qty=1)
if bar_index==3
    strategy.entry("D", strategy.long, qty=1)
plot(strategy.position_size)`,{options:{bars:chart}})
  assert.deepEqual(context.trades.map(t=>[t.entry.id,t.entry.time,t.entry.price]),
    [['A',chart[1].time,100],['C',chart[2].time,100],['B',chart[3].time,90]])
})

// The native fills probe splits one exit order's fee over the trades it
// closes at ten significant digits, and reports net profit as gross profit
// less gross loss, the latter holding the closed losses and the open fees.
test('a fixed fee per order is split over the trades one exit closes at ten significant digits',async()=>{
  const chart=bars.slice(0,6).map(bar=>({...bar,open:100,high:100,low:100,close:100}))
  const {model,context}=await run(`//@version=6
strategy("Fee split", pyramiding=2, commission_type=strategy.commission.cash_per_order, commission_value=20)
if bar_index==0
    strategy.entry("A", strategy.long, qty=1)
if bar_index==1
    strategy.entry("B", strategy.long, qty=2)
if bar_index==3
    strategy.close_all()
plot(strategy.netprofit)
plot(strategy.grossloss)`,{options:{bars:chart}})
  assert.deepEqual(context.trades.map(t=>[t.entry.id,t.qty]),[['A',1],['B',2]])
  const loss=(20+6.666666667)+(20+13.33333333)
  const last=model.series.map(series=>series.points.at(-1).value)
  assert.deepEqual(last,[0-loss,loss])
  // While B is open its entry fee is part of the gross loss.
  assert.deepEqual(model.series.map(series=>series.points[2].value),[-40,40])
})

test('the bar magnifier fills a bracket in the order of the lower timeframe bars',async()=>{
  const chart=[[100,101,99,100],[100,101,99,100],[100,106,90,100],[100,101,99,100]]
    .map(([open,high,low,close],i)=>({...bars[i],open,high,low,close}))
  const minute=60_000, start=chart[2].time
  // The chart bar reaches its high first by the usual rule; its minutes fall first.
  const minutes=[[100,100,90,90],[90,106,90,106],[106,106,100,100]]
    .map(([open,high,low,close],i)=>({time:start+i*minute,closeTime:start+(i+1)*minute,open,high,low,close,volume:1}))
  const requests=[], market={symbol:'TWSE:2330',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}}
  const exitPrice=async(declaration,rows=minutes,timeframe='1D',lower='1')=>{
    const {context}=await run(`//@version=6
strategy("Magnifier"${declaration})
if bar_index==0
    strategy.entry("L", strategy.long)
strategy.exit("X", "L", stop=95, limit=105)
plot(strategy.position_size)`,{options:{bars:chart,market:{...market,timeframe}},resources:(kind,args)=>{
      requests.push(args.slice(0,2))
      if(args[1]!==lower)throw Error('unexpected timeframe '+args[1])
      return rows
    }})
    assert.equal(context.trades.length,1)
    assert.equal(context.trades[0].entry.price,100)
    assert.equal(context.trades[0].exit.time,chart[2].time)
    return context.trades[0].exit.price
  }
  assert.equal(await exitPrice(''),105)
  assert.equal(requests.length,0)
  assert.equal(await exitPrice(', use_bar_magnifier=true'),95)
  assert.deepEqual(requests,[['TWSE:2330','1']])
  assert.equal(await exitPrice(', use_bar_magnifier=true, calc_on_order_fills=true'),95)
  // Minutes that miss the chart bar's high do not describe it.
  const partial=minutes.map(row=>({...row,open:Math.min(row.open,104),high:Math.min(row.high,104),close:Math.min(row.close,104)}))
  assert.equal(await exitPrice(', use_bar_magnifier=true',partial),105)
  // Without lower timeframe data the usual path applies.
  assert.equal(await exitPrice(', use_bar_magnifier=true',[]),105)
  // Weekly bars read daily bars.
  requests.length=0
  assert.equal(await exitPrice(', use_bar_magnifier=true',minutes,'1W','D'),95)
  assert.deepEqual(requests,[['TWSE:2330','D']])
})

test('a close-tick price fill cancels or reduces its OCA peers in broker order',async()=>{
  const chart=[[100,101,99,100],[100,101,99,100],[100,101,96,100],[100,101,99,100]]
    .map(([open,high,low,close],i)=>({...bars[i],open,high,low,close}))
  for(const [version,command,group,limit,sameTick,resting] of [
    [5,'entry','cancel','',true,[]],
    [6,'order','cancel',', limit=100',false,[]],
    [6,'order','reduce','',true,[['waiting',2,97]]],
    [6,'order','none','',true,[['waiting',3,97]]],
  ]){
    const {context}=await run(`//@version=${version}
strategy("OCA at the close", process_orders_on_close=true, pyramiding=5)
if bar_index==0
    strategy.${command}("waiting", strategy.long, qty=3, limit=97, oca_name="group", oca_type=strategy.oca.${group})
    strategy.order("different type", strategy.long, qty=1, limit=98, oca_name="group", oca_type=strategy.oca.none)
    strategy.order("different name", strategy.long, qty=1, limit=98, oca_name="other", oca_type=strategy.oca.${group})
if bar_index==1
    strategy.${command}("first", strategy.long, qty=1${limit}, oca_name="group", oca_type=strategy.oca.${group})
    strategy.order("same tick", strategy.long, qty=1, limit=100, oca_name="group", oca_type=strategy.oca.${group})
plot(strategy.position_size)`,{options:{bars:chart}})
    assert.deepEqual(context.trades.map(t=>[t.entry.id,t.qty,t.entry.price]),[
      ['first',1,100],...(sameTick?[['same tick',1,100]]:[]),
      ['different type',1,98],['different name',1,98],...resting,
    ], `v${version} ${command} ${group}`)
    assert.equal(context.trades[0].entry.time,chart[1].time)
    if(sameTick)assert.equal(context.trades[1].entry.time,chart[1].time)
  }
})

for(const version of [5,6])test('v'+version+' for-in can read and update an unset line ID',async()=>{
  const {model}=await run(`//@version=${version}
indicator("Optional pivot")
var array<line> pivots = array.new<line>(1)
if bar_index == 2
    pivots.set(0, line.new(1, 7, 2, 7))
int lineEnd = na
float price = na
for pivot in pivots
    lineEnd := pivot.get_x2()
    price := pivot.get_price(bar_index)
    pivot.set_x2(bar_index)
plot(lineEnd)
plot(price)`)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    [null,null,2,2,3,4,5,6],[null,null,7,7,7,7,7,7],
  ])
})

test('declaration timeframe applies the input settings to calculation and gap delivery',async()=>{
  const hour=3600_000
  const chart=Array.from({length:8},(_,i)=>({...bars[i],time:open+i*hour/2,closeTime:open+(i+1)*hour/2}))
  const source=Array.from({length:4},(_,i)=>({...bars[i],time:open+i*hour,closeTime:open+(i+1)*hour,close:10+i*10}))
  const code=`//@version=6
const string RESOLUTION = "6" + "0"
indicator("Different context", timeframe=RESOLUTION, timeframe_gaps=true)
plot(ta.sma(close,2) + timeframe.in_seconds(timeframe.main_period), "main")`
  const {frames}=await run(code,{options:{bars:chart,market:{symbol:'TWSE:2330',timeframe:'30'}},
    resources(kind,[symbol,tf,range]){
      assert.deepEqual([kind,symbol,tf],['bars','TWSE:2330','60'])
      assert.equal(range.to,chart.at(-1).closeTime-1)
      return source
    },updates:[{kind:'update',inputs:{'@pine/timeframe_gaps':false}},
      {kind:'update',inputs:{'@pine/timeframe':''}}]})
  assert.deepEqual(frames.map(values),[
    [null,null,null,3615,null,3625,null,3635],
    [null,null,null,3615,3615,3625,3625,3635],
    [null,1801.5,1802.5,1803.5,1804.5,1805.5,1806.5,1807.5],
  ])
  assert.deepEqual(frames[0].inputs.filter(input=>input.group==='計算').map(input=>input.key),['@pine/timeframe','@pine/timeframe_gaps'])
})

test('v4 legacy declaration binds its own positional arguments and executes on the selected history',async()=>{
  const hour=3600_000
  const chart=Array.from({length:8},(_,i)=>({...bars[i],time:open+i*hour/2,closeTime:open+(i+1)*hour/2}))
  const source=Array.from({length:4},(_,i)=>({...bars[i],time:open+i*hour,closeTime:open+(i+1)*hour,close:10+i*10}))
  const code=`//@version=4
RES = "6" + "0"
study("Legacy MTF", "MTF", true, format.price, 3, scale.right, 0, 50, 50, RES, false)
plot(sma(close, 2) + timeframe.multiplier, title="main")
hline(2)`
  const {frames}=await run(code,{options:{bars:chart,market:{symbol:'TWSE:2330',timeframe:'30'}},
    resources(kind,[symbol,tf,range]){
      assert.deepEqual([kind,symbol,tf],['bars','TWSE:2330','60'])
      assert.equal(range.to,chart.at(-1).closeTime-1)
      return source
    },updates:[{kind:'update',inputs:{'@pine/timeframe_gaps':true}},
      {kind:'update',inputs:{'@pine/timeframe':''}}]})
  assert.deepEqual(frames.map(values),[
    [null,null,null,75,75,85,85,95],
    [null,null,null,75,null,85,null,95],
    [null,31.5,32.5,33.5,34.5,35.5,36.5,37.5],
  ])
  assert.equal(frames[0].precision,3)
  assert.equal(frames[0].priceLines[0].price,2)
  assert.equal(frames[0].overlay,true)
  assert.deepEqual(frames[0].inputs.map(input=>[input.key,input.defval]),[['@pine/timeframe','60'],['@pine/timeframe_gaps',false]])
})

test('v4 study catches duplicate and non-constant resolutions and checks drawing side effects',async()=>{
  const code='//@version=4\nstudy("MTF", resolution="")\nplot(close)\n'
  await assert.rejects(run(code+'line.new(bar_index,open,bar_index,close)'),/resolution.*line\.new/)
  await assert.rejects(run(code.replace('resolution=""','resolution="", resolution="60"')),/duplicate argument resolution/)
  await assert.rejects(run('//@version=4\ntf=input("60")\nstudy("MTF",resolution=tf)\nplot(close)'),/resolution.*const/)
  await assert.rejects(run(code.replace('resolution=""','resolution="3H"')),/週期語法無效/)
  const {model}=await run(code+'alertcondition(close > 0, "Positive")')
  assert.deepEqual(values(model),bars.map(bar=>bar.close))
})

test('v5 allows timeframe.period as the chart-default indicator declaration',async()=>{
  const {model}=await run('//@version=5\nindicator("Chart timeframe", timeframe=timeframe.period)\nplot(timeframe.multiplier + close)',{
    options:{market:{symbol:'TWSE:2330',timeframe:'30'}}})
  assert.equal(model.inputs.find(item=>item.key==='@pine/timeframe')?.defval,'')
  assert.deepEqual(values(model),bars.map(bar=>30+bar.close))
})

for(const version of [4,6])test('v'+version+' live declaration uses the forming source only when requested and moves it at confirmation',async()=>{
  const hour=3600_000
  const row=(i,minutes,close,forming=false)=>({...bars[0],time:open+i*minutes*60_000,closeTime:open+(i+1)*minutes*60_000,close,forming})
  const base=Array.from({length:4},(_,i)=>row(i,30,i+1,i===3))
  const final=base.map(b=>({...b,forming:false}))
  const resumed=[...final,row(4,30,5,true)]
  for(const gaps of [true,false]){
    const name=version===4?'resolution':'timeframe'
    const code='//@version='+version+'\n'+(version===4?'study':'indicator')+'("Live MTF", '+name+'="60", '+name+'_gaps='+gaps+')\nplot(close)'
    const {frames}=await run(code,{options:{mode:'live',bars:base,market:{symbol:'TWSE:2330',timeframe:'30'}},
      resources(kind,[,tf,range]){
        assert.deepEqual([kind,tf],['bars','60'])
        return [row(0,60,8),row(1,60,range.to<open+2*hour?15:20,range.to<open+2*hour),
          ...(range.to<open+2*hour?[]:[row(2,60,25,true)])]
      },updates:[resumed]})
    assert.deepEqual(frames.map(values),gaps?[[null,8,null,null],[null,8,null,20,null]]:
      [[null,8,8,15],[null,8,8,20,25]])
  }
})

test('the indicator timeframe declaration rejects drawing allocation, alert calls and orphan gaps',async()=>{
  const intro='//@version=6\nindicator("MTF", timeframe="")\nplot(close)\n'
  await assert.rejects(run(intro+'line.new(bar_index,open,bar_index,close)'),/timeframe.*line\.new/)
  await assert.rejects(run(intro+'alert("now")'),/timeframe.*alert/)
  await assert.rejects(run(intro.replace('timeframe=""','timeframe_gaps=false')),/timeframe_gaps.*timeframe/)
  assert.equal(values((await run(intro+'alertcondition(close > 0, "Positive")')).model).length,bars.length)
})

for(const version of [5,6])test('v'+version+' declaration clamps calculations to its most recent confirmed history',async()=>{
  const code=`//@version=${version}
const int DEPTH = 2 + 1
indicator("Limited", calc_bars_count=DEPTH)
plot(close + 10 * bar_index, "value")
plot(close[1], "previous")
plot(last_bar_index, "last")`
  const {model}=await run(code)
  assert.deepEqual(model.series[0].points.map(p=>[p.time,p.value]),[[bars[5].time,6],[bars[6].time,17],[bars[7].time,28]])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[null,6,7])
  assert.deepEqual(model.series[2].points.map(p=>p.value),[2,2,2])
  const all=await run(code,{options:{props:{calc_bars_count:0}}})
  assert.equal(values(all.model).length,bars.length)
  const over=await run(code,{options:{props:{calc_bars_count:99}}})
  assert.deepEqual(values(over.model),values(all.model))
  await assert.rejects(run(code.replace('calc_bars_count=DEPTH','calc_bars_count=bar_index')),/calc_bars_count.*const int/)
  await assert.rejects(run(code.replace('const int DEPTH','const float DEPTH')),/calc_bars_count.*const int/)
  await assert.rejects(run(code.replace('calc_bars_count=DEPTH','calc_bars_count=-1')),/calc_bars_count.*整數/)
})

for(const version of [5,6])test('v'+version+' positional declaration metadata follows the published Pine signatures',async()=>{
  const indicator=`//@version=${version}
indicator("Positional", "Pos", false, format.price, 2, scale.right, 10, "", true, false, 50, 50, 50, 2)
plot(bar_index)`
  assert.deepEqual(values((await run(indicator)).model),[0,1])
  const strategy=`//@version=${version}
strategy("Positional", "", false, format.price, 2, scale.right, 1, false, false, 10, 0, strategy.fixed, 2, 4321, currency.NONE, 0, strategy.commission.percent, 0, false, "FIFO", 100, 100, false, 50, 50, 50, 3)
if barstate.isfirst
    strategy.entry("L", strategy.long)
plot(strategy.initial_capital)`
  const {model,context}=await run(strategy)
  assert.deepEqual(values(model),[4321,4321,4321])
  assert.equal(context.trades[0].qty,2)
  assert.equal(context.trades[0].entry.time,bars[6].time)
})

test('the calculation window keeps its initial bar through updates and resets on settings edits',async()=>{
  const forming={...bars[5],forming:true}
  const initial=[...bars.slice(0,5),forming]
  const updated=[...bars.slice(0,6),{...bars[6],forming:true}]
  const {frames}=await run(`//@version=6
indicator("Live window", calc_bars_count=2)
plot(100 * bar_index+close)`,{options:{mode:'live',bars:initial},updates:[updated,{kind:'update',inputs:{'@pine/calc_bars_count':1}}]})
  assert.deepEqual(frames.map(values),[[5,106],[5,106,207],[7]])
})

test('v6 chart endpoint history respects the first bar and the requested intrabar window',async()=>{
  const source=`//@version=6
indicator("Shared window", calc_bars_count=2)
depth = input.int(4)
[ix, endIx] = request.security_lower_tf(syminfo.tickerid, timeframe.period, [bar_index, last_bar_index], calc_bars_count=depth)
plot(bar_index)
plot(last_bar_index[1])
plot(last_bar_time[bar_index % 3])
plot(ix.first())
plot(endIx.first())`
  const {frames}=await run(source,{updates:[{kind:'update',inputs:{depth:1}}]})
  const values=frame=>frame.series.map(s=>s.points.map(p=>p.value))
  assert.deepEqual(values(frames[0]),[[0,1,2,3],[null,3,3,3],Array(4).fill(bars.at(-1).time),[0,1,2,3],[3,3,3,3]])
  assert.deepEqual(values(frames[1]),[[0,1],[null,1],Array(2).fill(bars.at(-1).time),[0,1],[1,1]])
})
test('a locally written nested v6 request keeps the chart declaration window',async()=>{
  const source=ticker=>`//@version=6
indicator("Nested chart history", calc_bars_count=2)
childIndex() =>
    a = request.security_lower_tf(syminfo.tickerid, timeframe.period, bar_index, calc_bars_count=5)
    a.size() > 0 ? a.first() : na
value = request.security("${ticker}", timeframe.period, childIndex())
plot(bar_index, "Chart index")
plot(value, "Requested index")`
  const same=await run(source('TWSE:2330'))
  assert.deepEqual(same.model.series.map(s=>s.points.map(p=>p.value)),[[0,1],[0,1]])
  const peer=await run(source('TWSE:2317'),{resources:(resource,[ticker,,range])=>{
    assert.deepEqual([resource,ticker],['bars','TWSE:2317'])
    return range.limit?bars.slice(-range.limit):bars
  }})
  assert.deepEqual(peer.model.series.map(s=>s.points.map(p=>p.value)),[[0,1],[0,1]])
})

test('a v6 library can extend the primary history from inside a matching symbol and period',async()=>{
  const source=ticker=>`//@version=6
indicator("Library history", calc_bars_count=2)
import Test/History/1 as sample
chartValue = request.security("${ticker}", timeframe.period, sample.index())
plot(bar_index)
plot(chartValue)`
  const resources=(kind,args)=>{
    if(kind==='bars'){assert.equal(args[0],'TWSE:2317');return bars}
    assert.deepEqual([kind,...args],['library','Test','History',1])
    return '//@version=6\nlibrary("History")\nexport index() => request.security(syminfo.tickerid, timeframe.period, bar_index, calc_bars_count=5)'
  }
  const same=await run(source('TWSE:2330'),{resources})
  assert.deepEqual(values(same.model),[0,1,2,3,4])
  const peer=await run(source('TWSE:2317'),{resources})
  assert.deepEqual(values(peer.model),[0,1])
})

test('legacy MFI includes the first money flow in both sums and TSI binds named lengths',async()=>{
  const price=[4,7,5,3,8,9,6,7]
  const data=bars.map((b,i)=>({...b,open:price[i],high:price[i]+1,low:price[i]-1,close:price[i]}))
  const {model}=await run(`//@version=4
study("Warm-up")
plot(mfi(close, 2), "flow")
plot(tsi(close, 2, 4), "positional")
plot(tsi(long_length=4, source=close, short_length=2), "named")`,{options:{bars:data}})
  const [flow,positional,named]=model.series.map(s=>s.points.map(p=>p.value))
  assert.equal(flow[0],null)
  assert.ok(Math.abs(flow[1]-100*11/15)<1e-8)
  assert.ok(positional.some(v=>Number.isFinite(v)))
  assert.deepEqual(named,positional)
})
test('legacy currency values retain their plot names and version-specific string equality',async()=>{
  for(const version of [1,2,3,4]){
    const {model}=await run(`//@version=${version}
study("Currency")
a = "USD"
f(x) => x
plot(currency.USD == a ? 1 : 0, title=currency.NONE)
plot(currency.USD == 'USD' ? 1 : 0, "single")
plot(f(a) == 'USD' ? 1 : 0, "call")
plot(("" + a) == a ? 1 : 0, "concat")`)
    assert.equal(model.series[0].title,'NONE')
    const folded=version<4?0:1
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[folded,1,1,folded].map(n=>bars.map(()=>n)))
  }
})

test('the Taiwan dollar identifier and the chart quote currency have separate version boundaries',async()=>{
  for(const version of [1,2,3,4,5,6]){
    const header=`//@version=${version}\n${version<5?'study':'indicator'}("TWD")\n`
    const constant=header+'plot(close, title=currency.TWD)'
    if(version<6)await assert.rejects(run(constant),/Undeclared identifier/)
    else assert.equal((await run(constant)).model.series[0].title,'TWD')
    const quote=header+'plot(syminfo.currency == "TWD" ? close : -close)'
    if(version<4)await assert.rejects(run(quote),/Undeclared identifier/)
    else assert.deepEqual(values((await run(quote)).model),bars.map(bar=>bar.close))
  }
})

test('v3 updates both SMA branches while v4 updates only the selected branch',async()=>{
  const data=bars.map((b,i)=>({...b,open:b.close+(i%2?1:-1)}))
  const source='\nstudy("Branches")\nplot(close > open ? sma(close, 2) : sma(close, 3))'
  const v3=await run('//@version=3'+source,{options:{bars:data}})
  const v4=await run('//@version=4'+source,{options:{bars:data}})
  assert.deepEqual(values(v3.model),[null,null,2.5,3,4.5,5,6.5,7])
  assert.deepEqual(values(v4.model),[null,null,2,null,4,4,6,6])
})
test('v5 positional when in market closes waits for the triggering bar',async()=>{
  for(const close of ['strategy.close("L", bar_index == 4)','strategy.close_all(bar_index == 4)']){
    const {model}=await run(`//@version=5
strategy("Conditional market close")
if bar_index == 0
    strategy.entry("L", strategy.long, qty=2)
${close}
plot(strategy.position_size)`)
    assert.deepEqual(values(model),[0,2,2,2,2,0,0,0])
  }
})
test('v5 conditional cancellation leaves a pending stop on false and cancels on true',async()=>{
  for(const cmd of ['strategy.cancel("L", ','strategy.cancel_all(']){
    for(const cancel of [false,true]){
      const {model}=await run(`//@version=5
strategy("Conditional cancel")
if bar_index == 0
    strategy.entry("L", strategy.long, qty=1, stop=5)
${cmd}${cancel})
plot(strategy.position_size)`)
      assert.equal(values(model).at(-1),cancel?0:1)
    }
  }
})
test('time projections use Taiwan holidays, shortened last bars and the chart before a custom session filter',async()=>{
  const stamp=(date,hhmm)=>Date.parse(date+'T'+hhmm+':00+08:00')
  const monday='2025-02-24', thursday='2025-02-27', next='2025-03-03'
  const candles=[monday,thursday].map(d=>({...bars[0],time:stamp(d,'13:00'),closeTime:stamp(d,'13:30')}))
  const days=['2025-02-24','2025-02-25','2025-02-26',thursday,'2025-02-28','2025-03-01','2025-03-02',next]
  const result=await run(`//@version=6
indicator("Taipei calendar")
plot(time_close("1W"), "weekly")
plot(time("60", bars_back=-1), "next")
plot(time_close("60"), "last")
plot(time("60", "0900-1000", bars_back=-1), "custom")`,{
    options:{bars:candles,market:{symbol:'TWSE:2330',timeframe:'60',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',timezone:'Asia/Taipei',session:'0900-1330',type:'stock'}}},
    resources:(kind,[year])=>{
      assert.equal(kind,'calendar');assert.equal(year,2025)
      return days.map(date=>({date,open:date<=thursday||date===next}))
    },
  })
  assert.deepEqual(result.model.series.map(s=>s.points.map(p=>p.value)),[
    [stamp(next,'09:00'),stamp(next,'09:00')],[stamp(days[1],'09:00'),stamp(next,'09:00')],
    candles.map(b=>b.closeTime),[stamp(days[1],'09:00'),stamp(next,'09:00')],
  ])
})
test('a requested time projection is calculated again once its calendar is loaded',async()=>{
  const stamp=(date,hhmm)=>Date.parse(date+'T'+hhmm+':00+08:00')
  const dates=['2025-02-24','2025-02-25','2025-02-26','2025-02-27','2025-03-03','2025-03-04']
  const chart=dates.map(d=>({...bars[0],time:stamp(d,'09:00'),closeTime:stamp(d,'13:30')}))
  const hours=dates.flatMap(d=>['09:00','10:00','11:00','12:00','13:00'].map(t=>({...bars[0],time:stamp(d,t),closeTime:Math.min(stamp(d,t)+3600_000,stamp(d,'13:30'))})))
  const read=[]
  const {model}=await run(`//@version=6
indicator("Requested calendar")
plot(request.security(syminfo.tickerid, "60", time("1W")), "week")
plot(request.security(syminfo.tickerid, "60", time_close("1W")), "close")
plot(request.security(syminfo.tickerid, "60", close), "price")`,{
    options:{bars:chart},
    resources:(kind,args)=>{
      read.push(kind)
      if(kind==='bars')return hours
      assert.equal(kind,'calendar')
      return Array.from({length:365},(_,i)=>{
        const date=new Date(Date.UTC(args[0],0,1+i)).toISOString().slice(0,10), weekday=new Date(date).getUTCDay()
        return {date,open:weekday>0&&weekday<6&&date!=='2025-02-28'}
      })
    },
  })
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    dates.map(d=>stamp(d<'2025-03-01'?'2025-02-24':'2025-03-03','09:00')),
    dates.map(d=>stamp(d<'2025-03-01'?'2025-03-03':'2025-03-10','09:00')),
    dates.map(()=>1),
  ])
  // The request that read no calendar keeps its context for the second pass.
  assert.equal(read.filter(kind=>kind==='bars').length,5)
})
// Five hours a day: 1, 2, 3, … as their closing prices.
const hourly={options:{bars:Array.from({length:12},(_,i)=>({...bars[0],time:open+i*day,closeTime:open+i*day+4.5*3600_000,open:2,close:i%3?3:1}))},
  resources:(kind,[symbol,timeframe])=>{
    assert.equal(kind,'bars')
    const step=timeframe==='60'?1:.5
    return Array.from({length:12},(_,i)=>Array.from({length:4.5/step+(step===1?.5:0)},(_,h)=>({...bars[0],
      time:open+i*day+h*step*3600_000,closeTime:open+i*day+Math.min((h+1)*step,4.5)*3600_000,open:2,close:(i*7+h*3)%5}))).flat()
  }}
const plotted=(model,title)=>model.series.find(s=>s.title===title).points.map(p=>p.value)
test('a request inside a call that is evaluated lazily is made on every bar',async()=>{
  const {model}=await run(`//@version=6
indicator("Lazy requests")
f(string tf) =>
    close > open ? nz(request.security(syminfo.tickerid, tf, ta.cum(1))) : -1
g(string tf) =>
    r = request.security(syminfo.tickerid, tf, ta.cum(1))
    close > open ? r : -1
up = close > open
n = request.security(syminfo.tickerid, "60", ta.cum(1))
b = request.security(syminfo.tickerid, "60", close > open)
s = request.security(syminfo.tickerid, "60", str.tostring(bar_index))
m = request.security(syminfo.tickerid, "30", ta.cum(1))
plot(up ? nz(request.security(syminfo.tickerid, "60", ta.cum(1))) : -1, "nz")
plot(up ? n : -1, "nz stored")
plot(up ? math.max(request.security(syminfo.tickerid, "60", ta.cum(1)), request.security(syminfo.tickerid, "30", ta.cum(1))) : -1, "two")
plot(up ? math.max(n, m) : -1, "two stored")
plot(up and request.security(syminfo.tickerid, "60", close > open) ? 1 : 0, "bool")
plot(up and b ? 1 : 0, "bool stored")
plot(up ? 0 : request.security(syminfo.tickerid, "60", close > open) ? 1 : 2, "bool behind")
plot(up ? 0 : b ? 1 : 2, "bool behind stored")
plot(str.length(up ? request.security(syminfo.tickerid, "60", str.tostring(bar_index)) : ""), "string")
plot(str.length(up ? s : ""), "string stored")
plot(f("60"), "function")
plot(g("60"), "function stored")
plot(f("30"), "second call")
plot(g("30"), "second call stored")`,hourly)
  for(const {title} of model.series.filter(s=>!s.title.endsWith('stored')))
    assert.deepEqual(plotted(model,title),plotted(model,title+' stored'),title)
  assert.ok(new Set(plotted(model,'nz')).size>3)
  assert.ok(new Set(plotted(model,'bool')).size===2)
})
test('what a function calls behind a request belongs to that call of the function',async()=>{
  const {model}=await run(`//@version=6
indicator("Behind a request")
count() =>
    var n = 0
    n += 1
    n
smooth(float x, int n) =>
    ta.ema(x, n)
h(string tf, int n) =>
    a = request.security(syminfo.tickerid, tf, close)
    [count(), smooth(a, n)]
[c, x] = h("60", 2)
[d, y] = h("30", 3)
plot(c, "count")
plot(bar_index + 1, "count stored")
plot(d, "second count")
plot(bar_index + 1, "second count stored")
plot(x, "smooth")
plot(ta.ema(request.security(syminfo.tickerid, "60", close), 2), "smooth stored")
plot(y, "second smooth")
plot(ta.ema(request.security(syminfo.tickerid, "30", close), 3), "second smooth stored")`,hourly)
  for(const {title} of model.series.filter(s=>!s.title.endsWith('stored')))
    assert.deepEqual(plotted(model,title),plotted(model,title+' stored'),title)
})
test('the bounds of a loop take user functions, methods, sums and requests as any expression does',async()=>{
  const {model}=await run(`//@version=6
indicator("Loop bounds")
half(int x) => x / 2
method rest(int x) => x % 5
asked(int n) => int(request.security(syminfo.tickerid, "60", bar_index % n))
f(int x) =>
    s = 0
    for i = 1 to int(half(6))
        s += 1
    s + x
times(int n) =>
    s = 0
    for i = 1 to n
        s += 1
    s
a = 0
for i = 1 to bar_index.rest()
    a += 1
b = 0
for i = 1 to int(math.sum(bar_index, 2)) % 5
    b += 1
c = 0
for i = 1 to int(request.security(syminfo.tickerid, "60", bar_index % 3))
    c += 1
d = 0
for i = 1 to asked(3)
    d += 1
unread() =>
    h = 0.0
    h := half(4)
    bar_index
int sum = int(math.sum(bar_index, 2)) % 5
int hour = int(request.security(syminfo.tickerid, "60", bar_index % 3))
loops(int n) => n < 1 ? 2 - n : n
plot(f(100), "argument")
plot(103, "argument stored")
plot(a, "method")
plot(loops(bar_index % 5), "method stored")
plot(b, "sum")
plot(na(sum) ? 0 : loops(sum), "sum stored")
plot(c, "request")
plot(loops(hour), "request stored")
plot(d, "request of a function")
plot(loops(hour), "request of a function stored")
plot(unread(), "unread")
plot(bar_index, "unread stored")`,hourly)
  for(const {title} of model.series.filter(s=>!s.title.endsWith('stored')))
    assert.deepEqual(plotted(model,title),plotted(model,title+' stored'),title)
})
test('what a loop over a collection asks for before a request keeps its element there',async()=>{
  // The probe of 2026-12-03 (quarterly precision): the slice of the second
  // call's request.security() ran the first call without a field.
  const asked=new Set()
  const {model}=await run(`//@version=6
indicator("Requests in a loop over names")
last(int n) =>
    float s = 0
    for i = 0 to n
        s += nz(close[i])
    s
read(string issuer, string name) =>
    raw = request.security(syminfo.tickerid, "60", last(1))
    data = request.financial(issuer, name, "FQ", ignore_invalid_symbol=true)
    if not na(data)
        log.info(name + str.tostring(raw))
    raw
float a = 0
for name in array.from("TOTAL_REVENUE", "NET_INCOME")
    a := read("TWSE:2330", name)
    a := read("TWSE:2317", name)
for [i, name] in array.from("GROSS_PROFIT")
    a := read("TWSE:2330", name)
    a := read("TWSE:2317", name) + i
plot(a, "a")
plot(request.security(syminfo.tickerid, "60", last(1)), "a stored")`,{...hourly,resources:(kind,args)=>{
    if(kind!=='events')return hourly.resources(kind,args)
    asked.add(args.slice(1,3).join(' '))
    return {items:[{time:open,value:7}],unit:'TWD'}
  }})
  assert.deepEqual(plotted(model,'a'),plotted(model,'a stored'))
  assert.deepEqual([...asked].sort(),['TWSE:2317 GROSS_PROFIT','TWSE:2317 NET_INCOME','TWSE:2317 TOTAL_REVENUE',
    'TWSE:2330 GROSS_PROFIT','TWSE:2330 NET_INCOME','TWSE:2330 TOTAL_REVENUE'])
})
test('the conditions around a request do not count in the requested context',async t=>{
  // Each form was read on TradingView on 2026-12-23 (1303, daily, 1,693 bars):
  // the request's expression is calculated on every requested bar, with what
  // stands ahead of it in its own branch and without the other branches.
  const asked=(value,timeframe='"60"')=>`request.security(syminfo.tickerid, ${timeframe}, ${value})`
  const cases={
    'a condition':[`v = 0.0\nif up\n    v := ${asked('ta.cum(1)')}`,'v','up ? n : 0'],
    'the last bar only':[`v = 0.0\nif barstate.islast\n    v := ${asked('ta.cum(1)')}`,'v','barstate.islast ? n : 0'],
    'a local variable':[`v = 0.0\nif up\n    x = ta.cum(1)\n    v := ${asked('x')}`,'v','up ? n : 0'],
    'a counter of the branch':[`var c = 0\nv = 0.0\nif up\n    c += 1\n    v := ${asked('c')}`,'v','up ? n : 0'],
    'the other branch':[`c = 1.0\nv = 0.0\nif up\n    c := 2\nelse\n    c += 5\n    v := ${asked('c + ta.cum(1)')}`,'v','up ? 0 : n + 6'],
    'an else if':[`var c = 0\nv = 0.0\nif up\n    c += 100\nelse if bar_index % 2 == 0\n    c += 1\n    v := ${asked('c')}`,'v','not up and bar_index % 2 == 0 ? n : 0'],
    'a branch ahead of it':[`v = 0.0\nif up\n    x = 1.0\n    if bar_index % 2 == 0\n        x := 2\n    v := ${asked('x + ta.cum(1)')}\ne = ${asked('(bar_index % 2 == 0 ? 2 : 1) + ta.cum(1)')}`,'v','up ? e : 0'],
    'statements behind it':[`var c = 0\nv = 0.0\nif up\n    c += 1\n    if bar_index % 2 == 0\n        v := ${asked('c')}\n        c += 10`,'v','up and bar_index % 2 == 0 ? n : 0'],
    'a condition elsewhere':[`var c = 0\nv = 0.0\nif up\n    c += 1\nif bar_index % 2 == 0\n    v := ${asked('c')}\ng = ${asked('c')}`,'v','bar_index % 2 == 0 ? g : 0'],
    'an object':[`type T\n    int c = 0\nvar T o = T.new()\nv = 0.0\nif up\n    o.c += 1\n    v := ${asked('o.c')}`,'v','up ? n : 0'],
    'a function':[`f() =>\n    r = 0.0\n    if up\n        r := ${asked('ta.cum(1)')}\n    r`,'f()','up ? n : 0'],
    'a function under a condition':[`f() =>\n    var c = 0\n    c += 1\n    ${asked('c')}\nv = 0.0\nif up\n    v := f()`,'v','up ? n : 0'],
    'a function in either branch':[`f(int a) =>\n    var c = 0\n    c += a\n    ${asked('c')}\nv = up ? f(1) : f(2)`,'v','up ? n : 2 * n'],
    'functions under conditions':[`f() =>\n    var c = 0\n    c += 1\n    ${asked('c')}\ng() =>\n    v = 0.0\n    if bar_index % 2 == 0\n        v := f()\n    v\nw = 0.0\nif up\n    w := g()`,'w','up and bar_index % 2 == 0 ? n : 0'],
    'a function behind and':[`f() =>\n    var c = 0\n    c += 1\n    ${asked('c')}\nv = up and f() > 20 ? 1 : 0`,'v','up and n > 20 ? 1 : 0'],
    'a loop':[`v = 0.0\nfor k = 0 to 2\n    if up\n        v += ${asked('ta.cum(1)')}`,'v','up ? 3 * n : 0'],
    'a loop with break and continue':[`v = 0.0\nfor k = 0 to 4\n    if k < 2\n        continue\n    v += ${asked('ta.cum(1)')}\n    if k == 3\n        break`,'v','2 * n'],
    'a while with its counter behind':[`v = 0.0\ni = 0\nwhile i < 3\n    v += ${asked('ta.cum(1)')}\n    i += 1`,'v','3 * n'],
    'the test of a while':[`i = 0\nwhile i < 3 and up and nz(${asked('ta.cum(1)')}) > 20\n    i += 1`,'i','up and n > 20 ? 3 : 0'],
    'a loop over timeframes':[`f(string t) =>\n    var c = 0\n    c += 1\n    ${asked('c','t')}\nv = 0.0\nfor t in array.from("60", "60")\n    v += f(t)`,'v','2 * n'],
    'a switch':[`v = switch\n    up => nz(${asked('ta.cum(1)')})\n    bar_index % 2 == 0 =>\n        a = ta.cum(2)\n        ${asked('a')}\n    => -1`,'v','up ? n : bar_index % 2 == 0 ? 2 * n : -1'],
    'an if as a value':[`v = if up\n    a = ta.cum(1)\n    ${asked('a')}\nelse if bar_index % 2 == 0\n    ${asked('ta.cum(2)')}\nelse\n    -1`,'v','up ? n : bar_index % 2 == 0 ? 2 * n : -1'],
    'a switch a function returns':[`f(bool on) =>\n    x = ta.cum(1)\n    switch\n        on =>\n            [a, b] = ${asked('[x, x + 1]')}\n            a + b\n        => 0`,'f(up)','up ? 2 * n + 1 : 0'],
    'intrabars':[`v = 0.0\nw = request.security_lower_tf(syminfo.tickerid, "60", ta.cum(1))\nif up\n    a = request.security_lower_tf(syminfo.tickerid, "60", ta.cum(1))\n    v := a.last()`,'v','up ? w.last() : 0'],
  }
  for(const [name,[body,value,stored]] of Object.entries(cases))await t.test(name,async()=>{
    const {model}=await run(`//@version=6\nindicator("Conditions")\nup = close > open\nn = ${asked('ta.cum(1)')}\n${body}\nplot(${value}, "value")\nplot(${stored}, "stored")`,hourly)
    assert.deepEqual(plotted(model,'value'),plotted(model,'stored'))
    assert.ok(plotted(model,'stored').some(Boolean))
  })
})
test('a request like one inside another expression keeps its own value, and nested ones follow a wider window',async()=>{
  const asked=(value,timeframe,rest='')=>`request.security(syminfo.tickerid, "${timeframe}", ${value}${rest})`
  const nested=await run(`//@version=6
indicator("Like a nested request")
a = ${asked(asked('ta.sma(close, 2)','30')+' + 1','60')}
b = ${asked('ta.sma(close, 2)','30')}
plot(b, "value")
c = ${asked('ta.sma(close, 2) * 1','30')}
plot(c, "stored")
plot(a)`,hourly)
  assert.deepEqual(plotted(nested.model,'value'),plotted(nested.model,'stored'))
  assert.ok(plotted(nested.model,'stored').some(Boolean))
  const wider=await run(`//@version=6
indicator("Wider window")
f() => ${asked('ta.cum(1)','30',', calc_bars_count = 10')}
a = ${asked('f()','60')}
b = ${asked('ta.cum(1)','30',', calc_bars_count = 25')}
plot(a, "value")
plot(b)`,hourly)
  const wide=await run(`//@version=6
indicator("Wider window")
f() => ${asked('ta.cum(1)','30',', calc_bars_count = 25')}
a = ${asked('f()','60')}
plot(a, "value")`,hourly)
  assert.deepEqual(plotted(wider.model,'value'),plotted(wide.model,'value'))
  assert.ok(plotted(wide.model,'value').some(value=>value>10))
})
test('the history of a call or an expression keeps objects, strings and colors as it keeps numbers',async()=>{
  // Every form was read on TradingView on 2026-12-22 (1303, daily, 1,694 bars):
  // f(x)[1] is the value of the last bar on which that call ran.
  const {model}=await run(`//@version=6
indicator("Call history", max_labels_count = 50, max_lines_count = 50)
enum Side
    up = "1"
    down = "2"
type T
    int v = na
method twice(T this) =>
    T.new(this.v * 2)
num(int x) =>
    x + 0
obj(int x) =>
    T.new(x)
txt(int x) =>
    str.tostring(x)
col(int x) =>
    color.rgb(x % 200, 0, 0)
mark(int x) =>
    label.new(x, 0, str.tostring(x))
side(int x) =>
    x % 2 == 0 ? Side.up : Side.down
get(T o) =>
    na(o) ? -1 : o.v
read(string s) =>
    na(s) ? -1 : int(str.tonumber(s))
inner(int x) =>
    get(T.new(x)[1])
innerNum(int x) =>
    nz(num(x)[1], -1)
b = bar_index
label.delete(mark(b)[1])
line.delete(line.new(b, 0, b + 1, 0)[2])
plot(label.all.size(), "labels")
plot(line.all.size(), "lines")
plot(nz(num(b)[1], -1), "number")
plot(get(T.new(b)[1]), "object")
plot(get(obj(b)[1]), "object of a function")
plot(get(T.new(b).twice()[1]), "object of a method")
plot(read(str.tostring(b)[1]), "string")
plot(read(txt(b)[1]), "string of a function")
c = color.rgb(b % 200, 0, 0)[1]
plot(na(c) ? -1 : color.r(c), "color")
d = col(b)[1]
plot(na(d) ? -1 : color.r(d), "color of a function")
a = array.from(b)[1]
int av = -1
m = matrix.new<int>(1, 1, b)[1]
int mv = -1
if b > 0
    av := a.get(0)
    mv := m.get(0, 0)
plot(av, "array")
plot(mv, "matrix")
p = chart.point.from_index(b, 0)[1]
plot(na(p) ? -1 : p.index, "point")
plot(read((b % 2 == 0 ? "1" : "2")[1]), "choice")
e = side(b)[1]
plot(na(e) ? -1 : e == Side.up ? 1 : 2, "enum")
plot(nz(num(b)[b % 3], -1), "number at a series offset")
plot(get(T.new(b)[b % 3]), "object at a series offset")
int io = -2
int ii = -2
int si = -2
if b % 3 == 0
    ii := nz(num(b)[1], -1)
    io := get(T.new(b)[1])
    si := read(str.tostring(b)[1])
plot(ii, "number in a branch")
plot(io, "object in a branch")
plot(si, "string in a branch")
int fn = 0
int fo = 0
int ft = 0
for i = 0 to 2
    fn := fn * 10 + nz(num(i + 1 + b % 5)[1], -1) + 1
    fo := fo * 10 + get(T.new(i + 1 + b % 5)[1]) + 1
    ft := ft * 10 + read(str.tostring(i + 1 + b % 5)[1]) + 1
plot(fn, "number in a loop")
plot(fo, "object in a loop")
plot(ft, "string in a loop")
int cn = -2
int co = -2
if b % 4 == 1
    cn := innerNum(b)
    co := inner(b)
plot(cn, "number in a function")
plot(co, "object in a function")
plot(request.security(syminfo.tickerid, timeframe.period, innerNum(bar_index)), "number requested")
plot(request.security(syminfo.tickerid, timeframe.period, inner(bar_index)), "object requested")`,
    {options:{bars:Array.from({length:40},(_,i)=>({...bars[0],time:open+i*day,closeTime:open+i*day+4.5*3600_000}))}})
  const plot=title=>model.series.find(s=>s.title===title).points.map(p=>p.value)
  const each=value=>Array.from({length:40},(_,b)=>value(b))
  assert.deepEqual(plot('labels'),each(()=>1))
  assert.deepEqual(plot('lines'),each(b=>Math.min(b+1,2)))
  assert.equal(model.labels.length,1)
  assert.equal(model.lines.length,2)
  for(const title of ['number','object','object of a function','string','string of a function','color','color of a function','array','matrix','point'])
    assert.deepEqual(plot(title),each(b=>b-1),title)
  assert.deepEqual(plot('object of a method'),each(b=>b?2*(b-1):-1))
  for(const title of ['choice','enum'])assert.deepEqual(plot(title),each(b=>b?(b-1)%2+1:-1),title)
  for(const kind of ['number','object'])assert.deepEqual(plot(kind+' at a series offset'),each(b=>b-b%3),kind)
  for(const kind of ['number','object','string']){
    assert.deepEqual(plot(kind+' in a branch'),each(b=>b%3?-2:b?b-3:-1),kind)
    assert.deepEqual(plot(kind+' in a loop'),each(b=>b?((b-1)%5+4)*111:0),kind)
  }
  for(const kind of ['number','object']){
    assert.deepEqual(plot(kind+' in a function'),each(b=>b%4===1?b>1?b-4:-1:-2),kind)
    assert.deepEqual(plot(kind+' requested'),each(b=>b-1),kind)
  }
})
test('a changing last bar keeps the history of a call that gives an object',async()=>{
  const tick=i=>[...bars.slice(0,7),{...bars[7],high:12,close:8+i}]
  const {frames}=await run(`//@version=6
indicator("Live call history", max_labels_count = 50)
label.delete(label.new(bar_index, close, str.tostring(close))[1])
plot(label.all.size(), "labels")
plot(str.tonumber(str.tostring(close)[1]), "text")`,{updates:[tick(1),tick(2)]})
  assert.equal(frames.length,3)
  for(const frame of frames){
    assert.equal(frame.labels.length,1)
    assert.equal(frame.series[0].points.at(-1).value,1)
    assert.equal(frame.series[1].points.at(-1).value,7)
  }
})
test('v5 clock arguments retain the native compiler version boundary',async()=>{
  const fixture=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-taiwan-clock-boundaries-20261126-composition.json',import.meta.url)))
  for(const expected of fixture.diagnostics) {
    const program=fixture.programs[expected.program]
    const source=readFileSync(new URL('../../testdata/'+program.file,import.meta.url),'utf8')
    await assert.rejects(run(source),error=>error.message===`第 ${expected.line} 行，第 ${expected.column} 欄：${expected.message}`)
  }
})

test('a seven-minute crypto bar at midnight has the shortened close and next trading day',async()=>{
  const time=Date.UTC(2025,1,3,23,55), midnight=Date.UTC(2025,1,4)
  const {model}=await run(`//@version=6
indicator("Short seven-minute bar")
plot(time("7", timeframe_bars_back=-1))
plot(time_close("7", timeframe_bars_back=-1))
plot(time_close("7"))`,{options:{bars:[{...bars[0],time,closeTime:time+60_000}],
    market:{symbol:'BINANCE:BTCUSDT',timeframe:'1',symbolInfo:{ticker:'BTCUSDT',tickerid:'BINANCE:BTCUSDT',timezone:'Etc/UTC',type:'crypto',session:'24x7'}}}})
  assert.deepEqual(model.series.map(s=>s.points[0].value),[midnight,midnight+7*60_000,midnight])
})
const reference=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-hma.json',import.meta.url),'utf8'))
for(const version of [5,6])test('v'+version+' reads upcoming dividends and earnings once per instrument',async()=>{
  const program=`//@version=${version}
indicator("Scheduled announcements")
plot(dividends.future_amount)
plot(dividends.future_ex_date)
plot(dividends.future_pay_date)
plot(earnings.future_time)
plot(earnings.future_period_end_time)
plot(earnings.future_revenue)
plot(earnings.future_eps)
plot(request.security("TPEX:6488","1D",earnings.future_eps))`
  const queries=[]
  const values=[2,open+9*day,open+15*day,open+19*day,open-7*day,null,3,4]
  const {model}=await run(program,{resources:(kind,[fn,symbol,field])=>{
    if(kind==='bars')return bars
    assert.equal(kind,'events');assert.equal(fn,'forecast')
    queries.push([symbol,field])
    return {items:[],unit:'TWD',forecast:field==='dividends'?{amount:2,ex_date:values[1],pay_date:values[2]}:
      {time:values[3],period_end_time:values[4],eps:symbol==='TPEX:6488'?4:3}}
  }})
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),values.map(v=>bars.map(()=>v)))
  assert.equal(new Set(queries.map(q=>q.join('/'))).size,queries.length)
  for(const q of ['TPEX:6488/earnings','TWSE:2330/dividends','TWSE:2330/earnings'])assert.ok(queries.some(args=>args.join('/')===q))
})
test('a forecast remains fixed on live ticks and refreshes on input recalculation',async()=>{
  const marketBars=bars.map((b,i)=>({...b,forming:i===bars.length-1}))
  let reads=0
  const source='//@version=6\nindicator("Latest estimate")\nscale=input.int(1,"scale")\nplot(earnings.future_eps*scale)'
  const {frames}=await run(source,{
    options:{bars:marketBars,mode:'live'},
    resources:(kind,[fn])=>{assert.equal(kind,'events');assert.equal(fn,'forecast');return {items:[],unit:'TWD',forecast:{eps:++reads}}},
    updates:[marketBars.map(b=>b.forming?{...b,close:b.close+1}:b),{kind:'update',inputs:{scale:2}}],
  })
  assert.equal(reads,2)
  assert.deepEqual(frames.map(m=>m.series[0].points.at(-1).value),[1,1,4])
})
test('TSMC future_amount and future_ex_date match the public symbol page at its displayed precision',async()=>{
  const fixture=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-tsmc-dividend-20261123.json',import.meta.url),'utf8'))
  const {issuer,tradingView}=fixture
  const asTime=day=>Date.parse(day+'T00:00:00+08:00')
  const {model}=await run('//@version=6\nindicator("2Q26")\nplot(dividends.future_amount)\nplot(month(dividends.future_ex_date)*100+dayofmonth(dividends.future_ex_date))',{
    options:{bars:bars.map((b,i)=>({...b,time:asTime(fixture.asOf)-(7-i)*day,closeTime:asTime(fixture.asOf)-(7-i)*day+13.5*3600_000}))},
    resources:(kind,[fn,symbol,field])=>{
      assert.deepEqual([kind,fn,symbol,field],['events','forecast',fixture.symbol,'dividends'])
      return {items:[],unit:issuer.currency,forecast:{amount:issuer.amount,ex_date:asTime(issuer.exDate),pay_date:asTime(issuer.payDate)}}
    },
  })
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[tradingView.nextAmount,Number(tradingView.buyBeforeMonthDay.replace('-',''))].map(n=>bars.map(()=>n)))
})
test('v4 original data functions bind named arguments, enum fields and gaps',async()=>{
  const program=`//@version=4
study("Original data functions")
plot(financial(syminfo.tickerid, period="FQ", financial_id="TOTAL_REVENUE"))
plot(dividends(syminfo.tickerid, gaps=barmerge.gaps_on, field=dividends.net))
plot(earnings(syminfo.tickerid, earnings.estimate))
plot(splits(ticker=syminfo.tickerid, field=splits.denominator))
plot(quandl("BCHAIN/HRATE", index=1, gaps=barmerge.gaps_on))`
  const selected=[]
  const {model}=await run(program,{resources:(resource,args)=>{
    assert.equal(resource,'events')
    selected.push(args)
    return [{time:bars[2].time+30_000,value:7}]
  }})
  const sparse=[null,null,7,null,null,null,null,null], held=[null,null,7,7,7,7,7,7]
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[held,sparse,held,held,sparse])
  assert.deepEqual(selected,[
    ['financial','TWSE:2330','TOTAL_REVENUE','FQ'],['dividends','TWSE:2330','net',undefined],
    ['earnings','TWSE:2330','estimate',undefined],['splits','TWSE:2330','denominator',undefined],
    ['quandl','BCHAIN/HRATE','1',undefined],
  ])
})
test('legacy data functions are version-scoped and ignore only unknown symbols',async()=>{
  const call='quandl("ABSENT/SERIES", ignore_invalid_symbol=true)'
  await assert.rejects(run('//@version=3\nstudy("before v4")\nplot('+call+')'),/Pine Script v3 Error/)
  const program='//@version=4\nstudy("unknown")\nplot('+call+')'
  const missing=status=>()=>{throw Object.assign(Error('dataset lookup'),{status})}
  const {model}=await run(program,{resources:missing(404)})
  assert.deepEqual(values(model),Array(bars.length).fill(null))
  await assert.rejects(run(program,{resources:missing(422)}),/dataset lookup/)
})
test('v4 financial within security runs in the requested ticker and weekly clock',async()=>{
  const program='//@version=4\nstudy("Nested financial")\nplot(security("TPEX:1234", "W", financial(syminfo.tickerid,"TOTAL_REVENUE","FQ"), gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_off))'
  const queries=[]
  const weeks=[{...bars[0],closeTime:bars[4].closeTime},{...bars[5],closeTime:bars[7].closeTime}]
  const {model}=await run(program,{resources:(resource,args)=>{
    if(resource==='bars')return weeks
    queries.push(args)
    return [{time:bars[2].time,value:31},{time:bars[6].time,value:45}]
  }})
  assert.deepEqual(queries,[['financial','TPEX:1234','TOTAL_REVENUE','FQ']])
  assert.deepEqual(values(model),[null,null,null,null,31,null,null,45])
})
for(const version of [1,2,3,4]) test('v'+version+' security preserves original default lookahead and exchange close',async()=>{
  const program='//@version='+version+'\nstudy("Original lookahead")\nplot(security("TPEX:1234","W",close))'
  const chart=[3,4,5,6,7,10,11,14].map((date,i)=>{
    const time=Date.UTC(2025,1,date,1)
    return {...bars[i],time,closeTime:time+4.5*3600_000}
  })
  // The requested market opens the second week on Tuesday while the chart
  // already has a Monday candle in that calendar week.
  const weeks=[{...chart[0],close:11,closeTime:chart[4].closeTime},{...chart[6],close:22,closeTime:chart[7].closeTime}]
  const {model}=await run(program,{options:{bars:chart},resources:(resource,args)=>{
    assert.equal(resource,'bars');assert.deepEqual(args,['TPEX:1234','1W',{to:chart.at(-1).closeTime-1}])
    return weeks
  }})
  assert.deepEqual(values(model),version<=2?[11,11,11,11,11,22,22,22]:[null,null,null,null,11,11,11,22])
})
test('v4 lower timeframe security selects the first or last intrabar of each main candle',async()=>{
  const lower=bars.flatMap(b=>[0,1,2].map(i=>({...b,time:b.time+i*60_000,closeTime:b.time+(i+1)*60_000,close:b.close*10+i})))
  const {model}=await run('//@version=4\nstudy("Lower timeframe")\nplot(security("TPEX:1234", "1", close, lookahead=barmerge.lookahead_on))\nplot(security("TPEX:1234","1",close,lookahead=barmerge.lookahead_off))',{resources:()=>lower})
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[bars.map(b=>b.close*10),bars.map(b=>b.close*10+2)])
})
test('v4 security exposes a developing higher-timeframe bar only with gaps off',async()=>{
  const before=bars.slice(0,5), current={...bars[5],forming:true}
  const snapshots=[21,22,23]
  let fetches=0
  const resources=()=>[
    {...bars[0],close:11,closeTime:bars[4].closeTime},
    {...bars[5],close:snapshots[fetches++],closeTime:bars[7].closeTime,forming:true},
  ]
  const program='//@version=4\nstudy("Developing weekly close")\nplot(security("TPEX:1234","W",close))\nplot(security("TPEX:1234","W",close,gaps=barmerge.gaps_on))'
  const {frames}=await run(program,{resources,options:{mode:'live',bars:[...before,current]},
    updates:[[...before,{...current,close:15}],[...before,{...current,close:16}]]})
  assert.equal(fetches,3)
  assert.deepEqual(frames.map(m=>m.series.map(s=>s.points.at(-1).value)),[[21,null],[22,null],[23,null]])
})
test('named pyramided entries each reserve and fill their own fixed exit quantity',async()=>{
  const source=`//@version=6
strategy("Lot brackets", pyramiding=2)
if bar_index == 0
    strategy.entry("buy", strategy.long, qty=3)
if bar_index == 1
    strategy.entry("buy", strategy.long, qty=2)
if bar_index == 2
    strategy.exit("reserve", "buy", qty=1, limit=1000)
    strategy.exit("target", "buy", qty=2, limit=4)
plot(strategy.position_size)`
  const {model,context}=await run(source)
  assert.deepEqual(values(model),[0,3,5,2,2,2,2,2])
  assert.deepEqual(context.trades.filter(t=>t.exit).map(t=>[t.entry.time,t.exit.time,t.qty]),
    [[bars[1].time,bars[3].time,2],[bars[1].time,bars[3].time,1]])
})
for(const atClose of [false,true])test('one unscoped partial exit persists for later entries, process_orders_on_close='+atClose,async()=>{
  const source=`//@version=6
strategy("Persistent bracket", pyramiding=3, process_orders_on_close=${atClose})
if bar_index == 0
    strategy.entry("initial", strategy.long, qty=2)
if bar_index == 1
    strategy.exit("partial", qty=1, limit=1)
if bar_index == 3
    strategy.entry("additional", strategy.long, qty=2)
if bar_index == 5
    strategy.close_all()
if bar_index == 6
    strategy.entry("new position", strategy.long, qty=2)
plot(strategy.position_size)`
  const {model,context}=await run(source)
  assert.equal(values(model)[5],2)
  assert.equal(values(model)[7],2)
  assert.equal(context.trades.filter(t=>t.exit&&t.exit.time<bars[5].time).length,2)
})
test('a scoped exit applies to earlier pending entries but excludes subsequent entry orders with the same ID',async()=>{
  const source=`//@version=6
strategy("Order placement cutoff", pyramiding=3)
if bar_index == 0
    strategy.entry("buy", strategy.long, qty=2)
if bar_index == 1
    strategy.entry("buy", strategy.long, qty=2, stop=4)
    strategy.exit("target", "buy", qty=1, limit=7)
if bar_index == 3
    strategy.entry("buy", strategy.long, qty=2)
plot(strategy.position_size)`
  const {model}=await run(source)
  assert.equal(values(model)[4],6)
  assert.equal(values(model)[6],4)
})
test('original TradingView v5 default pyramiding, reversal and order fills',async()=>{
  const fixture=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-strategy.json',import.meta.url),'utf8'))
  const source=readFileSync(new URL('../../testdata/pine-tv-strategy.pine',import.meta.url),'utf8')
  const prices=fixture.bars.map(([time,open,high,low,close,volume])=>({time,closeTime:time+day,open,high,low,close,volume}))
  const {context}=await run(source,{options:{bars:prices,market:{symbol:'BINANCE:BTCUSDT',timeframe:'1D',
    symbolInfo:{ticker:'BTCUSDT',tickerid:'BINANCE:BTCUSDT',prefix:'BINANCE',currency:'USDT',type:'crypto',timezone:'Etc/UTC',session:'24x7',mintick:0.01,pointvalue:1}}}})
  const trades=context.trades.map(trade=>[prices.findIndex(p=>p.time===trade.entry.time),prices.findIndex(p=>p.time===trade.exit.time),
    trade.entry.price,trade.exit.price,trade.side==='long'?trade.qty:-trade.qty,Number(trade.pnl.toFixed(6))])
  assert.deepEqual(trades,fixture.trades)
  for(let i=0;i<prices.length;i++){
    const held=trades.filter(([entry,exit])=>entry<=i&&i<exit).reduce((sum,t)=>sum+t[4],0)
    const realized=trades.filter(t=>t[1]<=i).reduce((sum,t)=>sum+t[5],0)
    assert.equal(held,fixture.position[i],'position on bar '+i)
    assert.ok(Math.abs(realized-fixture.netprofit[i])<1e-7,'net profit on bar '+i)
  }
})
for(const version of [4,5,6])test('Pine v'+version+' HMA lines match TradingView reference bars',async()=>{
  const modern=version>=5,hma=modern?'ta.hma':'hma'
  const source='//@version='+version+'\n'+(modern?'indicator':'study')+'("HMA oracle")\nplot('+hma+'(close,8))\nplot('+hma+'(close,21))'
  const referenceBars=reference.bars.map(([time,open,high,low,close,volume])=>({time,closeTime:time+day,open,high,low,close,volume}))
  const {model}=await run(source,{options:{bars:referenceBars}})
  for(const [index,length] of [8,21].entries()){
    // The TV capture was already warm at bar zero. Beyond this prefix both
    // engines have every input used by WMA(WMA(source,n),floor(sqrt(n))).
    const warm=length+Math.floor(Math.sqrt(length))-2
    const points=model.series[index].points
    assert.equal(points.length,100)
    assert.ok(points.slice(0,warm).every(p=>p.value===null))
    for(let i=warm;i<points.length;i++){
      const expected=reference.tv[version]['hma'+length][i]
      assert.ok(typeof points[i].value==='number'&&Math.abs(expected-points[i].value)<1e-7,
        'v'+version+' HMA'+length+' bar '+i+' ('+expected+' vs '+points[i].value+')')
    }
  }
})
for(const version of [1,2,3,4,5,6])test('original Pine v'+version+' calculates each SMA bar',async()=>{
  const modern=version>=5
  // A markerless original exercises v1's official default.
  const script=(version===1?'':'//@version='+version+'\n')+(modern?'indicator':'study')+'("SMA",overlay=true)\nplot('+(modern?'ta.sma':'sma')+'(close,2))'
  const {model}=await run(script)
  assert.equal(model.overlay,true)
  assert.deepEqual(values(model),[null,1.5,2.5,3.5,4.5,5.5,6.5,7.5])
})
test('exact session close is passed through to Pine',async()=>{
  const custom=bars.map((b,i)=>({...b,closeTime:b.time+(3+i)*60000}))
  const {model}=await run('//@version=6\nindicator("Closing time")\nplot(time_close)',{options:{bars:custom}})
  assert.deepEqual(values(model),custom.map(b=>b.closeTime))
})
test('a conditional SMA warms up from the bars on which that call executes',async()=>{
  const {model} = await run('//@version=5\nindicator("Local history")\nplot(bar_index >= 2 and bar_index % 2 == 0 ? ta.sma(close, 2) : na)')
  assert.deepEqual(values(model),[null,null,null,null,4,null,6,null])
})
test('versioned imports resolve to the account library',async()=>{
  const {model}=await run('//@version=6\nimport test/scale/2 as lib\nindicator("Imported")\nplot(lib.twice(close))',{
    resources:(kind,args)=>{assert.equal(kind,'library');assert.deepEqual(args,['test','scale',2]);return '//@version=6\nlibrary("scale")\nexport twice(float x) => x * 2'}
  })
  assert.deepEqual(values(model),bars.map(b=>b.close*2))
})
test('an imported TRIX function may use the ta alias',async()=>{
  const {model}=await run('//@version=6\nimport test/stock/2 as ta\nindicator("Imported TRIX")\nplot(ta.trix(close))',{
    resources:(kind,args)=>{
      assert.equal(kind,'library')
      assert.deepEqual(args,['test','stock',2])
      return '//@version=6\nlibrary("stock")\nexport trix(float x) => x * 3'
    }
  })
  assert.deepEqual(values(model),bars.map(b=>b.close*3))
})
test('the stock price logarithm retains binary64 precision across exponent boundaries',()=>{
  for(const [x,expected] of [[1,0],[2445,7.801800401908973],[2**-1022,-708.3964185322641],
    [Number.MIN_VALUE,-744.4400719213812],[Number.MAX_VALUE,709.782712893384],
    [1+Number.EPSILON,2.2204460492503128e-16],[1-Number.EPSILON/2,-1.1102230246251565e-16]]){
    assert.equal(pineLog(x),expected,String(x))
  }
  for(const value of [0,-1,Infinity,NaN])assert.ok(Number.isNaN(pineLog(value)))
})
test('Pine v4 draws original line and label coordinates and table contents',async()=>{
  const {model}=await run('//@version=4\nstudy("Drawings",overlay=true)\nvar t = table.new(position.top_right,2,1)\nif barstate.islast\n    table.cell(t,1,0,"Last")\n    label.new(bar_index, close, "Price")\n    line.new(bar_index-1,low,bar_index,high)')
  assert.deepEqual([model.lines[0].x1,model.lines[0].x2,model.lines[0].y2],[6,7,9])
  assert.deepEqual([model.labels[0].x,model.labels[0].y,model.labels[0].text],[7,8,'Price'])
  assert.equal(model.tables[0].cells[0][1].text,'Last')
})
test('Pine v4 handles historical, revised forming and closing updates',async()=>{
  const current=[...bars.slice(0,-1),{...bars.at(-1),forming:true}]
  const revised=[...bars.slice(0,-1),{...bars.at(-1),close:8.5,forming:true}]
  const final=[...bars.slice(0,-1),{...revised.at(-1),forming:false}]
  const {frames}=await run('//@version=4\nstudy("Live")\nplot(barstate.isconfirmed ? close : -close)',{
    options:{mode:'live',bars:current},updates:[revised,final]})
  assert.deepEqual(frames.map(frame=>values(frame).at(-1)),[-8,-8.5,8.5])
})
test('a pending loop initializer rolls back until a var value is committed',async()=>{
  const history=bars.slice(0,2),opening={...bars[2],forming:true}
  const first={...opening,close:4},second={...opening,high:5,close:5}
  const source=`//@version=6
indicator("Persistent loop on a forming bar")
var float watched = while close > open
    close
varip float intrabar = while close > open
    close
plot(watched)
plot(intrabar)`
  const {frames}=await run(source,{options:{mode:'live',bars:[...history,opening]},
    updates:[[...history,first],[...history,second],[...history,{...second,forming:false}]]})
  assert.deepEqual(frames.map(frame=>frame.series.map(series=>series.points.at(-1).value)),[
    [null,null],[4,4],[5,4],[5,4],
  ])
})
test('fixnan drops a provisional value when the closing tick skips its call',async()=>{
  const first={...bars[0],forming:false}
  const partial={...bars[1],high:12,close:12,forming:true}
  const closing={...partial,close:9,forming:false}
  const next={...bars[2],forming:true}
  for(const version of [5,6]){
    const {frames}=await run(`//@version=${version}
indicator("Fixnan rollback")
float source = bar_index == 0 ? 5.0 : bar_index == 1 ? 12.0 : na
plot(bar_index != 1 or close > 10 ? fixnan(source) : na)`,{
      options:{mode:'live',bars:[first,partial]},updates:[[first,closing],[first,closing,next]],
    })
    assert.deepEqual(frames.map(values),[[5,12],[5,null],[5,null,5]])
  }
})

test('confirmed market-close and forming bars have distinct Pine v6 states',async()=>{
  const script='//@version=6\nindicator("States")\nplot(barstate.ishistory ? 1 : 0)\nplot(barstate.islastconfirmedhistory ? 1 : 0)\nplot(barstate.isconfirmed ? 1 : 0)'
  for(const forming of [false,true]){
    const {model}=await run(script,{options:{bars:[...bars.slice(0,-1),{...bars.at(-1),forming}]}})
    const first=Array(7).fill(1),last=forming?0:1
    assert.deepEqual(values(model),[...first,last])
    assert.deepEqual(model.series[1].points.map(p=>p.value),[...Array(6).fill(0),forming?1:0,last])
    assert.deepEqual(model.series[2].points.map(p=>p.value),[...first,last])
  }
})
test('Pine v6 live revises the forming bar and observes a close-only change',async()=>{
  const minute=Math.floor(Date.now()/60_000)*60_000
  const history=bars.map((bar,i)=>({...bar,time:minute-(7-i)*60_000,closeTime:minute-(6-i)*60_000,forming:i===7}))
  const revised=[...history.slice(0,-1),{...history.at(-1),close:8.5}]
  const final=[...revised.slice(0,-1),{...revised.at(-1),forming:false}]
  const {frames}=await run('//@version=6\nindicator("Live")\nplot(barstate.isconfirmed ? close : -close)',{
    options:{mode:'live',bars:history,market:{symbol:'TWSE:2330',timeframe:'1'}},updates:[revised,final]})
  assert.deepEqual(frames.map(frame=>values(frame).at(-1)),[-8,-8.5,8.5],JSON.stringify(frames.map(values)))
})
test('a discarded live call does not advance Pine function argument history',async()=>{
  const minute=Math.floor(Date.now()/60_000)*60_000
  const base=bars.slice(0,5).map((bar,i)=>({...bar,time:minute+(i-2)*60_000,closeTime:minute+(i-1)*60_000}))
  const historical=[{...base[0],open:31,high:32,close:31},base[1]]
  const forming={...base[2],open:32,high:34,close:32,forming:true}
  const skipped={...forming,close:3}
  const committed=[...historical,{...skipped,forming:false}]
  const next={...base[3],open:35,high:38,close:35,forming:true}
  const revised={...next,close:37,forming:false}
  const tail={...base[4],open:40,high:41,close:40,forming:true}
  for(const version of [5,6]){
    const source=`//@version=${version}
indicator("Conditional call history")
previous(series float value) => [value[1], bar_index[1] - bar_index]
[price, offset] = if close > 30
    previous(close)
else
    [float(na), int(na)]
plot(price)
plot(offset)`
    const {frames}=await run(source,{options:{mode:'live',bars:[...historical,forming],market:{symbol:'TWSE:2330',timeframe:'1'}},
      updates:[[...historical,skipped],committed,[...committed,next],[...committed,revised],[...committed,revised,tail]]})
    assert.deepEqual(frames.map(frame=>frame.series.map(series=>series.points.at(-1).value)),
      [[31,-2],[null,null],[null,null],[31,-3],[31,-3],[37,-1]],`v${version}`)
  }
})
test('financial and gross dividend samples align on event and carry-forward bars',async()=>{
  const observed=[]
  const {model}=await run('//@version=6\nindicator("data")\nplot(request.financial("TWSE:2330", "TOTAL_REVENUE", "FQ"))\nplot(request.dividends("TWSE:2330", dividends.gross, gaps=barmerge.gaps_on))',{
    resources:(kind,args)=>{assert.equal(kind,'events');observed.push(args);return [{time:bars[2].time,value:7}]}
  })
  assert.deepEqual(observed,[['financial','TWSE:2330','TOTAL_REVENUE','FQ'],['dividends','TWSE:2330','gross',undefined]])
  assert.deepEqual(values(model),[null,null,7,7,7,7,7,7])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[null,null,7,null,null,null,null,null])
})

test('a filed FH update lands on each host chart’s available bar at year end',async()=>{
  const file=name=>readFileSync(new URL('../../testdata/'+name,import.meta.url))
  const native=JSON.parse(file('pine-tv-taiwan-fh-source-calendar-20261203.json'))
  const site=JSON.parse(file('pine-site-taiwan-fh-source-calendar-20261203.json'))
  const logs=JSON.parse(gunzipSync(file(native.exports.file)))
  const queries=JSON.parse(gunzipSync(file(site.api.file)))
  const equity=queries.find(q=>q.ticker==='TWSE:2317' && q.field==='TOTAL_EQUITY' && q.end===native.through)
  const {messagesFromCSV}=await import('./browser/pine-logs.cjs')
  // Isolate the two direct financial expressions. The source also probes a
  // FUND symbol, a peer equity and lower-timeframe arrays in separate columns.
  const program=file(native.sources.HFY.file).toString('utf8').split(/\r?\n/).filter(line=>
    /^(?:\/\/@version|indicator\(|carried = |updated = |plot\()/.test(line)).join('\n')
  let compared=0
  for(const capture of native.captures.filter(c=>c.tag==='HFY')){
    const rows=messagesFromCSV(logs[capture.csv_sha256]).map(message=>message.split('|'))
    const candles=rows.map(row=>Object.fromEntries(['time','closeTime','open','high','low','close','volume'].map((key,i)=>[key,Number(row[5+i])])))
    const {model}=await run(program,{resources:(kind,args)=>{
      assert.equal(kind,'events')
      assert.deepEqual(args,['financial',equity.ticker,equity.field,equity.period])
      return equity.body
    },options:{bars:candles,market:{symbol:capture.chart,timeframe:capture.timeframe}}})
    for(let i=0;i<rows.length;i++){
      // The export starts inside the chart's history. A carried value on
      // its first row has no preceding host close in this isolated window.
      if(i===0 && rows[i][13]==='NaN')continue
      for(let j=0;j<2;j++){
        const expected=rows[i][12+j]
        assert.equal(model.series[j].points[i].value,expected==='NaN'?null:Number(expected),[capture.chart,capture.timeframe,candles[i].time,j].join(' '))
        compared++
      }
    }
  }
  assert.equal(compared,124)
})
test('v6 financial history changes at one nominal day when the user edits the calculation window',async()=>{
  const hour=3_600_000, ratio=2.58413838372454
  const candles=Array.from({length:25},(_,i)=>({...bars[0],time:open+i*hour,closeTime:open+(i+1)*hour}))
  const source='//@version=6\nindicator("Financial window", calc_bars_count=23)\n'+
    'plot(request.financial("TWSE:2330","CURRENT_RATIO","FQ"))\n'+
    'plot(request.financial("TWSE:2330","CURRENT_RATIO","FQ",gaps=barmerge.gaps_on))'
  const options={bars:candles,market:{symbol:'TWSE:2330',timeframe:'60'}}
  const resources=()=>({unit:'ratio',items:[{time:open-hour,value:ratio}]})
  const {frames}=await run(source,{options,resources,updates:[24,23].map(n=>({kind:'update',inputs:{'@pine/calc_bars_count':n}}))})
  assert.deepEqual(frames.map(values),[Array(23).fill(null),Array(24).fill(ratio),Array(23).fill(null)])
  assert.deepEqual(frames[1].series[1].points.map(p=>p.value),[ratio,...Array(23).fill(null)])
  await assert.rejects(run(source,{options,resources:()=>{throw Object.assign(Error('unavailable field'),{status:422})}}),/unavailable field/)
})
test('v6 weekly financial precision is applied before arithmetic',async()=>{
  const ratio=2.58413838372454
  const source='//@version=6\nindicator("Financial precision")\n'+
    'plot((request.financial("TWSE:2330","CURRENT_RATIO","FQ")-2.58413838)*1000000000000)\n'+
    'plot((2.58413838372454-2.58413838)*1000000000000)'
  const resources=()=>({unit:'ratio',items:[{time:open-1,value:ratio}]})
  for(const tf of ['1D','1W','1M']){
    const {model}=await run(source,{resources,options:{market:{symbol:'2330',timeframe:tf}}})
    const residual=(ratio-2.58413838)*1e12
    assert.deepEqual(model.series.map(s=>s.points.at(-1).value),[tf==='1D'?residual:0,residual])
  }
})
for(const version of [5,6])test('v'+version+' resolves company event fields beside same-name user variables',async()=>{
  const {model}=await run('//@version='+version+'\nindicator("Corporate events")\n'+
    'float earnings = request.earnings(syminfo.tickerid, earnings.actual)\n'+
    'float dividends = request.dividends(syminfo.tickerid, dividends.gross)\n'+
    'float splits = request.splits(syminfo.tickerid, splits.numerator)\n'+
    'plot(earnings + dividends + splits)\nplot(request.earnings(syminfo.tickerid, earnings.estimate))',{
    resources:(kind,[fn,symbol,field])=>{
      assert.equal(kind,'events')
      assert.equal(symbol,'TWSE:2330')
      const data={'earnings.actual':2,'dividends.gross':1,'splits.numerator':3,'earnings.estimate':4}
      const value=data[fn+'.'+field]
      assert.ok(Number.isFinite(value))
      return [{time:bars[1].time,value}]
    },
  })
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    bars.map((_,i)=>i?6:null),bars.map((_,i)=>i?4:null),
  ])
})
test('corporate event barmerge aligns historical session open, confirmation, and after-hours disclosures',async()=>{
  const hour=3600_000
  const starts=[open,open+hour,open+2*hour,open+day,open+day+hour,open+day+2*hour]
  const candles=starts.map(time=>({...bars[0],time,closeTime:time+hour}))
  const dataset={unit:'TWD/share',items:[
    {time:open+hour,openTime:open,closeTime:open+3*hour,availableAt:open+hour,value:4},
    {time:open+8*hour,value:6},
  ]}
  for(const version of [5,6]){
    const {model}=await run('//@version='+version+'\nindicator("Dividends")\n'+
      ['on','off'].flatMap(look=>['on','off'].map(gap=>
        'plot(request.dividends("TWSE:2330", dividends.gross, gaps=barmerge.gaps_'+gap+', lookahead=barmerge.lookahead_'+look+'))')).join('\n'),
      {resources:()=>dataset,options:{bars:candles,market:{symbol:'TWSE:2330',timeframe:'60'}}})
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
      [4,null,null,6,null,null],[4,4,4,6,6,6],
      [null,null,4,6,null,null],[null,null,4,6,6,6],
    ])
  }
})
test('Pine company events select the first or last intrabar and keep later revisions on their publication day',async()=>{
  const week=7*day
  const candles=[0,1,2].map(i=>({...bars[0],time:open+i*week,closeTime:open+i*week+5*day}))
  const points=[{time:open+day,value:2},{time:open+2*day,value:3},
    {time:open+week+day,openTime:open+2*day,closeTime:open+3*day,availableAt:open+week+day,value:4}]
  const source='//@version=6\nindicator("Weekly actions")\n'+[
    'plot(request.splits("TWSE:2330",splits.numerator,barmerge.gaps_on,barmerge.lookahead_on))',
    'plot(request.earnings("TWSE:2330",earnings.estimate,barmerge.gaps_on,barmerge.lookahead_off))',
    'plot(request.splits("TWSE:2330",splits.numerator,barmerge.gaps_off,barmerge.lookahead_on))'].join('\n')
  const {model}=await run(source,{resources:()=>points,options:{bars:candles,market:{symbol:'TWSE:2330',timeframe:'1W'}}})
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[[2,4,null],[3,4,null],[2,4,4]])
})
test('the forming chart bar uses only published event information for either lookahead setting',async()=>{
  const minute=60_000,now=Date.now(),start=now-minute/2
  const candles=[{...bars[0],time:start-minute,closeTime:start},{...bars[1],time:start,closeTime:start+minute,forming:true}]
  const source='//@version=6\nindicator("Live earnings")\n'+['on','off'].map(look=>
    'plot(request.earnings("TWSE:2330",earnings.actual,lookahead=barmerge.lookahead_'+look+'))').join('\n')
  const {model}=await run(source,{options:{bars:candles,market:{symbol:'TWSE:2330',timeframe:'1'}},resources:()=>[
    {time:start+1,openTime:start,closeTime:start+10*minute,availableAt:start+1,value:4},
    {time:start+minute-1,value:9},
  ]})
  assert.deepEqual(model.series.map(s=>s.points.at(-1).value),[4,4])
})
test('backend coverage errors cannot become a missing numeric sample',async()=>{
  await assert.rejects(run('//@version=6\nindicator("data")\nplot(request.financial("TWSE:2330","MISSING_FIELD","FQ",ignore_invalid_symbol=true))',{
    resources:()=>{throw Object.assign(Error('欄位尚未對照'),{status:422})}
  }),/欄位尚未對照/)
})
test('security ignores missing tickers only, preserving provider and expression failures',async()=>{
  for(const fn of ['security','security_lower_tf']){
    const source='//@version=6\nindicator("invalid")\nresult=request.'+fn+'("TPEX:9999","1",close,ignore_invalid_symbol=true)\nplot(na(result) ? 1 : 0)'
    const rejectWith=status=>()=>{throw Object.assign(Error('market data '+status),{status})}
    const {model}=await run(source,{resources:rejectWith(404)})
    assert.deepEqual(values(model),Array(8).fill(1),fn)
    await assert.rejects(run(source,{resources:rejectWith(422)}),/market data 422/)
  }
})
test('company currency conversion uses the source unit and daily FX pair',async()=>{
  const seen=[]
  const script='//@version=6\nindicator("Currency")\nplot(request.earnings("NYSE:IBM",earnings.actual,currency="TWD"))\nplot(request.financial("NYSE:IBM","EMPLOYEES","FY",currency="TWD"))\nplot(request.earnings("NYSE:IBM",earnings.actual,currency="USD"))'
  const {model}=await run(script,{resources:(_,[kind,symbol,field])=>{
    seen.push([kind,symbol,field])
    if(kind==='currency_rate')return {unit:'TWD/USD',items:[{time:bars[0].time,value:30},{time:bars[4].time,value:32}]}
    return {unit:kind==='earnings'?'USD/share':'employees',items:[{time:bars[2].time,value:5}]}
  }})
  assert.deepEqual(seen.filter(x=>x[0]==='currency_rate'),[['currency_rate','USD','TWD']])
  assert.deepEqual(values(model),[null,null,150,150,160,160,160,160])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[null,null,5,5,5,5,5,5])
  assert.deepEqual(model.series[2].points.map(p=>p.value),[null,null,5,5,5,5,5,5])
})
test('requested price conversion keeps missing FX data distinct from a missing symbol',async()=>{
  for(const name of ['security','security_lower_tf']){
    const call='request.'+name+'("", "", close, ignore_invalid_symbol=true, currency="USD")'
    const result=name==='security'?call:'array.last('+call+')'
    const source='//@version=6\nindicator("Requested FX availability")\nplot('+result+')\nplot(close)'
    const resources=(resource,args)=>{
      assert.equal(resource,'events')
      assert.deepEqual(args,['currency_rate','TWD','USD',undefined])
      return {unit:'USD/TWD',items:[]}
    }
    const {model}=await run(source,{resources})
    assert.deepEqual(values(model),bars.map(()=>null))
    assert.deepEqual(model.series[1].points.map(point=>point.value),bars.map(bar=>bar.close))
    await assert.rejects(run(source,{resources:()=>{
      throw Object.assign(Error('幣別來源尚未登錄'),{status:422})
    }}),/幣別來源尚未登錄/)
  }
})
test('Pine currency requests distinguish an invalid code from an unregistered pair',async()=>{
  const file='//@version=6\nindicator("Rate status")\nplot(request.currency_rate("", "USD", ignore_invalid_currency=true))'
  const market={symbol:'BINANCE:BTCUSDT',timeframe:'1D',symbolInfo:{tickerid:'BINANCE:BTCUSDT',currency:'USDT',session:'24x7',timezone:'Etc/UTC'}}
  const resources=status=>(resource,args)=>{
    assert.equal(resource,'events')
    assert.deepEqual(args,['currency_rate','USDT','USD',undefined])
    if(status)throw Object.assign(Error('FX source status '+status),{status})
    return {unit:'USD/USDT',items:[{time:bars[0].time,value:0.999}]}
  }
  const options={market}
  assert.deepEqual(values((await run(file,{options,resources:resources(0)})).model),Array(8).fill(0.999))
  assert.deepEqual(values((await run(file,{options,resources:resources(404)})).model),Array(8).fill(null))
  await assert.rejects(run(file,{options,resources:resources(422)}),/FX source status 422/)
  await assert.rejects(run(file.replace('ignore_invalid_currency=true','false'),{options,resources:resources(404)}),/FX source status 404/)
})
test('economic, cross-currency, split and earnings requests use their own keys and points',async()=>{
  const expected={economic:['US','GDP',10],currency_rate:['USD','TWD',31],splits:['TWSE:2330','numerator',2],earnings:['TWSE:2330','actual',8]}
  const {model}=await run('//@version=6\nindicator("Sources")\nplot(request.economic("US","GDP"))\nplot(request.currency_rate("USD","TWD"))\nplot(request.splits("TWSE:2330",splits.numerator))\nplot(request.earnings("TWSE:2330",earnings.actual))',{
    resources:(resource,[kind,symbol,field])=>{
      assert.equal(resource,'events');assert.deepEqual([symbol,field],expected[kind].slice(0,2))
      return [{time:bars[2].time,value:expected[kind][2]}]
    }
  })
  for(const [i,row] of Object.values(expected).entries())assert.deepEqual(model.series[i].points.map(p=>p.value),[null,null,...Array(6).fill(row[2])])
})
test('a later economic revision to an older observation does not replace a newer value on a live bar',async()=>{
  const source='//@version=6\nindicator("Economic revision")\nplot(request.economic("TW","INTR"))\nplot(request.economic("TW","INTR",gaps=barmerge.gaps_on))'
  const {model}=await run(source,{
    options:{bars:[...bars.slice(0,-1),{...bars.at(-1),forming:true}]},
    resources:()=>[
      {time:bars[2].time,availableAt:bars[7].time,value:2},
      {time:bars[4].time,availableAt:bars[5].time,value:4},
    ],
  })
  assert.deepEqual(values(model),[null,null,2,2,4,4,4,4])
  assert.deepEqual(model.series[1].points.map(({value})=>value),[null,null,2,null,4,null,null,null])
})
test('request.quandl selects the requested dataset column with gaps',async()=>{
  const {model}=await run('//@version=5\nindicator("Quandl")\nplot(request.quandl("BCHAIN/HRATE",barmerge.gaps_on,1))',{
    resources:(kind,args)=>{assert.equal(kind,'events');assert.deepEqual(args,['quandl','BCHAIN/HRATE','1',undefined]);return [{time:bars[1].time,value:17}]}
  })
  assert.deepEqual(values(model),[null,17,null,null,null,null,null,null])
})
test('request.seed evaluates history in the selected EOD feed, preserving Pine gaps',async()=>{
  const start=Date.UTC(2025,1,3),daily=bars.map((b,i)=>({...b,time:start+i*day,closeTime:start+(i+1)*day}))
  const {model}=await run('//@version=6\nindicator("Seeds")\nf() => ta.sma(close,2)\nplot(request.seed(source="seed_demo",symbol="SERIES",expression=f()))',{
    options:{bars:daily},resources:(kind,args)=>{
      assert.equal(kind,'seed');assert.deepEqual(args,['seed_demo','SERIES'])
      return [0,1,3,4,5,6,7].map((i,j)=>({openTime:daily[i].time,closeTime:daily[i].closeTime,availableAt:daily[i].time,open:30+j,low:30+j,high:30+j,close:30+j,volume:10}))
    }
  })
  assert.deepEqual(values(model),[null,30.5,null,31.5,32.5,33.5,34.5,35.5])
})
test('delayed Seeds publish to the chart after their source time with series history intact',async()=>{
  const start=Date.UTC(2025,1,3),daily=bars.map((b,i)=>({...b,time:start+i*day,closeTime:start+(i+1)*day}))
  const source='//@version=6\nindicator("Delayed")\n[x,t]=request.seed("seed_demo","SERIES",[ta.sma(close,2),time])\nplot(x)\nplot(t)'
  const {model}=await run(source,{options:{bars:daily},resources:()=>[0,1,2,4].map(i=>({
    openTime:daily[i].time,closeTime:daily[i].closeTime,availableAt:daily[i===1?3:i].time+3600_000,
    open:10+i,high:10+i,low:10+i,close:10+i,volume:1
  }))})
  assert.deepEqual(values(model),[null,null,null,11.5,13,null,null,null])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[daily[0].time,null,null,daily[2].time,daily[4].time,null,null,null])
})
for(const [version,override] of [[6,''],[5,',dynamic_requests=true']])test('Pine '+version+' nested security calculates the inner foreign SMA independently',async()=>{
  const source='//@version='+version+'\nindicator("Nested"'+override+')\ninner=request.security("TPEX:6488","1D",ta.sma(close,2))\nplot(request.security("TWSE:2317","1D",close+inner))'
  const {model}=await run(source,{resources:(kind,[ticker])=>{
    assert.equal(kind,'bars')
    const offset=ticker==='TPEX:6488'?100:ticker==='TWSE:2317'?50:null
    assert.notEqual(offset,null)
    return bars.map(b=>({...b,open:b.open+offset,high:b.high+offset,low:b.low+offset,close:b.close+offset}))
  }})
  assert.deepEqual(values(model),[null,153.5,155.5,157.5,159.5,161.5,163.5,165.5])
})
test('empty contexts inherit an outer request only in dynamic mode',async()=>{
  for (const [version,flag,offset] of [[5,'',0],[6,',dynamic_requests=false',0],[6,'',50]]) {
    const source='//@version='+version+'\nindicator("inherit"'+flag+')\ninner=request.security("","",close)\nplot(request.security("TWSE:2317","1D",inner))'
    const {model}=await run(source,{resources:(_,[ticker])=>{
      assert.ok(['TWSE:2330','TWSE:2317'].includes(ticker),ticker)
      const delta=ticker==='TWSE:2317'?50:0
      return bars.map(b=>({...b,close:b.close+delta}))
    }})
    assert.deepEqual(values(model),bars.map(b=>b.close+offset),'v'+version+flag)
  }
})
test('dynamic requests cannot open a new feed on the first real-time tick',async()=>{
  const source='//@version=6\nindicator("Live requests")\nsym=barstate.isrealtime ? "TWSE:2317" : "TWSE:2330"\nplot(request.security(sym,"1D",close))'
  const prices=[...bars.slice(0,-1),{...bars.at(-1),forming:true}]
  await assert.rejects(run(source,{options:{bars:prices},resources:()=>bars}),/歷史 K 棒已存取/)
})

test('dynamic event requests can use a historically loaded dataset on a forming bar',async()=>{
  for(const version of [5,6]){
    const flags=version===5?', dynamic_requests=true':''
    const source=`//@version=${version}
indicator("Dynamic events"${flags})
string field = bar_index % 2 == 0 ? "GDP" : "CPI"
plot(request.economic("US", barstate.isrealtime ? "GDP" : field))`
    const prices=[...bars.slice(0,-1),{...bars.at(-1),forming:true}]
    const queries=[]
    const resources=(kind,[request,country,field])=>{
      assert.deepEqual([kind,request,country],['events','economic','US'])
      queries.push(field)
      return [{time:bars[0].time,value:field==='GDP'?12:26}]
    }
    const {model}=await run(source,{options:{bars:prices},resources})
    assert.deepEqual(values(model),[12,26,12,26,12,26,12,12])
    assert.deepEqual(queries,['GDP','CPI'])
    queries.length=0
    await assert.rejects(run(source.replace('isrealtime ? "GDP"','isrealtime ? "IR"'),{options:{bars:prices},resources}),
      /歷史 K 棒已存取/)
    assert.deepEqual(queries,['GDP','CPI'])
  }
})

test('dynamic requests separate loop-dependent context arguments from the requested expression',async()=>{
  for(const version of [5,6]){
    const flags=version===5?', dynamic_requests=true':''
    const header='//@version='+version+'\nindicator("Request expressions"'+flags+')\n'
    const scope='\nfor [i, tf] in array.from("D", "D")\n'
    const script=header+`select(int offset) => [offset, close]
float total = 0.0`+scope+`    [_, value] = select(i)
    total += request.security("", tf, value)
plot(total)`
    assert.deepEqual(values((await run(script)).model),bars.map(bar=>2*bar.close))
    const weighted=script.replace('tf, value','tf, value * (10 - i)')
    await assert.rejects(run(weighted),/expression 不能依賴迴圈變數 i/)
    const derived=script.replace('    total +=','    weight = 10 - i\n    total +=').replace('tf, value','tf, value * weight')
    await assert.rejects(run(derived),/expression 不能依賴迴圈變數 i/)
    const indirect=header+`sample(int weight) => request.security("", "", close * weight)
float total = 0.0`+scope+`    total += sample(i)
plot(total)`
    await assert.rejects(run(indirect),/expression 不能依賴迴圈變數 i/)
    const mutable=header+`float total = 0.0
int n = 0
while n < 2
    n += 1
    intrabars = request.security_lower_tf("", "", expression=close * n)
    total += intrabars.first()
plot(total)`
    await assert.rejects(run(mutable),/expression 不能依賴迴圈變數 n/)
  }
})

test('the non-dynamic request rules preserve v5 wrappers and reject v6 conditional activation',async()=>{
  const declaration='\nconst bool disabled = not true\nindicator("Fixed requests", dynamic_requests=disabled)\n'
  const wrapped=`sample() => request.security("", "", close)
alias() => sample()
float value = 0.0
if bar_index > 1
    value := alias()
plot(value)`
  assert.deepEqual(values((await run('//@version=5'+declaration+wrapped)).model),[0,0,3,4,5,6,7,8])
  await assert.rejects(run('//@version=6'+declaration+wrapped),/局部呼叫需要 dynamic_requests=true/)
  const dynamic='//@version=6'+declaration.replace('dynamic_requests=disabled','dynamic_requests=true')+wrapped
  assert.deepEqual(values((await run(dynamic)).model),[0,0,3,4,5,6,7,8])
  const lazy='sample() => request.security("", "", close)\nplot(bar_index > 1 ? sample() : 0)'
  await assert.rejects(run('//@version=6'+declaration+lazy),/局部呼叫需要 dynamic_requests=true/)
  const direct='value = if bar_index > 1\n    request.security("", "", close)\nelse\n    0\nplot(value)'
  await assert.rejects(run('//@version=5'+declaration+direct),/局部呼叫需要 dynamic_requests=true/)
  const dataset='float value = 0\nif barstate.islast\n    value := request.economic("US", "GDP")\nplot(value)'
  await assert.rejects(run('//@version=5'+declaration+dataset),/request\.economic.*局部呼叫/)
})

test('a non-dynamic request context needs simple arguments even when a series value stays unchanged',async()=>{
  const header='indicator("Fixed dataset", dynamic_requests=false)\n'
  for(const version of [5,6]){
    const script='//@version='+version+'\n'+header
    const constant='simple string sym = syminfo.tickerid\nplot(request.security(symbol=sym, timeframe="", expression=close))'
    assert.deepEqual(values((await run(script+constant)).model),bars.map(bar=>bar.close))
    await assert.rejects(run(script+constant.replace('simple string','series string')),/symbol .*必須是 simple/)
    const wrapped='sample(string sym) => request.security(sym, "", close)\nplot(sample(close > 0 ? syminfo.tickerid : syminfo.tickerid))'
    await assert.rejects(run(script+wrapped),/symbol .*必須是 simple/)
    const collection='symbols = array.from(syminfo.tickerid)\nplot(request.security(symbols.first(), "", close))'
    await assert.rejects(run(script+collection),/symbol .*必須是 simple/)
  }
})

test('v6 overloads retain the argument types of nested functions, tuples and distinct generic calls',async()=>{
  const source=`//@version=6
indicator("Overload return types")
which(int x) => 1
which(float x) => 2
which(bool x) => 3
which(string x) => 4
identity(x) => x
forward(x) => which(x)
relay(x) => forward(x)
parts(float price, string labelText = "s") =>
    value = price / 2
    [price >= open, labelText, value]
[up, caption, half] = parts(price=close)
plot(relay(up) * 1000 + relay(caption) * 100 + relay(half) * 10 + relay(identity(7)))
plot(relay(identity(3) / 2) * 100 + relay(identity(3) > 2) * 10 + relay(identity("a") + "b"))
plot(relay(float(na)) * 10 + relay(int(na)))`
  const {model}=await run(source)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[3421,234,21].map(n=>bars.map(()=>n)))
})

test('v6 selects both method receivers and arguments in the three original daily stock scripts',async()=>{
  const read=name=>readFileSync(new URL('../../testdata/'+name,import.meta.url))
  const manifest=JSON.parse(read('pine-tv-taiwan-method-dispatch-20261203.json'))
  const archive=JSON.parse(gunzipSync(read(manifest.exports.file)))
  const {messagesFromCSV,pineMessages}=await import('./browser/pine-logs.cjs')
  for(const [tag,source] of Object.entries(manifest.sources)){
    const capture=manifest.captures.find(c=>c.tag===tag && c.timeframe==='1D')
    const expected=messagesFromCSV(archive[capture.csv_sha256])
    const candles=expected.map(line=>{
      const [time,closeTime,open,high,low,close,volume]=line.split('|').slice(3,10).map(Number)
      return {time,closeTime,open,high,low,close,volume}
    })
    const {model,logs}=await run(String(read(source.file)),{options:{bars:candles}})
    const actual=pineMessages(logs,new RegExp('^'+tag+'\\|')).map(line=>line.replace('|TWSE:2330|','|'+manifest.chart+'|'))
    assert.deepEqual(actual,expected,tag)
    assert.deepEqual(values(model),candles.map(c=>c.close))
  }
})

test('an imported overload uses its own named parameters and excludes private variants',async()=>{
  const library='//@version=6\nlibrary("Overloads")\n'+
    'export sample(float value, bool reset, float scale = 2.0) => reset ? 0.0 : value * scale\n'+
    'export sample(string interval, float value) => value + 100.0\n'+
    'sample(int privateValue) => privateValue + 500'
  const resources=(kind,args)=>{
    assert.equal(kind,'library')
    assert.deepEqual(args,['test','overloads',1])
    return library
  }
  for(const version of [5,6]){
    const caller=`//@version=${version}\nimport test/overloads/1 as L\nindicator("Overloads")\n`
    const {model}=await run(caller+'plot(L.sample(reset=close < 2, value=close) + L.sample("D", value=close))',{resources})
    assert.deepEqual(values(model),bars.map(bar=>100+bar.close+(bar.close<2?0:bar.close*2)))
    await assert.rejects(run(caller+'plot(L.sample(3))',{resources}),/引數無法對應任何覆載/)
  }
})

test('library request expressions cannot capture exported parameters through a private function',async()=>{
  for(const version of [5,6]){
    const caller='//@version=6\nimport test/htf/1 as htf\nindicator("Library request rules")\nplot(htf.sample("D", 2))'
    const header='//@version='+version+'\nlibrary("HTF", dynamic_requests=true)\n'
    const lib=`privateRequest(string tf, int n) => request.security("", tf, high)
export sample(string tf, int n) => privateRequest(tf, n)`
    const resources=source=>(kind,args)=>{
      assert.equal(kind,'library')
      assert.deepEqual(args,['test','htf',1])
      return source
    }
    assert.deepEqual(values((await run(caller,{resources:resources(header+lib)})).model),bars.map(bar=>bar.high))
    await assert.rejects(run(caller,{resources:resources(header+lib.replace('tf, high','tf, ta.sma(high, n)'))}),
      /Library "test\/htf\/1".*expression 不能依賴匯出函式參數 n/)
    const exported='export sample(string tf, int n) => request.security("", tf, high)'
    await assert.rejects(run(caller,{resources:resources(header.replace('dynamic_requests=true','dynamic_requests=false')+exported)}),
      /Library "test\/htf\/1".*需要 dynamic_requests=true/)
  }
})

test('native footprint reports actual buy and sell volumes on covered bars',async()=>{
  const queries=[]
  const {model}=await run('//@version=6\nindicator("Footprints")\nfootprint fp=request.footprint(1)\nplot(not na(fp) ? fp.buy_volume() : na)\nplot(not na(fp) ? fp.sell_volume() : na)',{
    resources:(kind,[symbol,timeframe])=>{
      queries.push([kind,symbol,timeframe])
      return [{openTime:bars[3].time,tick:0.01,levels:[{price:4,buyVolume:50,sellVolume:60},{price:4.01,buyVolume:70,sellVolume:30}]}]
    }
  })
  assert.ok(queries.length>0,'expected an order-flow dataset request')
  assert.ok(queries.every(([kind,symbol,timeframe])=>kind==='footprints'&&symbol==='TWSE:2330'&&['1D','D'].includes(timeframe)),JSON.stringify(queries))
  assert.deepEqual(values(model),[null,null,null,120,null,null,null,null])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[null,null,null,90,null,null,null,null])
})
for (const version of [4,6])test('Pine '+version+' strategy plots the same fills as its ledger',async()=>{
  const {model,context}=await run('//@version='+version+'\nstrategy("trade")\nif bar_index == 1\n    strategy.entry("L", strategy.long)\nif bar_index == 4\n    strategy.close("L")')
  const trade=context.trades[0]
  assert.deepEqual([trade.entry.time,trade.entry.price,trade.exit.time,trade.exit.price,trade.pnl],[bars[2].time,3,bars[5].time,6,3])
  assert.deepEqual(model.trades.map(t=>[t.time,t.price]),[[bars[2].time,3],[bars[5].time,6]])
})

function intradayBars(count,minutes,base=0) {
  return Array.from({length:count},(_,i)=>({time:open+i*minutes*60_000,closeTime:open+(i+1)*minutes*60_000,
    open:base+i+1,high:base+i+2,low:base+i,close:base+i+1,volume:100}))
}

test('static security binds each written function call to its own timeframe',async()=>{
  const chart=intradayBars(4,1)
  const makeCandle=(end,width,close)=>({time:end-width,closeTime:end,open:close,high:close,low:close,close,volume:100})
  const feeds={D:[makeCandle(open,day,31)],W:[makeCandle(open,7*day,27)]}
  for(const version of [5,6]){
    const decl=version===5?'':',dynamic_requests=false'
    const {model}=await run(`//@version=${version}
indicator("Fixed calls"${decl})
sample(tf) => request.security(syminfo.tickerid, tf, close)
through(tf) => sample(tf)
plot(through("D"))
plot(through("W"))`,{options:{bars:chart,market:{symbol:'TWSE:2330',timeframe:'1'}},
      resources(kind,[ticker,frame]){
        assert.equal(kind,'bars')
        assert.equal(ticker,'TWSE:2330')
        assert.ok(Object.hasOwn(feeds,frame))
        return feeds[frame]
      }})
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[chart.map(()=>31),chart.map(()=>27)])
  }
})

test('identical security calls share one result and retain differing request settings',async()=>{
  const feed=intradayBars(3,2,100),chart=intradayBars(6,1)
  const options={bars:chart,market:{symbol:'TWSE:2330',timeframe:'1'}}
  for(const version of [5,6]){
    const queries=[]
    const {model}=await run(`//@version=${version}
indicator("Shared gaps")
a = request.security(syminfo.tickerid, "2", close, gaps=barmerge.gaps_on)
b = request.security(expression=close, gaps=barmerge.gaps_on, symbol=syminfo.tickerid, timeframe="2")
c = request.security(syminfo.tickerid, "2", close)
plot(a)
plot(b)
plot(c)`,{options,resources(kind,[ticker,frame]){
      queries.push([kind,ticker,frame])
      return feed
    }})
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
      [null,101,null,102,null,103],
      [null,101,null,102,null,103],
      [null,101,101,102,102,103],
    ])
    assert.deepEqual(queries,Array.from({length:2},()=>['bars','TWSE:2330','2']))
  }
})

test('equivalent scalar indicator requests remain within the unique request limit',async()=>{
  const feed=intradayBars(3,2,100),chart=intradayBars(6,1)
  const options={bars:chart,market:{symbol:'TWSE:2330',timeframe:'1'}}
  const call=length=>'request.security("", "2", ta.sma(close, '+length+'))'
  const duplicates=Array.from({length:48},(_,i)=>'v'+i)
  const source=['//@version=5','indicator("Duplicate expressions")',
    ...duplicates.map(name=>name+' = '+call(2)),
    'plot('+duplicates.join(' + ')+')','plot('+call(1)+')'].join('\n')
  const {model}=await run(source,{options,resources:()=>feed})
  assert.deepEqual(values(model),[null,null,null,4872,4872,4920])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[null,101,101,102,102,103])
})

test('historical offsets are distinct from bare builtins in both security forms',async()=>{
  const source=`//@version=6
indicator("Indexed datasets")
a = request.security_lower_tf("", "1", close)
b = request.security_lower_tf("", "1", close[1])
plot(a.last())
plot(b.last())
plot(b.first())
plot(request.security("", "1", close[1]))`
  const {model}=await run(source,{options:{bars:intradayBars(2,2),market:{symbol:'TWSE:2330',timeframe:'2'}},
    resources:()=>intradayBars(4,1,100)})
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[[102,104],[101,103],[null,102],[101,103]])
})

test('a requested historical tuple evaluates without re-running its chart-side guard',async()=>{
  const source=`//@version=6
indicator("Confirmed tuple")
previous(string tf) =>
    if timeframe.in_seconds() >= timeframe.in_seconds(tf)
        runtime.error("chart timeframe must be smaller")
    request.security("", tf, [open[1], close[1]], lookahead=barmerge.lookahead_on)
[o,c] = previous("2")
plot(o)
plot(c)`
  const chart=intradayBars(6,1)
  const secondary=intradayBars(3,2,100).map(bar=>({...bar,open:bar.open+0.25}))
  const {model}=await run(source,{options:{bars:chart,market:{symbol:'TWSE:2330',timeframe:'1'}},resources:()=>secondary})
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),
    [[null,null,101.25,101.25,102.25,102.25],[null,null,101,101,102,102]])
})

test('duplicate lower-timeframe tuple requests share data but construct independent arrays',async()=>{
  const source=`//@version=6
indicator("Shared intrabars")
[o1, c1] = request.security_lower_tf("", "1", [open, close])
[o2, c2] = request.security_lower_tf(expression=[open, close], timeframe="1", symbol="")
c1.pop()
plot(c1.size())
plot(c2.size())
plot(o1.last()+o2.last())`
  const reads=[]
  const {model}=await run(source,{options:{bars:intradayBars(2,2),market:{symbol:'TWSE:2330',timeframe:'2'}},
    resources:(kind,args)=>{reads.push([kind,...args.slice(0,2)]);return intradayBars(4,1,100)}})
  assert.deepEqual(reads,[['bars','TWSE:2330','1']])
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[[1,1],[2,2],[204,208]])
})

test('same-chart prices, intrabars and dataset calls share the 40 unique request limit',async()=>{
  const prices=intradayBars(4,1)
  const options={bars:prices,market:{symbol:'TWSE:2330',timeframe:'1'}}
  const header='//@version=6\nindicator("Shared limit")'
  const inline=offset=>'request.security("", "1", close + '+offset+')'
  const closeTerms=Array.from({length:38},(_,i)=>inline(i))
  const source=[header,'plot('+closeTerms.join(' + ') + ')',
    'plot(request.security_lower_tf("", "1", close).first())',
    'plot(request.economic("US", "GDP"))','plot(request.economic("US", "GDP"))',
    'plot('+inline(37)+')'].join('\n')
  const queries=[]
  const resources=(kind,args)=>{
    assert.equal(kind,'events')
    assert.deepEqual(args,['economic','US','GDP',undefined])
    queries.push(args)
    return [{time:prices[0].time,value:17}]
  }
  const {model}=await run(source,{options,resources})
  assert.deepEqual(values(model),prices.map(bar=>38*bar.close+703))
  assert.deepEqual(model.series[2].points.map(p=>p.value),prices.map(()=>17))
  assert.equal(queries.length,1)
  const extended=source+'\nplot('+inline(38)+')'
  const limitError=/too many unique request.*Limit: 40/
  await assert.rejects(run(extended,{options,resources}),limitError)
  const profile={options:{...options,requestLimit:64},resources}
  assert.deepEqual(values((await run(extended,profile)).model),prices.map(bar=>38*bar.close+703))
  await assert.rejects(run(extended.replace('version=6','version=5'),profile),limitError)
})

test('an imported library request counts separately from an identical call in the main script',async()=>{
  const prices=intradayBars(4,1)
  const options={bars:prices,market:{symbol:'TWSE:2330',timeframe:'1'}}
  const source=['//@version=6','import test/quota/1 as lib','indicator("Library request scope")',
    'a = request.security("", "1", close)',
    ...Array.from({length:39},(_,i)=>'x'+i+' = request.security("", "1", close + '+(i+1)+')'),
    'plot(a + lib.lastClose() + '+Array.from({length:39},(_,i)=>'x'+i).join(' + ')+')'].join('\n')
  const resources=(kind,args)=>{
    assert.equal(kind,'library')
    assert.deepEqual(args,['test','quota',1])
    return '//@version=6\nlibrary("Quota")\nexport lastClose() => request.security("", "1", close)'
  }
  await assert.rejects(run(source,{options,resources}),/too many unique request.*Limit: 40/)
  const {model}=await run(source,{options:{...options,requestLimit:64},resources})
  assert.deepEqual(values(model),prices.map(bar=>41*bar.close+780))
})

test('seconds are evaluated as covered intrabars, with validation of timeframe multipliers',async()=>{
  const data=intradayBars(4,0.5,100)
  const options={bars:intradayBars(2,1),market:{symbol:'TWSE:2330',timeframe:'1'}}
  const {model}=await run('//@version=6\nindicator("seconds")\na=request.security_lower_tf(symbol="TPEX:6488",timeframe="30S",expression=close)\nplot(array.sum(a))',{
    options,resources:(kind,[symbol,tf])=>{assert.equal(kind,'bars');assert.equal(symbol,'TPEX:6488');assert.equal(tf,'30S');return data}
  })
  assert.deepEqual(values(model),[203,207])
  for(const [tf,error] of [['2T',/語法無效.*2T/],['2S',/語法無效.*2S/],['1H',/語法無效.*1H/]]) {
    await assert.rejects(run('//@version=6\nindicator("resolution")\nplot(request.security("", "'+tf+'", close))',{options}),error)
  }
})
test('tick requests preserve simultaneous executions, tuple values, closing auctions and empty chart bars',async()=>{
  const candles=intradayBars(3,1)
  const ticks=[0,0,1,60_000,60_000,120_000].map((offset,i)=>({
    time:open+offset,closeTime:open+offset,firstTrade:i,lastTrade:i,atSessionClose:i===5,
    open:10+i,high:10+i,low:10+i,close:10+i,volume:100*(i+1),
  }))
  const {model}=await run(`//@version=6
indicator("Tick tape")
[ts, ends, os, hs, ls, cs, qty]=request.security_lower_tf("TPEX:6488","1T",[time,time_close,open,high,low,close,volume])
plot(array.size(ts))
plot(array.size(ts)>0?array.last(ts):na)
plot(array.size(ends)>0?array.first(ends):na)
plot(array.sum(os))
plot(array.max(hs))
plot(array.min(ls))
plot(array.avg(cs))
plot(array.sum(qty))
plot(request.security("TPEX:6488","1T",ta.sma(close,2)))
plot(request.security("TPEX:6488","1T",close,lookahead=barmerge.lookahead_on))`,{
    options:{bars:candles,market:{symbol:'TWSE:2330',timeframe:'1'}},
    resources:(kind,[symbol,tf])=>{assert.equal(kind,'bars');assert.equal(symbol,'TPEX:6488');assert.equal(tf,'1T');return ticks}
  })
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    [3,3,0],[open+1,open+120_000,null],[open,open+60_000,null],[33,42,null],[12,15,null],[10,13,null],
    [11,14,null],[600,1500,null],[11.5,14.5,null],[10,13,null],
  ])
})
test('nested 10T contexts partition 1T executions even if two full candles share one millisecond',async()=>{
  const primary=intradayBars(2,1)
  const trades=Array.from({length:21},(_,i)=>{
    const time=i===20?open+60_000:open
    return {time,closeTime:time,firstTrade:i,lastTrade:i,open:i+1,high:i+1,low:i+1,close:i+1,volume:i+1}
  })
  const tens=[0,10,20].map(i=>{
    const rows=trades.slice(i,i+10),last=rows.at(-1)
    return {...rows[0],close:last.close,high:last.high,lastTrade:last.lastTrade,volume:rows.reduce((n,b)=>n+b.volume,0)}
  })
  const {model}=await run(`//@version=6
indicator("Nested tick contexts")
sums() =>
    sub=request.security_lower_tf("","1T",volume)
    array.sum(sub)
a=request.security_lower_tf("","10T",sums())
b=request.security_lower_tf("","10T",timeframe.isticks ? timeframe.multiplier : 0)
plot(array.size(a))
plot(array.first(a))
plot(array.last(a))
plot(array.first(b))`,{options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'1'}},
  resources:(kind,[symbol,tf])=>{assert.equal(kind,'bars');assert.equal(symbol,'TWSE:2330');return tf==='10T'?tens:trades}})
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[[2,1],[55,21],[155,21],[10,10]])
})

test('daily tick requests include a closing auction beyond the Pine time_close',async()=>{
  const minute=60_000, continuousClose=open+265*minute, auctionDeadline=open+274*minute-1
  const parent={...bars[0],closeTime:continuousClose,auctionCloseTime:auctionDeadline}
  for(const [version,closingMinutes] of [[5,270],[6,273]]){
    const auctionClose=open+closingMinutes*minute+901
    const tape=[[open,11],[open,13],[auctionClose,16],[open+274*minute,98],[open+330*minute,99]].map(([time,price],index)=>({
      time,closeTime:time,firstTrade:index,lastTrade:index,atSessionClose:time===auctionClose,
      open:price,high:price,low:price,close:price,volume:1000*(index+1),
    }))
    const reads=[]
    const {model}=await run(`//@version=${version}
indicator("Closing auction")
[prices, quantities] = request.security_lower_tf(syminfo.tickerid, "1T", [close, volume])
smoothed = request.security_lower_tf(syminfo.tickerid, "1T", ta.sma(close, 2))
lastTrade = request.security(syminfo.tickerid, "1T", close)
plot(time_close)
plot(array.size(prices))
plot(array.sum(quantities))
plot(array.last(smoothed))
plot(lastTrade)`,{
      options:{bars:[parent]},
      resources:(kind,[symbol,tf,range])=>{
        assert.equal(kind,'bars')
        assert.equal(symbol,'TWSE:2330')
        assert.equal(tf,'1T')
        reads.push(range.to)
        return tape.filter(row=>(range.from==null||row.time>=range.from)&&row.time<=range.to)
      },
    })
    assert.deepEqual(reads,[auctionDeadline,auctionDeadline,auctionDeadline])
    assert.deepEqual(model.series.map(series=>series.points[0].value),[continuousClose,3,6000,14.5,16])
  }
})

test('forming tick candles use an unknown Pine close time until the final trade',async()=>{
  const parent=intradayBars(2,1).map((b,i)=>({...b,time:b.time-60_000,closeTime:b.closeTime-60_000,forming:i===1}))
  const tick={time:open+10_000,closeTime:open+12_000,firstTrade:0,lastTrade:2,open:1,high:3,low:1,close:3,volume:30}
  const source=`//@version=6
indicator("Tick close times")
[ts, ends]=request.security_lower_tf("TPEX:6488","10T",[time,time_close])
plot(array.size(ts))
plot(array.first(ts))
plot(array.first(ends))`
  for(const forming of [true,false]){
    const {model}=await run(source,{options:{bars:parent,market:{symbol:'TWSE:2330',timeframe:'1'}},
      resources:()=>[{...tick,time:tick.time-60_000,closeTime:tick.closeTime-60_000},{...tick,forming}]})
    assert.deepEqual(model.series.map(s=>s.points.at(-1).value),[1,tick.time,forming?null:tick.closeTime])
  }
})
test('tick time functions use recorded bar positions with history and an unknown future',async()=>{
  const primary=intradayBars(1,1)
  const trades=[0,0,123].map((d,i)=>({time:open+d,closeTime:open+d,open:10+i,high:10+i,low:10+i,close:10+i,volume:10,firstTrade:i,lastTrade:i}))
  const {model}=await run(`//@version=6
indicator("Tick clock")
[old, next]=request.security_lower_tf("","1T",[time_close(timeframe.period,bars_back=1),time(timeframe.period,bars_back=-1)])
plot(array.get(old,1))
plot(array.get(old,2))
plot(array.get(next,1))`,{options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'1'}},
    resources:kind=>kind==='calendar'?[{date:'2025-02-03',open:true}]:trades})
  assert.deepEqual(model.series.map(s=>s.points[0].value),[open,open,null])
})

test('request.security evaluates its expression on the requested series before merging',async()=>{
  const primary=intradayBars(8,1), foreign=intradayBars(4,2,100)
  const {model}=await run('//@version=6\nindicator("Other stock")\nplot(request.security("TPEX:6488","2",ta.sma(close,2)))',{
    options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'1'}},
    resources:(kind,args)=>{assert.equal(kind,'bars');assert.deepEqual(args.slice(0,2),['TPEX:6488','2']);return foreign}
  })
  assert.deepEqual(values(model),[null,null,null,101.5,101.5,102.5,102.5,103.5])
})
test('ticker.new and modify load their local sessions and Heikin-Ashi values in the requested context',async()=>{
  const quote=(date,clock,session,open,high,low,close)=>{
    const start=new Date(date+'T'+clock+':00+08:00')
    return {date,start:start.toISOString(),end:new Date(start.getTime()+60000).toISOString(),session,open,high,low,close,volume:100,forming:false}
  }
  const rows=[quote('2025-02-03','09:00','regular',10,14,8,12),quote('2025-02-03','14:30','afterhours',30,30,30,30),quote('2025-02-04','09:00','regular',40,45,39,44)]
  const feed=createPineFeed('2025-02-04',async path=>{
    if(path.startsWith('/instruments/'))return {symbol:'2330',name:'台積電',kind:'stock',market:'twse'}
    if(path.startsWith('/realtime/candles/2330/date?'))return {date:null}
    if(path.startsWith('/realtime/candles/2330?'))return {items:rows}
    throw Error(path)
  })
  const primary=await feed.load({symbol:'TWSE:2330',timeframe:'1'})
  const options={bars:primary,market:{symbol:'TWSE:2330',timeframe:'1',symbolInfo:await feed.lookupSymbolInfo('TWSE:2330')}}
  const source=['//@version=6','indicator("Sessions")','ext=ticker.new("TWSE","2330",session.extended,adjustment.none)','reg=ticker.modify(ext,session.regular,adjustment.none)',
    'plot(request.security(reg,"1",close),"raw")','plot(request.security(ticker.heikinashi(ext),"1",open),"extended")',
    'plot(request.security(ticker.heikinashi(reg),"1",open),"regular")','plot(request.security(ticker.heikinashi(reg),"1",close),"ha_close")',
    'a=request.security_lower_tf(ticker.heikinashi(reg),"1",low)','plot(array.get(a,0),"ha_low")'].join('\n')
  try {
    const {model}=await run(source,{options,lookupSymbol:feed.lookupSymbolInfo,resources:(kind,[symbol,timeframe,range])=>{
      assert.equal(kind,'bars')
      return feed.loadRange({symbol,timeframe},range)
    }})
    assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[[12,44],[11,20.5],[11,11],[11,42],[8,11]])
    const narrow=await feed.loadRange({symbol:'TWSE:2330;heikinashi',timeframe:'1'},{from:primary[1].time})
    assert.equal(narrow[0].open,11)
    await assert.rejects(run('//@version=6\nindicator("Unsupported")\nid=ticker.renko("TWSE:2330","UnsupportedStyle",2)\nplot(request.security(id,"1",close,ignore_invalid_symbol=true))',{options}),/ticker.renko.*UnsupportedStyle/)
  } finally {feed.destroy()}
})
test('registered price adjustments transform OHLCV before aggregation and Pine expressions',async()=>{
  const dates=['2025-02-03','2025-02-04','2025-02-05']
  const horizons=[]
  const daily=dates.map((date,i)=>({date,market:'twse',open:[100,52,46][i],high:[110,55,50][i],low:[98,48,44][i],close:[100,50,48][i],volume:[100,200,300][i]}))
  const feed=createPineFeed(dates.at(-1),async path=>{
    if(path.startsWith('/instruments/'))return {symbol:'2330',name:'台積電',kind:'stock',market:'twse'}
    if(path.startsWith('/prices/'))return {items:daily}
    if(path.startsWith('/pine-calendar'))return {items:dates.map(date=>({date,is_open:true}))}
    if(path.startsWith('/pine-adjustments/')) {
      const q=new URL('https://example.test'+path).searchParams
      assert.equal(q.get('end'),dates.at(-1))
      horizons.push(q.get('from'))
      return {items:[{date:dates[1],price:0.5,volume:2},...(q.get('mode')==='dividends'?[{date:dates[2],price:0.9,volume:1}]:[])].filter(e=>e.date>q.get('from'))}
    }
    throw Error(path)
  })
  try {
    const primary=await feed.load({symbol:'TWSE:2330',timeframe:'1D'})
    const options={bars:primary,market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:await feed.lookupSymbolInfo('TWSE:2330')}}
    for(const v of [3,4,5,6]) {
      const old=v<=4, prefix=old?'':'request.', maker=old?'tickerid':'ticker.new'
      const resources=(kind,[symbol,timeframe,range])=>{
        assert.equal(kind,'bars')
        if(!old)assert.ok(Number.isSafeInteger(range.from),'Adjusted bars still need a bounded corporate-action range')
        return feed.loadRange({symbol,timeframe},range)
      }
      const script=['//@version='+v,(old?'study':'indicator')+'("Adjustments")',
        's='+maker+'("TWSE","2330",session.regular,adjustment.splits)',
        'd='+maker+'("TWSE","2330",session.regular,adjustment.dividends)',
        'plot('+prefix+'security(s,"D",close))','plot('+prefix+'security(d,"D",close))',
        'plot('+prefix+'security(d,"D",volume))'].join('\n')
      const {model}=await run(script,{options,resources,lookupSymbol:feed.lookupSymbolInfo})
      assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[[50,50,48],[45,45,48],[200,200,300]],'v'+v)
    }
    const ticker='='+JSON.stringify({symbol:'TWSE:2330',adjustment:'dividends'})
    const [week]=await feed.load({symbol:ticker,timeframe:'W'})
    assert.deepEqual([week.open,week.high,week.low,week.close,week.volume],[45,50,43.2,48,700])
    horizons.length=0
    const cfg={symbol:ticker,timeframe:'D'}
    assert.deepEqual((await feed.loadRange(cfg,{from:primary[2].time})).map(b=>b.close),[48])
    assert.deepEqual(horizons,[])
    assert.deepEqual((await feed.loadRange(cfg,{from:primary[1].time,to:primary[1].time})).map(b=>b.close),[45])
    assert.deepEqual(horizons,[dates[1]])
  } finally {feed.destroy()}
})

test('Line Break uses prior printed lines, source dates and historical warmup in native Pine scripts',async()=>{
  const dates=['03','04','05','06','07','10','11','12','13','14','17','18'].map(d=>'2025-02-'+d)
  const prices=[10,11,12,13,13,11,10,9,8,10,11,14]
  const daily=dates.map((date,i)=>({date,market:'twse',open:30,high:50,low:1,close:prices[i],volume:100}))
  const feed=createPineFeed(dates.at(-1),async path=>{
    if(path.startsWith('/instruments/'))return {symbol:path.split('/')[2].split('?')[0],name:'測試',kind:'stock',market:'twse'}
    if(path.startsWith('/prices/'))return {items:daily}
    if(path.startsWith('/pine-calendar'))return {items:dates.map(date=>({date,open:true}))}
    throw Error(path)
  })
  try {
    const ticker='TWSE:2317;linebreak-3',cfg={symbol:ticker,timeframe:'D'}
    const primary=await feed.load({symbol:'TWSE:2330',timeframe:'D'})
    const derived=await feed.load(cfg)
    const days=[1,2,3,7,8,11]
    assert.deepEqual(derived.map(b=>b.time),days.map(i=>primary[i].time))
    assert.deepEqual(derived.map(b=>b.closeTime),[
      ...days.slice(1).map(i=>primary[i].time-0.001),primary.at(-1).closeTime])
    assert.deepEqual(derived.map(b=>[b.open,b.high,b.low,b.close]),[
      [10,11,10,11],[11,12,11,12],[12,13,12,13],[12,12,9,9],[9,9,8,8],[9,14,9,14]])
    assert.deepEqual(await feed.loadRange(cfg,{from:primary[7].time,to:primary[8].time}),[
      derived[3],{...derived[4],closeTime:primary[8].closeTime,forming:true}])
    const week=await feed.load({symbol:ticker,timeframe:'W'})
    assert.deepEqual(week.map(b=>[b.time,b.open,b.close]),[[primary[5].time,13,10],[primary[10].time,13,14]])
    const options={bars:primary,market:{symbol:'TWSE:2330',timeframe:'D',symbolInfo:await feed.lookupSymbolInfo('TWSE:2330')}}
    const resources=(kind,[symbol,timeframe,range])=>{assert.equal(kind,'bars');return feed.loadRange({symbol,timeframe},range)}
    for(const version of [1,2,3,4,5,6]) {
      const old=version<=4
      const id=version<=3?'linebreak("TWSE:2317","close",3)':old?'linebreak("TWSE:2317",3)':'ticker.linebreak(symbol="TWSE:2317",number_of_lines=3)'
      const request=old?'security':'request.security'
      const program=['//@version='+version,(old?'study':'indicator')+'("Line Break")','id='+id,
        'plot('+request+'(id,"D",close,'+(version<=2?'false':'gaps=barmerge.gaps_off,lookahead=barmerge.lookahead_off')+'))',
        'plot('+request+'(id,"D",open,'+(version<=2?'true':'gaps=barmerge.gaps_on,lookahead=barmerge.lookahead_off')+'))',
        ...(old?[]:['plot('+request+'(id,"D",chart.is_linebreak and not chart.is_standard?1:0))','plot('+request+'(ticker.standard(id),"D",close))'])].join('\n')
      const {model}=await run(program,{options,lookupSymbol:feed.lookupSymbolInfo,resources})
      const sequences=model.series.map(s=>s.points.map(p=>p.value))
      assert.deepEqual(sequences[0],version<=2?[null,11,12,13,13,13,13,9,8,8,8,14]:
        [null,null,11,12,12,12,12,13,9,9,9,14],'close v'+version)
      assert.deepEqual(sequences[1],version<=2?[null,10,11,12,null,null,null,12,9,null,null,9]:
        [null,null,10,11,null,null,null,12,12,null,null,9],'sparse open v'+version)
      if(!old){
        assert.deepEqual(sequences[2],[null,null,...prices.slice(2).map(()=>0)],'displayed chart type v'+version)
        assert.deepEqual(sequences[3],prices,'standard ticker v'+version)
      }
    }
    const raw=primary.slice(0,5).map((b,i)=>({...b,openTime:b.time,close:prices[i]}))
    assert.equal(lineBreak([...raw,{...raw[4],forming:true,close:6}],3).at(-1).forming,true)
    assert.deepEqual(lineBreak([...raw,{...raw[4],forming:true,close:10}],3),lineBreak(raw,3))
  } finally {feed.destroy()}
})
test('Traditional Renko continues at one box, reverses at two and retains each brick from a source candle',async()=>{
  // TradingView's published example starts at 52→54 with a two-point box.
  // A close between 56 and 58 prints 56, while 50 reverses the original brick.
  const prices=[52,54,51,56.8,62,60,58,58.5,62]
  const dates=['03','04','05','06','07','10','11','12','13'].map(d=>'2025-02-'+d)
  const daily=dates.map((date,i)=>({date,market:'twse',open:prices[i],high:prices[i]+3,low:prices[i]-4,close:prices[i],volume:10}))
  const feed=createPineFeed(dates.at(-1),async path=>{
    if(path.startsWith('/instruments/'))return {symbol:path.split('/')[2].split('?')[0],kind:'stock',market:'twse'}
    if(path.startsWith('/prices/'))return {items:daily}
    throw Error(path)
  })
  try {
    const ticker='TWSE:2317;renko-2',primary=await feed.load({symbol:'TWSE:2330',timeframe:'D'})
    const bricks=await feed.load({symbol:ticker,timeframe:'D'})
    assert.deepEqual(await feed.load({symbol:'TWSE:2317;renko-pct-3',timeframe:'D'}),bricks)
    assert.deepEqual(bricks.map(b=>[b.open,b.close,b.syntheticIndex]),[[52,54,0],[54,56,0],[56,58,0],[58,60,1],[60,62,2],[60,58,0],[60,62,0]])
    assert.deepEqual(bricks.slice(2,5).map(b=>b.time),[primary[4].time,primary[4].time+1,primary[4].time+2])
    assert.deepEqual(bricks.slice(2,5).map(b=>b.volume),[10/3,10/3,10/3])
    assert.deepEqual(await feed.loadRange({symbol:ticker,timeframe:'D'},{from:primary[4].time,to:primary[4].closeTime}),[
      ...bricks.slice(2,4),{...bricks[4],closeTime:primary[4].closeTime,forming:true}])
    const ohlc=await feed.load({symbol:'TWSE:2317;renko-2-wicks-ohlc',timeframe:'D'})
    assert.deepEqual(ohlc.filter(b=>b.time<primary[1].time).map(b=>[b.time-primary[0].time,b.open,b.close,b.volume]),
      [[0,52,50,3],[1,50,48,3],[2,50,52,1],[3,52,54,1]])
    const options={bars:primary,market:{symbol:'TWSE:2330',timeframe:'D',symbolInfo:await feed.lookupSymbolInfo('TWSE:2330')}}
    const resources=(kind,[symbol,timeframe,range])=>{assert.equal(kind,'bars');return feed.loadRange({symbol,timeframe},range)}
    for(const version of [1,2,3,4,5,6]){
      const old=version<=4
      const id=version<=3?'renko("TWSE:2317","close","Traditional",2)':old?'renko("TWSE:2317","Traditional",2)':'ticker.renko("TWSE:2317","Traditional",2)'
      const req=old?'security':'request.security'
      const src=['//@version='+version,(old?'study':'indicator')+'("Bricks")','id='+id,'plot('+req+'(id,"D",close))','plot('+req+'(id,"D",close[1]))',
        ...(old?[]:['w=ticker.renko(symbol="TWSE:2317",style="Traditional",param=2,request_wicks=true,source="Close")',
          'plot(request.security(w,"D",low))','plot(request.security(w,"D",chart.is_renko?1:0))',
          'o=ticker.renko(symbol="TWSE:2317",style="Traditional",param=2,request_wicks=true,source="OHLC")',
          'plot(request.security(o,"D",close,lookahead=barmerge.lookahead_on))',
          'plot(request.security(o,"D",volume,lookahead=barmerge.lookahead_on))'])].join('\n')
      const {model}=await run(src,{options,resources,lookupSymbol:feed.lookupSymbolInfo})
      const seq=model.series.map(s=>s.points.map(p=>p.value))
      assert.deepEqual(seq[0],version<=2?[null,54,54,56,62,62,58,58,62]:
        [null,null,null,54,60,60,62,62,62],'close v'+version)
      assert.deepEqual(seq[1],version<=2?[null,null,null,54,60,60,62,62,58]:
        [null,null,null,null,58,58,60,60,58],'history across bricks from one candle v'+version)
      if(!old){
        assert.deepEqual(seq[2],[null,null,null,52,58,58,60,60,60],'wicks v'+version)
        assert.deepEqual(seq[3],[null,null,null,0,0,0,0,0,0],'displayed chart style v'+version)
        assert.equal(seq[4][0],54,'OHLC close v'+version)
        assert.equal(seq[5][0],1,'OHLC volume v'+version)
      }
    }
    const raw=[52,54,50].map((close,i)=>({...primary[i],openTime:primary[i].time,close}))
    assert.deepEqual(traditionalRenko(raw,2,false).map(b=>[b.open,b.close]),[[52,54],[52,50]])
    assert.deepEqual(traditionalRenko([0.1,0.3,0.1].map(close=>({...raw[0],close})),0.1,false).map(b=>b.close),[0.2,0.3,0.1])
  } finally {feed.destroy()}
})

test('Renko feeds expose elapsed projected close times while projected prices remain revisable',async()=>{
  const dates=['2025-02-03','2025-02-04','2025-02-05']
  const daily=[52,54,62].map((price,i)=>({date:dates[i],market:'twse',open:price,high:price,low:price,close:price,
    volume:10,provisional:i===2}))
  const feed=createPineFeed(dates.at(-1),async path=>{
    if(path.startsWith('/instruments/'))return {symbol:path.split('/')[2].split('?')[0],kind:'stock',market:'twse'}
    if(path.startsWith('/prices/'))return {items:daily}
    throw Error(path)
  })
  try {
    const symbol='TWSE:2330', timeframe='D', bars=await feed.load({symbol,timeframe})
    const options={bars,market:{symbol,timeframe,symbolInfo:await feed.lookupSymbolInfo(symbol)}}
    const ticker='TWSE:2317;renko-2', projected=await feed.load({symbol:ticker,timeframe})
    assert.equal(projected.length,5)
    assert.ok(projected.every(brick=>brick.forming))
    assert.ok(projected.slice(0,-1).every(brick=>brick.pendingClose===false))
    const resources=(kind,[symbol,timeframe,range])=>{assert.equal(kind,'bars');return feed.loadRange({symbol,timeframe},range)}
    for(const version of [4,6]){
      const old=version===4, prefix=old?'':'ticker.', req=old?'security':'request.security'
      const timeClose=old?'time_close()':'time_close'
      const source=[`//@version=${version}`,`${old?'study':'indicator'}("Projected closes")`,
        `id=${prefix}renko("TWSE:2317","Traditional",2)`,
        `plot(${req}(id,"D",${timeClose},lookahead=barmerge.lookahead_on))`,
        `plot(${req}(id,"D",${timeClose}[1],lookahead=barmerge.lookahead_on))`].join('\n')
      const {model}=await run(source,{options,resources,lookupSymbol:feed.lookupSymbolInfo})
      const [close,prior]=model.series.map(series=>series.points.map(point=>point.value))
      assert.deepEqual(close,[null,projected[0].closeTime,null],`current close v${version}`)
      assert.deepEqual(prior,[null,null,projected[3].closeTime],`elapsed close v${version}`)
    }
  } finally {feed.destroy()}
})

test('ATR box sizes use true ranges and Wilder smoothing through the last confirmed candle',()=>{
  const source=[
    {high:102,low:98,close:100,forming:false},
    {high:106,low:103,close:105,forming:false},
    {high:null,low:null,close:null,forming:false},
    {high:110.01,low:100,close:107,forming:false},
    {high:300,low:90,close:245,forming:true},
  ]
  assert.equal(confirmedAtr(source.slice(0,1),2),undefined)
  assert.ok(Math.abs(confirmedAtr(source,2)-7.505)<1e-12)
  assert.equal(atrBoxSize(source,2,0.01),7.51)
  assert.equal(atrBoxSize([{high:25,low:25,close:25,forming:false}],1,0.01),0.01)
})

for(const version of [5,6])test('v'+version+' request.security requires a matching barmerge enum',async()=>{
  const prefix='//@version='+version+'\nindicator("Merge")\nplot(request.security("TWSE:2330","D",close,'
  await assert.rejects(run(prefix+'gaps=true))'),/gaps.*barmerge\.gaps_on/)
  await assert.rejects(run(prefix+'lookahead=false))'),/lookahead.*barmerge\.lookahead_on/)
  await assert.rejects(run(prefix+'gaps=barmerge.lookahead_on))'),/gaps.*barmerge\.gaps_on/)
})

test('Renko and Point and Figure ATR ticker IDs run through the same gateway in Pine v1–v6',async()=>{
  const prices=[100,104,108,106,102,100,104,108,112,108,104,100]
  const dates=['03','04','05','06','07','10','11','12','13','14','17','18'].map(d=>'2025-02-'+d)
  const daily=dates.map((date,i)=>{
    const open=prices[Math.max(i-1,0)], close=prices[i], low=Math.min(open,close)
    return {date,market:'twse',open,high:low+4,low,close,volume:10}
  })
  const feed=createPineFeed(dates.at(-1),async path=>{
    if(path.startsWith('/instruments/'))return {symbol:path.split('/')[2].split('?')[0],kind:'stock',market:'twse'}
    if(path.startsWith('/prices/'))return {items:daily}
    throw Error(path)
  })
  try {
    const symbol='TWSE:2330',timeframe='D', primary=await feed.load({symbol,timeframe})
    const options={bars:primary,market:{symbol,timeframe,symbolInfo:await feed.lookupSymbolInfo(symbol)}}
    const resources=(kind,[symbol,timeframe,range])=>{assert.equal(kind,'bars');return feed.loadRange({symbol,timeframe},range)}
    const renko=await feed.load({symbol:'TWSE:2317;renko-atr-2',timeframe})
    const pnf=await feed.load({symbol:'TWSE:2317;pnf-close-atr-2-2',timeframe})
    assert.deepEqual(renko.map(b=>b.close),[104,108,100,108,112,104,100])
    assert.deepEqual(pnf.map(b=>[b.open,b.close]),[[100,108],[104,100],[104,112],[108,100]])
    assert.deepEqual(await feed.loadRange({symbol:'TWSE:2317;renko-atr-2',timeframe},{to:primary[0].time}),[])
    for(const version of [1,2,3,4,5,6]){
      const old=version<=4, call=old?'security':'request.security', prefix=old?'':'ticker.'
      const renkoId=(mode,value)=>prefix+'renko("TWSE:2317",'+(version<=3?'"close",':'')+'"'+mode+'",'+value+')'
      const pnfId=(mode,value)=>prefix+'pointfigure("TWSE:2317","close","'+mode+'",'+value+',2)'
      const expressions=[renkoId('ATR',2),renkoId('Traditional',4),pnfId('ATR',2),pnfId('Traditional',4)]
      const code=['//@version='+version,(old?'study':'indicator')+'("ATR boxes")',
        ...expressions.map(expr=>'plot('+call+'('+expr+',"D",close))')].join('\n')
      const {model}=await run(code,{options,resources,lookupSymbol:feed.lookupSymbolInfo})
      const values=model.series.map(series=>series.points.map(p=>p.value))
      assert.ok(values[0].includes(108))
      assert.ok(values[2].includes(108))
      assert.deepEqual(values[0],values[1],'Renko v'+version)
      assert.deepEqual(values[2],values[3],'Point and Figure v'+version)
    }
    const {model}=await run('//@version=4\nstudy("Legacy gaps")\npnf=pointfigure("TWSE:2317","close","ATR",2,2)\nplot(security(pnf,"D",close,true))\nplot(security(pnf,"D",close,barmerge.gaps_on))',
      {options,resources,lookupSymbol:feed.lookupSymbolInfo})
    assert.deepEqual(model.series.map(series=>series.points.map(p=>p.value)),Array(2).fill(
      [null,null,null,null,null,108,null,100,null,null,112,100]))
  } finally {feed.destroy()}
})

test('Kagi and traditional P&F extend one column up to reversal and publish confirmed extremes on reversal',async()=>{
  const prices=[10,11,13,14,12.2,11,9.8,12.8,14.7,12.7,11]
  const dates=['03','04','05','06','07','10','11','12','13','14','17'].map(d=>'2025-02-'+d)
  const daily=dates.map((date,i)=>({date,market:'twse',open:prices[i],high:prices[i],low:prices[i],close:prices[i],volume:10}))
  const feed=createPineFeed(dates.at(-1),async path=>{
    if(path.startsWith('/instruments/'))return {symbol:path.split('/')[2].split('?')[0],kind:'stock',market:'twse'}
    if(path.startsWith('/prices/'))return {items:daily}
    throw Error(path)
  })
  try {
    const primary=await feed.load({symbol:'TWSE:2330',timeframe:'D'})
    const options={bars:primary,market:{symbol:'TWSE:2330',timeframe:'D',symbolInfo:await feed.lookupSymbolInfo('TWSE:2330')}}
    const resources=(kind,[symbol,timeframe,range])=>{assert.equal(kind,'bars');return feed.loadRange({symbol,timeframe},range)}
    const kagi=await feed.load({symbol:'TWSE:2317;kagi-3',timeframe:'D'})
    assert.deepEqual(kagi.map(b=>[b.open,b.close,b.forming]),[[10,14,false],[14,9.8,false],[9.8,14.7,false],[14.7,11,true]])
    assert.equal(kagi[0].closeTime,primary[5].time-0.001)
    const early=await feed.loadRange({symbol:'TWSE:2317;kagi-3',timeframe:'D'},{to:primary[2].closeTime})
    assert.deepEqual(early.map(b=>[b.open,b.close,b.forming]),[[10,13,true]])
    const pnf=await feed.load({symbol:'TWSE:2317;pnf-close-1-3',timeframe:'D'})
    assert.deepEqual(pnf.map(b=>[b.open,b.close,b.forming]),[[10,14,false],[13,10,false],[11,14,false],[13,11,true]])
    // Published High-Low method example. The day that reaches 15.99 also
    // crosses the old reversal threshold intraday; the extending high wins.
    const quotes=[[15,15,15],[15.5,12.9,13],[12.2,11.7,12],[12.6,10.9,11],[14.1,11.95,14],[15.99,9,15],[15.9,12,12]]
    const hl=quotes.map(([high,low,close],i)=>({...primary[i],openTime:primary[i].time,high,low,close}))
    assert.deepEqual(priceColumns(hl,{chart:'pointfigure',source:'hl',size:1,reversal:3}).map(b=>[b.open,b.close]),[[15,11],[12,15],[14,12]])
    for(const v of [1,2,3,4,5,6]){
      const old=v<=4, req=old?'security':'request.security'
      const a=v<=3?'kagi("TWSE:2317","close",3)':old?'kagi("TWSE:2317",3)':'ticker.kagi(symbol="TWSE:2317",reversal=3)'
      const b=(old?'':'ticker.')+'pointfigure("TWSE:2317","close","Traditional",1,3)'
      const src=['//@version='+v,(old?'study':'indicator')+'("Price columns")','a='+a,'b='+b,
        'plot('+req+'(a,"D",close))','plot('+req+'(b,"D",close))',
        ...(old?[]:['plot(request.security(a,"D",chart.is_kagi?1:0))','plot(request.security(b,"D",chart.is_pnf?1:0))'])].join('\n')
      const {model}=await run(src,{options,resources,lookupSymbol:feed.lookupSymbolInfo})
      const seq=model.series.map(s=>s.points.map(p=>p.value))
      if(v<=2){
        assert.deepEqual(seq[0],[14,14,14,14,14,9.8,9.8,14.7,14.7,14.7,11],'historical default lookahead v'+v)
        assert.deepEqual(seq[1],[14,14,14,14,14,10,10,10,14,14,11],'historical default lookahead P&F v'+v)
      }else{
        assert.deepEqual(seq[0],[null,null,null,null,null,14,14,9.8,9.8,9.8,11],'Kagi v'+v)
        assert.deepEqual(seq[1],[null,null,null,null,null,14,14,14,10,10,11],'P&F v'+v)
        if(!old){assert.equal(seq[2].at(-1),0);assert.equal(seq[3].at(-1),0)}
      }
    }
  } finally {feed.destroy()}
})

test('syminfo.session exposes the chart session identifier while local schedules drive bar time',async()=>{
  const regular=Date.parse('2025-02-03T09:00:00+08:00'),last=regular+4.5*3600_000
  const current=[{...bars[0],time:last-60000,closeTime:last}]
  const metadata={ticker:'2330',tickerid:'TWSE:2330',prefix:'TWSE',timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330',session_extended:'0900-1431'}
  const market={symbol:'TWSE:2330',timeframe:'1',symbolInfo:metadata}
  const source=['//@version=5','indicator("Named session")',
    'id=ticker.new(syminfo.prefix,syminfo.ticker,syminfo.session)',
    'extended=ticker.new("TWSE","2317",session.extended)',
    'plot(syminfo.session==session.regular?1:0)',
    'plot(request.security(id,"1",time_close))',
    'plot(request.security(extended,"1",syminfo.session==session.extended?1:0))',
    'plot(time("D"))'].join('\n')
  const {model}=await run(source,{options:{market,bars:current},resources:(kind)=>{
    assert.equal(kind,'bars')
    return current
  }})
  assert.deepEqual(model.series.map(s=>s.points[0].value),[1,last,1,regular])
  for (const [version,declaration] of [[4,'study'],[6,'indicator']]) {
    const {model}=await run('//@version='+version+'\n'+declaration+'("Session")\nplot(syminfo.session=="extended"?1:0)',{
      options:{market:{...market,session:'extended'},bars:current}})
    assert.deepEqual(values(model),[1],'chart session in v'+version)
  }
})
test('lower-timeframe calls expose one array for each parent bar',async()=>{
  const primary=intradayBars(4,5),foreign=intradayBars(20,1,10)
  const {model}=await run('//@version=6\nindicator("Intrabars")\na = request.security_lower_tf("TPEX:6488","1",close)\nplot(array.sum(a))',{
    options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'5'}},
    resources:(kind,args)=>{assert.equal(kind,'bars');assert.deepEqual(args.slice(0,2),['TPEX:6488','1']);return foreign}
  })
  assert.deepEqual(values(model),[65,90,115,140])
})
test('direct intrabar tuples use source closes and keep the preceding candle for history references',async()=>{
  const primary=intradayBars(3,5).slice(1), lower=intradayBars(8,2,10)
  const {model}=await run(`//@version=6
indicator("Crossing intrabars")
[t, previous] = request.security_lower_tf("TPEX:6488", "2", [time, close[1]])
plot(array.size(t), "count")
plot(array.first(t), "first")
plot(array.first(previous), "previous")`,{
    options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'5'}},
    resources:(kind,[ticker,period,range])=>{
      assert.equal(kind,'bars')
      assert.equal(ticker,'TPEX:6488')
      assert.equal(period,'2')
      return lower.filter(b=>(range?.from==null||b.time>=range.from)&&(range?.to==null||b.time<=range.to))
    },
  })
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    [3,2],[lower[2].time,lower[5].time],[lower[1].close,lower[4].close],
  ])
})
test('cross-symbol execution uses the actual secondary instrument metadata',async()=>{
  const data=intradayBars(8,1,100)
  const {model}=await run('//@version=6\nindicator("Exchange")\nplot(request.security("TPEX:6488","1",syminfo.prefix == "TPEX" and syminfo.currency == "TWD" and syminfo.type == "stock" ? close : 0))',{
    options:{bars:intradayBars(8,1),market:{symbol:'TWSE:2330',timeframe:'1'}},
    resources:()=>data})
  assert.deepEqual(values(model),data.map(bar=>bar.close))
})

test('historical HTF gaps select period closes or opens, including the very first aligned opening',async()=>{
  const primary=intradayBars(9,5),foreign=intradayBars(3,15,10)
  const source=['//@version=6','indicator("Cross-stock merge flags")',
    'plot(request.security("TPEX:6488","15",close,gaps=barmerge.gaps_on,lookahead=barmerge.lookahead_off),"last")',
    'plot(request.security("TPEX:6488","15",close,gaps=barmerge.gaps_on,lookahead=barmerge.lookahead_on),"first")'].join('\n')
  const {model}=await run(source,{options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'5'}},
    resources:()=>foreign})
  assert.deepEqual(model.series[0].points.map(p=>p.value),[null,null,11,null,null,12,null,null,13])
  assert.deepEqual(model.series[1].points.map(p=>p.value),[11,null,null,12,null,null,13,null,null])
})
test('v6 security merges missing tuple fields returned through a function in their declared types',async()=>{
  const source=`//@version=6
indicator("Function tuple gaps")
fields(label, bool flag) =>
    name = label
    [name, flag, close]
wrapped() => fields(flag=close > 0, label="present")
[name, flag, price] = request.security("TPEX:6488", "15", wrapped(), gaps=barmerge.gaps_on)
log.info("tuple|" + name + "|" + str.tostring(flag) + "|" + str.tostring(price))
plot(price)`
  const primary=intradayBars(6,5),foreign=intradayBars(2,15,10)
  const {logs,model}=await run(source,{options:{bars:primary,market:{symbol:'TWSE:2330',timeframe:'5'}},resources:()=>foreign})
  const {pineMessages}=await import('./browser/pine-logs.cjs')
  assert.deepEqual(pineMessages(logs,/^tuple\|/),['tuple||false|NaN','tuple||false|NaN','tuple|present|true|11',
    'tuple||false|NaN','tuple||false|NaN','tuple|present|true|12'])
  assert.deepEqual(values(model),[null,null,11,null,null,12])
})

test('a same-stock daily close missed by sparse hour bars appears exactly once',async()=>{
  const hour=3_600_000, session=265*60_000
  const calendar=bars.slice(0,3).map((bar,index)=>({...bar,closeTime:bar.time+session,close:41+index}))
  const slots=[[0,2],[0,1,4],[0,4]]
  const chart=calendar.flatMap((bar,index)=>slots[index].map(slot=>({
    ...bar,time:bar.time+slot*hour,closeTime:Math.min(bar.time+(slot+1)*hour,bar.closeTime),
  })))
  const source=`//@version=6
indicator("Same Taiwan stock daily close")
tickerAdjusted = ticker.new("TWSE", "3321", session.regular, adjustment.splits)
plot(request.security(tickerAdjusted, "D", close, gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_off))
plot(request.security(tickerAdjusted, "D", close, gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_on))`
  const {model}=await run(source,{options:{bars:chart,market:{symbol:'TWSE_DLY:3321',timeframe:'60'}},resources:()=>calendar})
  assert.deepEqual(model.series[0].points.map(point=>point.value),[null,null,41,null,42,null,43])
  assert.deepEqual(model.series[1].points.map(point=>point.value),[41,null,42,null,null,43,null])
})

test('20-week SMA on 2330 is confirmed at the twentieth Friday close and carried over a historical midweek cutoff',async()=>{
  const monday = Date.UTC(2024,0,8)
  const dateOf = ms => new Date(ms).toISOString().slice(0,10)
  const date = dateOf(monday + (20*7+2)*day)
  const history = symbol => Array.from({length:105},(_,i)=>{
    const week=Math.floor(i/5),close=symbol==='2330'?week+1:900+i
    return {date:dateOf(monday+(7*week+i%5)*day),market:'twse',open:close,high:close,low:close,close,volume:100}
  })
  const read = async path=>{
    const url=new URL(path,'http://localhost'),symbol=url.pathname.split('/').at(-1)
    if(url.pathname.startsWith('/instruments/'))return {symbol,market:'twse',kind:'stock',name:symbol}
    if(url.pathname.startsWith('/prices/')) {
      assert.equal(url.searchParams.get('end'),date)
      return {items:history(symbol)}
    }
    if(url.pathname==='/pine-calendar')return {items:[3,4].map(offset=>({date:dateOf(monday+(20*7+offset)*day),open:true}))}
    throw Error(path)
  }
  const feed=createPineFeed(date,read),cfg={symbol:'TWSE:0050',timeframe:'1D'}
  try {
    const actual=await run('//@version=6\nindicator("20-week SMA")\nplot(request.security("TWSE:2330","1W",ta.sma(close,20)))',{
      options:{bars:await feed.load(cfg),market:{...cfg,symbolInfo:feed.symbolInfo(cfg)}},
      resources:(kind,[symbol,timeframe,range])=>{assert.equal(kind,'bars');return feed.loadRange({symbol,timeframe},range)},
    })
    assert.deepEqual(values(actual.model), [...Array(99).fill(null),10.5,10.5,10.5,10.5])
  } finally {feed.destroy()}
})
test('series-string result from request.security keeps its secondary timeframe inside a dynamic loop',async()=>{
  const minute=60_000
  const main=Array.from({length:16},(_,i)=>({...bars[0],time:open+i*minute,closeTime:open+(i+1)*minute}))
  const source=`//@version=6
indicator("Requested string")
var periods = array.from("5","15")
strings = array.new_string(0)
for resolution in periods
    expr = request.security(syminfo.tickerid, resolution, timeframe.period + "/" + timeframe.main_period)
    strings.push(expr)
plot(strings.get(0)=="5/1"?1:0)
plot(strings.get(1)=="15/1"?1:0)
plot(str.tostring(strings)=="[5/1, 15/1]"?1:0)`
  const {model}=await run(source,{resources:(_k,[,tf])=>{
    const interval=Number(tf)*minute
    // The 5m source begins with the chart. Only the 15m source has a
    // previously confirmed candle on the very first minute.
    return (tf==='5'?[0,1,2,3]:[-1,0,1]).map(i=>({...bars[0],time:open+i*interval,closeTime:open+(i+1)*interval}))
  },options:{market:{symbol:'TWSE:2330',timeframe:'1'},bars:main}})
  const afterFirstClose=main.map(bar=>Number(bar.closeTime>=open+5*minute))
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[afterFirstClose,Array(main.length).fill(1),afterFirstClose])
})

test('v4 warm-up array reads preserve na and integral bounds errors',async()=>{
  const source='//@version=4\nstudy("Palette")\nvar palette=array.new_float(3,30)\nindex=-highestbars(high,3)\nplot(array.get(palette,index))\nplot(index)'
  const {model}=await run(source)
  assert.deepEqual(model.series.map(s=>s.points.map(p=>p.value)),[
    [null,null,30,30,30,30,30,30],[null,null,-0,-0,-0,-0,-0,-0],
  ])
  await assert.rejects(run(source.replace('array.get(palette,index)','array.get(palette,-1)')),/out of bounds/)
})
test('legacy untitled plot and hline fills retain separate handles and level styles',async()=>{
  for(const v of [1,2,3,4]){
    const source='//@version='+v+'\nstudy("Shading")\np=plot(close)\nq=plot(high)\nr=plot(low)\na=hline(0)\nb=hline(1)\nfill(p,q)\nfill(p,r)\nfill(a,b)'
    const {model}=await run(source)
    const [p,q,r,a,b]=model.series.map(s=>s.id)
    assert.deepEqual(model.fills.map(f=>[f.fromSeriesId,f.toSeriesId]),[[p,q],[p,r],[a,b]],'v'+v)
    assert.deepEqual(model.priceLines.map(l=>[l.price,l.lineStyle]),[[0,'dashed'],[1,'dashed']])
    assert.deepEqual(model.series.slice(-2).map(s=>s.visible),[false,false])
  }
})
test('v4 raw plotchar and plotshape retain numeric data, glyph, anchor and color',async()=>{
  const source=['//@version=4','study("Plot markers")',
    'plotchar(close-low-1,"Readout","",location.top)',
    'plotchar(close>low, "Bear", "🐻", location.belowbar, color=color.red, size=size.huge)',
    'plotshape(close-low-1,style=shape.triangleup,location=location.absolute,text="Zero")'].join('\n')
  const {model}=await run(source)
  assert.deepEqual(model.series[0].points.map(p=>p.value),Array(bars.length).fill(0))
  assert.deepEqual(model.series[0].display,{pane:false,priceScale:false})
  assert.deepEqual(model.labels.filter(l=>l.text==='🐻').map(l=>[l.x,l.yloc,l.style,l.size,l.textColor]),
    bars.map(b=>[b.time,'belowbar','none','huge','#FF5252']))
  assert.deepEqual(model.labels.filter(l=>l.text==='Zero').map(l=>[l.x,l.y,l.yloc,l.style]),bars.map(b=>[b.time,0,'price','triangleup']))
  assert.equal(model.labels.length,2*bars.length)
})
test('v4 fill and background use their documented transparency when a color lacks alpha',async()=>{
  const source=['//@version=4','study("Transparent overlays")','a=plot(open)','b=plot(close)',
    'fill(a,b,color=color.green)','bgcolor(color.red)','bgcolor(color.new(color.red,50))'].join('\n')
  const {model}=await run(source)
  assert.equal(model.fills[0].color.toLowerCase(),'#4caf501a')
  assert.deepEqual([...new Set(model.backgrounds.map(b=>b.color.toLowerCase()))],['#ff52521a','#ff525280'])
})
test('v4 distinguishes OHLC bars from candles and retains per-bar wick and border colors',async()=>{
  const source=['//@version=4','study("Candle colors")','plotbar(open,high,low,close,color=color.red)',
    'plotcandle(open,low,high,close,color=color.green,wickcolor=color.red,bordercolor=color.blue)'].join('\n')
  const {model}=await run(source)
  assert.deepEqual(model.series.map(s=>s.kind),['bar','candle'])
  assert.deepEqual(model.series[1].bars,bars.map(({time,open,high,low,close})=>({time,open,high,low,close})))
  assert.deepEqual(model.series[1].barColors, bars.map(()=>({color:'#4CAF50',wickColor:'#FF5252',borderColor:'#2196F3'})))
})

test('a bare na as a v6 log argument fails to compile at the call, as natively',async()=>{
  // testdata/pine-tv-taiwan-v6-logs-20261204.pine with na for float(na):
  // TradingView reports "Error at 8:5 Wrong type name: "na"".
  const prefix='//@version=6\nindicator("Logs")\nif barstate.islast\n'
  await assert.rejects(run(prefix+'    log.info("{0}", na)\nplot(close)'),/第 4 行，第 5 欄：Wrong type name: "na"/)
  await assert.rejects(run(prefix+'    log.warning("{0} {1}", 1, na)\nplot(close)'),/第 4 行，第 5 欄：Wrong type name: "na"/)
  const {model}=await run(prefix+'    log.info("{0}", float(na))\nplot(close)')
  assert.equal(model.series.length,1)
})
