import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {readFileSync} from 'node:fs'
import {workerBundle} from '../pine-worker-build.ts'

const input=file=>readFileSync(new URL('../../'+file,import.meta.url),'utf8')
const evidence=JSON.parse(input('testdata/pine-tv-taiwan-call-errors-20261225.json'))
const blocks=JSON.parse(input('testdata/pine-tv-taiwan-value-blocks-20261226.json'))
const written=[...evidence.cases,...blocks.cases]
const libraries={'TradingView/ta/14':'ta-14','TradingView/RelativeValue/3':'RelativeValue-3-compat'}
const day=86_400_000, open=Date.UTC(2025,1,3,1)
const bars=Array.from({length:8},(_,i)=>({time:open+i*day,closeTime:open+i*day+4.5*3600_000,
  open:10+i,high:13+i,low:8+i,close:10+i+(i%3-1)*1.5,volume:500+i}))

let bundle
before(async()=>{ bundle=new TextDecoder().decode(await workerBundle()) })

// One script in a worker of its own: the message of its error, or its plots.
function run(source) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+bundle,{eval:true,stdout:true})
    worker.stdout.resume()
    const timer=setTimeout(()=>finish(()=>reject(Error('worker timed out'))),20_000)
    let model
    function finish(settle){clearTimeout(timer);void worker.terminate();settle()}
    worker.on('error',error=>finish(()=>reject(error)))
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(()=>resolve({error:m.message}))
      if(m.kind==='model')model=m.value
      if(m.kind==='done')finish(()=>resolve({plots:model.series.map(s=>s.points.map(p=>p.value))}))
      if(m.kind==='read'){
        const [first,name,version]=m.args
        const library=typeof first==='string'?libraries[[first,name,version].filter(x=>x!==undefined).join('/')]:libraries[[first.user,first.name,first.version].join('/')]
        const value=m.resource==='library'?input('internal/httpapi/pine_libraries/'+library+'.pine'):
          m.resource==='symbol'?{ticker:'2330',tickerid:'TWSE:2330',prefix:'TWSE',type:'stock',currency:'TWD',timezone:'Asia/Taipei',session:'0900-1330',mintick:0.01}:bars
        worker.postMessage({kind:'data',id:m.id,value})
      }
    })
    worker.postMessage({kind:'execute',source,instanceId:'demo',request:{
      market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}},
      mode:'static',bars}})
  })
}

// The parser's own errors carry the place at their end and no code.
const place=message=>/^第 (\d+) 行，第 (\d+) 欄：/.exec(message)?.slice(1).join(':')??/ at (\d+:\d+)$/.exec(message)?.[1]
const texts={CE10239:/quantities of tuple elements/,CE10092:/Cannot assign a tuple to a variable/,CE10156:/Syntax error at input/,
  CE10133:/default value cannot be a function/,CE10134:/default value assigned to a parameter/,CE10123:/^第 .*Cannot call "(nz|na|fixnan)"/}

test('the compiler errors of TradingView are reported with their codes and places',async()=>{
  const wrong=[]
  const cases=written.filter(c=>c.tradingview.error)
  const check=async({name,source,tradingview})=>{
    const {error}=await run(source)
    if(!error||!(error.includes('('+tradingview.error+')')||texts[tradingview.error]?.test(error))||place(error)!==tradingview.at)
      wrong.push([name,tradingview.error,tradingview.at,error??'ran'])
  }
  for(let i=0;i<cases.length;i+=6)await Promise.all(cases.slice(i,i+6).map(check))
  assert.deepEqual(wrong,[])
})

test('the scripts TradingView runs also run here',async()=>{
  const wrong=[]
  const cases=written.filter(c=>c.tradingview.runs)
  const check=async({name,source})=>{const {error}=await run(source);if(error)wrong.push([name,error])}
  for(let i=0;i<cases.length;i+=6)await Promise.all(cases.slice(i,i+6).map(check))
  assert.deepEqual(wrong,[])
})

const script=body=>'//@version=6\nindicator("t")\n'+body

