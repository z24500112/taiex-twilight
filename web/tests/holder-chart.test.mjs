import test from 'node:test'
import assert from 'node:assert/strict'
import {attachHolderHistory,holderCoverage,weeklyStepPath,formatHolderChange,holderChangeTone,holderChangeSegments,layoutHolderChangeLabels,holderChangeTooltip} from '../src/holder-chart.ts'
import {formatConditionValue,fieldEvidenceText,describe} from '../src/conditions.ts'
test('weekly history aligns every visible day, regardless of response order, and retains its date',()=>{
 const dates=['2026-10-29','2026-10-30','2026-11-02','2026-11-06','2026-11-09'];const points=new Map(dates.map(d=>[d,{}]))
 attachHolderHistory(points,dates,[{date:'2026-11-06',ratio400:.55,ratio1000:.25},{date:'2026-10-30',ratio400:.5,ratio1000:.2}])
 assert.equal(points.get(dates[0]).holder400,undefined)
 assert.deepEqual(dates.slice(1).map(d=>points.get(d).holder400),[50,50,55.00000000000001,55.00000000000001])
 assert.deepEqual(holderCoverage([...points.values()]),{count:2,from:'2026-10-30',to:'2026-11-06'})
 assert.equal(points.get('2026-11-02').holderDate,'2026-10-30')
 const path=weeklyStepPath([null,50,50,55],i=>i,v=>v)
 assert.equal(path,' M1,50 H2V50 H3V55')
})
test('the retail shares follow their week like the large holders, and a stale or missing week has none',()=>{
 const dates=['2026-10-30','2026-11-02','2026-11-06','2026-11-24'];const points=new Map(dates.map(d=>[d,{}]))
 attachHolderHistory(points,dates,[{date:'2026-10-30',ratio400:.5,ratio1000:.2,retail_ratio:.4012,retail_people:253027,retail_change:null,retail200_ratio:.45,retail200_people:253100,retail400_ratio:.5,retail400_people:253140},
  {date:'2026-11-06',ratio400:.5,ratio1000:.2,retail_ratio:.39,retail_people:250000,retail_change:-1.12,retail200_ratio:.44,retail200_change:-1,retail400_ratio:.49,retail400_change:-1}])
 assert.deepEqual(dates.map(d=>points.get(d).retail100),[40.12,40.12,39,null])
 assert.equal(points.get('2026-11-02').retail100People,253027)
 assert.deepEqual(dates.map(d=>points.get(d).retail100Change),[null,null,-1.12,null])
 assert.deepEqual(dates.map(d=>points.get(d).retail200),[45,45,44,null])
 assert.deepEqual(dates.map(d=>points.get(d).retail400),[50,50,49,null])
 assert.equal(points.get('2026-11-02').retail400People,253140)
 assert.deepEqual(dates.map(d=>points.get(d).retail400Change),[undefined,undefined,-1,null])
 const none=new Map([['2026-11-06',{}]])
 attachHolderHistory(none,['2026-11-06'],[{date:'2026-11-06',ratio400:.5,ratio1000:.2}])
 assert.equal(none.get('2026-11-06').retail100,null)
})
test('missing and stale weeks stay missing; single-week scope is explicit',()=>{
 const dates=['2026-11-09','2026-12-01'];const points=new Map(dates.map(d=>[d,{}]))
 attachHolderHistory(points,dates,[{date:'2026-11-06',ratio400:.5,ratio1000:null}])
 assert.equal(points.get(dates[1]).holder400,null);assert.equal(holderCoverage([...points.values()]).count,1)
})
test('percent and weekly percentage-point units differ and evidence preserves dates',()=>{
 assert.equal(formatConditionValue(.55,'小數比例'),'55.00%')
 assert.equal(formatConditionValue(-1.5,'百分點'),'-1.5 百分點')
 assert.equal(formatConditionValue(1.5,'小數比例'),'150.00%')
 assert.match(fieldEvidenceText({stat_date:'2026-11-06',previous_stat_date:'2026-10-30'}),/2026-11-06.*2026-10-30/)
 assert.match(describe({op:'gte',left:{field:'large_holder'},right:{value:.5}},[{id:'large_holder',name:'大戶持股比例',unit:'小數比例'}]),/50%/)
})

const week=(date,ratio400,ratio1000,change400=null,change1000=null,previous)=>({holderDate:date,holderPreviousDate:previous,holder400:ratio400,holder1000:ratio1000,holder400Change:change400,holder1000Change:change1000})

test('weekly change labels use the percent symbol and normalize rounded negative zero',()=>{
 assert.equal(formatHolderChange(1.28),'+1.28%')
 assert.equal(formatHolderChange(-1.28),'−1.28%')
 for(const value of [0,-0,-0.004,0.004]){assert.equal(formatHolderChange(value),'0.00%');assert.equal(holderChangeTone(value),'flat')}
 assert.equal(formatHolderChange(1.005),'+1.01%')
 assert.equal(formatHolderChange(null),'—');assert.equal(formatHolderChange(NaN),'—')
 assert.equal(holderChangeTone(-1.28),'down');assert.equal(holderChangeTone(1.28),'up')
})

