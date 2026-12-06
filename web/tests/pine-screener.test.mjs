import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {workerBundle} from '../pine-worker-build.ts'

let bundle
before(async()=>{ bundle=new TextDecoder().decode(await workerBundle()) })
const day=86_400_000, open=Date.UTC(2025,1,3,1)
const bars=Array.from({length:12},(_,i)=>({time:open+i*day,closeTime:open+i*day+4.5*3600_000,
  open:10,high:12,low:9,close:i%2?11:9,volume:500}))

// Runs a script and asks the worker what the Pine Screener reads from it.
function screen(source) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+bundle,{eval:true})
    const timer=setTimeout(()=>finish(Error('worker timed out')),15_000)
    let model
    function finish(error,result){clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(result)}
    worker.on('error',finish)
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(Error(m.message))
      if(m.kind==='model')model=m.value
      if(m.kind==='read')worker.postMessage({kind:'data',id:m.id,value:m.resource==='calendar'?[]:null})
      if(m.kind==='done')worker.postMessage({kind:'screener',id:7})
      if(m.kind==='reply'&&m.id===7)finish(null,{model,view:m.value})
    })
    worker.postMessage({kind:'execute',source,instanceId:'screen',request:{
      market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}},
      mode:'static',bars}})
  })
}

test('the screener reads each plot display and the last two alertcondition values', async()=>{
  const {model,view}=await screen(`//@version=6
indicator("screen")
plot(close, "all")
plot(close, "screener", display = display.pine_screener)
plot(close, "window", display = display.data_window)
plot(close, "both", display = display.data_window + display.pine_screener)
plot(close, "not screener", display = display.all - display.pine_screener)
plot(close, "none", display = display.none)
plotshape(close > open, "shape")
alertcondition(close > open, "Up", "up")
alertcondition(bar_index == 10, "Bar ten", "ten")
alertcondition(false, "Never", "never")`)
  assert.deepEqual(view.plots.map(p=>[p.title,p.screener]),[
    ['all',true],['screener',true],['window',false],['both',true],['not screener',false],['none',false],['shape',true]])
  // The ids match the chart model's series.
  assert.deepEqual(view.plots.map(p=>p.id),model.series.map(s=>s.id))
  // The last bar (11) is an up bar; bar 10 was not.
  assert.deepEqual(view.alerts.map(({title,bar,value,previous})=>({title,bar,value,previous})),[
    {title:'Up',bar:11,value:true,previous:false},
    {title:'Bar ten',bar:11,value:false,previous:true},
    {title:'Never',bar:11,value:false,previous:false}])
  // The chart model is unchanged: display carries no screener flag.
  assert.deepEqual(Object.keys(model.series[0].display).sort(),['dataWindow','legend','pane','priceScale'])
})
