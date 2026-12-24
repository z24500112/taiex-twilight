// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts for M4 (DESIGN.md §1.12.2a, §4.13): the drawings (`line`, `box`,
// `linefill`, `polyline`, `label`, `table`, `chart.point`), the outputs
// `plotbar`, `plotcandle`, `barcolor` and every form of `fill`, plots shifted
// into the future, and the rest of the core: a loop as the value of an `if` or a
// `switch`, `array.slice()`, the decompositions of a matrix, `str.match()`,
// zones of `str.format_time()`, the variables of `ta` inside arguments, computed
// offsets in the arguments of `ta.*`, comparisons in the headers of loops,
// methods of a collection in a field, named arguments of the collections; and
// the same in functions that a request asks for.
//
// Even scripts take one of these in turn as their subject, with others along.
// Odd ones are scripts of the earlier generators with drawings of their
// variables put in (and requests, where they have some).
//
// Each choice leaves a line `//@ <subject> <form> <detail>`; --stats counts them.
//
//   import {generateScript, tags} from './gen-m4a.mjs'
//   node pine-rs/tools/gen-m4a.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m4a.mjs --stats [seed] [count]    how often each form occurs
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m4a.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {generateScript as first} from './gen-m3a.mjs'
import {generateScript as positions} from './gen-m3b.mjs'
import {generateScript as rules} from './gen-m3c.mjs'
import {generateScript as dense} from './gen-m3c-dense.mjs'
import {generateScript as tickers} from './gen-m3d.mjs'
import {generateScript as phase5} from './gen-phase5.mjs'
import {generateScript as phase6} from './gen-phase6.mjs'
import {generateScript as phase7} from './gen-phase7.mjs'

export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))

// What a value is made of; `$` stands for a random expression of the kind.
const COLOR = ['color.red', 'color.new(color.blue, 40)', '#12345678', 'na', 'close > open ? color.green : color.maroon', 'color.rgb(1, 2, 3, 50)', 'color.from_gradient(close, low, high, color.red, color.lime)']
const TEXT = ['"a"', '"b\\nc"', 'str.tostring(close)', '""', 'syminfo.ticker', 'na']
const LINE_STYLE = ['line.style_solid', 'line.style_dashed', 'line.style_dotted', 'line.style_arrow_left', 'line.style_arrow_right', 'line.style_arrow_both']
const SIZE = ['size.auto', 'size.tiny', 'size.small', 'size.normal', 'size.large', 'size.huge', '12', '20']
const HALIGN = ['text.align_left', 'text.align_center', 'text.align_right'], VALIGN = ['text.align_top', 'text.align_center', 'text.align_bottom']
const EXTEND = ['extend.none', 'extend.left', 'extend.right', 'extend.both'], WIDTH = ['1', '2', '4', '0', 'na'], FONT = ['font.family_default', 'font.family_monospace']
const FORMAT = ['text.format_none', 'text.format_bold', 'text.format_italic', 'text.format_bold + text.format_italic']
const LABEL_STYLE = ['label.style_none', 'label.style_label_down', 'label.style_label_up', 'label.style_circle', 'label.style_diamond', 'label.style_text_outline', 'label.style_label_center', 'label.style_xcross']
const YLOC = ['yloc.price', 'yloc.abovebar', 'yloc.belowbar']
const X = 'x', Y = 'y', POINT = 'point'

// The setters and getters of each drawing: the names of the arguments and what
// they take. `odd`: its named arguments get lost (DESIGN.md §4 T177).
const KINDS = {
  line: {
    make: {x1: X, y1: Y, x2: X, y2: Y}, points: {first_point: POINT, second_point: POINT},
    rest: {extend: EXTEND, color: COLOR, style: LINE_STYLE, width: WIDTH, force_overlay: ['true', 'false']},
    set: {set_x1: {x: X}, set_y1: {y: Y}, set_x2: {x: X}, set_y2: {y: Y}, set_xy1: {x: X, y: Y}, set_xy2: {x: X, y: Y}, set_color: {color: COLOR}, set_width: {width: WIDTH}, set_style: {style: LINE_STYLE}, set_extend: {extend: EXTEND},
      set_first_point: {point: POINT}, set_second_point: {point: POINT}},
    get: ['get_x1', 'get_y1', 'get_x2', 'get_y2'], copy: true, all: true,
  },
  label: {
    make: {x: X, y: Y}, points: {point: POINT},
    rest: {text: TEXT, yloc: YLOC, color: COLOR, style: LABEL_STYLE, textcolor: COLOR, size: SIZE, textalign: HALIGN, tooltip: TEXT, text_font_family: FONT, force_overlay: ['true', 'false'], text_formatting: FORMAT},
    set: {set_x: {x: X}, set_y: {y: Y}, set_xy: {x: X, y: Y}, set_text: {text: TEXT}, set_color: {color: COLOR}, set_textcolor: {textcolor: COLOR}, set_size: {size: SIZE}, set_style: {style: LABEL_STYLE}, set_textalign: {textalign: HALIGN},
      set_tooltip: {tooltip: TEXT}, set_yloc: {yloc: YLOC}, set_point: {point: POINT}, set_text_font_family: {text_font_family: FONT}, set_text_formatting: {text_formatting: FORMAT}},
    get: ['get_x', 'get_y'], copy: true, all: true,
  },
  box: {
    make: {left: X, top: Y, right: X, bottom: Y}, points: {top_left: POINT, bottom_right: POINT},
    rest: {border_color: COLOR, border_width: WIDTH, border_style: LINE_STYLE.slice(0, 3), extend: EXTEND, bgcolor: COLOR, text: TEXT, text_size: SIZE, text_color: COLOR, text_halign: HALIGN, text_valign: VALIGN,
      text_wrap: ['text.wrap_none', 'text.wrap_auto'], text_font_family: FONT, force_overlay: ['true', 'false']},
    set: {set_left: {left: X}, set_top: {top: Y}, set_right: {right: X}, set_bottom: {bottom: Y}, set_lefttop: {left: X, top: Y}, set_rightbottom: {right: X, bottom: Y}, set_top_left_point: {point: POINT}, set_bottom_right_point: {point: POINT},
      set_bgcolor: {color: COLOR}, set_border_color: {color: COLOR}, set_border_width: {width: WIDTH}, set_border_style: {style: LINE_STYLE.slice(0, 3)}, set_extend: {extend: EXTEND}, set_text: {text: TEXT}, set_text_color: {text_color: COLOR},
      set_text_size: {text_size: SIZE}, set_text_halign: {text_halign: HALIGN}, set_text_valign: {text_valign: VALIGN}, set_text_wrap: {text_wrap: ['text.wrap_none', 'text.wrap_auto']}, set_text_font_family: {text_font_family: FONT},
      set_text_formatting: {text_formatting: FORMAT}},
    get: ['get_left', 'get_top', 'get_right', 'get_bottom'], copy: true, all: true, odd: ['set_left', 'set_right', 'set_lefttop', 'set_rightbottom', 'set_top_left_point', 'set_bottom_right_point'],
  },
}
const WAYS = ['plain', 'var', 'field', 'element', 'last', 'loop', 'entries', 'map', 'matrix', 'history', 'na', 'deleted', 'recycled', 'parameter', 'method', 'result', 'nested', 'switch', 'ternary', 'copy', 'request', 'series']
const OUTPUTS = ['plotbar', 'plotcandle', 'barcolor', 'fill-plots', 'fill-lines', 'fill-gradient', 'future', 'last', 'bgcolor', 'candle-color', 'fill-named', 'shape']
const CORE = ['field-made', 'loop-if', 'loop-switch', 'loop-function', 'slice-read', 'slice-write', 'slice-nested', 'slice-short', 'slice-object', 'eigen', 'pinv', 'match', 'zone', 'ticker', 'quotes', 'getter', 'getter-history', 'offset', 'bound', 'while',
  'field-loop', 'field-element', 'field-parameter', 'field-nested', 'named-array', 'named-matrix', 'named-map', 'past-method', 'local-switch', 'returned-switch', 'max', 'getter-function', 'na-method']
