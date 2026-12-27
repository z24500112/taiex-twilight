import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import {readdirSync,readFileSync} from 'node:fs'
import {workerBundle} from '../pine-worker-build.ts'
import {pineTemplateGroups,pineTemplates} from '../src/pine-templates.ts'

const folder=new URL('../src/pine-templates/',import.meta.url)
const source=id=>readFileSync(new URL(id+'.pine',folder),'utf8')

test('every template has a script, a group and words of its own',()=>{
  assert.deepEqual(pineTemplates.map(t=>t.id+'.pine').sort(),readdirSync(folder).sort())
  assert.equal(new Set(pineTemplates.map(t=>t.id)).size,pineTemplates.length)
  assert.equal(new Set(pineTemplates.map(t=>t.name)).size,pineTemplates.length)
  for(const g of pineTemplateGroups)assert.ok(pineTemplates.some(t=>t.group===g.id),g.id)
  for(const t of pineTemplates){
    assert.ok(pineTemplateGroups.some(g=>g.id===t.group),t.id)
    assert.ok(t.what.length>12&&t.how.length>8,t.id)
    const text=source(t.id)
    assert.match(text,/^\/\/@version=6\n(indicator|strategy)\("/,t.id)
    assert.ok(!text.includes('\r'),t.id)
    // Where the card says the script is drawn is where the script draws.
    assert.equal(text.startsWith('//@version=6\nstrategy(')?'strategy':/^indicator\([^\n]*overlay = true/m.test(text)?'overlay':'pane',t.place,t.id)
  }
})

test('the ones that are the site\'s own design say so',()=>{
  assert.deepEqual(pineTemplates.filter(t=>t.own).map(t=>t.name),[
    '多空儀表板','十八個公開公式一覽','本益比河流圖','股價淨值比河流圖','殖利率河流圖','除息與填息統計','和大盤比強弱',
    '兩檔股票的價差配對','多檔動量與波動排行表','盈餘成長驚喜',
    '日週月趨勢一覽表','均線扣抵與未來方向','均線糾結後帶量突破','漲跌速度變化','KD 鈍化追蹤',
    '連漲連跌統計','和大盤比的短線超漲超跌','停損與可買張數試算','依波動調整持股比例','漲跌偏向（大漲還是大跌多）',
    '從高點回檔幅度','漲跌停統計','近 6 日累積漲跌提醒','大量 K 棒關鍵價',
    '我的持股損益線','缺口回補統計','相似歷史日統計','雙動量策略','布林加 RSI 雙重確認策略','三個條件都成立才買策略','定期定額回測'])
})

let bundle
before(async()=>{ bundle=new TextDecoder().decode(await workerBundle()) })
const day=86_400_000, open=Date.UTC(2025,1,3,1)
let seed=7, price=100
const random=()=>(seed=seed*16807%2147483647)/2147483647
const bars=Array.from({length:320},(_,i)=>{
  // Now and then a day opens away from the last one.
  const from=price+=i%40===39?(i%80===39?4:-4):0, to=price=Math.max(20,Math.round((price+(random()-.49)*4)*10)/10)
  return {time:open+i*day,closeTime:open+i*day+4.5*3600_000,open:from,close:to,high:Math.max(from,to)+Math.round(random()*15)/10,
    low:Math.min(from,to)-Math.round(random()*15)/10,volume:Math.round(1e6*(.5+random()))}
})
// Earnings a share, published every 91 days.
const quarters={unit:'TWD/share',items:Array.from({length:8},(_,i)=>({time:open+(i-4)*91*day,value:2+i*.25}))}
const symbol={ticker:'2330',tickerid:'TWSE:2330',prefix:'TWSE',type:'stock',mintick:0.1,pricescale:10,minmove:1,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}

function run(text,candles=bars,figures=quarters) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+bundle,{eval:true,stdout:true})
    worker.stdout.resume()
    const timer=setTimeout(()=>finish(()=>reject(Error('worker timed out'))),30_000)
    let model
    function finish(settle){clearTimeout(timer);void worker.terminate();settle()}
    worker.on('error',error=>finish(()=>reject(error)))
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(()=>reject(Error(m.message)))
      if(m.kind==='model')model=m.value
      if(m.kind==='done')finish(()=>resolve(model))
      if(m.kind==='read'){
        const value=m.resource==='events'?figures:m.resource==='symbol'?symbol:m.resource==='calendar'?bars.map(b=>({date:new Date(b.time+8*3600_000).toISOString().slice(0,10),open:true}))
          .filter(d=>d.date.startsWith(String(m.args[0]))):candles
        worker.postMessage({kind:'data',id:m.id,value})
      }
    })
    worker.postMessage({kind:'execute',source:text,instanceId:'demo',request:{market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:symbol},mode:'static',bars:candles}})
  })
}

test('every template runs and draws something',async()=>{
  const wrong=[]
  assert.equal(pineTemplates.length,89)
  const check=async t=>{
    try{
      const model=await run(source(t.id))
      const numbers=model.series.some(s=>s.points.some(p=>typeof p.value==='number'&&Number.isFinite(p.value)))
      const drawn=/"(?:lines|boxes|labels|tables)":\[\{/.test(JSON.stringify(model))
      if(!numbers&&!drawn)wrong.push([t.id,'nothing drawn'])
    }catch(error){wrong.push([t.id,error.message])}
  }
  for(let i=0;i<pineTemplates.length;i+=6)await Promise.all(pineTemplates.slice(i,i+6).map(check))
  assert.deepEqual(wrong,[])
})

test('a stock with a few candles and no figures stops none of them',async()=>{
  const wrong=[], few=bars.slice(0,3), none={unit:'',items:[]}
  const check=async t=>{ try{await run(source(t.id),few,none)}catch(error){wrong.push([t.id,error.message])} }
  for(let i=0;i<pineTemplates.length;i+=6)await Promise.all(pineTemplates.slice(i,i+6).map(check))
  assert.deepEqual(wrong,[])
})
