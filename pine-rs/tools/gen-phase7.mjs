// SPDX-License-Identifier: AGPL-3.0-only
//
// A grammar-based generator of M2 phase-7 scripts (DESIGN.md §3 phase 7):
// the outputs and the notification contract. Part of the scripts start
// with the body of a gen-phase6.mjs script (every feature of phases 1–6),
// then come the phase-7 statements:
//   - label.new with random arguments (positional prefixes and named ones;
//     na and computed x/y, every xloc/yloc/style/size/textalign/font/
//     formatting constant, na and transparent colours, empty and blank
//     texts, tooltips), per bar and `var` labels, unused `var` labels (dead
//     code: never made), labels made in if blocks, in loops (several a bar:
//     the collection above max_labels_count + 5 over 400 bars) and in
//     functions called from several places; setters and getters in both
//     forms (`label.set_x(lb, v)`, `lb.set_x(v)`), delete (also of
//     `lb[1]`), copy, `array.size(label.all)`; labels on the last bar and
//     right of it (what the notification reads);
//   - plotshape/plotchar/plotarrow with values true/false/0/na/negative,
//     colours na/transparent/per bar, display, offsets ≤ 0, show_last,
//     texts and chars, titles that collide;
//   - alertcondition, bgcolor, hline, plot handles and fill;
//   - runtime errors thrown deep in function chains (runtime.error,
//     str.substring, array.set), whose texts carry the call frames.
//
//   import {generateScript} from './gen-phase7.mjs'
//   node pine-rs/tools/gen-phase7.mjs [seed] [count]     print scripts
//   node pine-rs/tools/fuzz-phase23.mjs --generator gen-phase7.mjs --trace ...

import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {generateScript as phase6} from './gen-phase6.mjs'

