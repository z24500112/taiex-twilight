// SPDX-License-Identifier: AGPL-3.0-only
//
// The grids of M4 (DESIGN.md §1.12.2a, §4.13), in the way of grid-m3.mjs:
//
//   methods   every function of a drawing × method, function, named arguments ×
//             where the drawing comes from (a variable, `var`, a field, an
//             element, a loop's local, a parameter, the history, na, deleted,
//             recycled, a map, a matrix, a function)
//   create    every argument of a constructor × its values × coordinates, points
//   counts    max_*_count × how many are made × what is deleted
//   outputs   the arguments of plotbar, plotcandle, barcolor, fill; shifts
//   core      slices, named arguments of the collections, methods of fields,
//             loops as values, headers of loops, variables of ta, zones, texts
//
//   node pine-rs/tools/grid-m4a.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --dir <directory> --charts 1D:30,60:40
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'

const script = (body, declared = '', head = '') => `//@version=6\nindicator("t", overlay = true${declared})\n${head}var s = 0.0\n${body}\nplot(s)\n`
const COLOR = ['color.red', 'na', 'color.new(color.blue, 30)', '#11223344', 'bar_index % 2 == 0 ? color.red : na'], TEXT = ['"x"', '""', 'na', 'str.tostring(close)'], INDEX = ['bar_index', 'na', 'bar_index - 3', 'bar_index + 1.5']
const PRICE = ['close', 'na', '0', '1.25'], WIDTH = ['3', '0', 'na', '1.5', '-1'], HALIGN = ['text.align_left', 'text.align_right', 'na'], VALIGN = ['text.align_top', 'text.align_bottom', 'na'], FONT = ['font.family_monospace', 'na']
const STYLE = ['line.style_dashed', 'line.style_arrow_both', 'na'], BORDER = ['line.style_dotted', 'na'], EXTEND = ['extend.both', 'extend.left', 'na'], SIZE = ['size.huge', '7', 'na', '0'], FORMAT = ['text.format_bold + text.format_italic', 'na'], WRAP = ['text.wrap_auto', 'na']
const POINT = ['chart.point.now(high)', 'chart.point.from_index(bar_index - 1, low)', 'chart.point.from_time(time, 5)', 'chart.point.new(time, bar_index, na)', 'na'], BOOL = ['true', 'false', 'na']
const LABEL_STYLE = ['label.style_circle', 'label.style_label_up', 'na'], YLOC = ['yloc.abovebar', 'yloc.price', 'na'], XLOC = ['xloc.bar_index', 'xloc.bar_time']

const KINDS = {
  line: {
    make: 'line.new(bar_index - 1, low, bar_index, high)', max: 'max_lines_count',
    set: {set_x1: {x: INDEX}, set_y1: {y: PRICE}, set_x2: {x: INDEX}, set_y2: {y: PRICE}, set_xy1: {x: INDEX, y: PRICE}, set_xy2: {x: INDEX, y: PRICE}, set_color: {color: COLOR}, set_width: {width: WIDTH}, set_style: {style: STYLE}, set_extend: {extend: EXTEND},
      set_first_point: {point: POINT}, set_second_point: {point: POINT}, set_xloc: {x1: ['time', 'na'], x2: ['time_close'], xloc: ['xloc.bar_time', 'xloc.bar_index']}},
    get: {get_x1: {}, get_y1: {}, get_x2: {}, get_y2: {}, get_price: {x: ['bar_index', 'bar_index + 4', '0', 'na']}},
    numbers: {x1: INDEX, y1: PRICE, x2: INDEX, y2: PRICE}, points: {first_point: POINT, second_point: POINT},
    rest: {xloc: XLOC, extend: EXTEND, color: COLOR, style: STYLE, width: WIDTH, force_overlay: BOOL},
  },
  label: {
    make: 'label.new(bar_index, close, "t")', max: 'max_labels_count',
    set: {set_x: {x: INDEX}, set_y: {y: PRICE}, set_xy: {x: INDEX, y: PRICE}, set_text: {text: TEXT}, set_color: {color: COLOR}, set_textcolor: {textcolor: COLOR}, set_size: {size: SIZE}, set_style: {style: LABEL_STYLE}, set_textalign: {textalign: HALIGN},
      set_tooltip: {tooltip: TEXT}, set_xloc: {x: ['time', 'na'], xloc: ['xloc.bar_time', 'xloc.bar_index']}, set_yloc: {yloc: YLOC}, set_point: {point: POINT}, set_text_font_family: {text_font_family: FONT}, set_text_formatting: {text_formatting: FORMAT}},
    get: {get_x: {}, get_y: {}, get_text: {}},
    numbers: {x: INDEX, y: PRICE}, points: {point: POINT},
    rest: {text: TEXT, xloc: XLOC, yloc: YLOC, color: COLOR, style: LABEL_STYLE, textcolor: COLOR, size: SIZE, textalign: HALIGN, tooltip: TEXT, text_font_family: FONT, force_overlay: BOOL, text_formatting: FORMAT},
  },
  box: {
    make: 'box.new(bar_index - 1, high, bar_index, low)', max: 'max_boxes_count',
    set: {set_left: {left: INDEX}, set_top: {top: PRICE}, set_right: {right: INDEX}, set_bottom: {bottom: PRICE}, set_lefttop: {left: INDEX, top: PRICE}, set_rightbottom: {right: INDEX, bottom: PRICE}, set_top_left_point: {point: POINT}, set_bottom_right_point: {point: POINT},
      set_xloc: {left: ['time', 'na'], right: ['time_close'], xloc: ['xloc.bar_time', 'xloc.bar_index']}, set_bgcolor: {color: COLOR}, set_border_color: {color: COLOR}, set_border_width: {width: WIDTH}, set_border_style: {style: BORDER}, set_extend: {extend: EXTEND},
      set_text: {text: TEXT}, set_text_color: {text_color: COLOR}, set_text_size: {text_size: SIZE}, set_text_halign: {text_halign: HALIGN}, set_text_valign: {text_valign: VALIGN}, set_text_wrap: {text_wrap: WRAP}, set_text_font_family: {text_font_family: FONT}, set_text_formatting: {text_formatting: FORMAT}},
    get: {get_left: {}, get_top: {}, get_right: {}, get_bottom: {}},
    numbers: {left: INDEX, top: PRICE, right: INDEX, bottom: PRICE}, points: {top_left: POINT, bottom_right: POINT},
    rest: {border_color: COLOR, border_width: WIDTH, border_style: BORDER, extend: EXTEND, xloc: XLOC, bgcolor: COLOR, text: TEXT, text_size: SIZE, text_color: COLOR, text_halign: HALIGN, text_valign: VALIGN, text_wrap: WRAP, text_font_family: FONT, force_overlay: BOOL},
  },
  linefill: {
    make: 'linefill.new(line.new(bar_index - 1, low, bar_index, high), line.new(bar_index - 1, 1, bar_index, 2), color.red)', max: 'max_lines_count',
    set: {set_color: {color: COLOR}}, get: {get_line1: {}, get_line2: {}}, copy: false,
  },
  polyline: {make: 'polyline.new(array.from(chart.point.now(high), chart.point.from_index(bar_index - 2, low)))', max: 'max_polylines_count', set: {}, get: {}, copy: false},
}