test('a function that ends in a built-in value returns the value',async()=>{
  const {plots}=await run(script('f() => ta.tr\ng() =>\n    ta.obv\nplot(f())\nplot(ta.tr)\nplot(g())\nplot(ta.obv)\nplot(f() + 1)\nplot(ta.tr + 1)'))
  assert.deepEqual(plots[0],plots[1])
  assert.deepEqual(plots[2],plots[3])
  assert.deepEqual(plots[4],plots[5])
  assert.ok(plots[0].slice(1).every(Number.isFinite))
  const {plots:[position,own]}=await run('//@version=6\nstrategy("s")\nf() => strategy.position_size\nif bar_index == 1\n    strategy.entry("L", strategy.long)\nplot(f())\nplot(strategy.position_size)')
  assert.deepEqual(position,own)
  assert.equal(position.at(-1),1)
})

test('a field of a value without a name has a history',async()=>{
  const {plots}=await run(script(`type T
    float v
f(float s) =>
    chart.point.now(s).price[1]
a = array.from(T.new(close))
plot(close[1])
plot(chart.point.now(close).price[1])
plot(T.new(close).v[1])
plot(a.get(0).v[1])
plot(f(close))`))
  for(const plot of plots.slice(1))assert.deepEqual(plot,plots[0])
  assert.deepEqual(plots[0].slice(1),bars.slice(0,-1).map(b=>b.close))
})

test('a variable may share the name of a built-in one',async()=>{
  const {plots}=await run(script(`f(float high, float low) =>
    close = high - low
    close * 2
g() =>
    time = 1
    volume = 2
    time + volume
plot(f(close, open))
plot(close - open)
plot(g())
plot(volume)
plot(time)`))
  assert.deepEqual(plots[0],bars.map(b=>(b.close-b.open)*2))
  assert.deepEqual(plots[1],bars.map(b=>b.close-b.open))
  assert.deepEqual(plots[2],bars.map(()=>3))
  assert.deepEqual(plots[3],bars.map(b=>b.volume))
  assert.deepEqual(plots[4],bars.map(b=>b.time))
})

test('the elements of a loop choose the overload',async()=>{
  const {plots}=await run(script(`method m(int a) => a * 2
method m(float a) => a * 3.0
f(string k) => str.length(k)
f(float v) => v * 2
f(array<float> r) => r.sum()
f(int i) => i * 10
s = 0.0
for x in array.from(1, 2)
    s += x.m()
for [i, x] in array.from(1.5, 2.5)
    s += x.m() + i.m()
plot(s)
pairs = map.new<string, float>()
pairs.put("a", 1.5)
p = 0.0
for [k, v] in pairs
    p += f(k) + f(v)
plot(p)
r = 0.0
for [i, row] in matrix.new<float>(2, 2, 1.0)
    r += f(i) + f(row)
plot(r)`))
  // TradingView, 2026-12-25: 20, 4 and 14.
  assert.deepEqual(plots.map(p=>p.at(-1)),[20,4,14])
})

test('blocks that give a value, first values and the past agree with TradingView',async()=>{
  const wrong=[], close=(a,b)=>(a==null||Number.isNaN(a))&&(b==null||Number.isNaN(b))||Math.abs(a-b)<1e-6
  const pair=async({name,source})=>{
    const {error,plots}=await run(source)
    if(error||!plots[0].every((value,i)=>close(value,plots[1][i])))wrong.push([name,error??plots])
  }
  const value=async({name,source,last})=>{
    const {error,plots}=await run(source)
    if(error||!last.every((expected,i)=>close(plots[i].at(-1),expected)))wrong.push([name,error??plots.map(p=>p.at(-1))])
  }
  for(let i=0;i<blocks.pairs.length;i+=6)await Promise.all(blocks.pairs.slice(i,i+6).map(pair))
  for(let i=0;i<blocks.values.length;i+=6)await Promise.all(blocks.values.slice(i,i+6).map(value))
  assert.deepEqual(wrong,[])
})

test('an error of t.cell() names its line',async()=>{
  const {error}=await run(script('var t = table.new(position.top_right, 1, 1)\nif barstate.islast\n    t.cell(3, 0, "x")\nplot(close)'))
  assert.match(error,/^RE10039 .*（第 5 行）$/)
})
