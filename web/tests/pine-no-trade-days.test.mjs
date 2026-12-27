import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import {screenHostBundle, workerBundle} from '../pine-worker-build.ts'

// The Rust engine's program, where it is built: the image's, or a local
// `cargo build --release -p pine-host`.
const rust = [process.env.PINE_HOST, ...['', '.exe'].map(end => fileURLToPath(new URL('../../pine-rs/target/release/pine-host'+end,import.meta.url)))]
  .find(path => path && existsSync(path))

let dir
before(async () => {
  dir = mkdtempSync(join(tmpdir(),'pine-days-'))
  writeFileSync(join(dir,'pine-runtime.js'),await workerBundle())
  writeFileSync(join(dir,'pine-screen-host.cjs'),await screenHostBundle())
})
after(() => rmSync(dir,{recursive:true,force:true}))

// TPEX:5455 in April 2026 as the site has it: a block of 6,000,000 shares and
// 2 odd ones on the 8th, odd lots alone on the 14th, nothing on the 9th.
const row = (date,open,high,low,close,volume,non_block_volume=volume) => ({date:'2026-04-'+date,open,high,low,close,volume,non_block_volume,market:'tpex',gap_before:false})
const prices = [row('01',23.8,23.8,23.8,23.8,10000),row('07',23.8,23.8,23.4,23.4,6004001,4001),row('08',0,0,0,0,6000002,2),
  row('09',0,0,0,0,0),row('10',23.8,23.8,23.8,23.8,1067),row('13',24.6,24.6,24.6,24.6,20000),row('14',0,0,0,0,451),row('15',24.8,25,24.8,25,3000)]
const calendar = ['01','07','08','09','10','13','14','15'].map(day => ({date:'2026-04-'+day,open:true}))
const answer = path => path.startsWith('/instruments/') ? {symbol:'5455',name:'昇益',market:'tpex',kind:'stock',market_periods:[]} :
  path.startsWith('/prices/') ? {items:prices} : path.startsWith('/pine-calendar') ? {items:calendar} : undefined

const source = `//@version=6
indicator("days without a regular trade", overlay=true)
[weekLow, weekVolume] = request.security(syminfo.tickerid, "1W", [low, volume], lookahead=barmerge.lookahead_on)
[monthLow, monthVolume] = request.security(syminfo.tickerid, "1M", [low, volume], lookahead=barmerge.lookahead_on)
plot(bar_index, "index")
plot(ta.lowest(low, 5), "lowest")
plot(math.sum(close, 5), "closes")
plot(ta.cum(volume), "volumes")
plot(weekLow, "week low")
plot(weekVolume, "week volume")
plot(monthLow, "month low")
plot(monthVolume, "month volume")
`

/** The script's plots on the last bar, from the host the server starts. */
function run(engine) {
  return new Promise((resolve,reject) => {
    const host = spawn(process.execPath,[join(dir,'pine-screen-host.cjs'),...(engine?[engine]:[])],{stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}})
    const timer = setTimeout(() => {host.kill();reject(Error('host timed out'))},60_000)
    let stderr = ''
    host.stderr.on('data',chunk => {stderr += chunk})
    host.on('exit',code => {clearTimeout(timer);reject(Error('host exited '+code+': '+stderr))})
    const say = message => host.stdin.write(JSON.stringify(message)+'\n')
    createInterface({input:host.stdout}).on('line',line => {
      const message = JSON.parse(line)
      if (message.kind === 'ready') say({kind:'run',id:1,source,symbol:'TPEX:5455',timeframe:'1D',date:'2026-04-15',bars:1000})
      if (message.kind === 'read') {
        const body = answer(message.path)
        say({kind:'data',id:message.id,status:body?200:404,body:body??{error:'沒有這份資料 '+message.path}})
      }
      if (message.kind === 'result') {
        clearTimeout(timer);host.removeAllListeners('exit');host.kill()
        if (message.error) reject(Error(message.error)); else resolve(message)
      }
    })
  })
}

// Five candles: 23.8, 23.4, 23.8, 24.6 and 25, none at zero, and the weeks and
// the month as TradingView draws them.
const expected = {index:4,lowest:23.4,closes:120.6,volumes:38068,'week low':24.6,'week volume':23000,'month low':23.4,'month volume':38068}

for (const [name,engine] of [['JavaScript',undefined],['Rust',rust]]) {
  test('the '+name+' engine of the server has no candle for a day without a regular trade',{skip:name==='Rust'&&!rust&&'pine-host is not built'}, async () => {
    const result = await run(engine)
    const values = Object.fromEntries(result.plots.map(plot => [plot.title,Math.round(plot.value*1e6)/1e6]))
    assert.deepEqual(values,expected)
    assert.equal(result.bars,5)
    assert.deepEqual([result.previous_bar.close,result.previous_bar.volume],[24.6,20000])
  })
}
