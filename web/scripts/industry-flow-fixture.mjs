// Writes testdata/industry-flow-play.json: a made-up market's days and months
// and what playFrames, withToday and streak make of them, which
// internal/industryflow/play.go is held to. Run it only when the figures
// themselves are meant to change:
// node --experimental-strip-types scripts/industry-flow-fixture.mjs
import {writeFileSync} from 'node:fs'
import {measured,playFrames,ranked,streak,withToday} from '../src/industry-flow.ts'

let seed=20270101
const random=()=>(seed=seed*48271%2147483647)/2147483647
const names=['半導體業','電子零組件業','航運業','鋼鐵工業','未分類'], round=(v,digits=0)=>Number(v.toFixed(digits))+0
const values=(i,dealt=true,brokers=true)=>[round(9000/(i+1)*(.6+random()),0),round((random()-.5)*6,3),dealt?round((random()-.5)*900/(i+1)):null,dealt?round((random()-.5)*300/(i+1)):null,dealt?round((random()-.5)*90):null,brokers?round((random()-.45)*700/(i+1)):null,Math.floor(random()*30),Math.floor(random()*30),60]
const date=n=>new Date(Date.UTC(2026,10,1+n)).toISOString().slice(0,10)
// An industry nothing of traded on a few days, one that comes late; the last
// day without its brokers.
const day={unit:'day',industries:names,frames:Array.from({length:48},(_,n)=>({date:date(n),values:names.map((_,i)=>i===3&&n%11===4||i===4&&n<20?null:values(i,true,n<47))}))}
const month={unit:'month',industries:names,frames:Array.from({length:9},(_,n)=>({date:`2026-0${n+1}`,days:15+n,values:names.map((_,i)=>i===4&&n<2?null:values(i))}))}
const live={date:date(48),live:true,time:null,values:Object.fromEntries([...names.slice(0,3),'生技醫療業'].map((name,i)=>[name,values(i,false,false)]))}
const settled={date:date(47),live:false,time:null,values:Object.fromEntries(names.map((name,i)=>[name,values(i)]))}
const measures=['share','inst','foreign','trust','broker']
const told=(flow,unit,range,liveDate='')=>{
  const frames=playFrames(flow,unit,range,liveDate), last=frames.length-1
  return {unit,range,live:liveDate,industries:flow.industries,frames,
    ranked:Object.fromEntries(measures.map(m=>[m,ranked(frames[last].points,m).map(x=>flow.industries[x[0]])])),
    // Signed: a run of selling counts down.
    streaks:Object.fromEntries(measures.map(m=>[m,frames.map((f,k)=>flow.industries.map((_,i)=>streak(frames,k,i,m)*Math.sign(measured(f.points[i],m)??0)+0))]))}
}
writeFileSync(new URL('../../testdata/industry-flow-play.json',import.meta.url),JSON.stringify({day,month,live,settled,
  plays:[told(day,'day',20),told(day,'week',60),told(month,'month',12),told(withToday(day,live),'day',3,live.date),told(withToday(day,settled),'week',4)]})+'\n')
