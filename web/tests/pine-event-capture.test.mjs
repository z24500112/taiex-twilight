import test from 'node:test'
import assert from 'node:assert/strict'
import parser from './browser/pine-event-parity.cjs'

const eventTitles=['dividends','earnings','splits'].flatMap(kind=>['on','off'].flatMap(look=>['on','off'].map(gaps=>kind+'_'+gaps+'_'+look)))
const chartTitles=['chart_time','chart_close_time','chart_open','chart_high','chart_low','chart_close','chart_volume','chart_history','chart_confirmed']
function fixture(){
  const market={symbol:'TWSE:2330',timeframe:'1D',timezone:'Asia/Taipei',currency:'TWD',session:'regular',mintick:1}
  const start=Date.UTC(2025,0,2,1), all=[...eventTitles,...chartTitles]
  const plots=all.map((title,i)=>({id:'p'+(i*3+7),title})).reverse()
  const byTitle=new Map(plots.map(p=>[p.title,p.id]))
  const bars=[0,1,2].map(i=>({time:start+i*86400000,closeTime:start+i*86400000+16200000,open:101,high:105,low:98,close:102,volume:42}))
  const rows=bars.map((b,i)=>({time:b.time/1000,plots:Object.fromEntries([
    ...eventTitles.map((title,j)=>[byTitle.get(title),i===0?null:j]),
    ...Object.values(b).concat([+(i!==2),+(i!==2)]).map((value,j)=>[byTitle.get(chartTitles[j]),value]),
  ])}))
  return {doc:{market,plots,rows,timeUnit:'s'},local:{...market,bars},byTitle}
}

test('synthetic authorized plot shape maps sparse IDs, preserves null/zero, and excludes a forming row',()=>{
  const {doc,local}=fixture()
  const capture=parser.parseCapture(JSON.stringify(doc),local)
  assert.equal(capture.format,'plot-rows-json')
  assert.equal(capture.siteBarsChecked,2);assert.equal(capture.excluded,1)
  assert.deepEqual(capture.rows.map(r=>r.bar),local.bars.slice(0,2))
  assert.deepEqual(capture.rows[0].values,eventTitles.map(()=>null))
  assert.deepEqual(capture.rows[1].values,eventTitles.map((_,i)=>i))
})

test('synthetic plot format rejects missing cells, chart mismatches, duplicate IDs and unconfirmed interior rows',()=>{
  const changes=[
    ({doc,byTitle})=>{delete doc.rows[0].plots[byTitle.get(eventTitles[0])]},
    ({doc})=>{doc.plots.pop()},
    ({doc})=>{doc.plots[0].id=doc.plots[1].id},
    ({doc})=>{doc.plots[0].title=doc.plots[1].title},
    ({doc})=>{doc.rows[0].time+=1},
    ({doc,byTitle})=>{doc.rows[0].plots[byTitle.get('chart_history')]=0},
    ({doc,byTitle})=>{doc.rows[0].plots[byTitle.get('chart_confirmed')]=null},
    ({local})=>{local.symbol='TPEX:2330'},
    ({local})=>{local.bars[1].close=101},
    ({local})=>{local.timeframe='1W'},
    ({local})=>{local.bars.splice(1,1)},
    ({local})=>{delete local.bars},
  ]
  for(const change of changes){
    const f=fixture();change(f)
    assert.throws(()=>parser.parseCapture(JSON.stringify(f.doc),f.local))
  }
})

test('original CSV mode accepts event-only site inputs and checks chart bars when supplied',()=>{
  const {local}=fixture(),bar=local.bars[0]
  const text='Date,Message\n0,EVENTMETA|TWSE:2330|1D|Asia/Taipei|TWD|regular|1\n0,EVENTROW|'+
    Object.values(bar).concat(eventTitles.map(()=>'NaN')).join('|')
  assert.equal(parser.parseCapture(text,{symbol:local.symbol}).format,'pine-logs-csv')
  assert.equal(parser.parseCapture(text,local).siteBarsChecked,1)
  assert.throws(()=>parser.parseCapture(text,{symbol:'TWSE:2317'}))
  local.bars[0].volume++
  assert.throws(()=>parser.parseCapture(text,local),/volume/)
})
