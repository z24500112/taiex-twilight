import {parsePineTimeframe} from './pine-periods.ts'

const minute=60_000, day=86_400_000
type Timeframe=ReturnType<typeof parsePineTimeframe>
type Bounds={start:number;end:number}
type Direction=-1|0|1
type Zone={local:(stamp:number)=>number;instant:(stamp:number,fold?:'earlier'|'later')=>number}
type Schedule={zone:Zone;days:string;ranges:Bounds[];windows:Map<number,Bounds[]>}

const schedules=new Map<string,Schedule>()

export function timeZone(name:string):Zone|undefined {
  const fixed=/^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(name)
  if(fixed || name==='Etc/UTC' || name==='Etc/GMT'){
    const hours=Number(fixed?.[2]??0), minutes=Number(fixed?.[3]??0)
    if(hours>23 || minutes>59)return
    const offset=(fixed?.[1]==='-'?-1:1)*(hours*60+minutes)*minute
    return {local:stamp=>stamp+offset,instant:stamp=>stamp-offset}
  }
  let formatter:Intl.DateTimeFormat
  try {
    formatter=new Intl.DateTimeFormat('en-GB',{timeZone:name,calendar:'iso8601',numberingSystem:'latn',hourCycle:'h23',
      year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric'})
  } catch {return}
  function local(stamp:number) {
    const parts=Object.fromEntries(formatter.formatToParts(stamp).map(p=>[p.type,Number(p.value)]))
    return Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute,parts.second)+(stamp%1000+1000)%1000
  }
  function instant(stamp:number,fold:'earlier'|'later'='earlier') {
    const offsetBefore=local(stamp-day)-stamp+day
    const offsetAfter=local(stamp+day)-stamp-day
    const before=stamp-offsetBefore, after=stamp-offsetAfter
    if(offsetBefore===offsetAfter)return before
    if(local(before)===stamp && local(after)===stamp)return fold==='later'?Math.max(before,after):Math.min(before,after)
    if(local(after)===stamp)return after
    if(local(before)===stamp)return before
    // Move a missing wall time forward by the clock change.
    return Math.max(before,after)
  }
  return {local,instant}
}

const exchangeZones=new Map<string,Zone|undefined>()

export function exchangeDate(stamp:number,timezone:string) {
  if(!Number.isFinite(stamp))return
  if(!exchangeZones.has(timezone))exchangeZones.set(timezone,timeZone(timezone))
  const local=exchangeZones.get(timezone)?.local(stamp)
  if(local!==undefined)return new Date(local).toISOString().slice(0,10)
}

function minuteOfDay(text:string):number {
  const padded=text.padStart(4,'0')
  const hours=Number(padded.slice(0,2)), minutes=Number(padded.slice(2))
  return minutes<60 && (hours<24 || hours===24 && minutes===0)?(hours*60+minutes)*minute:NaN
}

function schedule(session:string,timezone:string,defaultDays:string):Schedule|undefined {
  const key=JSON.stringify([session,timezone,defaultDays])
  const cached=schedules.get(key)
  if(cached)return cached
  const [hours,days=defaultDays,extra]=session==='24x7'?['0000-0000','1234567']:session.split(':')
  if(!/^[1-7]+$/.test(days) || extra!==undefined)return
  const ranges:Bounds[]=[]
  for(const range of hours.split(',')){
    const match=/^\s*(\d{3,4})\s*-\s*(\d{3,4})\s*$/.exec(range)
    if(!match)return
    const start=minuteOfDay(match[1]), end=minuteOfDay(match[2])
    if(!Number.isFinite(start+end) || start===day)return
    if(start===0 && end===0)ranges.push({start,end:day})
    // A night session belongs to the day on which it ends.
    else ranges.push({start:start>=end?start-day:start,end})
  }
  const zone=timeZone(timezone)
  if(!zone)return
  const parsed={zone,days,ranges,windows:new Map<number,Bounds[]>()}
  schedules.set(key,parsed)
  return parsed
}

function windows(schedule:Schedule,date:number):Bounds[] {
  const cached=schedule.windows.get(date)
  if(cached)return cached
  const result=schedule.days.includes(String(new Date(date).getUTCDay()+1))?schedule.ranges.map(({start,end})=>({
    start:schedule.zone.instant(date+start),end:schedule.zone.instant(date+end),
  })).filter(w=>w.start<w.end).sort((a,b)=>a.start-b.start):[]
  schedule.windows.set(date,result)
  return result
}

function selectBar(ranges:Bounds[],time:number,width:number,direction:Direction):Bounds|undefined {
  const range=direction===-1?ranges.filter(w=>w.start<=time).at(-1):ranges.find(w=>w.end>time && (direction===1||w.start<=time))
  if(!range)return
  if(!width)return range
  const within=Math.min(Math.max(time,range.start),range.end-1)
  const start=range.start+Math.floor((within-range.start)/width)*width
  return {start,end:Math.min(start+width,range.end)}
}

/** Custom session bars use their own local schedule, even across exchange holidays. */
export function projectExplicitSession(time:number,timeframe:Timeframe,session:string,timezone:string,defaultDays:string,offset=0):Bounds|null|undefined {
  const {unit,multiplier}=timeframe
  if(unit!=='S' && unit!=='' && !(unit==='D'&&multiplier===1))return
  const hours=schedule(session,timezone,defaultDays)
  if(!hours)return
  if(!Number.isFinite(time))return null
  const width=unit==='D'?0:multiplier*(unit==='S'?1000:minute)
  function ranges(date:number):Bounds[] {
    const segments=windows(hours!,date)
    return width||!segments.length?segments:[{start:segments[0].start,end:Math.max(...segments.map(segment=>segment.end))}]
  }
  function locate(at:number,direction:Direction):Bounds|undefined {
    const date=Math.floor(hours!.zone.local(at)/day)*day
    const nearby=[...ranges(date),...ranges(date+day)].sort((a,b)=>a.start-b.start)
    const match=selectBar(nearby,at,width,direction)
    if(match || !direction)return match
    const first=direction===1?2:-1
    for(let i=0;i<7;i++){
      const next=ranges(date+(first+i*direction)*day)
      if(next.length)return selectBar(next,at,width,direction)
    }
  }
  // A shifted request starts from the first period whose end is after the
  // anchor, even when that period begins after a break or after the chart bar.
  let bar=locate(time,offset?1:0)
  const step=offset<0?1:-1
  for(let i=0;bar&&i<Math.abs(offset);i++)bar=locate(step===1?bar.end:bar.start-1,step)
  return bar??null
}