// Where a drawing comes from: `$` its constructor, `§` its kind, `¤` what is
// done with it (by the name `q`, or an expression in its place).
const SOURCES = {
  variable: 'q = $\n¤', var: 'var § q = na\nif bar_index % 4 == 0\n    q := $\n¤', field: 'h = H.new($)\n¤h.d', element: 'var a = array.new<§>()\na.push($)\n¤a.get(0)', last: 'var array<§> a = array.new_§()\na.unshift($)\n¤array.last(a)',
  local: 'var a = array.new<§>()\na.push($)\nfor q in a\n    ¤', entries: 'a = array.from($)\nfor [i, q] in a\n    ¤', history: 'p = $\nq = p[2]\n¤', past: 'q = $\n¤q[1]', na: '§ q = na\n¤', cast: '¤§(na)', deleted: 'q = $\nq.delete()\n¤',
  recycled: 'var q = $\nfor i = 0 to 9\n    $\n¤', parameter: 'f(§ q) =>\n    t = 0.0\n    ¤\n    t\ns += f($)', plain: 'f(q) =>\n    t = 0.0\n    ¤\n    t\ns += f($)', map: 'var m = map.new<string, §>()\nm.put("a", $)\nq = m.get("a")\n¤', matrix: 'var m = matrix.new<§>(1, 2, na)\nm.set(0, bar_index % 2, $)\nq = m.get(0, 0)\n¤',
  result: 'f() =>\n    z = $\n    z\nq = f()\n¤', call: 'f() =>\n    z = $\n    z\n¤f()', switched: 'q = switch\n    bar_index % 3 == 0 => $\n    bar_index % 3 == 1 =>\n        w = $\n        w\n¤', varfield: 'var h = H.new($)\n¤h.d', untyped: 'mk() => array.from(H.new($))\na = mk()\n¤a.get(0).d', held: 'a = array.from(H.new($))\nfor h in a\n    ¤h.d', called: 'f() => H.new($)\n¤f().d', left: 'h = H.new()\n¤h.d', leftheld: 'a = array.from(H.new())\nfor h in a\n    ¤h.d', leftelement: 'a = array.from(H.new())\n¤a.get(0).d', nested: 'var a = array.new<H>()\na.push(H.new($))\nfor h in a\n    h.v += 1\n¤a.last().d', arm: 's += switch\n    bar_index > 2 =>\n        q = $\n        t = 0.0\n        ¤\n        t\n    => 0', conditional: 'if bar_index % 2 == 0\n    q = $\n    ¤',
}
const combos = params => { const lists = Object.values(params), size = Math.max(1, ...lists.map(l => l.length)); return Array.from({length: size}, (_, i) => lists.map(l => l[i % l.length])) }