test('each series labels each weekly transition once, even when levels do not change',()=>{
 const a=week('2026-10-30',85.53,82),b=week('2026-11-06',84.25,82,-1.28,0,'2026-10-30')
 const segments=holderChangeSegments([a,a,a,b,b])
 assert.equal(segments.length,2)
 for(const s of segments){assert.equal(s.fromIndex,0);assert.equal(s.toIndex,3);assert.equal(s.fromDate,a.holderDate);assert.equal(s.toDate,b.holderDate)}
 assert.equal(segments.find(s=>s.series==='holder400').change,-1.28)
 assert.equal(segments.find(s=>s.series==='holder1000').change,0)
 assert.deepEqual(holderChangeSegments([b,b]),[])
})

test('missing, stale and nonadjacent weekly data never gain a change label',()=>{
 const a=week('2026-10-30',85,82),b=week('2026-11-06',84,81,-1,-1,'2026-10-30')
 assert.deepEqual(holderChangeSegments([a,undefined,b]),[])
 assert.deepEqual(holderChangeSegments([a,week('2026-11-13',83,80,-1,-1,'2026-11-06')]),[])
 assert.deepEqual(holderChangeSegments([a,week('2026-11-06',84,81,null,null)]),[])
 const oneMissing=holderChangeSegments([a,{...a,holder400:null},b])
 assert.deepEqual(oneMissing.map(s=>s.series),['holder1000'])
 // An intermediate statistical week can be absent from the visible price rows.
 assert.deepEqual(holderChangeSegments([a,{...b,holderPreviousDate:'2026-11-02'}]),[])
})

test('small-holder lines get the same weekly percent labels, placed apart',()=>{
 const retail=(date,r100,r200,r400,c100=null,c200=null,c400=null,previous)=>({holderDate:date,holderPreviousDate:previous,retail100:r100,retail200:r200,retail400:r400,retail100Change:c100,retail200Change:c200,retail400Change:c400,holder400:20,holder1000:15})
 const a=retail('2026-11-27',76.5,79.4,81.2),b=retail('2026-12-04',76.24,79.26,81.03,-0.26,-0.14,-0.17,'2026-11-27')
 const segments=holderChangeSegments([a,a,b,b],['retail100','retail200','retail400'])
 assert.deepEqual(segments.map(s=>[s.series,s.change]),[['retail100',-0.26],['retail200',-0.14],['retail400',-0.17]])
 // Without the series list only the large-holder lines are labelled.
 assert.ok(holderChangeSegments([a,b]).every(s=>s.series==='holder400'||s.series==='holder1000'))
 const y=v=>200-(v-75)*25
 const labels=layoutHolderChangeLabels(segments,i=>40+i*100,y,{left:12,right:400,top:2,bottom:220})
 assert.equal(labels.length,3)
 assert.deepEqual(labels.map(l=>l.text).sort(),['−0.14%','−0.17%','−0.26%'])
 const at=series=>labels.find(l=>l.series===series)
 assert.ok(at('retail400').y<y(81.2),'the top line is labelled above it')
 assert.ok(at('retail200').y>y(79.4)&&at('retail100').y>y(76.5),'the lower lines are labelled below them')
 // With no room below the bottom line the label goes above it, off the line.
 const tight=layoutHolderChangeLabels(segments,i=>40+i*100,y,{left:12,right:400,top:2,bottom:y(76.5)+8})
 const bottom=tight.find(l=>l.series==='retail100')
 assert.ok(bottom&&bottom.box.bottom<y(76.5),JSON.stringify(bottom))
})

test('weekly source dates remain available to the tooltip after slicing the chart',()=>{
 const points=new Map(['2026-10-30','2026-11-06','2026-11-09','2026-12-01'].map(d=>[d,{}]))
 attachHolderHistory(points,[...points.keys()],[{date:'2026-10-30',ratio400:.8553,ratio1000:.82},{date:'2026-11-06',ratio400:.8425,ratio1000:.82,change400:-1.28,change1000:0}])
 const text=holderChangeTooltip(points.get('2026-11-09'))
 assert.match(text,/2026-10-30 → 2026-11-06/);assert.match(text,/−1.28%/);assert.match(text,/0.00%/)
 assert.equal(points.get('2026-12-01').holder400Change,null)
 assert.match(holderChangeTooltip(undefined),/資料不足/)
})

test('label layout prioritizes selection then latest, and stays nonoverlapping within small charts',()=>{
 const segments=holderChangeSegments([week('2026-10-23',85,80),week('2026-10-30',86,81,1,1),week('2026-11-06',85,80,-1,-1),week('2026-11-13',86,81,1,1)])
 const bounds={left:12,right:210,top:2,bottom:76}
 const labels=layoutHolderChangeLabels(segments,i=>20+i*54,v=>40-(v-80)*2,bounds,'2026-10-30')
 assert.ok(labels.length>0&&labels.length<segments.length)
 assert.equal(labels[0].toDate,'2026-10-30')
 for(const [i,a] of labels.entries()){
  assert.ok(a.box.left>=bounds.left&&a.box.right<=bounds.right&&a.box.top>=bounds.top&&a.box.bottom<=bounds.bottom)
  for(const b of labels.slice(i+1))assert.ok(!(a.box.left<b.box.right&&a.box.right>b.box.left&&a.box.top<b.box.bottom&&a.box.bottom>b.box.top))
 }
 const wide=layoutHolderChangeLabels(segments,i=>70+i*140,v=>100-(v-80)*10,{left:12,right:550,top:2,bottom:140})
 assert.equal(wide.length,segments.length)
 assert.equal(wide[0].toDate,'2026-11-13')
 for(const label of wide)assert.equal(label.x,(70+label.fromIndex*140+70+label.toIndex*140)/2)
})
