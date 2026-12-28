import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {workerBundle} from '../pine-worker-build.ts'

// A bar that comes several times is run several times, each from what the bar
// before left (pine-rollback-build.ts): whatever a script draws, it is what the
// script draws on these bars when they are history.
let bundle
before(async()=>{ bundle=new TextDecoder().decode(await workerBundle()) })
const day=86_400_000, open=Date.UTC(2025,1,3,1)
const closes=[11,9,12,14,13,10,12,15,11,16,13,17,14,12]
const bar=(i,close,forming=false)=>({time:open+i*day,closeTime:open+i*day+4.5*3600_000,open:12+(i%3-1),high:Math.max(18,close),low:Math.min(8,close),close,volume:500+i,...(forming&&{forming})})
const history=closes.slice(0,10).map((close,i)=>bar(i,close))
const last=(bars,...more)=>[...bars.slice(0,-1),...more]
/** The bars after each update: two of the open bar, its close, a new bar that
 *  comes three times and closes, and one that is over when it comes. */
function sequence() {
  const steps=[[...history,bar(10,13,true)]]
  const next=bars=>{steps.push(bars);return bars}
  let bars=next(last(steps[0],bar(10,18,true)))
  bars=next(last(bars,bar(10,9,true)))
  bars=next(last(bars,bar(10,closes[10])))
  bars=next([...bars,bar(11,8,true)])
  bars=next(last(bars,bar(11,19,true)))
  bars=next(last(bars,bar(11,12,true)))
  bars=next(last(bars,bar(11,closes[11])))
  bars=next([...bars,bar(12,closes[12])])
  next([...bars,bar(13,closes[13],true)])
  return steps
}
/** Bars of three days, from those there are. */
function grouped(bars) {
  const out=[]
  for(const [i,b] of bars.entries()){
    if(i%3===0)out.push({...b,closeTime:b.time+2*day+4.5*3600_000,forming:true})
    else Object.assign(out.at(-1),{high:Math.max(out.at(-1).high,b.high),low:Math.min(out.at(-1).low,b.low),close:b.close,volume:out.at(-1).volume+b.volume})
    if(i%3===2)out.at(-1).forming=!!b.forming
  }
  return out
}
function run(source,steps,mode) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+bundle,{eval:true,stdout:true})
    worker.stdout.resume()
    const timer=setTimeout(()=>finish(Error('worker timed out')),30_000), frames=[], logs=[], drawings=[]
    function finish(error,result){clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(result)}
    worker.on('error',finish)
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(Error(m.message))
      else if(m.kind==='logs')logs.push(...m.value.map(l=>l.text.replace(/^\[.*?\] /,'')))
      else if(m.kind==='read'){
        const [ticker]=m.args
        if(m.resource==='symbol')worker.postMessage({kind:'data',id:m.id,value:{ticker:'2330',tickerid:ticker,prefix:'TWSE',type:'stock',currency:'TWD',timezone:'Asia/Taipei',session:'0900-1330',mintick:0.01}})
        else if(m.resource==='bars'){
          const {from=0,to=Infinity}=m.args[2]??{}, bars=steps[frames.length]
          // Another stock has the days, with prices of its own.
          const asked=m.args[1]==='3D'?grouped(bars):bars.map(b=>({...b,close:b.close+b.volume%7}))
          worker.postMessage({kind:'data',id:m.id,value:asked.filter(b=>b.time>=from&&b.time<=to)})
        } else worker.postMessage({kind:'data',id:m.id,value:[]})
      } else if(m.kind==='model'){
        frames.push(m.value.series.map(s=>s.points.map(p=>p.value)))
        drawings.push(Object.fromEntries(['labels','lines','boxes','fills','tables'].map(kind=>[kind,JSON.parse(JSON.stringify(m.value[kind]??null,(key,value)=>key==='id'?undefined:value))])))
        if(frames.length===steps.length)finish(null,{frames,logs,drawings})
        else worker.postMessage({kind:'bars',bars:steps[frames.length]})
      }
    })
    worker.postMessage({kind:'execute',source:'//@version=6\nindicator("t")\n'+source,instanceId:'t',request:{mode,bars:steps[0],
      market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}}}})
  })
}
async function asHistory(source) {
  const steps=sequence(), {frames}=await run(source,steps,'live')
  for(const [i,bars] of steps.entries())
    assert.deepEqual(frames[i],(await run(source,[bars],'static')).frames[0],'after update '+i)
}

