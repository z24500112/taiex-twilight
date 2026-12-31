import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {advance,between,flowBlocks,flowColor,rowScales,flowNumber,flowScale,frameLabel,measured,monthEnd,playFrames,pointsAt,ranked,streak,withToday} from '../src/industry-flow.ts'

const near=(a,b,e=1e-9)=>assert.ok(Math.abs(a-b)<=e,`${a} is not ${b}`)
// Two industries over thirty days: 甲 trades 100 of 200 million, on the last day 150 of 200.
const day=n=>new Date(Date.UTC(2026,10,1+n)).toISOString().slice(0,10)
const flow={unit:'day',industries:['甲','乙'],frames:Array.from({length:30},(_,n)=>({date:day(n),values:n<29?[[100,1,10,-5,1,20,3,1,5],[100,-1,-10,5,-1,-20,1,3,5]]:[[150,2,null,null,null,30,4,0,5],[50,-2,null,null,null,-30,0,4,5]]}))}

test('a day beside the twenty before it',()=>{
  const frames=playFrames(flow,'day',5)
  assert.equal(frames.length,5)
  const last=frames.at(-1), [a,b]=last.points
  assert.deepEqual([last.date,last.from,last.to,last.partial,frames[0].partial],[day(29),day(29),day(29),true,false])
  near(a.share,75);near(a.delta,25);near(b.delta,-25);near(a.amount,1.5);near(a.move,2,1e-9);near(a.broker,.3)
  assert.deepEqual([a.foreign,a.inst,a.up,a.down],[null,null,4,0])
  near(frames[0].points[0].inst,.06)
})

test('five days together, a day at a time',()=>{
  const last=playFrames(flow,'week',3).at(-1), a=last.points[0]
  assert.deepEqual([last.from,last.to],[day(25),day(29)])
  near(a.share,55);near(a.delta,5);near(a.amount,1.1);near(a.move,(1.01**4*1.02-1)*100,1e-9);near(a.foreign,.4);near(a.broker,1.1)
})

test('no more frames than there are days to compare with',()=>{
  assert.equal(playFrames(flow,'day',250).length,20)
  assert.equal(playFrames(flow,'week',250).length,16)
  assert.equal(playFrames({...flow,frames:flow.frames.slice(0,4)},'day',60).length,0)
})

test('months beside the three before, with the days they have',()=>{
  const months={unit:'month',industries:['甲','乙'],frames:['2026-08','2026-09','2026-10','2026-11'].map((date,n)=>({date,days:20,values:[[n<3?2000:3000,5,100,0,0,0,1,1,2],[2000,0,0,0,0,0,1,1,2]]}))}
  const last=playFrames(months,'month',99).at(-1)
  assert.deepEqual([last.from,last.to],['2026-11-01','2026-11-30'])
  near(last.points[0].delta,10);near(last.points[0].amount,1.5)
  assert.equal(monthEnd('2028-02'),'2028-02-29')
})

test('today takes its place, and gives way to the day\'s own',()=>{
  const live={date:day(30),live:true,time:null,values:{甲:[10,3,null,null,null,null,1,0,1],丙:[5,1,null,null,null,null,1,0,1]}}
  const more=withToday(flow,live)
  assert.deepEqual([more.frames.length,more.industries,more.frames[0].values.length,more.frames.at(-1).values[1]],[31,['甲','乙','丙'],3,null])
  assert.equal(withToday(more,{...live,live:true}).frames.length,31)
  assert.equal(withToday(more,{...live,live:false,values:{甲:[20,3,1,1,1,1,1,0,1]}}).frames.at(-1).values[0][0],20)
  assert.equal(withToday(flow,null),flow)
  assert.equal(playFrames(more,'day',2,day(30)).at(-1).live,true)
})

test('between two frames, and the order in one',()=>{
  const frames=playFrames(flow,'day',2), mid=pointsAt(frames,.5)
  near(mid[0].share,62.5);near(mid[0].foreign,.1)
  assert.equal(pointsAt(frames,1),frames[1].points)
  assert.equal(between(null,frames[0].points[0],.2),null)
  assert.deepEqual(ranked(frames[1].points,'share').map(x=>x[0]),[0,1])
  assert.deepEqual(ranked(frames[1].points,'foreign'),[])
  assert.equal(measured(null,'share'),null)
})

test('how long it has gone one way',()=>{
  const frames=playFrames(flow,'day',10)
  assert.equal(streak(frames,8,0,'broker'),9)
  assert.equal(streak(frames,9,0,'share'),1)
  assert.equal(streak(frames,9,0,'foreign'),0)
})

test('blocks fill the map by what was traded',()=>{
  const blocks=flowBlocks(playFrames(flow,'day',1)[0].points,400,200)
  near(blocks[0].width*blocks[0].height,60000,1e-6);near(blocks[1].width*blocks[1].height,20000,1e-6)
  assert.equal(flowBlocks([null],400,200)[0],null)
})

test('the grid is grey where nothing much happened, each industry by its own',()=>{
  assert.deepEqual([flowColor(0,5),flowColor(5,5),flowColor(50,5),flowColor(-5,5)],['rgb(62,73,90)','rgb(220,38,47)','rgb(220,38,47)','rgb(26,140,82)'])
  const most=rowScales(playFrames(flow,'day',10),'broker')
  near(most[0],.3);near(most[1],.3)
  assert.deepEqual(rowScales([],'share'),[])
})

test('scales, numbers and dates as they are read',()=>{
  const scale=flowScale(playFrames(flow,'day',5),'share')
  assert.ok(scale.x>=25&&scale.y>=2&&scale.amount>=1.5)
  assert.deepEqual([flowNumber(5.163),flowNumber(-6.774),flowNumber(0.004),flowNumber(-154.83),flowNumber(12.34),flowNumber(null),flowNumber(1234.5)],['+5.16','−6.77','0','−155','+12.3','—','+1,235'])
  assert.deepEqual([frameLabel('2026-12'),frameLabel('2026-12-23')],['2026/12','2026/12/23（週三）'])
})

test('the play head stops at the end or starts again',()=>{
  assert.deepEqual(advance(0,.05,2,10,false),{at:.1,on:true})
  assert.deepEqual(advance(8.95,.1,2,10,false),{at:9,on:false})
  assert.deepEqual(advance(8.95,.1,2,10,true),{at:0,on:true})
  assert.deepEqual(advance(3,-1,2,10,false),{at:3,on:true})
  assert.deepEqual(advance(0,.1,2,1,true),{at:0,on:false})
})

test('the figures the server works out as well (testdata/industry-flow-play.json)',()=>{
  const kept=JSON.parse(readFileSync(new URL('../../testdata/industry-flow-play.json',import.meta.url),'utf8'))
  const flows=[kept.day,kept.day,kept.month,withToday(kept.day,kept.live),withToday(kept.day,kept.settled)]
  kept.plays.forEach((p,n)=>{
    const frames=JSON.parse(JSON.stringify(playFrames(flows[n],p.unit,p.range,p.live)))
    assert.deepEqual(frames,p.frames)
    for (const m of Object.keys(p.streaks)) assert.deepEqual(frames.map((f,k)=>f.points.map((x,i)=>streak(frames,k,i,m)*Math.sign(measured(x,m)??0)+0)),p.streaks[m])
  })
})
