// SPDX-License-Identifier: AGPL-3.0-only
//
// M2 phase 6 on real bars: a fixed set of scripts calling the stateful
// built-ins (`ta.*`, `fixnan`, `math.sum`) run on the bars of the
// TradingView captures of testdata (pine-tv-taiwan-v6-*.json.gz, one per
// symbol and timeframe: 2330, 2317, 2412, 2454, 6488, 0050 daily, weekly,
// monthly and intraday) in both engines; diff-run.mjs compares the raw plots,
// the model and the errors. Extra scripts may be given as arguments.
//
//   node pine-rs/tools/stocks-phase6.mjs [--rust-host <exe>] [--out <dir>] [script.pine ...]
import {readdirSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import path from 'node:path'
import {captureBars, compareRuns, defaultMarket, defaultRustHost, engines, root} from './diff-run.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1] }
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const out = option('--out')
if (out) mkdirSync(out, {recursive: true})

const head = '//@version=6\nindicator("TA")\n'
const scripts = {
  averages: head + `srcNa = bar_index % 11 < 3 ? na : close
plot(ta.sma(close, 20), "sma")
plot(ta.ema(close, 12), "ema")
plot(ta.rma(close, 14), "rma")
plot(ta.wma(close, 10), "wma")
plot(ta.vwma(close, 20), "vwma")
plot(ta.swma(close), "swma")
plot(ta.hma(close, 9), "hma")
plot(ta.alma(close, 9, 0.85, 6), "alma")
plot(ta.linreg(close, 20, 0), "linreg")
plot(ta.sma(srcNa, 5), "smaNa")
plot(ta.ema(srcNa, 5), "emaNa")
plot(ta.wma(srcNa, 5), "wmaNa")
plot(math.sum(volume, 5), "sum")
plot(ta.cum(volume), "cum")
plot(fixnan(srcNa), "fixnan")
`,
  oscillators: head + `plot(ta.rsi(close, 14), "rsi")
plot(ta.stoch(close, high, low, 14), "stoch")
plot(ta.cci(hlc3, 20), "cci")
plot(ta.mfi(hlc3, 14), "mfi")
plot(ta.cmo(close, 9), "cmo")
plot(ta.tsi(close, 13, 25), "tsi")
plot(ta.wpr(14), "wpr")
plot(ta.mom(close, 10), "mom")
plot(ta.roc(close, 10), "roc")
plot(ta.change(close), "change")
plot(ta.cog(close, 10), "cog")
plot(ta.rci(close, 10), "rci")
[m, s, h] = ta.macd(close, 12, 26, 9)
plot(m, "macd")
plot(s, "signal")
plot(h, "hist")
`,
  volatility: head + `[b1, b2, b3] = ta.bb(close, 20, 2)
plot(b1, "bb")
plot(b2, "bbUp")
plot(b3, "bbLo")
plot(ta.bbw(close, 20, 2), "bbw")
[k1, k2, k3] = ta.kc(close, 20, 1.5)
plot(k2, "kcUp")
plot(ta.kcw(close, 20, 1.5), "kcw")
plot(ta.stdev(close, 20), "stdev")
plot(ta.variance(close, 20, false), "variance")
plot(ta.dev(close, 20), "dev")
plot(ta.tr, "tr")
plot(ta.tr(true), "trNa")
plot(ta.atr(14), "atr")
[st, dir] = ta.supertrend(3, 10)
plot(st, "supertrend")
plot(dir, "direction")
[dp, dm, adx] = ta.dmi(14, 14)
plot(dp, "diPlus")
plot(adx, "adx")
plot(ta.sar(0.02, 0.02, 0.2), "sar")
`,
  extremes: head + `plot(ta.highest(20), "highest")
plot(ta.lowest(close, 20), "lowest")
plot(ta.highestbars(20), "highestbars")
plot(ta.lowestbars(close, 20), "lowestbars")
plot(ta.pivothigh(5, 5), "pivothigh")
plot(ta.pivotlow(close, 3, 2), "pivotlow")
plot(ta.range(close, 10), "range")
plot(ta.median(close, 10), "median")
plot(ta.mode(math.round(close), 10), "mode")
plot(ta.percentrank(close, 20), "percentrank")
plot(ta.percentile_linear_interpolation(close, 20, 30), "pli")
plot(ta.percentile_nearest_rank(close, 20, 75), "pnr")
plot(ta.correlation(close, volume, 20), "correlation")
plot(ta.max(high), "max")
plot(ta.min(low), "min")
`,
  events: head + `up = ta.crossover(ta.ema(close, 5), ta.ema(close, 20))
down = ta.crossunder(close, ta.sma(close, 10))
plot(up ? 1 : 0, "crossover")
plot(down ? 1 : 0, "crossunder")
plot(ta.cross(close, open) ? 1 : 0, "cross")
plot(ta.rising(close, 3) ? 1 : 0, "rising")
plot(ta.falling(close, 3) ? 1 : 0, "falling")
plot(ta.barssince(up), "barssince")
plot(ta.valuewhen(up, close, 0), "valuewhen")
plot(ta.valuewhen(down, low, 1), "valuewhen1")
f(x, n) => ta.sma(x, n) - ta.ema(x, n)
plot(f(close, 5) + f(open, 10), "paths")
plot(bar_index % 3 == 0 ? ta.sma(close, 5) : ta.ema(close, 5), "lazy")
v = 0.0
for i = 0 to 2
    v += ta.sma(close, 3) + (ta.crossover(close, open) ? 1 : 0)
plot(v, "loop")
plot(ta.obv, "obv")
plot(ta.accdist, "accdist")
plot(ta.nvi, "nvi")
plot(ta.pvt, "pvt")
plot(ta.wad, "wad")
plot(ta.vwap, "vwap")
`,
}
for (const file of args) scripts[path.basename(file)] = readFileSync(file, 'utf8')

// One capture per symbol and timeframe (the suffix after the date).
const testdata = path.join(root, 'testdata')
const groups = new Map()
for (const name of readdirSync(testdata).sort()) {
  const m = /^pine-tv-taiwan-v6-.*?-2026\d{4}-(.+)\.json\.gz$/.exec(name)
  if (!m || groups.has(m[1])) continue
  const capture = captureBars(path.join(testdata, name))
  if (capture?.bars?.length) groups.set(m[1], {name, bars: capture.bars})
}

const tally = {runs: 0, same: 0, sameError: 0, unsupported: 0, different: 0}
const differences = []
let jsMs = 0, rustMs = 0
const pair = engines({rustHost})
for (const [group, {name, bars}] of groups) {
  for (const [title, source] of Object.entries(scripts)) {
    const js = await pair.js.run(source, bars, defaultMarket)
    const rust = await pair.rust.run(source, bars, defaultMarket)
    jsMs += js.ms
    rustMs += rust.ms
    const result = compareRuns(js, rust, bars)
    tally.runs++
    if (result.status === 'unsupported') tally.unsupported++
    else if (result.status === 'different') {
      tally.different++
      differences.push({group, capture: name, script: title, detail: result.detail})
    } else if (result.error) tally.sameError++
    else tally.same++
    process.stderr.write(`${group.padEnd(10)} ${String(bars.length).padStart(5)} bars  ${title.padEnd(12)} ${result.status}${result.error ? ' (error)' : ''}\n`)
  }
}
pair.close()
const summary = {rustHost, captures: [...groups].map(([g, {name, bars}]) => ({group: g, name, bars: bars.length})), tally, jsMs, rustMs, differences}
console.log(JSON.stringify(summary, null, 2))
if (out) writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2))
process.exitCode = differences.length ? 1 : 0