const FAMILIES = {
  methods(write) {
    for (const [kind, K] of Object.entries(KINDS)) {
      const ops = [...Object.entries(K.set).map(([m, p]) => [m, p, 'set']), ...Object.entries(K.get).map(([m, p]) => [m, p, 'get']), ['delete', {}, 'set'], ...K.copy === false ? [] : [['copy', {}, 'copy']], ['na', {}, 'na'], ['compare', {}, 'compare'], ['assign', {}, 'assign']]
      for (const [m, params, sort] of ops) for (const [from, form] of Object.entries(SOURCES)) for (const way of sort === 'set' || m === 'get_price' ? ['written', 'named'] : ['written']) {
        if (way === 'named' && !Object.keys(params).length) continue
        // JavaScript draws nothing any more: `f().set_xloc(x = …, xloc = …)` (DESIGN.md §4.17).
        if (way === 'named' && m === 'set_xloc' && kind !== 'box' && /^call/.test(from)) continue
        const calls = q => {
          const t = /parameter|plain|arm/.test(from) ? 't' : 's', keys = Object.keys(params)
          if (sort === 'na') return [`${t} += na(${q}) ? 1 : 2`]
          if (sort === 'compare') return /\W/.test(q) ? [`${t} += na(${q}) ? 1 : 2`] : [`${t} += ${q} == ${q} ? 1 : 2`, `${t} += ${q} != na ? 1 : 2`]
          if (sort === 'assign') return /\W/.test(q) ? [`${t} += 1`] : [`w = ${q}`, `${t} += na(w) ? 1 : 2`, `log.info(na(w) ? "-" : "w")`]
          return combos(params).flatMap((values, i) => {
            const args = way === 'named' ? keys.map((k, j) => `${k} = ${values[j]}`) : values
            if (way === 'named' && i % 2 === 1) args.reverse()
            const method = `${q}.${m}(${args.join(', ')})`, call = `${kind}.${m}(${[way === 'named' ? `id = ${q}` : q, ...args].join(', ')})`
            if (sort === 'set') return [i % 2 === 0 ? method : call]
            if (sort === 'copy') return [`c${i} = ${i % 2 === 0 ? method : call}`, `${t} += na(c${i}) ? 1 : 2`]
            if (m === 'get_text') return [`${t} += str.length(${method} + ${call})`]
            if (kind === 'linefill') return [`${t} += nz(${method}.get_y1()) + nz(line.get_y2(${call}))`]
            return [`${t} += nz(${method}) + nz(${call}, 3)`]
          })
        }
        // The place `¤` stands for: with a name, or the expression after it.
        const [ahead, after] = form.split('¤'), rest = after.split('\n'), expression = rest.shift(), indent = /( *)$/.exec(ahead)[1]
        let body = `${ahead}${calls(expression || 'q').join('\n' + indent)}${rest.length ? '\n' + rest.join('\n') : ''}`
        body = body.replaceAll('$', K.make).replaceAll('§', kind)
        write(`${kind}-${m}-${from}-${way}`, script(body, from === 'recycled' ? `, ${K.max} = 3` : '', /\bH\b/.test(form) ? `type H\n    ${kind} d\n    float v = 0\n` : ''))
      }
    }
  },

  create(write) {
    for (const [kind, K] of Object.entries(KINDS)) if (K.rest) for (const [set, corners] of [['numbers', K.numbers], ['points', K.points]]) {
      const base = Object.values(corners).map(l => l[0]), names = Object.keys(corners)
      const read = `s += na(q) ? 1 : 0\nif bar_index == 8\n    q.delete()`
      for (const [i, [name, values]] of Object.entries(corners).entries()) for (const [k, v] of values.entries()) {
        const args = base.map((b, j) => j === i ? v : b)
        write(`${kind}-${set}-${name}-${k}`, script(`q = ${kind}.new(${args.join(', ')})\n${read}`))
        write(`${kind}-${set}-${name}-${k}-named`, script(`q = ${kind}.new(${args.map((a, j) => `${names[j]} = ${a}`).reverse().join(', ')})\n${read}`))
      }
      for (const [i, [name, values]] of Object.entries(K.rest).entries()) for (const [k, v] of values.entries()) {
        write(`${kind}-${set}-${name}-${k}`, script(`q = ${kind}.new(${base.join(', ')}, ${name} = ${v})\n${read}\nc = q.copy()\nif bar_index % 3 == 0\n    c.delete()`))
        // By position, with the ones before it.
        const before = Object.values(K.rest).slice(0, i).map(l => l[0])
        write(`${kind}-${set}-${name}-${k}-placed`, script(`q = ${kind}.new(${[...base, ...before, v].join(', ')})\n${read}`))
      }
      write(`${kind}-${set}-time`, script(`q = ${kind}.new(${set === 'points' ? base.join(', ') : names.map((n, j) => /x|left|right/.test(n) ? 'time' : base[j]).join(', ')}, xloc = xloc.bar_time)\n${read}`))
      write(`${kind}-${set}-var`, script(`var q = ${kind}.new(${base.join(', ')})\n${read}`))
      write(`${kind}-${set}-bare`, script(`${kind}.new(${base.join(', ')})\nif bar_index > 3\n    ${kind}.new(${base.join(', ')})`))
    }
    const P = {curved: BOOL, closed: BOOL, xloc: XLOC, line_color: COLOR, fill_color: COLOR, line_style: BORDER, line_width: WIDTH, force_overlay: BOOL}
    const points = 'array.from(chart.point.new(time, bar_index, high), chart.point.new(time, bar_index - 2, low), chart.point.now(close))'
    for (const [i, [name, values]] of Object.entries(P).entries()) for (const [k, v] of values.entries()) {
      write(`polyline-${name}-${k}`, script(`q = polyline.new(${points}, ${name} = ${v})\nif bar_index % 2 == 0\n    q.delete()`))
      write(`polyline-${name}-${k}-placed`, script(`q = polyline.new(${[points, ...Object.values(P).slice(0, i).map(l => l[0]), v].join(', ')})\ns += na(q) ? 1 : 0`))
    }
    for (const [k, v] of Object.entries({empty: 'array.new<chart.point>()', na: 'array.from(chart.point.now(na), chart.point.new(na, na, 1))', one: 'array.from(chart.point.now(1))', later: 'a'})) write(`polyline-points-${k}`, script(`a = ${points}\nq = polyline.new(${v}, closed = true)\na.push(chart.point.now(1))\na.get(0).price := 7`))
    for (const [k, v] of COLOR.entries()) write(`linefill-color-${k}`, script(`a = line.new(bar_index - 1, 1, bar_index, 2)\nb = line.new(bar_index - 1, 3, bar_index, 4)\nq = linefill.new(a, b, ${v})\nr = linefill.new(line2 = a, line1 = b, color = ${v})\nt = linefill.new(a, b, color.blue)\ns += q == t ? 1 : 0\nif bar_index % 3 == 0\n    a.delete()`))
    for (const what of ['a.delete()', 'b.delete()', 'q.delete()', 'line.delete(a)', 'q.get_line1().delete()']) write(`linefill-end-${what.replace(/\W+/g, '')}`, script(`var line a = na\nvar line b = na\nvar linefill q = na\nif bar_index % 4 == 0\n    a := line.new(bar_index, 1, bar_index + 1, 2)\n    b := line.new(bar_index, 3, bar_index + 1, 4)\n    q := linefill.new(a, b, color.red)\nif bar_index % 4 == 2\n    ${what}\ns += (na(q) ? 1 : 0) + (na(a) ? 10 : 0) + linefill.all.size() * 100`))
    for (const [k, v] of Object.entries({index: '100, 5', time: 'time, 3', na: 'na, na', float: 'bar_index + 0.5, 1'})) for (const f of ['from_index', 'from_time']) write(`point-${f}-${k}`, script(`p = chart.point.${f}(${v})\ns += nz(p.index) + nz(p.price) + nz(p.time) / 1000\nc = chart.point.copy(p)\nc.price := 9\ns += nz(p.price)\nlabel.new(p, "a", xloc = ${f === 'from_time' ? 'xloc.bar_time' : 'xloc.bar_index'})`))
  },

  counts(write) {
    for (const [kind, K] of Object.entries(KINDS)) for (const max of ['1', '3', '7', '0', '-2', '2.5', undefined]) for (const [k, body] of Object.entries({
      steady: '$', burst: 'for i = 0 to 7\n    $', held: 'var q = $\n$\ns += na(q) ? 1 : 0', ended: 'q = $\nif bar_index % 3 == 1\n    q[1].delete()', array: 'var a = array.new<§>()\na.push($)\nif a.size() > 4\n    §.delete(a.shift())\ns += a.size()', swept: '$\nif bar_index % 5 == 4\n    for q in §.all\n        q.delete()', all: '$\ns += §.all.size()', first: '$\nif §.all.size() > 2\n    §.all.get(0).delete()\ns += §.all.size()'})) {
      write(`${kind}-${max ?? 'none'}-${k}`, script(body.replaceAll('$', K.make).replaceAll('§', kind), max === undefined ? '' : `, ${K.max} = ${max}`))
    }
  },

  outputs(write) {
    const O = {color: COLOR, title: ['"a"', '""'], editable: BOOL.slice(0, 2), show_last: ['5', '1', '100', '0'], display: ['display.none', 'display.all', 'display.pane'], format: ['format.percent', 'format.volume', 'format.price'], precision: ['0', '3'], force_overlay: BOOL.slice(0, 2)}
    for (const f of ['plotbar', 'plotcandle']) {
      for (const [k, v] of Object.entries({plain: 'open, high, low, close', na: 'open, high, low, bar_index % 3 == 0 ? na : close', nas: 'na, na, na, na', named: 'close = close, open = open, low = low, high = high', integers: 'bar_index, bar_index + 2, bar_index - 1, bar_index + 1', wrong: 'high, low, open, close', history: 'open[1], high[1], low[1], close[1]'})) write(`${f}-${k}`, script(`${f}(${v})`))
      for (const [name, values] of Object.entries({...O, ...f === 'plotcandle' ? {wickcolor: COLOR, bordercolor: COLOR} : {}})) for (const [k, v] of values.entries()) write(`${f}-${name}-${k}`, script(`${f}(open, high, low, close, ${name} = ${v})`))
      write(`${f}-twice`, script(`${f}(open, high, low, close, "a", color.red)\n${f}(close, high, low, open, color = close > open ? color.lime : color.red)`))
      write(`${f}-placed`, script(`${f}(open, high, low, close, "a", color.red, ${f === 'plotcandle' ? 'color.blue, ' : ''}false, 9)`))
    }
    for (const [k, v] of Object.entries({plain: 'color.red', na: 'na', series: 'close > open ? color.lime : na', offset: 'color.red, 2', negative: 'color.red, offset = -3', last: 'color.red, show_last = 4', named: 'color = color.new(color.red, 20), title = "b", editable = false', display: 'color.red, display = display.none'})) for (const f of ['barcolor', 'bgcolor']) write(`${f}-${k}`, script(`${f}(${v})`))
    const ends = {plots: 'a = plot(open)\nb = plot(close)', lines: 'a = hline(10)\nb = hline(20)', shifted: 'a = plot(open, offset = 3)\nb = plot(close, offset = -2)', hidden: 'a = plot(open, display = display.none)\nb = plot(na)', short: 'a = plot(open, show_last = 5)\nb = plot(close, show_last = 9)'}
    for (const [e, made] of Object.entries(ends)) for (const [k, v] of Object.entries({none: '', color: ', color.red', series: ', close > open ? color.red : color.blue', na: ', na', named: ', color = color.new(color.red, 80), title = "f"', gaps: ', color.red, fillgaps = true', last: ', color.red, show_last = 5', display: ', color.red, display = display.none', editable: ', color.red, editable = false', gradient: ', high, low, color.red, color.blue', gradientnamed: ', top_value = high, bottom_value = low, top_color = color.red, bottom_color = na', gradientna: ', na, low, color.red, color.blue', gradientrest: ', high, low, color.red, color.blue, "g", display.all, true'})) write(`fill-${e}-${k}`, script(`${made}\nfill(a, b${v})`))
    for (const offset of ['1', '5', '40', '-1', '-40', '0']) for (const [k, v] of Object.entries({line: '', columns: ', style = plot.style_columns', last: ', show_last = 3', color: ', color = close > open ? color.red : na'})) write(`shift${offset}-${k}`, script(`plot(close, "a", offset = ${offset}${v})\nplotshape(close > open, offset = ${offset}, text = "a")\nplotchar(bar_index % 3 == 0, offset = ${offset})\nplotarrow(close - open, offset = ${offset})`))
  },

  core(write) {
    // array.slice(): what is done × to what.
    const did = ['a.set(1, 9)', 'a.set(-1, 9)', 'a.push(9)', 'a.pop()', 'a.shift()', 'a.unshift(9)', 'a.insert(1, 9)', 'a.insert(0, 9)', 'a.remove(1)', 'a.clear()', 'a.sort()', 'a.sort(order.descending)', 'a.reverse()', 'a.fill(9)', 'a.fill(9, 1, 2)', 'a.concat(b)', 'b.concat(a)', 's += a.sum()', 's += a.avg() + a.median() + a.stdev() + a.variance()', 's += a.indexof(4) + a.lastindexof(4) + a.binary_search(4)', 's += a.max() + a.min(1) + a.range() + a.mode()', 's += a.includes(4) ? 1 : 0', 's += a.first() + a.last()', 'c = a.copy()\nc.push(3)', 'log.info(a.join("|"))', 'log.info("{0}", a)', 'log.info(str.tostring(a, "0.0"))', 'for x in a\n    s += x', 'for [i, x] in a\n    a.set(i, x + i)', 'c = a.slice(0, 1)\nc.push(5)', 's += array.covariance(a, a) + a.percentrank(0)', 'c = a.sort_indices()\ns += c.get(0)', 'c = a.standardize()\ns += nz(c.get(0))', 'c = a.abs()\nc.set(0, 3)', 's += a.percentile_nearest_rank(40) + a.percentile_linear_interpolation(40)', 's += (a.some() ? 1 : 0) + (a.every() ? 2 : 0)', 's += matrix.new<float>(1, 0).rows()\nm = matrix.new<float>()\nm.add_row(0, a)\ns += m.columns()']
    for (const [k, made] of Object.entries({own: 'b = array.from(1.0, 5, 4, 2, 7)\na = b.slice(1, 4)', whole: 'b = array.from(1.0, 5, 4, 2, 7)\na = b.slice(0)', twice: 'b = array.from(1.0, 5, 4, 2, 7, 8)\nd = b.slice(1)\na = d.slice(1, 4)', other: 'b = array.from(1.0, 5, 4, 2, 7)\ne = b.slice(1, 4)\na = b.slice(0, 3)', kept: 'var b = array.from(1.0, 5, 4, 2, 7)\nvar a = b.slice(1, 4)', short: 'b = array.from(1.0, 5, 4, 2, 7)\na = b.slice(2, 5)\nb.pop()', emptied: 'b = array.from(1.0, 5, 4, 2, 7)\na = b.slice(1, 1)'})) for (const [i, what] of did.entries()) write(`slice-${k}-${i}`, script(`${made}\n${what}\nlog.info(str.tostring(b) + str.tostring(a))${k === 'other' ? '\nlog.info(str.tostring(e))' : ''}`))
    // Named arguments of the collections.
    const N = {
      array: ['get(@index = 1)', 'set(@index = 1, value = 7)', 'set(@value = 7, index = 1)', 'push(@value = 3)', 'unshift(@value = 3)', 'insert(@index = 1, value = 3)', 'remove(@index = 1)', 'includes(@value = 5)', 'indexof(@value = 5)', 'lastindexof(@value = 5)', 'join(@separator = "-")', 'max(@nth = 1)', 'min(@nth = 1)', 'sort(@order = order.descending)', 'sort_indices(@order = order.descending)', 'stdev(@biased = false)', 'variance(@biased = false)', 'percentrank(@index = 1)', 'percentile_nearest_rank(@percentage = 50)', 'percentile_linear_interpolation(@percentage = 50)', 'binary_search(@val = 5)', 'fill(@value = 2, index_from = 1, index_to = 2)', 'slice(@index_from = 1, index_to = 3)', 'slice(@index_to = 3, index_from = 1)', 'concat(@id2 = array.from(1.0))', 'covariance(@id2 = array.from(1.0, 2, 3, 5), biased = false)'],
      matrix: ['get(@row = 0, column = 1)', 'set(@column = 1, row = 0, value = 4)', 'row(@row = 1)', 'col(@column = 1)', 'add_row(@row = 0, array_id = array.from(1.0, 2.0))', 'add_col(@column = 0, array_id = array.from(1.0, 2.0))', 'remove_row(@row = 0)', 'remove_col(@column = 0)', 'swap_rows(@row1 = 0, row2 = 1)', 'swap_columns(@column1 = 0, column2 = 1)', 'fill(@value = 5, from_row = 0, to_row = 1, from_column = 0, to_column = 1)', 'submatrix(@from_row = 0, to_row = 1, from_column = 0, to_column = 1)', 'reshape(@rows = 1, columns = 4)', 'sort(@column = 0, order = order.descending)', 'pow(@power = 2)', 'mult(@id2 = 3)', 'sum(@id2 = 3)', 'diff(@id2 = 3)'],
      map: ['get(@key = "a")', 'put(@key = "c", value = 4)', 'put(@value = 4, key = "a")', 'contains(@key = "b")', 'remove(@key = "a")'],
    }
    const made = {array: 'array.from(2.0, 5, 1, 9)', matrix: 'matrix.new<float>(2, 2, 3)', map: 'map.new<string, float>()'}
    for (const [space, list] of Object.entries(N)) for (const [i, call] of list.entries()) for (const way of ['method', 'function']) {
      const first = /concat|covariance|mult|sum|diff/.test(call) ? 'id1' : 'id'
      const text = way === 'method' ? 'a.' + call.replace('@', '') : `${space}.${call.replace('@', first + ' = a, ')}`
      const gives = /^(set|push|unshift|insert|fill|sort\(|add_|remove_|swap|reshape)/.test(call) || space === 'map' && /^put/.test(call)
      write(`named-${space}-${i}-${way}`, script(`a = ${made[space]}\n${space === 'map' ? 'a.put("a", 1)\na.put("b", close)\n' : space === 'matrix' ? 'a.set(0, 1, close)\n' : ''}${gives ? text : `r = ${text}\nlog.info(str.tostring(r))`}\n${space === 'map' ? 's += a.size()' : 'log.info(str.tostring(a))'}`))
    }
    // Methods of a collection in a field × where the object comes from × what
    // the field holds.
    const held = {there: 'Q.new(array.from(1.0, close))', left: 'Q.new()', na: 'Q.new(na)'}, reach = {variable: 'q = $\n¤q', annotated: 'Q q = $\n¤q', untyped: 'a = array.from($)\nq = a.get(0)\n¤q', var: 'var q = $\n¤q', local: 'a = array.from($)\nfor q in a\n    ¤q', entries: 'a = array.from($)\nfor [i, q] in a\n    ¤q', element: 'a = array.from($)\n¤a.get(0)', function: 'a = array.from($)\n¤array.get(a, 0)', parameter: 'f(Q q) =>\n    t = 0.0\n    ¤q\n    t\ns += f($)', plain: 'f(q) =>\n    t = 0.0\n    ¤q\n    t\ns += f($)', method: 'method f(Q this) =>\n    t = 0.0\n    ¤this\n    t\nq = $\ns += q.f()', past: 'q = $\nif bar_index > 0\n    ¤q[1]', inner: 'q = R.new($)\n¤q.q', innerlocal: 'a = array.from(R.new($))\nfor q in a\n    ¤q.q', innerelement: 'a = array.from(R.new($))\n¤a.get(0).q', arm: 's += switch\n    bar_index > 2 =>\n        q = $\n        t = 0.0\n        ¤q\n        t\n    => 0', armuntyped: 'a = array.from($)\ns += switch\n    bar_index > 2 =>\n        q = a.get(0)\n        t = 0.0\n        ¤q\n        t\n    => 0', map: 'm = map.new<string, Q>()\nm.put("a", $)\n¤m.get("a")', called: 'f() => $\n¤f()', calledinner: 'f() => R.new($)\n¤f().q', given: 'method f(R this) => this.q\nr = R.new($)\n¤r.f()', made: '¤$'}
    for (const [h, object] of Object.entries(held)) for (const [r, form] of Object.entries(reach)) for (const [k, what] of Object.entries({size: '@ += ~.v.size()', push: '~.v.push(3)', both: '~.v.push(3)\n@ += ~.v.sum() + ~.v.size()', set: '~.v.set(9, 1)', first: '@ += ~.v.first()', map: '~.m.put("a", 2)\n@ += ~.m.get("a")', mapsize: '@ += nz(~.m.size(), 5)', matrix: '@ += nz(~.x.rows(), 5)', read: '@ += na(~.v) ? 1 : 2', loop: 'for z in ~.v\n    @ += z'})) {
      const t = /parameter|plain|method|arm/.test(r) ? 't' : 's', [ahead, after] = form.split('¤'), rest = after.split('\n'), name = rest.shift(), indent = /( *)$/.exec(ahead)[1]
      write(`field-${h}-${r}-${k}`, script(`${ahead}${what.replaceAll('~', name).replaceAll('@', t).split('\n').join('\n' + indent)}${rest.length ? '\n' + rest.join('\n') : ''}`.replaceAll('$', object), '', 'type Q\n    array<float> v\n    map<string, float> m\n    matrix<float> x\ntype R\n    Q q\n'))
    }
    // A loop as a value × where × what it does.
    const loops = {plain: 'for i = 0 to 3\n    i * close', none: 'for i = 0 to 3\n    if i == 9\n        1.0', break: 'for i = 0 to 5\n    if i == 3\n        break\n    i + open', continue: 'for i = 0 to 5\n    if i > 2\n        continue\n    i + open', in: 'for x in array.from(1.0, 2, 3)\n    x + close', empty: 'for x in array.new<float>()\n    x', while: 'while w < 4\n    w += 1\n    w * 2', assign: 'for i = 0 to 3\n    w += i', nested: 'for i = 0 to 2\n    for j = 0 to 2\n        i * j + close', branch: 'for i = 0 to 4\n    if i % 2 == 0\n        i\n    else\n        -i', switch: 'for i = 0 to 4\n    switch i\n        1 => close\n        2 => 5.0', down: 'for i = 5 to 1 by 2\n    i', na: 'for i = 0 to 2\n    float(na)', history: 'for i = 0 to 2\n    close[i]', local: 'for i = 0 to 2\n    q = i + 1\n    nz(close[q]) + q', localhistory: 'for i = 0 to 2\n    q = close + i\n    q[1]', series: 'for i = 0 to 2\n    close', localseries: 'for i = 0 to 2\n    q = close\n    q -= open\n    q + i', called: 'for i = 0 to 2\n    math.max(close[i], ta.sma(close, 2), i)', array: 'for i = 0 to 2\n    g = array.from(i, 2)\n    g.push(i)\n    g.sum()'}
    const spots = {declared: 'w = 0\nv = ~', typed: 'w = 0\nfloat v = ~', if: 'w = 0\nv = if close > open\n    ~\nelse\n    1.0', else: 'w = 0\nv = if close > open\n    1.0\nelse\n    ~', arm: 'w = 0\nv = switch bar_index % 3\n    0 => 2.0\n    1 =>\n        ~', armafter: 'v = switch\n    close > open =>\n        w = 1\n        ~\n    => 0.0', reassign: 'w = 0\nv = 0.0\nv := ~', function: 'f(p) =>\n    w = 0\n    ~\nv = f(1)', functionif: 'f(p) =>\n    w = 0\n    if p > 1\n        ~\n    else\n        3.0\nv = f(bar_index % 3)', functionarm: 'f(p) =>\n    w = 0\n    switch p\n        1 =>\n            ~\n        => 4.0\nv = f(bar_index % 3)', var: 'w = 0\nvar v = ~'}
    for (const [a, loop] of Object.entries(loops)) for (const [b, spot] of Object.entries(spots)) { const indent = /(?:^|\n)( *)[^\n]*~/.exec(spot)[1]; write(`loop-${b}-${a}`, script(`${spot.replace('~', () => loop.split('\n').join('\n' + indent))}\nplot(v)`)) }
    // Comparisons in the header of a loop: nearly equal numbers.
    for (const op of ['<', '<=', '>', '>=', '==', '!=']) for (const [k, e] of Object.entries({plain: '? 2 : 5', nz: 'nz(? 2 : 5)', max: 'math.max(1, ? 2 : 5)', function: 'f(?)', get: 'g.get(? 0 : 1)', int: 'int(? 2 : 5)', and: '? and close > 0 ? 2 : 5', not: 'not (?) ? 2 : 5'})) {
      const c = `a ${op} b`, bound = k === 'plain' ? `(${c} ${e.slice(0)})` : e.replace('?', k === 'function' ? c : k === 'not' ? c : c + (k === 'and' ? '' : ' ?'))
      write(`header-${{'<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge', '==': 'eq', '!=': 'ne'}[op]}-${k}`, script(`f(x) => x ? 2 : 5\ng = array.from(2, 5)\na = 0.1 + 0.2\nb = bar_index % 2 == 0 ? 0.3 : 0.4\nfor i = 0 to ${bound}\n    s += 1\nfor i = ${bound} to 9 by ${bound}\n    s += 10\nn = 0\nwhile n < ${bound}\n    n += 1\ns += n * 1000`))
    }
    // The variables of `ta` × where they stand.
    const at = {value: 'x = ~\nplot(x)', plot: 'plot(~)', factor: 'plot(~ * 2)', operand: 'plot((~ - 1) * 2)', deep: 'plot(close - (~ - (~ + 1)))', argument: 'plot(nz(~))', inside: 'plot(math.max(~ * 2, 1))', average: 'plot(ta.sma(~, 3))', averaged: 'plot(ta.sma(~ * 2, 3))', averagedoperand: 'plot(ta.sma(close - (~ - 1), 3))', branch: 'plot(close > open ? ~ : 1)', and: 'plot(close > open and ~ > 0 ? 1 : 0)', block: 'x = 0.0\nif close > open\n    x := ~\nplot(x)', blockargument: 'x = 0.0\nif close > open\n    x := nz(~) + math.max(~ + 1, 0)\nplot(x)', blockoperand: 'x = 0.0\nif close > open\n    x := math.max((~ + 1) * 2, 0)\nplot(x)', function: 'f() => ~ * 2\nplot(f())\nx = close > open ? f() : 0\nplot(x)', functionargument: 'f() => nz(~) + nz(~ + 1) + nz((~ + 1) * 2)\nplot(f())\nx = close > open ? f() : 0\nplot(x)', history: 'plot(~[1])', historyvalue: 'x = ~ - ~[1]\nplot(x)', historyblock: 'x = 0.0\nif close > open\n    x := ~[2] + nz(~[1])\nplot(x)', historyfunction: 'f(k) => ~[1] * k\nplot(f(2))\nplot(close > open ? f(3) : 0)', historyaverage: 'plot(ta.sma(~[1], 2) + ta.ema(~[2] * 2, 2))', computed: 'plot(~[bar_index % 3])', record: 'plot((~ + close)[1])', recordoperand: 'plot(((~ + close) * 2)[1])', request: 'plot(request.security(syminfo.tickerid, "D", ~ * 2))', requesthistory: 'plot(request.security(syminfo.tickerid, "D", ~ - ~[1]))', log: 'if bar_index == 9\n    log.info(str.tostring(~) + str.tostring(~ * 2))', loop: 'x = 0.0\nfor i = 0 to 2\n    x += ~ + nz(~ * i)\nplot(x)', loophistory: 'x = 0.0\nfor i = 0 to 2\n    x += nz(~[i])\nplot(x)', switch: 'x = switch\n    close > open => ~\n    => nz(~ * 2)\nplot(x)', method: 'a = array.from(~, ~ * 2)\na.push(~)\na.push(~ * 2)\nplot(a.sum())', together: 'plot(~ * 3)\nx = close > open ? nz(~ * 2) : 0\nplot(x)\nplot(~)'}
    for (const g of ['ta.vwap', 'ta.pvt', 'ta.nvi', 'ta.pvi', 'ta.wad', 'ta.accdist', 'ta.obv', 'ta.iii', 'ta.wvad', 'ta.tr']) for (const [k, form] of Object.entries(at)) write(`getter-${g.slice(3)}-${k}`, script(form.replaceAll('~', g)))
    // Computed offsets in the arguments of `ta.*`.
    const offsets = ['n', 'n + 1', 'bar_index % 4', 'math.max(n, 1)', 'nz(n)', 'm'], operands = {plain: 'close[~]', sum: 'close[~] + 1', product: 'close[~] * open[~]', call: 'nz(close[~])', variable: 'v[~]', variablesum: 'v[~] - 1', record: '(close + open)[~]', compare: 'close[~] > open[~] ? 1 : 0', inner: 'ta.sma(close[~], 2) + v[~]'}
    for (const [i, o] of offsets.entries()) for (const [k, e] of Object.entries(operands)) for (const [f, call] of Object.entries({sma: 'ta.sma(~, 3)', highest: 'ta.highest(~, 2)', change: 'ta.change(~)', cum: 'ta.cum(~)'})) write(`offset-${i}-${k}-${f}`, script(`n = bar_index % 3\nvar m = 0\nm := (m + 1) % 4\nv = close * 2\nf(int n, v) => ${call.replace('~', e.replaceAll('~', o))}\nplot(${call.replace('~', e.replaceAll('~', o))})\nplot(f(bar_index % 2, high))\nx = switch\n    n > 0 => ${call.replace('~', e.replaceAll('~', o))}\n    => 0\nplot(x)\nplot(m > 1 ? ${call.replace('~', e.replaceAll('~', o))} : 1)`))
    // Texts and zones.
    for (const [i, zone] of ['America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Seoul', 'Asia/Kolkata', 'Asia/Kathmandu', 'Australia/Sydney', 'Australia/Lord_Howe', 'America/Sao_Paulo', 'Etc/UTC', 'Etc/GMT', 'Etc/GMT+5', 'GMT0', 'EST', 'EST5EDT', 'asia/tokyo', 'Bad/Zone', 'UTC+8', 'GMT-0330', ''].entries()) for (const [k, format] of ['yyyy-MM-dd HH:mm:ss', 'EEE D w Z XXX', 'z', 'zzzz'].entries()) write(`zone-${i}-${k}`, script(`if bar_index < 3\n    for t in array.from(time, 0, 1741503600000, 1761440400000, 962409600000, 2208988799000)\n        log.info(str.format_time(t, "${format}", "${zone}"))`))
    for (const [i, p] of ['[0-9]+', '^\\\\w+', '\\\\w+$', '(\\\\d)\\\\1', '[^a-z ]+', 'a.*c', 'a.*?c', '(?:ab|a)(?:c|bcd)', '\\\\bfoo\\\\b', '(?=.*3)a', '(?!a)[a-z]', 'x*', '', '(', '[', '\\\\', '(?i)A', '(?<n>a)b', '\\\\u0061', '[\\\\w.-]+@', '\\\\$\\\\d', '台.', '{', 'a{2}', 'a{1,', '[]a]', '(a)|b\\\\1', '((a)|(b))+\\\\3'].entries()) write(`match-${i}`, script(`for t in array.from("abc 123 foo", "aab-33 bcd", "台灣 $5 a@b", "", syminfo.tickerid)\n    log.info("<" + str.match(t, "${p}") + ">")`))
    for (const [i, t] of ['syminfo.tickerid', '"A:B"', '"A:B:C"', '"none"', '""', 'na', 'ticker.modify(syminfo.tickerid, session.extended)', 'ticker.renko("TWSE:2317", "Traditional", 2)', 'ticker.new("TPEX", "6488")'].entries()) write(`ticker-${i}`, script(`string t = ${t}\nlog.info("<" + syminfo.prefix(t) + "|" + syminfo.ticker(t) + ">")`))
    for (const [i, q] of ['bid', 'ask', 'ask - bid', 'bid[1]', 'nz(ask, close)', 'ta.sma(bid, 2)', 'request.security(syminfo.tickerid, "D", bid)', 'bid > close ? 1 : 2', 'aggressor_side', 'nz(aggressor_side[1], 4)'].entries()) write(`quotes-${i}`, script(`x = ${q}\nplot(x)\nplot(${q})\ns += na(${q}) ? 1 : 0`))
    const M = {one: '4.0', two: '2.0, 1.0|1.0, 3.0', uneven: '1.0, 2.0|3.0, 4.0', turn: '0.0, -1.0|1.0, 0.0', three: '4.0, 1.0, 0.0|1.0, 3.0, 1.0|0.0, 1.0, 2.0', any: '1.0, 2.0, 3.0|4.0, 5.0, 6.0|7.0, 8.0, 10.0', singular: '1.0, 2.0|2.0, 4.0', zero: '0.0, 0.0|0.0, 0.0', wide: '1.0, 2.0, 3.0|4.0, 5.0, 6.0', tall: '1.0, 2.0|3.0, 4.0|5.0, 6.0', prices: 'close, open|high, low', same: 'close, open|open, close', na: '1.0, na|2.0, 3.0', four: '4.0, 1.0, 2.0, 0.5|1.0, 3.0, 0.0, 1.0|2.0, 0.0, 5.0, 1.0|0.5, 1.0, 1.0, 2.0', defective: '2.0, 1.0|0.0, 2.0'}
    for (const [k, rows] of Object.entries(M)) for (const f of ['eigenvalues', 'eigenvectors', 'pinv', 'inv', 'det', 'rank']) write(`matrix-${k}-${f}`, script(`m = matrix.new<float>()\n${rows.split('|').map((r, i) => `m.add_row(${i}, array.from(${r}))`).join('\n')}\nr = m.${f}()\nq = matrix.${f}(m)\nlog.info(str.tostring(r))${/values/.test(f) ? '\nfor x in q\n    s += x' : /det|rank/.test(f) ? '\ns += r' : '\nif q.rows() > 0\n    s += q.get(0, 0)\n    plot = q.get(q.rows() - 1, q.columns() - 1)\n    s += plot'}`))
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m4a.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
mkdirSync(directory, {recursive: true})
let count = 0
for (const [name, family] of Object.entries(FAMILIES)) if (!families.length || families.includes(name)) family((file, text) => { writeFileSync(path.join(directory, `${name}-${file}.pine`), text); count++ })
console.log(count + ' scripts')
