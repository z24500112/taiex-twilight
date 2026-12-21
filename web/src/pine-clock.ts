import {firstMonday,multiDayOpen,parsePineTimeframe,periodBounds,type SessionDate} from './pine-periods'
import {projectExplicitSession,zonedPeriod} from './pine-session-clock'
import {noteUnreadData} from './pine-request-reuse'

const day = 86_400_000, week = 7*day, minute = 60_000
type Period = ReturnType<typeof parsePineTimeframe>
type Candle = {openTime:number;closeTime:number;forming?:boolean}
type ClockArgs = {timeframe?:string;session?:string;timezone?:string;bars_back?:number;timeframe_bars_back?:number}
type ClockContext = {idx:number;timeframe:string;marketData:Candle[];pine:{[name:string]:Record<string,unknown>}}
type Bounds = {start:number;end:number}
const dateKey = (stamp:number)=>new Date(stamp).toISOString().slice(0,10)
const weekStart = (stamp:number)=>stamp-((new Date(stamp).getUTCDay()+6)%7)*day

function shiftWeek(date:number,multiplier:number,barsBack:number) {
  const width=multiplier*week
  let cursor=weekStart(date)
  if(barsBack<0) {
    for(let i=0;i<-barsBack;i++) {
      const nextYear=firstMonday(new Date(cursor).getUTCFullYear()+1)
      cursor=Math.min(cursor+width,nextYear)
    }
    return cursor
  }
  const year=new Date(date).getUTCFullYear()
  // January sessions before the first Monday start from the prior year's last block.
  if(cursor<firstMonday(year))cursor=periodBounds(cursor,'W',multiplier).start
  for(let i=0;i<barsBack;i++) {
    const year=new Date(cursor).getUTCFullYear(), anchor=firstMonday(year)
    const candidate=cursor-width
    if(candidate>=anchor)cursor=candidate
    else {
      // Finish the backward step on the prior year's grid for the remaining weeks.
      const prior=firstMonday(year-1), remaining=anchor-candidate
      cursor=prior+Math.floor((anchor-prior-week)/remaining)*remaining
    }
  }
  return cursor
}