// Those a requested function may be made of.
const INNER = ['loop-if', 'loop-switch', 'slice-read', 'slice-write', 'slice-nested', 'slice-short', 'eigen', 'pinv', 'match', 'quotes', 'getter', 'getter-history', 'bound', 'while', 'field-loop', 'field-element', 'field-nested', 'named-array', 'named-matrix', 'named-map', 'past-method', 'local-switch', 'na-method', 'ticker']
const EXTRA = ['polyline', 'linefill', 'point', 'table', 'all', 'gc', 'xloc', 'price', 'text', 'arrays', 'guarded', 'far']
const FORMS = {line: WAYS, label: WAYS, box: WAYS, output: OUTPUTS, core: CORE, extra: EXTRA, requested: INNER}
const TURN = ['line', 'core', 'box', 'extra', 'label', 'output', 'core', 'requested', 'extra']

export function generateScript(rnd, index = 0) {
  const chance = p => rnd() < p, int = n => Math.floor(rnd() * n), pick = list => list[int(list.length)]
  const out = [], plots = [], head = []
  let n = 0, declared = ''
  const id = p => p + ++n
  const tag = (subject, form, detail = '-') => out.push(`//@ ${subject} ${form} ${detail}`)
  const say = text => out.push(...text.split('\n'))
  const plot = e => plots.push(e)
  const names = ['close', 'open', 'high', 'low']
  const num = (d = 1) => d <= 0 ? pick([...names, String(1 + int(9)), 'bar_index']) : pick([() => num(0), () => `${num(0)} + ${num(0)}`, () => `nz(${num(0)}[${1 + int(3)}])`, () => `math.max(${num(0)}, ${num(0)})`, () => `(${bool()} ? ${num(0)} : ${num(0)})`, () => `ta.sma(close, ${2 + int(3)})`, () => `${num(0)} * 1.01`])()
  const bool = () => pick(['close > open', 'bar_index % 3 == 0', 'bar_index > 4', 'high > high[1]', 'barstate.islast', 'bar_index % 2 == 1'])
  const own = pick(['syminfo.tickerid', '"TWSE:2330"', '"TWSE:2317"'])
  const request = e => `request.security(${own}, "${pick(['1D', 'D', '1W', '60', ''])}", ${e})`

  // ---- a value of a kind
  const point = () => pick([() => `chart.point.now(${num(0)})`, () => `chart.point.from_index(${index_()}, ${num(0)})`, () => `chart.point.new(time, ${index_()}, ${num(0)})`, () => `chart.point.from_time(time, ${num(0)})`, () => `chart.point.copy(chart.point.now(${num(0)}))`])()
  const index_ = () => pick(['bar_index', 'bar_index', 'bar_index - 1', 'bar_index + 2', `math.max(bar_index - ${1 + int(5)}, 0)`, 'na'])
  const value = k => k === X ? index_() : k === Y ? num() : k === POINT ? point() : pick(k)
  const given = (params, share = 0.4) => Object.entries(params).filter(() => chance(share)).map(([k, v]) => `${k} = ${value(v)}`)
  const maker = kind => {
    const K = KINDS[kind], byPoints = chance(0.3), corners = Object.entries(byPoints ? K.points : K.make)
    const named = chance(0.3), rest = given(K.rest, 0.25)
    const first = corners.map(([k, v]) => `${named ? k + ' = ' : ''}${value(v)}`)
    const args = [...first, ...rest]
    if (named && chance(0.5)) for (let i = args.length - 1; i > 0; i--) { const j = int(i + 1);[args[i], args[j]] = [args[j], args[i]] }
    return `${kind}.new(${args.join(', ')})`
  }

  // ---- what is done with a drawing at hand
  const act = (kind, ref, {simple = false} = {}) => {
    const K = KINDS[kind], lines = []
    for (let i = 1 + int(3); i > 0; i--) {
      const r = rnd()
      if (r < 0.5) {
        const m = pick(Object.keys(K.set)), params = Object.entries(K.set[m]), named = chance(0.25) && !K.odd?.includes(m)
        const args = params.map(([k, v]) => `${named ? k + ' = ' : ''}${value(v)}`)
        if (named && args.length > 1 && chance(0.3)) args.reverse()
        if (simple || chance(0.6)) { lines.push(`${ref}.${m}(${args.join(', ')})`); tag(kind, 'set', named ? 'method-named' : 'method') } else if (named) { lines.push(`${kind}.${m}(${[`id = ${ref}`, ...args].join(', ')})`); tag(kind, 'set', 'function-named') } else { lines.push(`${kind}.${m}(${[ref, ...args].join(', ')})`); tag(kind, 'set', 'function') }
      } else if (r < 0.72) {
        const g = pick(K.get), e = chance(0.6) ? `${ref}.${g}()` : `${kind}.${g}(${ref})`
        lines.push(`s0 += nz(${e})`)
        tag(kind, 'get', 'number')
      } else if (r < 0.8) { lines.push(pick([`s0 += na(${ref}) ? 1 : 0`, `${ref}.delete()`, `${kind}.delete(${ref})`])); tag(kind, 'end') } else if (r < 0.86 && kind === 'label') lines.push(`s0 += str.length(${pick([`${ref}.get_text()`, `label.get_text(${ref})`])})`)
      else if (r < 0.93) { lines.push(`if not na(${ref})\n    ${ref}.${pick(Object.keys(K.set).filter(m => /_y|_top|_bottom/.test(m) && !/point|lefttop|rightbottom|xy|yloc/.test(m)))}(${num(0)})`) } else lines.push(`s0 += ${pick([`${ref} == ${ref} ? 1 : 0`, `na(${ref}[1]) ? 1 : 2`].slice(0, /^\w+$/.test(ref) && !simple ? 2 : 1))}`)
    }
    return lines.join('\n')
  }
  const indented = (text, by = '    ') => text.split('\n').map(l => by + l).join('\n')
  const types = new Set()
  const holder = kind => { const t = `H${kind}`; if (!types.has(t)) { types.add(t); head.push(`type ${t}`, `    ${kind} d`, '    float v = 1', `    array<${kind}> many`) } return t }

  const drawing = (kind, way = pick(WAYS)) => {
    tag(kind, way)
    const d = id('d'), make = () => maker(kind)
    switch (way) {
      case 'plain': say(`${d} = ${make()}\n${act(kind, d)}`); break
      case 'var': say(`var ${kind} ${d} = ${pick(['na', make()])}\nif ${bool()}\n    ${pick(['', `${d}.delete()\n    `, `${kind}.delete(${d}[1])\n    `])}${d} := ${make()}\n${act(kind, d)}`); break
      case 'field': { const t = holder(kind); say(`${pick(['', 'var '])}${d} = ${t}.new(${make()})\nif ${bool()}\n    ${d}.d := ${make()}\n${act(kind, `${d}.d`, {simple: true})}`); break }
      case 'element': say(`var ${d} = array.new<${kind}>()\n${d}.push(${make()})\n${act(kind, pick([`${d}.get(0)`, `${d}.get(${d}.size() - 1)`, `array.get(${d}, 0)`]), {simple: true})}\nif ${d}.size() > ${1 + int(5)}\n    ${pick([`${d}.shift().delete()`, `${kind}.delete(${d}.shift())`, `q = ${d}.pop()\n    q.delete()`, `${d}.remove(0).delete()`])}`); break
      case 'last': say(`var array<${kind}> ${d} = array.new_${kind}()\nif ${bool()} or ${d}.size() == 0\n    ${d}.unshift(${make()})\n${act(kind, pick([`${d}.last()`, `${d}.first()`, `array.last(${d})`]), {simple: true})}\ns0 += ${d}.size()`); break
      case 'loop': say(`var ${d} = array.new<${kind}>()\nif ${bool()}\n    ${d}.push(${make()})\nfor x in ${d}\n${indented(act(kind, 'x', {simple: true}))}`); break
      case 'entries': say(`var ${d} = array.new<${kind}>()\nif ${bool()}\n    ${d}.push(${make()})\nfor [i, x] in ${d}\n    s0 += i\n${indented(act(kind, 'x', {simple: true}))}`); break
      case 'map': say(`var ${d} = map.new<string, ${kind}>()\n${d}.put(${pick(['"a"', 'str.tostring(bar_index % 3)'])}, ${make()})\n${d}q = ${d}.get("a")\n${act(kind, `${d}q`)}`); break
      case 'matrix': say(`var ${d} = matrix.new<${kind}>(2, 2, ${pick(['na', make()])})\n${d}.set(bar_index % 2, 0, ${make()})\n${d}q = ${d}.get(0, 0)\n${act(kind, `${d}q`)}`); break
      case 'history': say(`${d} = ${make()}\n${act(kind, d)}\n${pick([`${d}[1].delete()`, `${kind}.delete(${d}[1])`, `if bar_index > 2\n    s0 += nz(${d}[2].${pick(KINDS[kind].get)}())`, `${d}[${1 + int(3)}].set_${kind === 'box' ? 'text_color' : 'color'}(color.red)`, `${d}p = ${d}[1]\n${act(kind, `${d}p`)}`])}`); break
      case 'na': say(`${kind} ${d} = na\n${pick(['', `if ${bool()}\n    ${d} := ${make()}\n`])}${act(kind, d)}\n${act(kind, `${kind}(na)`, {simple: true})}`); break
      case 'deleted': say(`${d} = ${make()}\n${d}.delete()\n${act(kind, d)}\n${d}c = ${d}.copy()\n${act(kind, `${d}c`)}`); break
      case 'recycled': declared = `, max_${kind === 'line' ? 'lines' : kind === 'box' ? 'boxes' : 'labels'}_count = ${pick(['1', '2', '3', '5', '0'])}`; say(`var ${d} = ${make()}\nfor i = 0 to ${1 + int(3)}\n    ${make()}\n${act(kind, d)}`); break
      case 'parameter': say(`${d}f(${kind} p, float v) =>\n${indented(act(kind, 'p').replaceAll('s0 +=', 't +=')).replace(/^/, '    t = v\n')}\n    t\n${d} = ${make()}\ns0 += ${d}f(${pick([d, `${kind}(na)`, `${d}[1]`, make()])}, ${num(0)})`); break
      case 'method': say(`method ${d}m(${kind} this, float v) =>\n    this.${pick(['delete()', `set_${kind === 'line' ? 'y1' : kind === 'box' ? 'top' : 'y'}(v)`])}\n    v + 1\n${d} = ${make()}\ns0 += ${d}.${d}m(${num(0)})`); break
      case 'result': say(`${d}f(v) =>\n    q = ${make()}\n    q.set_${kind === 'line' ? 'y2' : kind === 'box' ? 'bottom' : 'y'}(v)\n    q\n${pick([`${d} = ${d}f(${num(0)})\n${act(kind, d)}`, `${d}f(${num(0)}).${pick(['delete()', `set_${kind === 'line' ? 'y1' : kind === 'box' ? 'top' : 'y'}(3)`])}`, `s0 += ${d}f(3).${pick(KINDS[kind].get)}()`])}`); break
      case 'nested': { const t = holder(kind); say(`var ${d} = array.new<${t}>()\n${d}.push(${t}.new(${make()}, 1, array.new<${kind}>()))\n${d}.last().many.push(${make()})\n${act(kind, `${d}.last().d`, {simple: true})}\nfor h in ${d}\n    h.many.push(${make()})\n    if h.many.size() > 3\n        ${kind}.delete(h.many.shift())\nif ${d}.size() > 3\n    ${d}.shift().d.delete()\ns0 += ${d}.first().many.size()`); break }
      case 'switch': say(`${d} = switch\n    ${bool()} => ${make()}\n    ${bool()} =>\n        q = ${make()}\n        q.delete()\n        q\n    => ${pick(['na', make()])}\n${act(kind, d)}`); break
      case 'ternary': say(`${d} = ${bool()} ? ${make()} : ${pick(['na', make()])}\n${act(kind, d)}`); break
      case 'copy': say(`${d}o = ${make()}\n${d} = ${pick([`${d}o.copy()`, `${kind}.copy(${d}o)`])}\n${act(kind, d)}\n${act(kind, `${d}o`)}`); break
      case 'request': say(`${d}r = ${request(num())}\n${d} = ${kind}.new(${kind === 'label' ? `bar_index, ${d}r` : `bar_index - 1, ${d}r, bar_index, ${num(0)}`})\n${act(kind, d)}${chance(0.12) ? `\n${d}g() =>\n    z = ${make()}\n    z.set_${kind === 'line' ? 'y1' : kind === 'box' ? 'top' : 'y'}(${num(0)})\n    ${num(0)} + 1\ns0 += nz(${request(`${d}g()`)})` : ''}`); break
      default: say(`${kind} ${d} = ${make()}\n${d}a = ${d}[${1 + int(3)}]\n${d}b = na(${d}a) ? ${make()} : ${d}a\n${act(kind, `${d}b`)}`)
    }
  }

  // ---- the outputs
  const output = (form = pick(OUTPUTS)) => {
    tag('output', form)
    const p = id('p'), title = pick(['', `, "t${p}"`]), overlay = pick(['', ', force_overlay = true', ', editable = false'])
    const shade = () => pick([COLOR[0], COLOR[1], COLOR[4], COLOR[5], 'na'])
    switch (form) {
      case 'plotbar': case 'plotcandle': case 'candle-color': {
        const candle = form !== 'plotbar'
        const args = [num(0), num(0), num(0), num(0)]
        if (chance(0.2)) args[int(4)] = 'na'
        const named = chance(0.3) ? args.map((a, i) => ['open', 'high', 'low', 'close'][i] + ' = ' + a) : args
        const rest = [chance(0.5) && `color = ${shade()}`, chance(0.3) && `title = "${p}"`, candle && chance(0.4) && `wickcolor = ${shade()}`, candle && chance(0.4) && `bordercolor = ${shade()}`, chance(0.2) && 'editable = false', chance(0.2) && `show_last = ${1 + int(9)}`, chance(0.2) && 'display = display.none', chance(0.15) && 'force_overlay = true', chance(0.15) && 'format = format.percent, precision = 2'].filter(Boolean)
        say(`${candle ? 'plotcandle' : 'plotbar'}(${[...named, ...rest].join(', ')})`)
        break
      }
      case 'barcolor': say(`barcolor(${shade()}${pick(['', `, ${int(3) - 1}`, `, show_last = ${1 + int(8)}`, `, title = "${p}"`, ', editable = false'])})`); break
      case 'fill-plots': say(`${p} = plot(${num()}${title})\n${p}b = plot(${num()}, display = display.none)\nfill(${p}, ${p}b, ${shade()}${title}${pick(['', ', fillgaps = true', `, show_last = ${2 + int(8)}`, ', editable = false', ', display = display.none'])})`); break
      case 'fill-lines': say(`${p} = hline(${10 * (1 + int(9))}${title}${pick(['', ', color.gray', ', linestyle = hline.style_dotted', ', linewidth = 2'])})\n${p}b = hline(${100 + int(50)})\nfill(${p}, ${p}b, ${shade()}${title}${pick(['', ', fillgaps = false', ', editable = false'])})`); break
      case 'fill-gradient': say(`${p} = plot(${num()})\n${p}b = plot(${num()})\nfill(${p}, ${p}b, ${num(0)}, ${num(0)}, ${shade()}, ${shade()}${title}${pick(['', ', fillgaps = true', ', display = display.all'])})`); break
      case 'fill-named': say(`${p} = plot(${num()})\n${p}b = plot(${num()})\nfill(plot1 = ${p}, plot2 = ${p}b, ${pick([`color = ${shade()}`, `top_value = ${num(0)}, bottom_value = ${num(0)}, top_color = ${shade()}, bottom_color = ${shade()}`])}${pick(['', ', title = "f"'])})`); break
      case 'future': say(`plot(${num()}, "${p}", offset = ${pick([1, 2, 5, 9, 30, -3])}${overlay})\nplotshape(${bool()}, offset = ${pick([1, 3, -2])})`); break
      case 'last': say(`plot(${num()}, "${p}", show_last = ${1 + int(6)}, offset = ${pick([0, 2, -2])})`); break
      case 'bgcolor': say(`bgcolor(${shade()}, offset = ${pick([0, 1, 4, -1])}${pick(['', ', force_overlay = true', ', show_last = 3'])})`); break
      default: say(`plotshape(${pick([bool(), num(0)])}, style = ${pick(['shape.circle', 'shape.labelup'])}, location = ${pick(['location.absolute', 'location.top'])}, text = "${p}", offset = ${pick([0, 2])})\nplotchar(${bool()}, char = "●")\nplotarrow(close - open)`)
    }
  }

  // ---- the core
  const G = ['ta.vwap', 'ta.pvt', 'ta.nvi', 'ta.pvi', 'ta.wad', 'ta.accdist', 'ta.obv', 'ta.iii', 'ta.wvad', 'ta.tr']
  const gettered = d => d <= 0 ? pick([...G, ...G, num(0)]) : pick([() => `${gettered(d - 1)} ${pick(['+', '-', '*'])} ${gettered(d - 1)}`, () => `(${gettered(d - 1)} - (${gettered(0)} + ${gettered(0)}))`, () => `(${gettered(0)} > ${gettered(0)} ? ${gettered(0)} : ${gettered(d - 1)})`, () => `math.max(${gettered(d - 1)}, ${gettered(0)})`, () => `nz(${gettered(d - 1)})`, () => `${pick(G)}[${pick(['1', '2', 'bar_index % 3'])}]`])()
  const averaged = e => pick([`ta.sma(${e}, 2)`, `ta.ema(${e}, 3)`, `ta.highest(${e}, 3)`, `ta.change(${e})`, `ta.cum(${e})`, `ta.rma(${e}, 2)`])
  const core = (form = pick(CORE)) => {
    tag('core', form)
    const v = id('c'), take = (e, name = v) => { say(`${name} = ${e}`); plot(name) }
    const loop = () => pick([`for i = 0 to ${1 + int(3)}\n    ${pick([num(0), `i * ${num(0)}`])}`, `for i = 0 to 3\n    if i == ${int(4)}\n        ${pick(['break', 'continue'])}\n    i + ${num(0)}`, `for x in array.from(1.0, 2.0, ${num(0)})\n    x * 2`, `for x in array.from(3.0, 4.0)\n    q = x + 1\n    q`])
    const listed = `array.from(${num(0)}, ${num(0)}, ${num(0)}, ${num(0)}, 7.5)`
    const matrixed = () => { const size = 1 + int(3), rows = [`${v} = matrix.new<float>(${size}, ${form === 'pinv' && chance(0.5) ? 1 + int(4) : size}, ${int(3)})`]; for (let i = 0; i < size; i++) { const j = int(size); if (form === 'eigen' || j < 1) rows.push(`${v}.set(${i}, ${form === 'eigen' ? j : 0}, ${pick([num(0), String(int(9)), `${num(0)} - 100`])})`); if (form === 'eigen' && chance(0.6)) rows.push(`${v}.set(${j}, ${i}, ${v}.get(${i}, ${j}))`) } return rows.join('\n') }
    switch (form) {
      case 'loop-if': say(`float ${v} = if ${bool()}\n${indented(loop())}\nelse\n${pick([indented(loop()), '    ' + num(0)])}`); plot(v); break
      case 'loop-switch': say(`${v} = switch bar_index % 3\n    0 =>\n${indented(loop(), '        ')}\n    1 => ${num(0)}\n    =>\n        q = ${num(0)}\n${indented(loop(), '        ')}`); plot(v); break
      case 'loop-function': say(`${v}f(a) =>\n    ${pick(['', 'b = a + 1\n    '])}${pick(['', `if ${bool()}\n    `])}${loop().replaceAll('\n', '\n    ')}`.replace(/(if [^\n]*\n    )(for[^]*)$/, (_, i, body) => i + '    ' + body.replaceAll('\n', '\n    '))); say(`${v} = ${v}f(${num(0)})`); plot(v); break
      case 'slice-read': say(`${v}a = ${listed}\n${v} = ${v}a.slice(${int(2)}, ${3 + int(3)})`); for (const e of ['size()', 'avg()', 'max()', 'first()', 'last()', 'sum()', 'median()', 'stdev()', 'get(1)', 'indexof(7.5)'].filter(() => chance(0.5))) plot(`${v}.${e}`); say(`for x in ${v}\n    s0 += x`); break
      case 'slice-write': say(`${pick(['', 'var '])}${v}a = ${listed}\n${v} = array.slice(${v}a, 1, ${3 + int(3)})\n${[`${v}.set(0, ${num(0)})`, `${v}.push(${num(0)})`, `${v}.pop()`, `${v}.shift()`, `${v}.unshift(1)`, `${v}.insert(1, 2)`, `${v}.remove(0)`, `${v}.sort()`, `${v}.reverse()`, `${v}.fill(3)`, `${v}.concat(${v}a)`, `${v}a.set(2, 8)`].filter(() => chance(0.35)).join('\n')}`.trimEnd()); plot(`${v}a.sum() + ${v}a.size()`); plot(`${v}.size()`); say(`log.info(str.tostring(${v}a) + str.tostring(${v}))`); break
      case 'slice-nested': say(`${v}a = ${listed}\n${v}b = ${v}a.slice(1, 5)\n${v} = ${v}b.slice(${int(2)}, 3)\n${v}.push(${num(0)})\n${v}.set(0, 1)\n${pick(['', `${v}b.pop()\n`, `${v}b.clear()\n`])}log.info("{0} {1}", ${v}a, ${v}b)`); plot(`${v}a.sum()`); plot(`${v}.size()`); break
      case 'slice-short': say(`${v}a = ${listed}\n${v} = ${v}a.slice(1, 4)\nif ${bool()}\n    ${v}a.${pick(['shift()', 'pop()', 'clear()'])}\n${pick([`for x in ${v}\n    s0 += nz(x, 9)`, `log.info(str.tostring(${v}))`, `s0 += ${v}.size()`])}`); break
      case 'slice-object': say(`${v}a = ${listed}\n${v}f(array<float> x, int k) => x.slice(0, k)\n${v} = ${v}f(${v}a, ${1 + int(4)})\n${v}.set(0, 5)`); plot(`${v}a.first() + ${v}.size()`); plot(`${v}f(${v}, 1).size()`); break
      case 'eigen': say(`${matrixed()}\n${v}e = ${pick([`${v}.eigenvalues()`, `matrix.eigenvalues(${v})`])}\n${v}w = ${v}.eigenvectors()`); plot(`${v}e.size() > 0 ? ${v}e.max() : na`); plot(`${v}w.rows() > 0 ? ${v}w.get(0, 0) : na`); break
      case 'pinv': say(`${matrixed()}\n${v}p = ${pick([`${v}.pinv()`, `matrix.pinv(${v})`])}`); plot(`${v}p.get(0, 0) + ${v}p.rows()`); break
      case 'match': say(`${v} = str.match(${pick(['str.tostring(close)', '"abc 123-45"', 'syminfo.tickerid', 'str.tostring(time)'])}, "${pick(['[0-9]+', '^[A-Z]+', '(\\\\d)\\\\1', '[^:]*$', 'x|b', '\\\\d{2,3}', '(?:1|2)+?0?', '\\\\.\\\\d', ''])}")\nif bar_index % 5 == 0\n    log.info(${v})`); plot(`str.length(${v})`); break
      case 'zone': say(`if bar_index % 4 == 0\n    log.info(str.format_time(${pick(['time', 'time_close', 'na', '0', `timestamp("UTC", ${2001 + int(30)}, ${1 + int(12)}, 15, 6, 30)`])}, "${pick(['yyyy-MM-dd HH:mm Z', "yyyy-MM-dd'T'HH:mm:ssXXX", 'EEE dd MMM a hh:mm z', 'HH:mm zzzz', 'D w u k'])}", "${pick(['America/New_York', 'Europe/London', 'Asia/Tokyo', 'Asia/Kolkata', 'Australia/Sydney', 'UTC-5', 'GMT+5:30', 'Asia/Taipei', 'America/Los_Angeles', 'Etc/UTC'])}"))`); break
      case 'ticker': say(`${v} = ${pick(['syminfo.tickerid', '"X:Y"', '"abc"', 'ticker.modify(syminfo.tickerid, session.extended)', 'ticker.heikinashi(syminfo.tickerid)'])}\nif bar_index == 1\n    log.info(syminfo.prefix(${v}) + "/" + syminfo.ticker(${v}))`); break
      case 'quotes': take(`nz(${pick(['bid', 'ask', 'bid[1]', 'ask - bid'])}, ${num(0)}) + (na(ask) ? 1 : 0)`); break
      case 'getter': take(gettered(2)); if (chance(0.5)) plot(averaged(gettered(2))); break
      case 'getter-history': take(`${pick(G)}[${pick(['1', '2', 'bar_index % 4'])}] + ${gettered(1)}`); say(`if ${bool()}\n    s0 += nz(${pick(G)}[1]) + math.max(${gettered(1)}, 0)`); break
      case 'getter-function': say(`${v}f(x) =>\n    y = math.max(${gettered(1)}, x)\n    y + ${averaged(gettered(1))}\n${v} = 0.0\nif ${bool()}\n    ${v} := ${v}f(${gettered(0)})`); plot(v); plot(`${bool()} ? ${v}f(1) : ${gettered(1)}`); break
      case 'offset': say(`${v}n = bar_index % ${2 + int(3)}\n${v}f(x, int k) => ${averaged(`x[k] + ${num(0)}`)}`); take(averaged(`${pick(names)}[${v}n] * ${pick(names)}[${pick([`${v}n + 1`, '2'])}]`)); plot(`${v}f(close, ${v}n)`); say(`if ${v}n > 0\n    s0 += nz(${averaged(`nz(${pick(names)}[${v}n], 1)`)})`); break
      case 'bound': say(`${v}a = 0.1 + 0.2\n${v}b = 0.3\nfor i = ${pick([`${v}a > ${v}b ? 1 : 0`, `close > open ? 0 : 1`, '0'])} to ${pick([`${v}a > ${v}b ? 3 : 5`, `math.max(1, bar_index > 2 ? 3 : 1)`, `int(nz(${v}b >= ${v}a ? 2 : 4))`])}${pick(['', ` by ${v}a <= ${v}b ? 1 : 2`])}\n    s0 += i`); break
      case 'while': say(`${v}a = 0.1 + 0.2\n${v}b = 0.3\n${v} = 0\nwhile ${v} < ${pick([`nz(${v}a > ${v}b ? 5 : 7)`, `math.max(2, close > open ? 3 : 4)`, `(${v}a <= ${v}b ? 1 : 3)`])}${pick(['', ' and not na(close)', ` and nz(close[${v}]) > 0`])}\n    ${v} += 1`); plot(v); break
      case 'field-made': case 'field-loop': case 'field-element': case 'field-parameter': case 'field-nested': {
        if (!types.has('Q')) { types.add('Q'); head.push('type Q', '    array<float> v', '    map<string, float> m', 'type R', '    Q q', '    array<Q> many') }
        const missing = chance(0.25), object = missing ? pick(['Q.new()', 'Q.new(array.from(1.0))']) : 'Q.new(array.from(close, 2.0), map.new<string, float>())'
        if (form === 'field-made') say(`${v}f(x) =>\n    o = ${object}\n    o.v.push(x)\n    o\n${v}g() => R.new(${v}f(${num(0)}), array.from(${object}))\ns0 += ${v}f(${num(0)}).v.${pick(['size()', 'last()', 'sum()', 'get(0)'])}\ns0 += ${v}g().q.v.size() + ${v}g().many.size()\n${v} = ${bool()} ? ${v}f(1).v.first() : 2\n${v}g().many.get(0).v.push(1)`)
        else if (form === 'field-loop') say(`${v} = array.from(${object}, Q.new(array.new<float>(), map.new<string, float>()))\nfor x in ${v}\n    x.v.push(${num(0)})\n    s0 += x.v.size()\n    ${pick(['s0 += x.v.sum()', 'x.m.put("a", 1)', 's0 += x.m.size()'])}`)
        else if (form === 'field-element') say(`${v} = array.from(${object})\n${pick([`${v}.get(0)`, `${v}.last()`, `array.get(${v}, 0)`])}.v.push(${num(0)})\ns0 += ${v}.first().v.size()\n${v}q = ${v}.get(0)\n${v}q.v.push(3)\ns0 += ${v}q.v.size()`)
        else if (form === 'field-parameter') say(`${v}f(Q x) =>\n    x.v.push(2)\n    x.v.size()${pick(['', ' + x.m.size()'])}\n${v}g(x) =>\n    x.v.push(3)\n    x.v.size()\nmethod ${v}h(Q this) => this.v.size()\n${v} = ${object}\ns0 += nz(${v}g(${v})) + nz(${v}f(${v})) + nz(${v}.${v}h())`)
        else say(`${v} = R.new(${object}, array.from(${object}))\n${v}.q.v.push(${num(0)})\ns0 += nz(${v}.q.v.size())\n${v}.many.get(0).v.push(1)\ns0 += ${v}.many.last().v.size()${pick(['', `\nif bar_index > 1\n    s0 += nz(${v}[1].q.v.size())`])}`)
        break
      }
      case 'named-array': say(`${v} = ${listed}\n${[`array.set(id = ${v}, index = 1, value = ${num(0)})`, `${v}.set(value = 3, index = 0)`, `array.push(${v}, value = close)`, `${v}.insert(index = 1, value = 2)`, `s0 += ${v}.get(index = 2)`, `s0 += array.percentrank(id = ${v}, index = 1)`, `${v}.sort(order = order.descending)`, `${v}.fill(value = 1, index_from = 0, index_to = 2)`, `s0 += ${v}.slice(index_from = 1, index_to = 3).sum()`].filter(() => chance(0.5)).join('\n')}`.trimEnd()); plot(`${v}.sum()`); break
      case 'named-matrix': say(`${v} = matrix.new<float>(rows = 2, columns = 2, initial_value = 1)\nmatrix.set(${v}, column = 1, row = 0, value = ${num(0)})\n${v}.set(row = 1, column = 1, value = 4)\n${v}.add_row(row = 0, array_id = array.from(1.0, 2.0))`); plot(`${v}.get(row = 1, column = 1) + ${v}.rows()`); break
      case 'named-map': say(`${v} = map.new<string, float>()\nmap.put(id = ${v}, key = "a", value = ${num(0)})\n${v}.put(value = 2, key = "b")`); plot(`${v}.get(key = "a") + map.size(${v})`); break
      case 'past-method': say(`${pick(['', 'var '])}${v} = ${listed}\n${v}.push(bar_index)\nif bar_index > 3\n    s0 += ${v}[${1 + int(3)}].size() + ${v}[bar_index % 3].last()\n    ${v}[1].push(4)\n    ${v}[2].${pick(['pop()', 'reverse()', 'set(0, 1)'])}`); plot(`${v}.sum()`); break
      case 'local-switch': say(`${v} = switch\n    ${bool()} =>\n        q = switch bar_index % 3\n            0 => ${num(0)}\n            1 => close + 1\n            => ${num(0)}\n        w = if q > 5\n            q - 1\n        else\n            2.0\n        ${pick(['q -= open\n        ', 'q *= close\n        ', ''])}q + nz(w)\n    => ${num(0)}`); plot(v); break
      case 'returned-switch': say(`${v}f(s) =>\n    switch s\n        0 => close\n        1 =>\n            q = open\n            q += close\n            q\n        2 => ${bool()} ? high : low\n        => hl2\n${v} = ${v}f(bar_index % 4)`); plot(v); plot(`${v}f(${int(4)}) + 1`); plot(averaged(`${v}f(bar_index % 2)`)); break
      case 'max': declared = pick([', max_lines_count = 3', ', max_labels_count = 2.5', ', max_boxes_count = -1', ', max_polylines_count = 2', ', max_lines_count = 500, max_boxes_count = 500']); drawing(pick(['line', 'label', 'box']), 'element'); break
      default: say(pick([`array<float> ${v} = na\nif bar_index > ${int(12)}\n    ${v} := array.from(1.0)\ns0 += ${v}.size()`, `array<float> ${v} = na\nif not na(${v})\n    ${v}.push(1)`, `map<string, float> ${v} = na\ns0 += nz(${v}.size())`, `matrix<float> ${v} = na\nif bar_index == ${int(20)}\n    s0 += ${v}.rows()`]))
    }
  }

  // The same in a function, on requested bars.
  const requested = (form = pick(INNER)) => {
    const from = out.length, plotted = plots.length, f = id('r')
    core(form)
    const lines = out.splice(from).filter(l => !/^\/\/@/.test(l)), values = plots.splice(plotted)
    tag('requested', form)
    const text = lines.join('\n').replaceAll('s0 +=', 't +=')
    say(`${f}() =>\n    t = 0.0\n${indented(text)}\n    t${values.map(e => ` + nz(${e})`).join('')}`)
    say(`${f}v = ${pick([request(`${f}()`), `request.security(${own}, "${pick(['1D', '1W', '60'])}", ${f}() + ${num(0)}, lookahead = barmerge.lookahead_on)`])}`)
    plot(`${f}v`)
    if (chance(0.5)) plot(`${f}()`)
  }

  // ---- the other drawings
  const extra = (form = pick(EXTRA)) => {
    tag('extra', form)
    const v = id('e')
    const points = () => pick([`array.from(${point()}, ${point()}${pick(['', `, ${point()}`])})`, `${v}ps`])
    switch (form) {
      case 'polyline': say(`var ${v}ps = array.new<chart.point>()\n${v}ps.push(${point()})\nif ${v}ps.size() > 4\n    ${v}ps.shift()\n${pick(['', 'var polyline ' + v + ' = na\n'])}`.trimEnd()); say(out.at(-1).startsWith('var polyline') ? `if ${bool()}\n    ${v}.delete()\n    ${v} := polyline.new(${points()}, ${given({curved: ['true', 'false'], closed: ['true', 'false'], line_color: COLOR, fill_color: COLOR, line_style: LINE_STYLE, line_width: WIDTH, force_overlay: ['true', 'false']}).join(', ')})`.replace(', )', ')') : `${v} = polyline.new(${points()})\n${pick([`${v}[1].delete()`, `polyline.delete(${v}[2])`, `s0 += na(${v}) ? 1 : 0`])}`); break
      case 'linefill': say(`${v}a = ${maker('line')}\n${v}b = ${maker('line')}\n${pick(['', 'var linefill '])}${v} = linefill.new(${v}a, ${v}b, ${pick(COLOR)})\n${pick([`${v}.set_color(color.lime)`, `linefill.set_color(${v}, na)`, `${v}.get_line1().set_y1(3)`, `s0 += nz(linefill.get_line2(${v}).get_y2())`, `${v}.delete()`, `${v}a.delete()`, `${v}[1].delete()`, `${v}c = linefill.new(line2 = ${v}b, color = color.red, line1 = ${v}a)\ns0 += ${v}c == ${v} ? 1 : 0`])}`); break
      case 'point': say(`${v} = ${point()}\n${pick([`${v}.price := ${num(0)}`, `${v}.index := bar_index`, `${v}c = chart.point.copy(${v})\n${v}c.price := 3`, `${v}l = array.from(${v}, ${point()})\ns0 += nz(${v}l.get(0).price)`])}\nlabel.new(${v}, "p")`); plot(`${v}.price`); plot(`nz(${v}.index) + (na(${v}.time) ? 1 : 0)`); break
      case 'table': say(`var ${v} = table.new(${pick(['position.top_right', 'position.middle_left'])}, 2, 3${pick(['', ', border_width = 1', ', bgcolor = color.gray'])})\nif ${bool()}\n    ${v}.cell(0, 0, ${pick(TEXT.slice(0, 4))}${pick(['', ', text_color = color.red', ', width = 3', ', tooltip = "x"'])})\n    ${pick([`${v}.cell(row = 1, column = 1, text = "z")`, `table.cell(${v}, 1, 2, "w", text_size = size.small)`])}\n    ${pick([`${v}.cell_set_text(row = 0, column = 0, text = "n")`, `${v}.cell_set_bgcolor(0, 0, bgcolor = color.blue)`, `table.cell_set_text_color(${v}, 0, 0, color.lime)`, `${v}.set_border_color(border_color = color.red)`, `${v}.clear(0, 0, 1, 1)`, `${v}.merge_cells(0, 0, 1, 0)`, `${v}.delete()`])}\ns0 += na(${v}) ? 1 : 0`); break
      case 'all': { const k = pick(['line', 'label', 'box', 'linefill', 'polyline', 'table']); say(`${v} = ${k}.all\ns0 += ${v}.size() + ${k}.all.size()${KINDS[k] ? `\nif ${k}.all.size() > ${1 + int(4)}\n    ${k}.all.first().delete()\nfor x in ${k}.all\n    s0 += nz(x.${pick(KINDS[k].get)}())` : ''}`); break }
      case 'gc': declared = `, max_lines_count = ${1 + int(4)}, max_labels_count = ${1 + int(3)}`; say(`for i = 0 to ${1 + int(3)}\n    line.new(bar_index, i, bar_index + 1, close)\nvar ${v} = label.new(bar_index, 1)\nlabel.new(bar_index, close)\ns0 += line.all.size() + label.all.size() + (na(${v}) ? 1 : 0) + nz(${v}.get_y())`); break
      case 'xloc': { const k = pick(['line', 'label', 'box']), t = pick(['time', 'time - 86400000', 'time_close']); say(`${v} = ${k}.new(${k === 'label' ? `${t}, ${num(0)}` : `${t}, ${num(0)}, time, ${num(0)}`}, xloc = xloc.bar_time)\n${v}.set_xloc(${k === 'label' ? 'bar_index' : 'bar_index - 1, bar_index'}, xloc.bar_index)\n${act(k, v)}`); break }
      case 'price': say(`${v} = line.new(${pick(['bar_index - 2', 'bar_index'])}, ${num(0)}, bar_index + ${int(3)}, ${num(0)})\ns0 += nz(${v}.get_price(${pick(['bar_index', 'bar_index + 3', '0', 'x = bar_index'])})) + nz(line.get_price(${v}, bar_index))`); break
      case 'text': say(`${v} = label.new(bar_index, close, ${pick(TEXT)})\nlog.info(${v}.get_text() + str.tostring(${v}.get_x()))\n${v}.set_text(${v}.get_text() + "!")\ns0 += str.length(label.get_text(${v}))`); break
      case 'arrays': { const k = pick(['line', 'label', 'box']); say(`var ${v} = array.new<${k}>(${pick(['', '2', '2, na'])})\n${v}.push(${maker(k)})\n${v}c = ${v}.copy()\n${pick([`${v}c.reverse()`, `${v}.concat(array.from(${maker(k)}))`, `${v}c.clear()`, `s0 += ${v}.indexof(${v}c.last())`, `s0 += ${v}.includes(${v}c.first()) ? 1 : 0`, `${v}s = ${v}.slice(0, 1)\n${v}s.pop()`, `${v}.fill(${maker(k)})`])}\ns0 += ${v}.size() + ${v}c.size()\nif ${v}.size() > 6\n    ${v}.clear()`); break }
      case 'guarded': { const k = pick(['line', 'box']); say(`var ${k} ${v} = na\nif ${bool()} and na(${v})\n    ${v} := ${maker(k)}\nelse if not na(${v}) and ${bool()}\n    ${v}.delete()\n    ${v} := na\nif not na(${v})\n${indented(act(k, v))}`); break }
      default: say(pick([`box.new(bar_index + ${pick([100, 600])}, 2, bar_index, 1)`, `if bar_index == 9\n    ${v} = box.new(0, 2, bar_index, 1)\n    ${v}.set_right(bar_index + ${pick([400, 501, 900])})`, `${v} = line.new(time, 1, time, 2, xloc = xloc.bar_time)\nif bar_index == 7\n    s0 += ${v}.get_price(bar_index)`, `line.new(bar_index - 10001, 1, bar_index, 2)`]))
    }
  }

  const make = {line: f => drawing('line', f), label: f => drawing('label', f), box: f => drawing('box', f), output, core, extra, requested}
  const turn = Math.floor(index / 2)
  if (index % 2 === 1) {
    // Another generator's script with drawings among its statements.
    const base = [first, positions, rules, dense, tickers, phase5, phase6, phase7][turn % 8](rnd, turn)
    const lines = base.split('\n'), at = lines.findIndex(l => /^\s*(indicator|strategy)\(/.test(l))
    if (at >= 0 && !/^\s*(import|library)\b/m.test(base) && !/\bs0\b/.test(base)) {
      const known = [...base.matchAll(/^(?:var |varip )?(?:float |int )?([a-z]\w*) = (?!.*(?:array|matrix|map|request\.|input|=>|switch|if ))[^\n]*$/gm)].map(m => m[1]).filter(k => !/^(true|false|na)$/.test(k))
      // Only the prices are used: whether a name is a number is not known here.
      tag('mixed', ['m3a', 'm3b', 'm3c', 'dense', 'm3d', 'phase5', 'phase6', 'phase7'][turn % 8], known.length ? 'named' : 'plain')
      const k = 1 + int(3)
      for (let i = 0; i < k; i++) make[pick(['line', 'label', 'box', 'core', 'extra', 'requested'])]()
      const taken = declared
      declared = ''
      let end = at
      while (end + 1 < lines.length && /^\s+\S/.test(lines[end + 1])) end++
      const header = lines.slice(0, end + 1).join('\n')
      const mine = taken && !/max_\w+_count/.test(header) ? header.replace(/\)\s*$/, taken + ')') : header
      // `n` counts on from what the other script may name.
      return [mine, ...head, 'var s0 = 0.0', ...lines.slice(end + 1).filter(l => l !== undefined), ...out, 'plot(s0)', ...plots.map(e => `plot(${e})`)].join('\n').replace(/\n+$/, '\n') + '\n'
    }
  }
  const subject = TURN[turn % TURN.length], forms = FORMS[subject]
  if (chance(0.5)) make[pick(Object.keys(make))]()
  make[subject](forms[Math.floor(turn / TURN.length) % forms.length])
  for (let k = int(4); k > 0 && out.length < 90; k--) make[pick(Object.keys(make))]()
  return ['//@version=6', `indicator("t", overlay = ${pick(['true', 'false'])}${declared})`, ...head, 'var s0 = 0.0', ...out, 'plot(s0)', ...plots.map(e => `plot(${e})`)].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const seed = +(args[0] ?? 1), count = +(args[1] ?? (stats ? 2000 : 3))
  const seen = new Map()
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 100003 + i), i)
    if (!stats) { console.log(`// ---- ${i}\n${script}`); continue }
    for (const [subject, form, detail] of tags(script)) if (FORMS[subject] || subject === 'mixed') for (const k of detail === '-' ? [`${subject} ${form}`] : [`${subject} ${form}`, `${subject} ${form} ${detail}`]) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  if (stats) for (const [k, n] of [...seen].sort()) console.log(`${k.split(' ').length === 2 ? '' : '    '}${k}: ${n}`)
}
