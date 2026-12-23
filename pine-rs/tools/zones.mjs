// SPDX-License-Identifier: AGPL-3.0-only
//
// Writes pine-vm/src/zones.txt: the offsets of the time zones from 1890 to
// 2040 as `Intl` of this Node gives them, for pine-vm/src/calendar.rs. The
// JavaScript engine asks `Intl` for every zone but UTC and `UTC±h`, so the
// table is read from it, not from the zone database: the same version of the
// rules is right only for the Node that runs the engine (`process.versions.tz`,
// on the first line).
//
//   node pine-rs/tools/zones.mjs            write the table
//   node pine-rs/tools/zones.mjs --check    whether it still is what this Node gives
//
// A line: the names of zones that are alike, the offset in 1890, then each
// change: the seconds since the last one (from 1890) and the new offset. All
// in seconds and base 36.
import {readFileSync, writeFileSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pine-vm', 'src', 'zones.txt')
const FROM = Date.UTC(1890, 0, 1) / 1000, TO = Date.UTC(2040, 0, 1) / 1000, STEP = 4 * 86_400

// `Intl` tells its own names alone; it takes the older ones too.
const OLDER = `Asia/Calcutta Asia/Kolkata Asia/Katmandu Asia/Kathmandu Asia/Saigon Asia/Ho_Chi_Minh Asia/Rangoon Asia/Yangon Asia/Dacca Asia/Dhaka
Asia/Chongqing Asia/Chungking Asia/Harbin Asia/Kashgar Asia/Macao Asia/Macau Asia/Tel_Aviv Asia/Istanbul Asia/Ujung_Pandang Asia/Thimbu Asia/Ulan_Bator Asia/Ashkhabad
America/Buenos_Aires America/Argentina/Buenos_Aires America/Indianapolis America/Indiana/Indianapolis America/Louisville America/Kentucky/Louisville America/Montreal
America/Fort_Wayne America/Ensenada America/Santa_Isabel America/Shiprock America/Atka America/Catamarca America/Cordoba America/Jujuy America/Mendoza America/Rosario
America/Porto_Acre America/Knox_IN America/Virgin America/Godthab America/Nuuk America/Coral_Harbour America/Atikokan America/Pangnirtung America/Nipigon America/Rainy_River
America/Thunder_Bay America/Yellowknife America/Kralendijk America/Lower_Princes America/Marigot America/St_Barthelemy
Europe/Kiev Europe/Kyiv Europe/Belfast Europe/Tiraspol Europe/Nicosia Europe/Uzhgorod Europe/Zaporozhye Europe/Bratislava Europe/Busingen Europe/Podgorica Europe/San_Marino Europe/Vatican Europe/Mariehamn
Atlantic/Faeroe Atlantic/Faroe Atlantic/Jan_Mayen Africa/Asmera Africa/Asmara Africa/Timbuktu Antarctica/South_Pole Arctic/Longyearbyen
Australia/ACT Australia/Canberra Australia/NSW Australia/North Australia/Queensland Australia/South Australia/Tasmania Australia/Victoria Australia/West Australia/Yancowinna Australia/LHI Australia/Currie
Pacific/Samoa Pacific/Yap Pacific/Truk Pacific/Chuuk Pacific/Ponape Pacific/Pohnpei Pacific/Enderbury Pacific/Kanton Pacific/Johnston
US/Alaska US/Aleutian US/Arizona US/Central US/East-Indiana US/Eastern US/Hawaii US/Indiana-Starke US/Michigan US/Mountain US/Pacific US/Samoa
Canada/Atlantic Canada/Central Canada/Eastern Canada/Mountain Canada/Newfoundland Canada/Pacific Canada/Saskatchewan Canada/Yukon
Brazil/Acre Brazil/DeNoronha Brazil/East Brazil/West Chile/Continental Chile/EasterIsland Mexico/BajaNorte Mexico/BajaSur Mexico/General
Cuba Egypt Eire Hongkong Iceland Iran Israel Jamaica Japan Kwajalein Libya NZ NZ-CHAT Navajo PRC Poland Portugal ROC ROK Singapore Turkey GB GB-Eire W-SU
EST EST5EDT CST6CDT MST MST7MDT PST8PDT HST CET EET MET WET UCT Universal Zulu Greenwich Etc/UCT Etc/Universal Etc/Zulu Etc/Greenwich
${Array.from({length: 27}, (_, i) => `Etc/GMT${i < 13 ? '+' + i : '-' + (i - 12)}`).join(' ')} Etc/GMT-0 Etc/GMT0 GMT0`.split(/\s+/)

const clock = zone => new Intl.DateTimeFormat('en-GB', {timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'})

function changes(zone) {
  const format = clock(zone)
  const offset = t => {
    const p = {}
    for (const {type, value} of format.formatToParts(t * 1000)) p[type] = +value
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000 - t
  }
  let now = offset(FROM), since = FROM, last = FROM
  const out = [now.toString(36)]
  for (let t = FROM + STEP; t < TO; last = t, t += STEP) {
    // Two changes within a step: neither has been that short.
    const next = offset(t)
    if (next === now) continue
    let a = last, b = t
    while (b - a > 1) { const m = Math.floor((a + b) / 2); if (offset(m) === now) a = m; else b = m }
    now = offset(b)
    if (now !== next) throw Error(`${zone}: two changes about ${new Date(b * 1000).toISOString()}`)
    out.push((b - since).toString(36) + ' ' + now.toString(36))
    since = b
  }
  return out.join(' ')
}

const alike = new Map()
for (const zone of new Set([...Intl.supportedValuesOf('timeZone'), ...OLDER])) {
  // Its own table (pine-vm/src/calendar.rs), or an offset alone.
  if (zone === 'Asia/Taipei') continue
  try { clock(zone) } catch { continue }
  const line = changes(zone)
  if (!alike.has(line)) alike.set(line, [])
  alike.get(line).push(zone)
}
const text = `# ${process.versions.tz}\n` + [...alike].map(([line, names]) => names.join(',') + ' ' + line).sort().join('\n') + '\n'
if (process.argv.includes('--check')) {
  const same = readFileSync(file, 'utf8') === text
  console.log(same ? 'zones.txt：與這個 Node 相同' : 'zones.txt：與這個 Node 不同，請重新產生')
  process.exitCode = same ? 0 : 1
} else {
  writeFileSync(file, text)
  console.log(`zones.txt：${[...alike.values()].flat().length} 個時區名稱，${alike.size} 種，${text.length} 位元組`)
}