/** Only schedules cross this boundary. A time projection never reads a future price. */
export function createPineClock(readYear:(year:number)=>Promise<SessionDate[]>, {forecastFromWeeklySession=true}={}) {
  const years=new Map<number,Map<string,SessionDate>>(), pending=new Set<number>()
  const tradingDayCounts=new Map<string,number[]>()
  const waiting=Symbol('pending schedule')
  function onSessionDate(stamp:number,multiDay:boolean) {
    const year=new Date(stamp).getUTCFullYear(), dates=years.get(year)
    if(!dates){pending.add(year);noteUnreadData();throw waiting}
    const entry=dates.get(dateKey(stamp))
    const state=entry && (multiDay?multiDayOpen(entry):entry.open)
    if(state==null)throw Error('Pine 時間投影缺少已確認的交易日曆 · '+dateKey(stamp))
    return state
  }
  return {
    pending:()=>pending.size>0,
    async hydrate(){
      await Promise.all([...pending].map(async year=>{
        const dates=await readYear(year)
        years.set(year,new Map(dates.map(d=>[d.date,d])))
        pending.delete(year)
      }))
    },
    project(ctx:ClockContext,field:'openTime'|'closeTime',args:ClockArgs):number|undefined {
      const main=parsePineTimeframe(ctx.timeframe), target=parsePineTimeframe(args.timeframe||ctx.timeframe)
      const chartBack=args.bars_back??0, tfBack=args.timeframe_bars_back??0
      if(![chartBack,tfBack].every(n=>Number.isInteger(n)&&n>=-500&&n<=5000))throw Error('Pine 時間偏移必須在 -500 至 5000 根 K 棒內')
      if(main.unit==='T' && main.name===target.name && !args.session){
        const index=ctx.idx-chartBack-tfBack
        if(index<0 || index>ctx.idx || chartBack<0)return NaN
        return ctx.marketData[index]?.[field]??NaN
      }
      const info=ctx.pine.syminfo
      const source=ctx.marketData[ctx.idx-Math.max(0,chartBack)]
      if(!source)return NaN
      if(main.unit==='T'||target.unit==='T')return undefined
      if(args.timezone && !args.session && !tfBack && chartBack>=0){
        const period=(time:number)=>zonedPeriod(time,target,String(info.exchangeHours||''),String(args.timezone),'23456')
        const zoned=period(source.openTime)
        if(zoned!==undefined){
          const intraday=main.unit==='' || main.unit==='S'
          // On an intraday chart a bar of a session that opened before the
          // chart's first bar has no period (native 5-minute 2330 probe).
          if(!zoned || intraday && zoned.session<ctx.marketData[0].openTime)return NaN
          if(field==='openTime')return zoned.start
          // The close is projected on the period's first chart bar. It stays
          // na for the whole period when that bar opens after it, as on the
          // first bar after a week-long holiday read in another time zone.
          let first=ctx.idx-Math.max(0,chartBack)
          while(first>0 && period(ctx.marketData[first-1].openTime)?.key===zoned.key)first--
          if(ctx.marketData[first].openTime>=zoned.end)return NaN
          // An intraday chart closes the period at the next period's first
          // session (native 5- and 60-minute probes).
          return intraday?zoned.next:zoned.end
        }
      }
      if(args.session){
        const time=chartBack<0?this.project(ctx,'openTime',{bars_back:chartBack}):source.openTime
        if(time===undefined)return undefined
        const custom=projectExplicitSession(time,target,args.session,String(args.timezone||info.timezone||'Etc/UTC'),'1234567',tfBack)
        if(custom!==undefined)return custom?.[field==='openTime'?'start':'end']??NaN
      }
      const zone=(args.session && args.timezone)||info.timezone
      const offset=['Etc/UTC','UTC','GMT','Etc/GMT','UTC+0'].includes(String(zone))?0:
        ['Asia/Taipei','UTC+8','GMT+8','UTC+08:00'].includes(String(zone))?8*60*minute:undefined
      if(offset===undefined)return undefined
      const exchange=String(info.exchangeHours||'')
      const isTW=info.timezone==='Asia/Taipei'
      const continuous=exchange==='24x7' || exchange==='0000-0000' || (!exchange && info.type==='crypto')
      if(!continuous&&!isTW)return undefined
      const hours=args.session || (continuous?'0000-0000':exchange)
      const spec=/^(\d{2})(\d{2})-(\d{2})(\d{2})(?::([1-7]+))?$/.exec(hours==='24x7'?'0000-0000':hours)
      if(!spec)return undefined
      const start=(Number(spec[1])*60+Number(spec[2]))*minute
      let end=(Number(spec[3])*60+Number(spec[4]))*minute
      if(start===0&&end===0)end=day
      if(start>=end || end>day || +spec[2]>59 || +spec[4]>59)return undefined
      const days=spec[5]
      const clockDay=(time:number)=>Math.floor((time+offset)/day)*day
      const dayAllowed=(d:number)=>!days || days.includes(String(new Date(d).getUTCDay()+1))
      // Bar Replay still uses the exchange calendar available on the run date.
      const forecastStart=isTW&&forecastFromWeeklySession&&!args.session
        ? Date.UTC(new Date(Math.max(Date.now(),ctx.marketData.at(-1)!.openTime)+offset).getUTCFullYear()+1,0,1)
        : Infinity
      function tradable(d:number,multiDay=false) {
        if(!dayAllowed(d))return false
        if(!isTW)return true
        // The native clock projects later years from the weekly session.
        // The exchange calendar still governs historical and same-year clocks.
        if(d>=forecastStart) {
          const dayOfWeek=new Date(d).getUTCDay()
          return dayOfWeek>=1&&dayOfWeek<=5
        }
        return onSessionDate(d,multiDay)
      }
      const usesMultiDayGrid=(tf:Period)=>isTW && !args.session && tf.unit==='D' && tf.multiplier>1
      function tradingDate(d:number,step:number,multiDay=false){
        while(!tradable(d,multiDay))d+=step*day
        return d
      }
      function shiftedDate(d:number,n:number,multiDay:boolean,annualProjection=false) {
        if(!isTW&&!days)return d+n*day
        const direction=Math.sign(n)
        let remaining=Math.abs(n)
        while(remaining>0) {
          const year=new Date(d).getUTCFullYear(), nextYear=Date.UTC(year+1,0,1)
          const forecastWeeks=Math.min(Math.floor(remaining/5),annualProjection?Math.floor((nextYear-d-day)/week):Infinity)
          if(direction>0&&d>=forecastStart&&forecastWeeks>0&&(!days||days==='23456')) {
            const weeks=forecastWeeks
            d+=weeks*7*day
            remaining-=weeks*5
          } else {
            const candidate=d+direction*day
            d=tradingDate(candidate,direction,multiDay)
            remaining--
            // A forward daily projection counts the closed tail of a year as
            // a boundary slot, followed by the new year's first real session.
            if(annualProjection&&direction>0&&candidate<nextYear&&d>=nextYear)
              remaining=Math.max(0,remaining-1)
          }
        }
        return d
      }
      function priorTradingDays(d:number,yearStart:number,planned:boolean) {
        const key=JSON.stringify([yearStart,days,isTW,planned,yearStart>=forecastStart])
        let counts=tradingDayCounts.get(key)
        if(!counts)tradingDayCounts.set(key,counts=[0])
        const dateIndex=(d-yearStart)/day
        while(counts.length<=dateIndex) {
          const prior=counts.length-1
          counts.push(counts[prior]+Number(tradable(yearStart+prior*day,planned)))
        }
        return counts[dateIndex]
      }
      const sessionBounds=(d:number):Bounds=>({start:d-offset+start,end:d-offset+end})
      function locate(time:number,tf:Period):Bounds|undefined {
        const d=clockDay(time), session=sessionBounds(d)
        if(!dayAllowed(d)||time<session.start || time>=session.end)return
        if(tf.unit==='S'||tf.unit===''){
          const width=tf.multiplier*(tf.unit==='S'?1000:minute)
          const t=session.start+Math.floor((time-session.start)/width)*width
          return {start:t,end:Math.min(t+width,session.end)}
        }
        if(tf.unit==='D'){
          if(tf.multiplier===1)return session
          const year = new Date(d).getUTCFullYear(), first=Date.UTC(year,0,1), nextYear=Date.UTC(year+1,0,1)
          const planned=usesMultiDayGrid(tf)
          const ordinal=priorTradingDays(d,first,planned)
          const offset=ordinal%tf.multiplier, initial=shiftedDate(d,-offset,planned)
          let final=d, remaining=tf.multiplier-offset-1
          for(let k=d+day;k<nextYear&&remaining>0;k+=day)if(tradable(k,planned)){final=k;remaining--}
          const intraday=main.unit===''||main.unit==='S'
          const close=planned&&intraday ? sessionBounds(tradingDate(final+day,1,true)).start : sessionBounds(final).end
          return {start:sessionBounds(initial).start,end:close}
        }
        if(tf.unit==='T')return
        const period=periodBounds(d,tf.unit,tf.multiplier)
        // A daily or higher chart projects exchange session boundaries. On
        // intraday charts Pine instead closes these periods at the next open.
        const end=args.session || main.unit==='D' || main.unit==='W' || main.unit==='M'
          ? sessionBounds(tradingDate(period.end-day,-1)).end : sessionBounds(tradingDate(period.end,1)).start
        return {start:sessionBounds(tradingDate(period.start,1)).start,end}
      }
      function shift(bounds:Bounds,tf:Period,count:number):Bounds|undefined {
        if(!count)return bounds
        if(continuous&&!days&&start===0&&end===day && (tf.unit==='S'||tf.unit===''||tf.unit==='D'&&tf.multiplier===1)){
          const span=tf.multiplier*(tf.unit==='D'?day:tf.unit==='S'?1000:minute)
          if(day%span===0)return {start:bounds.start+count*span,end:bounds.end+count*span}
        }
        const step=Math.sign(count)
        const planned=usesMultiDayGrid(tf)
        for(let i=0;i<Math.abs(count);i++) {
          let target=step>0?bounds.end:bounds.start-1
          const d=clockDay(target), session=sessionBounds(d)
          if(target>=session.end)target=sessionBounds(tradingDate(d+day,1,planned)).start
          else if(target<session.start)target=sessionBounds(tradingDate(d-day,-1,planned)).end-1
          else if(!tradable(d,planned)){
            const t=sessionBounds(tradingDate(d,step,planned));target=step>0?t.start:t.end-1
          }
          const next=locate(target,tf)
          if(!next)return
          bounds=next
        }
        return bounds
      }
      if(!args.session && !tfBack && chartBack>=0 && main.name===target.name)return source[field]
      function offsetPeriod(time:number,tf:Period,barsBack:number):Bounds|undefined {
        const here=locate(time,tf)
        if(!here)return
        // Taiwan projections move on the requested calendar grid before
        // resolving session bounds, including wholly closed weekly periods.
        if(isTW&&!args.session&&barsBack) {
          let date:number|undefined
          if(tf.unit==='M') {
            const sourceDate=new Date(clockDay(time))
            date=tradingDate(Date.UTC(sourceDate.getUTCFullYear(),sourceDate.getUTCMonth()-barsBack*tf.multiplier,1),1)
          } else if(tf.unit==='D')date=shiftedDate(clockDay(time),-barsBack*tf.multiplier,true,true)
          else if(tf.unit==='W')date=tradingDate(shiftWeek(clockDay(time),tf.multiplier,barsBack),1)
          if(date!==undefined)return locate(sessionBounds(date).start,tf)
        }
        return shift(here,tf,-barsBack)
      }
      try {
        let time=source.openTime
        if(chartBack<0 && args.session){
          // bars_back selects a chart bar before the overload applies its session filter.
          time=this.project(ctx,'openTime',{bars_back:chartBack})??NaN
        } else if(chartBack<0){
          time=offsetPeriod(time,main,chartBack)?.start??NaN
        }
        if(!Number.isFinite(time))return NaN
        const wanted=offsetPeriod(time,target,tfBack)
        return wanted?.[field==='openTime'?'start':'end']??NaN
      } catch(error){if(error===waiting)return NaN;throw error}
    },
  }
}