export function generateScript(r, index = 0) {
  const pick = list => list[Math.floor(r() * list.length)]
  const chance = p => r() < p
  const int = n => Math.floor(r() * n)
  // The seed names below are qb0 ... qc4.
  let serial = 5
  const fresh = prefix => `${prefix}${serial++}`

  const out = []
  const tail = []
  // Base: a phase-6 script's body.
  let base = []
  if (chance(0.3)) {
    const lines = phase6(r, index).split('\n')
    base = lines.slice(2)
  }
  const header = ['//@version=6']
  const opts = []
  if (chance(0.4)) opts.push('overlay = true')
  if (chance(0.35)) opts.push(`max_labels_count = ${pick(['1', '2', '3', '5', '10', '50', '100', '500'])}`)
  header.push(`indicator("G7_${index}"${opts.map(o => ', ' + o).join('')})`)

  // Seed values.
  out.push('qb0 = close > open')
  out.push('qi1 = bar_index % 7')
  out.push('qf2 = close - open')
  out.push('qs3 = str.tostring(close, "#.##")')
  out.push('qc4 = close > open ? color.green : color.red')
  const bools = ['qb0', 'close > open', 'bar_index % 3 == 0', 'barstate.islast', 'ta.crossover(close, ta.sma(close, 5))',
    'true', 'false', 'na(close[1])', 'not qb0', 'qi1 > 3', 'high > high[1]', 'bar_index % 50 == 0']
  const numbers = ['close', 'high', 'low', 'open', 'na', 'close * 1.01', 'hl2', 'qf2', '(high + low) / 2', 'close[1]',
    'math.round(close, 2)', '1e300', '-0.0', 'qf2 * 1e100', 'volume', '0.0', 'ta.sma(close, 3)']
  const xs = ['bar_index', 'bar_index + 2', 'bar_index - 1', 'bar_index[1]', 'na', 'last_bar_index', 'qi1', 'bar_index + 5',
    'int(na)', 'bar_index - 3', 'bar_index']
  const strings = ['"up"', '""', '"  "', '"a b"', '"中文"', 'str.tostring(close)', '"L" + str.tostring(bar_index)', 'qs3',
    '"x\\ny"', '"' + "'q'" + '"', 'na', '"buy"', '"sell"']
  const colors = ['color.red', 'color.new(color.blue, 50)', 'na', 'color.new(color.red, 100)', '#FF000000', 'qc4',
    'close > open ? color.lime : na', 'color.white', '#00FF0080', 'color.rgb(10, 20, 30)', 'color.yellow']
  const constants = {
    xloc: ['xloc.bar_index', 'xloc.bar_time'],
    yloc: ['yloc.price', 'yloc.abovebar', 'yloc.belowbar'],
    style: ['label.style_label_down', 'label.style_label_up', 'label.style_label_left', 'label.style_label_right',
      'label.style_label_center', 'label.style_label_lower_left', 'label.style_label_lower_right', 'label.style_label_upper_left',
      'label.style_label_upper_right', 'label.style_circle', 'label.style_square', 'label.style_diamond', 'label.style_flag',
      'label.style_arrowup', 'label.style_arrowdown', 'label.style_cross', 'label.style_xcross', 'label.style_triangleup',
      'label.style_triangledown', 'label.style_none', 'label.style_text_outline'],
    size: ['size.auto', 'size.tiny', 'size.small', 'size.normal', 'size.large', 'size.huge', '8', '12', '20', '40', '0'],
    textalign: ['text.align_left', 'text.align_center', 'text.align_right'],
    font: ['font.family_default', 'font.family_monospace'],
    formatting: ['text.format_bold', 'text.format_italic', 'text.format_none'],
    shape: ['shape.xcross', 'shape.cross', 'shape.circle', 'shape.triangleup', 'shape.triangledown', 'shape.flag', 'shape.arrowup',
      'shape.arrowdown', 'shape.labelup', 'shape.labeldown', 'shape.square', 'shape.diamond'],
    location: ['location.abovebar', 'location.belowbar', 'location.top', 'location.bottom', 'location.absolute'],
    msize: ['size.auto', 'size.tiny', 'size.small', 'size.normal', 'size.large', 'size.huge'],
    display: ['display.all', 'display.none', 'display.pane', 'display.data_window', 'display.status_line', 'display.price_scale',
      'display.pine_screener'],
    hstyle: ['hline.style_solid', 'hline.style_dashed', 'hline.style_dotted'],
  }
  const constant = family => {
    const v = pick(constants[family])
    // A conditional of two constants of the family, sometimes.
    if (chance(0.12) && !['size', 'msize', 'display'].includes(family)) return `${pick(bools)} ? ${v} : ${pick(constants[family])}`
    return v
  }

  // label.new's arguments: a positional prefix, then named ones.
  const NEW = ['x', 'y', 'text', 'xloc', 'yloc', 'color', 'style', 'textcolor', 'size', 'textalign', 'tooltip', 'text_font_family',
    'force_overlay', 'text_formatting']
  function labelArg(name, ctx) {
    switch (name) {
      case 'x': return ctx.time ? pick(['time', 'time + 86400000', 'time[1]', 'na', 'time_close']) : (ctx.x ?? pick(xs))
      case 'y': return ctx.y ?? pick(numbers)
      case 'text': return ctx.text ?? pick(strings)
      case 'xloc': return ctx.time ? 'xloc.bar_time' : (chance(0.85) ? 'xloc.bar_index' : constant('xloc'))
      case 'yloc': return constant('yloc')
      case 'color': case 'textcolor': return pick(colors)
      case 'style': return constant('style')
      case 'size': return constant('size')
      case 'textalign': return constant('textalign')
      case 'tooltip': return pick(['"tip"', '""', 'str.tostring(volume)', 'na', '"t ' + "'1'" + '"'])
      case 'text_font_family': return constant('font')
      case 'text_formatting': return constant('formatting')
    }
    return 'na'
  }
  function labelNew(ctx = {}) {
    ctx = {...ctx, time: ctx.time ?? chance(0.12)}
    const positional = chance(0.15) ? 0 : chance(0.5) ? 2 + int(2) : 2 + int(9)
    const args = []
    for (let i = 0; i < positional && i < NEW.length; i++) {
      if (NEW[i] === 'force_overlay') break
      args.push(labelArg(NEW[i], ctx))
    }
    const named = NEW.slice(args.length).filter(n => n !== 'force_overlay' && chance(positional === 0 ? 0.35 : 0.25))
    // Without x and y in either form the label has no coordinates.
    if (args.length < 2 && !named.includes('x') && chance(0.8)) named.unshift('x')
    if (args.length < 2 && !named.includes('y') && chance(0.8)) named.splice(1, 0, 'y')
    // The time positions need the time location.
    if (ctx.time && args.length < 4 && !named.includes('xloc')) named.push('xloc')
    for (const n of named) args.push(`${n} = ${labelArg(n, ctx)}`)
    return `label.new(${args.join(', ')})`
  }
  const setters = ['set_x', 'set_y', 'set_xy', 'set_text', 'set_color', 'set_textcolor', 'set_size', 'set_style', 'set_textalign',
    'set_tooltip', 'set_xloc', 'set_yloc', 'set_text_font_family', 'set_text_formatting']
  function setterArgs(s) {
    switch (s) {
      case 'set_x': return [pick(xs)]
      case 'set_y': return [pick(numbers)]
      case 'set_xy': return [pick(xs), pick(numbers)]
      case 'set_text': return [pick(strings)]
      case 'set_color': case 'set_textcolor': return [pick(colors)]
      case 'set_size': return [constant('size')]
      case 'set_style': return [constant('style')]
      case 'set_textalign': return [constant('textalign')]
      case 'set_tooltip': return [pick(['"tip2"', '""', 'na', 'qs3'])]
      case 'set_xloc': return chance(0.5) ? ['bar_index', 'xloc.bar_index'] : ['time', 'xloc.bar_time']
      case 'set_yloc': return [constant('yloc')]
      case 'set_text_font_family': return [constant('font')]
      case 'set_text_formatting': return [constant('formatting')]
    }
  }
  function setter(name) {
    const s = pick(setters)
    const a = setterArgs(s)
    return chance(0.5) ? `label.${s}(${name}, ${a.join(', ')})` : `${name}.${s}(${a.join(', ')})`
  }
  function getter(name) {
    const g = pick(['get_x', 'get_y', 'get_text'])
    const call = chance(0.5) ? `label.${g}(${name})` : `${name}.${g}()`
    return g === 'get_text' ? `str.length(${call})` : call
  }

  const labelVars = []
  const plotted = []
  const statements = 4 + int(10)
  for (let s = 0; s < statements; s++) {
    const k = r()
    if (k < 0.12) {
      // A label every bar; sometimes the previous one deleted.
      const name = fresh('ql')
      out.push(`${name} = ${labelNew()}`)
      if (chance(0.4)) out.push(`label.delete(${name}[1])`)
      if (chance(0.4)) out.push(setter(name))
      labelVars.push(name)
    } else if (k < 0.24) {
      // One `var` label moved every bar (or never used: dead code).
      const name = fresh('ql')
      out.push(`var ${name} = ${labelNew()}`)
      if (chance(0.75)) {
        const n = 1 + int(3)
        for (let i = 0; i < n; i++) out.push(setter(name))
        labelVars.push(name)
      }
    } else if (k < 0.32) {
      // A label made under a condition, held in a typed variable.
      const name = fresh('ql')
      out.push(`${chance(0.5) ? 'var ' : ''}label ${name} = na`)
      out.push(`if ${pick(bools)}`)
      out.push(`    ${name} := ${labelNew()}`)
      if (chance(0.5)) out.push(`    ${setter(name)}`)
      if (chance(0.3)) out.push(`else`, `    ${pick([`label.delete(${name})`, `${name}.delete()`, setter(name)])}`)
      if (chance(0.3)) out.push(`${fresh('qcopy')} = ${pick([`label.copy(${name})`, `${name}.copy()`])}`)
      labelVars.push(name)
    } else if (k < 0.4) {
      // Several labels a bar in a loop.
      const i = fresh('qi')
      out.push(`for ${i} = 0 to ${pick(['2', '3', 'qi1 % 3', '1'])}`)
      out.push(`    ${labelNew({x: pick([`bar_index - ${i}`, 'bar_index', `bar_index + ${i}`]), text: `str.tostring(${i})`})}`)
      if (chance(0.3)) out.push(`    if ${i} == 1`, `        break`)
    } else if (k < 0.48) {
      // A function making labels, called from several places.
      const f = fresh('qfn'), p = fresh('qp')
      out.push(`${f}(float ${p}) =>`)
      out.push(`    l = ${labelNew({y: p})}`)
      if (chance(0.5)) out.push(`    ${setter('l')}`)
      if (chance(0.3)) out.push(`    if ${p} > close`, `        label.delete(l)`)
      out.push(`    ${pick(['label.get_y(l)', 'l.get_x()', `${p} * 2`, 'label.get_x(l)'])}`)
      const calls = 1 + int(3)
      for (let c = 0; c < calls; c++) {
        const v = fresh('qv')
        out.push(chance(0.3) ? `${v} = ${pick(bools)} ? ${f}(${pick(numbers)}) : na` : `${v} = ${f}(${pick(numbers)})`)
        plotted.push(v)
      }
    } else if (k < 0.54) {
      // The labels the notification reads: on the last bar and right of it.
      out.push(`if ${pick(['barstate.islast', 'bar_index == last_bar_index', 'bar_index >= last_bar_index - 1', 'qb0'])}`)
      out.push(`    ${labelNew({x: pick(['bar_index', 'bar_index + 3', 'bar_index - 1', 'last_bar_index']), text: pick(['"last " + str.tostring(close)', '"A"', '"A"', '""', '"B\\nC"', '" "'])})}`)
    } else if (k < 0.57) {
      const k2 = r()
      if (k2 < 0.35) {
        // A label only on some bars, in a lazy operand.
        const name = fresh('ql')
        out.push(`${name} = ${pick(bools)} ? ${labelNew()} : na`)
        labelVars.push(name)
      } else if (k2 < 0.7) {
        // The delete-and-redraw idiom.
        const name = fresh('ql')
        out.push(`var label ${name} = na`)
        out.push(`label.delete(${name})`)
        out.push(`${name} := ${labelNew()}`)
        labelVars.push(name)
      } else {
        const i = fresh('qw')
        out.push(`${i} = 0`)
        out.push(`while ${i} < ${pick(['2', 'qi1 % 3', '1'])}`)
        out.push(`    ${labelNew({x: `bar_index - ${i}`})}`)
        out.push(`    ${i} += 1`)
      }
    } else if (k < 0.6) {
      const n = fresh('qn')
      out.push(`${n} = array.size(label.all)`)
      plotted.push(n)
    } else if (k < 0.66 && labelVars.length) {
      const g = fresh('qg')
      out.push(`${g} = ${getter(pick(labelVars))}`)
      plotted.push(g)
    } else if (k < 0.78) {
      out.push(marker())
    } else if (k < 0.82) {
      const args = [pick(bools)]
      if (chance(0.7)) args.push(pick(['"up"', '""', '"A"', '"A"', 'title = "down"']))
      if (chance(0.4) && !args[1]?.startsWith('title')) args.push(pick(['"msg"', 'message = "m"']))
      out.push(`alertcondition(${args.join(', ')})`)
    } else if (k < 0.87) {
      const args = [pick(colors)]
      if (chance(0.3)) args.push(`offset = ${pick(['0', '1', '-1'])}`)
      if (chance(0.4)) args.push(`title = ${pick(['"bg"', '"bg"', '"x"'])}`)
      if (chance(0.2)) args.push(`display = ${constant('display')}`)
      if (chance(0.15)) args.push(`show_last = ${pick(['1', '5', '100'])}`)
      out.push(`bgcolor(${args.join(', ')})`)
    } else {
      fills()
    }
  }
  // A runtime error deep in a function chain, in one script of seven.
  if (chance(0.15)) deepError()

  function marker() {
    const f = pick(['plotshape', 'plotshape', 'plotchar', 'plotarrow'])
    const series = f === 'plotarrow'
      ? pick(['qf2', 'close - close[1]', '0', 'na', '-1', 'qb0 ? 1 : 0', 'qf2 * 1e100', 'ta.change(close)'])
      : pick([...bools, ...bools, 'close - open', '0', 'na', '-1', 'qf2', '1', 'qi1'])
    const params = f === 'plotshape'
      ? ['title', 'style', 'location', 'color', 'offset', 'text', 'textcolor', 'size', 'show_last', 'display', 'format', 'precision']
      : f === 'plotchar'
        ? ['title', 'char', 'location', 'color', 'offset', 'text', 'textcolor', 'size', 'show_last', 'display', 'format', 'precision']
        : ['title', 'colorup', 'colordown', 'offset', 'minheight', 'maxheight', 'show_last', 'display', 'format', 'precision']
    const value = n => {
      switch (n) {
        case 'title': return pick(['"S"', '"C"', '"1"', '"x"', '"S"', '""'])
        case 'style': return constant('shape')
        case 'location': return constant('location')
        case 'color': case 'textcolor': case 'colorup': case 'colordown': return pick(colors)
        case 'offset': return pick(['0', '-1', '-2', '0'])
        case 'text': return pick(['"up"', '""', '"  "', '"a b"', '"x"', 'qs3', 'na'])
        case 'char': return pick(['"★"', '"x"', '"ab"', '"▲"', '""'])
        case 'size': return constant('msize')
        case 'show_last': return pick(['1', '5', '100', '0'])
        case 'display': return constant('display')
        case 'format': return pick(['format.price', 'format.percent', 'format.volume'])
        case 'precision': return pick(['0', '2', '4'])
        case 'minheight': return pick(['5', '10', '1'])
        case 'maxheight': return pick(['100', '50', '20'])
      }
    }
    const args = [series]
    const positional = int(4)
    for (let i = 0; i < positional && i < params.length; i++) args.push(value(params[i]))
    for (const n of params.slice(positional)) if (chance(0.22)) args.push(`${n} = ${value(n)}`)
    return `${f}(${args.join(', ')})`
  }

  function fills() {
    const h = chance(0.5)
    if (h) {
      const a = fresh('qh'), b = fresh('qh')
      out.push(`${a} = hline(${pick(['100', '50.5', '0', '-1'])}${chance(0.7) ? ', "' + pick(['h', 'h', 'top']) + '"' : ''}${chance(0.4) ? ', color = ' + pick(colors) : ''}${chance(0.3) ? ', linestyle = ' + constant('hstyle') : ''}${chance(0.3) ? ', linewidth = 2' : ''}${chance(0.2) ? ', display = ' + constant('display') : ''})`)
      out.push(`${b} = hline(${pick(['0', '200', '70'])})`)
      if (chance(0.8)) out.push(`fill(${a}, ${b}${chance(0.7) ? ', ' + pick(colors) : ''}${chance(0.3) ? ', title = "band"' : ''})`)
    } else {
      const a = fresh('qpl'), b = fresh('qpl')
      out.push(`${a} = plot(${pick(numbers)}, "${pick(['p', 'q', 'p'])}")`)
      out.push(`${b} = plot(${pick(numbers)}${chance(0.5) ? ', color = ' + pick(colors) : ''})`)
      out.push(`fill(${a}, ${b}${chance(0.7) ? ', ' + pick(colors) : ''}${chance(0.3) ? ', title = "' + pick(['band', 'fill', 'p']) + '"' : ''}${chance(0.2) ? ', display = ' + constant('display') : ''})`)
    }
  }

  function deepError() {
    const a = fresh('qe'), b = fresh('qe'), x = fresh('qx')
    const limit = pick(['300', '350', '399', '50', '9000', '9000'])
    const thrower = pick([
      `runtime.error("too far " + str.tostring(${x}))`,
      `runtime.error("x")`,
      `str.substring("abc", ${x} - ${limit})`,
      `array.set(array.new_float(2), ${x} - ${limit} + 2, 1.0)`,
    ])
    out.push(`${b}(int ${x}) =>`)
    out.push(`    if ${x} > ${limit}`)
    out.push(`        ${thrower}`)
    out.push(`    ${x} * 2`)
    out.push(`${a}(int ${x}) =>`)
    out.push(`    ${b}(${x} + 1)`)
    const v = fresh('qv')
    out.push(`${v} = ${chance(0.5) ? `${a}(bar_index)` : `qb0 ? ${a}(bar_index) : 0`}`)
    plotted.push(v)
  }

  for (const v of plotted) tail.push(`plot(${v})`)
  if (!plotted.length || chance(0.3)) tail.push('plot(close)')
  return [...header, ...base, ...out, ...tail].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const seed = +(process.argv[2] ?? 1), count = +(process.argv[3] ?? 5)
  for (let i = 0; i < count; i++) console.log(`// ---- script ${i}\n` + generateScript(random(seed * 100003 + i), i))
}