// TradingView, 2026-12-28 (testdata/live-20261228): on each
// update a deleted label is back, and a text, a place, a cell and a colour are what
// they were at the close of the bar before.
test('an update takes back what was done to an older drawing',async()=>{
  const source=`
var line moved = line.new(bar_index, close, bar_index, close)
var line other = line.new(bar_index, low, bar_index, low)
var linefill fill = linefill.new(moved, other, color.blue)
var label note = label.new(bar_index, high, "")
var label gone = na
var box area = box.new(bar_index, high, bar_index, low)
var table grid = table.new(position.top_right, 2, 2)
if bar_index % 4 == 0
    gone := label.new(bar_index, low, "gone")
line.set_x2(moved, line.get_x2(moved) + 1)
label.set_text(note, label.get_text(note) + "x")
box.set_right(area, box.get_right(area) + 1)
if close > 12
    label.delete(gone)
    label.set_color(note, color.red)
    linefill.set_color(fill, color.green)
    table.cell(grid, bar_index % 2, 0, str.tostring(bar_index))
    table.set_bgcolor(grid, color.yellow)
if bar_index == 11 and close > 18
    table.merge_cells(grid, 0, 0, 1, 0)
    line.delete(other)
plot(line.get_x2(moved))
plot(str.length(label.get_text(note)))
plot(box.get_right(area))
plot(label.all.size())
plot(line.all.size())
plot(linefill.all.size())`
  const steps=sequence(), {frames,drawings}=await run(source,steps,'live')
  for(const [i,bars] of steps.entries()){
    const history=await run(source,[bars],'static')
    assert.deepEqual(frames[i],history.frames[0],'after update '+i)
    assert.deepEqual(drawings[i],history.drawings[0],'the drawings after update '+i)
  }
  for(const kind of ['labels','lines','boxes','tables'])assert.ok(drawings.at(-1)[kind]?.length,kind)
})

test('an updated bar has the history of an expression',()=>asHistory(`
plot(ta.sma(close, 3)[1])
plot((close + open)[1])
plot((close + open)[4])
plot((close > open ? close : open)[1])
plot(ta.ema(close, 3)[2])
plot(math.max(close, open)[1])
plot(ta.stoch(close, high, low, 5)[1])
plot(nz(ta.sma(close, 3)[1]) - ta.sma(close, 3)[2])`))

test('an updated bar has what the built-ins had after the bar before',()=>asHistory(`
plot(ta.change(ta.sma(close, 3)))
plot(ta.change(close + open, 2))
plot(ta.crossover(ta.ema(close, 2), ta.sma(close, 4)) ? 1 : 0)
plot(ta.crossunder(close, ta.sma(close, 3)) ? 1 : 0)
plot(ta.valuewhen(ta.cross(close, open[1]), close, 0))
plot(ta.barssince(ta.rising(close, 2)))
plot(ta.highest(high - low, 4)[1])
plot(ta.rsi(close, 4)[1])
plot(ta.cum(close)[1])
plot(fixnan(close > open ? close : na))
plot(ta.pivothigh(close, 2, 1))
plot(ta.percentrank(close, 5))
plot(ta.linreg(close, 4, 0)[1])`))

test('an updated bar has the variables of the bar before',()=>asHistory(`
type P
    float v = 0
    float[] h
var p = P.new(0, array.new<float>())
p.v += (close - open)[1] > 0 ? 1 : 0
p.h.push(nz((close + 1)[1]))
var float a = na
a := na(a[1]) ? close : (a[1] * 2 + close) / 3
var int n = 0
n += 1
plot(p.v)
plot(p.h.last())
plot(p.h.sum())
plot(p.h.size())
plot(a)
plot(a[1])
plot((a + 1)[1])
plot(n)`))

test('calls in functions and tuples keep their own history',()=>asHistory(`
f(float x) =>
    b = ta.sma(x, 2)
    [b[1], (x + open)[1], ta.change(x), nz(b[2])]
[p, q, r, s] = f(close)
[p2, q2, r2, s2] = f(high - low)
g(int n) => close[n] + (high - low)[n]
method m(float x) => ta.sma(x, 2)[1]
plot(p)
plot(q)
plot(r)
plot(s)
plot(q2)
plot(s2)
plot(g(2))
plot(g(bar_index % 3 + 1))
plot(close.m())`))

test('calls in loops and branches keep their own history',()=>asHistory(`
float t = 0
for i = 1 to 3
    t += nz((close * i)[1]) + nz(ta.sma(close, i + 1))
plot(t)
float u = 0
if close > 12
    u := nz((close - open)[1]) + ta.cum(1)
else
    u := -ta.cum(1)
plot(u)
float w = close > 12 ? ta.ema(close, 3) : 0
plot(w)
float z = switch
    close > 14 => ta.sma(close, 2)
    close > 11 => ta.sma(close, 2) + 100
    => 0
plot(z)
int k = 0
while k < 3 and close > 10
    k += 1
    t := nz((close + k)[1])
plot(t)`))

test('requests keep the history of their expressions and what they gave with gaps',()=>asHistory(`
plot(request.security(syminfo.tickerid, "3D", ta.sma(close, 2)[1], lookahead = barmerge.lookahead_on))
plot(request.security("TWSE:2317", "1D", (close + open)[1]))
plot(request.security("TWSE:2317", "1D", close, gaps = barmerge.gaps_on))
f() =>
    a = ta.ema(close, 2)
    a[1]
plot(request.security("TWSE:2317", "1D", f()))`))

test('a varip and the logs go on where everything else goes back',async()=>{
  const steps=sequence().slice(0,5)
  const {frames,logs}=await run(`
varip int all = 0
all += 1
var int bars = 0
bars += 1
int before = (bars * 10)[1]
plot(all)
plot(bars)
plot(before)
if barstate.islast
    log.info(str.tostring(all) + " " + str.tostring(before))`,steps,'live')
  // Eleven bars of history, three updates of the last one, then a new one.
  assert.deepEqual(frames.map(([all,bars,before])=>[all.at(-1),bars.at(-1),before.at(-1)]),[[11,11,100],[12,11,100],[13,11,100],[14,11,100],[15,12,110]])
  assert.deepEqual(logs,['11 100','12 100','13 100','14 100','15 110'])
})
