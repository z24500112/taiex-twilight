// SPDX-License-Identifier: AGPL-3.0-only
//
// M2 phase 7 on real bars: a fixed set of scripts drawing labels,
// plotshape/plotchar/plotarrow markers, backgrounds, hlines, fills and
// alertconditions, run on the bars of the TradingView captures of testdata
// (one per symbol and timeframe, as stocks-phase6.mjs) in both engines;
// diff-run.mjs compares the raw plots, the whole model (labels in order,
// every field), the ScreenResult the notification host computes from it
// (labels on the last bar by its own lastBarLabels, plots, alerts) and the
// errors. Extra scripts may be given as arguments.
//
//   node pine-rs/tools/stocks-phase7.mjs [--rust-host <exe>] [--out <dir>] [script.pine ...]
import {readdirSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import path from 'node:path'
import {captureBars, compareRuns, defaultMarket, defaultRustHost, engines, root, screenResult} from './diff-run.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1] }
const rustHost = path.resolve(option('--rust-host', defaultRustHost))
const out = option('--out')
if (out) mkdirSync(out, {recursive: true})

const scripts = {
  signals: `//@version=6
indicator("Signals", overlay = true)
fast = ta.ema(close, 5)
slow = ta.ema(close, 20)
up = ta.crossover(fast, slow)
down = ta.crossunder(fast, slow)
plotshape(up, "Buy", shape.triangleup, location.belowbar, color.green, text = "買")
plotshape(down, "Sell", shape.triangledown, location.abovebar, color.red, text = "賣")
plotchar(up and close > open, "Strong", "★", location.top, color.orange)
if up
    label.new(bar_index, low, "多 " + str.tostring(close, "#.##"), style = label.style_label_up, color = color.green, textcolor = color.white, tooltip = "ema cross")
if down
    label.new(bar_index, high, "空 " + str.tostring(close, "#.##"), style = label.style_label_down, color = color.red)
alertcondition(up, "Buy", "ema up")
alertcondition(down, "Sell", "ema down")
plot(fast, "fast")
plot(slow, "slow", color = color.orange)
`,
  pivots: `//@version=6
indicator("Pivots", overlay = true, max_labels_count = 20)
ph = ta.pivothigh(high, 5, 5)
pl = ta.pivotlow(low, 5, 5)
if not na(ph)
    label.new(bar_index - 5, ph, str.tostring(ph), yloc = yloc.price, style = label.style_label_down, size = size.small)
if not na(pl)
    label.new(bar_index - 5, pl, str.tostring(pl), style = label.style_label_up, textcolor = color.black, color = color.new(color.teal, 60))
var label last = na
label.delete(last)
last := label.new(bar_index, close, "現價 " + str.tostring(close), xloc.bar_index, yloc.price, color.blue, label.style_label_left)
var label moving = label.new(bar_index, close, "移動", tooltip = "var")
moving.set_xy(bar_index + 2, high)
moving.set_text("高 " + str.tostring(high))
plot(array.size(label.all), "count")
`,
  markers: `//@version=6
indicator("Markers")
chg = close - close[1]
plotarrow(chg, "chg", colorup = color.teal, colordown = color.maroon)
plotchar(chg, "value", "•", location.bottom, display = display.data_window)
plotshape(volume > ta.sma(volume, 20) * 2, "Volume", shape.circle, location.top, color.purple, size = size.tiny, offset = -1)
bgcolor(close > open ? color.new(color.green, 85) : color.new(color.red, 85), title = "candle")
bgcolor(volume == 0 ? color.gray : na)
h1 = hline(70, "upper", color.red, hline.style_dotted)
h2 = hline(30, "lower", color.green)
fill(h1, h2, color.new(color.blue, 90))
r = ta.rsi(close, 14)
p1 = plot(r, "rsi")
p2 = plot(ta.sma(r, 5), "rsi ma", color = color.orange)
fill(p1, p2, color = r > ta.sma(r, 5) ? color.new(color.green, 70) : color.new(color.red, 70))
alertcondition(r > 70, "Overbought")
alertcondition(r < 30, title = "Oversold")
`,
  collect: `//@version=6
indicator("Collect", max_labels_count = 100)
for i = 0 to 2
    label.new(bar_index - i, close + i, str.tostring(i), color = i == 0 ? color.red : na, size = size.tiny)
lb = label.new(bar_index, low, text = str.tostring(volume), yloc = yloc.belowbar)
label.delete(lb[1])
f(x) =>
    l = label.new(bar_index, x, "f", textalign = text.align_left, text_font_family = font.family_monospace)
    if x > ta.sma(x, 10)
        l.set_style(label.style_circle)
        l.set_text_formatting(text.format_bold)
    l.get_y()
plot(f(close) + f(open), "f")
plot(array.size(label.all), "all")
`,
  lastbar: `//@version=6
indicator("Last bar", overlay = true)
ma = ta.sma(close, 20)
above = close > ma
streak = 0
streak := above ? nz(streak[1]) + 1 : 0
plotshape(above and not above[1], "Turn up", shape.labelup, location.belowbar, color.green, text = "轉強")
plotshape(close < ma and close[1] >= ma[1], "Turn down", shape.labeldown, location.abovebar, color.red, text = "轉弱")
plotchar(streak >= 3, "Streak", "連", location.abovebar, color.blue, text = "3+")
if barstate.islast
    label.new(bar_index, high, "收 " + str.tostring(close) + "\\n均 " + str.tostring(ma, "#.##"), tooltip = "last")
    label.new(bar_index + 2, low, above ? "多" : "空", xloc = xloc.bar_index)
    label.new(time, close, "time", xloc = xloc.bar_time)
plot(ma, "ma")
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

const tally = {runs: 0, same: 0, sameError: 0, unsupported: 0, different: 0, labels: 0, screenLabels: 0}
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
    else {
      tally.same++
      tally.labels += js.model?.labels?.length ?? 0
      tally.screenLabels += screenResult(js, bars).labels?.length ?? 0
    }
    process.stderr.write(`${group.padEnd(10)} ${String(bars.length).padStart(5)} bars  ${title.padEnd(12)} ${result.status}${result.error ? ' (error)' : ''}${result.detail ? ' ' + JSON.stringify(result.detail).slice(0, 200) : ''}\n`)
  }
}
pair.close()
const summary = {rustHost, captures: [...groups].map(([g, {name, bars}]) => ({group: g, name, bars: bars.length})), tally, jsMs, rustMs, differences}
console.log(JSON.stringify(summary, null, 2))
if (out) writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2))
process.exitCode = differences.length ? 1 : 0
