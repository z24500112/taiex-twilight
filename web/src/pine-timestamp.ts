import {timeZone} from './pine-session-clock'

const dayMs=86_400_000
const gregorianCutover=Date.UTC(1582,9,15)
const startOfZoneHistory=Date.UTC(1900,0,1)
const zones=new Map<string,NonNullable<ReturnType<typeof timeZone>>>()
const standardOffsets=new Map<string,number>()

// A date string without an offset uses UTC even on a Taipei chart.
export function parsePineTimestampString(dateString:string,version?:number) {
  const text=dateString.trim()
  if(version===6 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/i.test(text))return NaN
  if(/(?:z|[+-]\d{2}:?\d{2})$/i.test(text))return Date.parse(text)
  if(/\b(?:GMT|UTC)(?:[+-]\d{1,4}(?::\d{2})?)?$|\s(?:[ECMP][DS]T|UT)$/i.test(text))return Date.parse(text)
  const iso=Date.parse(text.replace(/\s+/,'T')+'Z')
  return Number.isNaN(iso)?Date.parse(text+' UTC'):iso
}

function wallTime(year:number,month:number,day:number,hour:number,minute:number,second:number){
  // The numeric overload treats int(na) as zero in calendar fields. Set
  // the full year explicitly so year 0 through 99 retain their century.
  const date=new Date(0)
  date.setUTCFullYear(year||0,(month||0)-1,1)
  const leapYear=date.getUTCFullYear()-Number(date.getUTCMonth()<2)
  date.setUTCDate(day||0)
  date.setUTCHours(hour||0,minute||0,second||0,0)
  let stamp=date.getTime()
  if(stamp<gregorianCutover){
    // October 5 and October 15, 1582 resolve to the same native timestamp.
    // Leap centuries through February are counted using the preceding year.
    const julianDays=Math.floor(leapYear/100)-Math.floor(leapYear/400)-2
    stamp+=julianDays*dayMs
  }
  return stamp
}

export function pineTimestampComponents(name:string,year:number,month:number,day:number,hour:number,minute:number,second:number) {
  let zone=zones.get(name)
  if(!zone){
    zone=timeZone(name)
    if(!zone)throw Error('Incorrect `timezone` value for the timestamp() function: "'+name+'". The value must be a string in either UTC/GMT notation (e.g. "UTC-5", "GMT+0530") or an IANA time zone database name (e.g. "America/New_York").')
    zones.set(name,zone)
  }
  const stamp=wallTime(year,month,day,hour,minute,second)
  if(!Number.isFinite(stamp)||Math.abs(stamp)>8.64e15-dayMs)return NaN
  if(stamp>=startOfZoneHistory)return zone.instant(stamp,'later')
  // The pre-1900 exports use the standard offset, including in Paris before
  // its +00:09:21 transition history. Use the final zone rules in both seasons.
  let standard=standardOffsets.get(name)
  if(standard===undefined){
    const january=Date.UTC(2050,0,1),july=Date.UTC(2050,6,1)
    standard=Math.min(zone.local(january)-january,zone.local(july)-july)
    standardOffsets.set(name,standard)
  }
  return stamp-standard
}
