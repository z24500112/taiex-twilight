import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {workerBundle} from '../pine-worker-build.ts'
import {lastBarLabels} from '../src/pine-last-labels.ts'

let bundle
before(async()=>{ bundle=new TextDecoder().decode(await workerBundle()) })
const day=86_400_000, open=Date.UTC(2025,1,3,1)
// Twelve daily bars; the odd ones, the last included, close above their open.
const bars=Array.from({length:12},(_,i)=>({time:open+i*day,closeTime:open+i*day+4.5*3600_000,
  open:10,high:12,low:9,close:i%2?11:9,volume:500}))

function model(source) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+bundle,{eval:true})
    const timer=setTimeout(()=>finish(Error('worker timed out')),15_000)
    let value
    function finish(error,result){clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(result)}
    worker.on('error',finish)
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(Error(m.message))
      if(m.kind==='model')value=m.value
      if(m.kind==='read')worker.postMessage({kind:'data',id:m.id,value:m.resource==='calendar'?[]:null})
      if(m.kind==='done')finish(null,value)
    })
    worker.postMessage({kind:'execute',source,instanceId:'notify',request:{
      market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}},
      mode:'static',bars}})
  })
}

test('the texts on the last bar are its labels and its plotshape and plotchar markers', async()=>{
  const chart=await model(`//@version=6
indicator("last bar texts", overlay=true)
up = close > open
if up
    label.new(bar_index, high, "紅K\\n第二行", tooltip="收紅")
if bar_index == 10
    label.new(bar_index + 3, high, "右側狀態")
if barstate.islast
    label.new(time, low, "時間定位", xloc=xloc.bar_time)
var label kept = label.new(bar_index, low, "起始")
if barstate.islast
    kept.set_text("最後更新")
    kept.set_x(bar_index)
if bar_index == 9
    label.new(bar_index, high, "前兩根")
if barstate.islast
    label.new(bar_index, high, "")
plotshape(up, "上漲標記", shape.triangleup, location.belowbar, text="買")
plotshape(up, title="往回標", style=shape.circle, offset=-2, text="回")
plotshape(not up, text="無標題")
plotchar(up, "字元", "★", text="星")
plot(close)`)
  const found=lastBarLabels(chart,bars), last=bars.at(-1).time
  assert.deepEqual(found,[
    {text:'買',xloc:'bar_time',x:last},
    {text:'★\n星',xloc:'bar_time',x:last},
    {text:'最後更新',xloc:'bar_index',x:11},
    // Drawn to the right of the last bar.
    {text:'右側狀態',xloc:'bar_index',x:13},
    {text:'紅K\n第二行',tooltip:'收紅',xloc:'bar_index',x:11},
    {text:'時間定位',xloc:'bar_time',x:last}])
  // A marker drawn back in time and a marker of an earlier bar are not on the last bar.
  assert.ok(chart.labels.some(l=>l.text==='回') && chart.labels.some(l=>l.text==='無標題') && chart.labels.some(l=>l.text==='前兩根'))
})

test('a bar index counts from the model anchor', ()=>{
  const labels=[{text:'A',xloc:'bar_index',x:9},{text:'B',xloc:'bar_index',x:8},{text:'  ',xloc:'bar_index',x:9},{xloc:'bar_index',x:9}]
  // Calculated from the third bar: its bar_index 0 is bars[2], the last is 9.
  assert.deepEqual(lastBarLabels({labels,anchorTime:bars[2].time},bars),[{text:'A',xloc:'bar_index',x:9}])
  // Without an anchor the first bar is bar_index 0, the last is 11.
  assert.deepEqual(lastBarLabels({labels},bars),[])
  assert.deepEqual(lastBarLabels({labels,anchorTime:1},bars),[])
  assert.deepEqual(lastBarLabels({labels},[]),[])
  assert.deepEqual(lastBarLabels({},bars),[])
})
