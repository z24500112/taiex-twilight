// SPDX-License-Identifier: AGPL-3.0-only
//
// The grids of the strategies (DESIGN.md §1.16), in the way of grid-m3.mjs:
//
//   arguments  every order function × every argument: above and below the price,
//              na, sometimes na, computed, a text, in its place or by name
//   pairs      two arguments of `strategy.exit()`, `entry()`, `order()` at a time
//   both       every argument, given and na × ways to run (at the close, on fills,
//              on finer bars, any entry, little money, fees) × long, short
//   options    every setting of `strategy()` × its values × ways to trade (long,
//              short, both, adding, reversing, brackets, trailing, at the close)
//   settings   two settings at a time × ways to trade
//   risk       every rule × its values × ways to trade
//   values     every value of `strategy.*` × where it is read
//   trades     every function of the trades × which trade × where it is read
//   again      calculations on fills × what the script keeps from run to run
//   ta         every built-in with a state × on fills × on every run or some
//
//   node pine-rs/tools/grid-m5.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --orders --dir <directory>
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'

const script = (body, declared = 'pyramiding = 2') => `//@version=6\nstrategy("t"${declared && ', ' + declared})\n${body}\nplot(strategy.equity)\n`
const LONG = 'strategy.long', SHORT = 'strategy.short'
/** Ways to trade. */
const TRADE = {
  long: `if bar_index % 6 == 1\n    strategy.entry("L", ${LONG})\nif bar_index % 6 == 4\n    strategy.close("L")`,
  short: `if bar_index % 6 == 1\n    strategy.entry("S", ${SHORT})\nif bar_index % 6 == 5\n    strategy.close_all()`,
  both: `if close > open\n    strategy.entry("L", ${LONG}, limit = low, comment = "up")\nelse if close < open\n    strategy.entry("S", ${SHORT}, stop = low, comment = "down")`,
  adding: `if bar_index % 2 == 0\n    strategy.entry("E" + str.tostring(bar_index % 4), ${LONG})\nif bar_index % 9 == 8\n    strategy.close("E2")\nif bar_index % 13 == 12\n    strategy.close_all()`,
  reversing: `strategy.entry("R" + str.tostring(bar_index % 6), bar_index % 6 < 3 ? ${LONG} : ${SHORT}, stop = bar_index % 6 < 3 ? high : low)`,
  orders: `if bar_index % 3 == 0\n    strategy.order("a", ${LONG}, 2, limit = close)\nif bar_index % 5 == 0\n    strategy.order("b", ${SHORT}, 3)`,
  bracket: `if strategy.position_size == 0\n    strategy.entry("L", bar_index % 8 < 4 ? ${LONG} : ${SHORT})\nstrategy.exit("X", "L", profit = close * 0.02 / syminfo.mintick, loss = close * 0.01 / syminfo.mintick)`,
  trailing: `if bar_index % 4 == 0\n    strategy.entry("L" + str.tostring(bar_index % 8), bar_index % 8 < 4 ? ${LONG} : ${SHORT}, 2)\nstrategy.exit("T", trail_points = 3, trail_offset = 4, qty = 1)\nstrategy.exit("U", trail_price = strategy.position_avg_price, trail_offset = 9)`,
}
const PRICES = {above: 'close * 1.01', below: 'close * 0.99', at: 'close', high: 'high', low: 'low', na: 'na', some: 'close > open ? close * 1.01 : na', far: 'close * 3'}
const POINTS = {few: '4', some: 'close * 0.02 / syminfo.mintick', none: '0', na: 'na', part: '2.5', less: '-3', now: 'close > open ? 5 : na'}
const TEXTS = {text: '"m"', empty: '""', na: 'na', computed: 'str.tostring(close)', choice: 'close > open ? "u" : "d"'}
const VALUES = {
  qty: {one: '1', part: '0.5', many: '5000', na: 'na', none: '0', less: '-1', computed: 'bar_index % 3 + 1', some: 'close > open ? 1 : na'},
  qty_percent: {half: '50', all: '100', third: '33.33', na: 'na', none: '0', more: '150', some: 'close > open ? 50 : na'},
  limit: PRICES, stop: PRICES, trail_price: PRICES, profit: POINTS, loss: POINTS, trail_points: POINTS, trail_offset: POINTS,
  oca_name: {text: '"g"', empty: '""', na: 'na', computed: '"g" + str.tostring(bar_index % 2)'}, oca_type: {none: 'strategy.oca.none', cancel: 'strategy.oca.cancel', reduce: 'strategy.oca.reduce'},
  comment: TEXTS, comment_profit: TEXTS, comment_loss: TEXTS, comment_trailing: TEXTS, alert_message: TEXTS, alert_profit: TEXTS, alert_loss: TEXTS, alert_trailing: TEXTS,
  disable_alert: {yes: 'true', no: 'false', some: 'close > open'}, immediately: {yes: 'true', no: 'false', some: 'close > open'}, from_entry: {known: '"L"', other: '"S"', unknown: '"nothing"', empty: '""', na: 'na', computed: 'close > open ? "L" : "S"'},
}
const ORDER = ['qty', 'limit', 'stop', 'oca_name', 'oca_type', 'comment', 'alert_message', 'disable_alert']
const EXIT = ['from_entry', 'qty', 'qty_percent', 'profit', 'limit', 'loss', 'stop', 'trail_price', 'trail_points', 'trail_offset', 'oca_name', 'comment', 'comment_profit', 'comment_loss', 'comment_trailing', 'alert_message', 'alert_profit', 'alert_loss', 'alert_trailing', 'disable_alert']
const enters = `if bar_index % 5 == 1\n    strategy.entry("L", ${LONG}, 3)\nif bar_index % 7 == 3\n    strategy.entry("S", ${SHORT}, 2, limit = high)`
const WHEN = {every: t => t, some: t => `if bar_index % 3 == 2\n    ${t}`}
/** An argument in its place needs those ahead of it. */
const placed = (order, k, v, given = {}) => order.slice(0, order.indexOf(k)).map(n => ({oca_type: 'strategy.oca.none', disable_alert: 'false', immediately: 'false', from_entry: '"L"', ...given})[n] ?? 'na').concat(v).join(', ')

const FAMILIES = {
  arguments(write) {
    for (const f of ['entry', 'order']) for (const side of ['long', 'short']) for (const k of ORDER) for (const [n, v] of Object.entries(VALUES[k])) for (const [w, when] of Object.entries(WHEN)) {
      const direction = side === 'long' ? LONG : SHORT
      write(`${f}-${side}-${k}-${n}-${w}`, script(when(`strategy.${f}("A", ${direction}, ${k} = ${v})`) + `\nif bar_index % 11 == 9\n    strategy.close_all()`))
      if (w === 'every') write(`${f}-${side}-${k}-${n}-place`, script(`strategy.${f}("A", ${direction}, ${placed(ORDER, k, v)})\nif bar_index % 11 == 9\n    strategy.close_all()`))
      if (k === 'oca_type' || k === 'oca_name') write(`${f}-${side}-${k}-${n}-${w}-two`, script(when(`strategy.${f}("A", ${direction}, 2, limit = close * 0.99, oca_name = "g", oca_type = strategy.oca.cancel)`) + `\nstrategy.${f}("B", ${side === 'long' ? SHORT : LONG}, 3, stop = close * 1.01, ${k === 'oca_name' ? `oca_name = ${v}, oca_type = strategy.oca.reduce` : `oca_name = "g", oca_type = ${v}`})`))
    }
    // An exit needs one of the prices.
    for (const k of EXIT) for (const [n, v] of Object.entries(VALUES[k])) for (const [w, when] of Object.entries(WHEN)) {
      const price = {trail_offset: ', trail_points = 5', trail_points: ', trail_offset = 3', trail_price: ', trail_offset = 3', profit: '', limit: '', loss: '', stop: ''}[k] ?? ', profit = 8, stop = close * 0.98'
      write(`exit-${k}-${n}-${w}`, script(`${enters}\n${when(`strategy.exit("X", ${k} = ${v}${price})`)}`))
      if (k !== 'from_entry') write(`exit-of-${k}-${n}-${w}`, script(`${enters}\n${when(`strategy.exit("X", "S", ${k} = ${v}${price})`)}`))
      // Those of the prices behind it by name, the others in their places.
      const parts = price.split(', ').filter(Boolean).map(p => p.split(' = ')), ahead = parts.filter(([p]) => EXIT.indexOf(p) < EXIT.indexOf(k)), behind = parts.filter(p => !ahead.includes(p))
      if (w === 'every') write(`exit-place-${k}-${n}`, script(`${enters}\nstrategy.exit("X", ${[placed(EXIT, k, v, Object.fromEntries(ahead)), ...behind.map(p => p.join(' = '))].join(', ')})`))
    }
    const CLOSE = ['comment', 'qty', 'qty_percent', 'alert_message', 'immediately', 'disable_alert'], ALL = ['comment', 'alert_message', 'immediately', 'disable_alert']
    for (const id of ['"L"', '"S"', '"nothing"', '""', 'close > open ? "L" : "S"']) for (const k of CLOSE) for (const [n, v] of Object.entries(VALUES[k])) for (const [w, when] of Object.entries(WHEN)) write(`close-${id.replace(/\W/g, '')}-${k}-${n}-${w}`, script(`${enters}\n${when(`strategy.close(${id}, ${k} = ${v})`)}`, 'pyramiding = 3'))
    for (const k of ALL) for (const [n, v] of Object.entries(VALUES[k])) for (const [w, when] of Object.entries(WHEN)) write(`close_all-${k}-${n}-${w}`, script(`${enters}\n${when(`strategy.close_all(${k} = ${v})`)}`))
    for (const [n, t] of Object.entries({two: 'strategy.close("L", "c", 1)', three: 'strategy.close("L", "c", na, 50)', all: 'strategy.close("L", "c", na, na, "m", true)', allplace: 'strategy.close_all("c", "m", true)', plain: 'strategy.close_all()', number: 'strategy.close("L", 1)', bool: 'strategy.close("L", true)', none: 'strategy.close()'})) for (const [w, when] of Object.entries(WHEN)) write(`close-place-${n}-${w}`, script(`${enters}\n${when(t)}`))
    for (const [n, t] of Object.entries({id: 'strategy.cancel("S")', unknown: 'strategy.cancel("nothing")', empty: 'strategy.cancel("")', computed: 'strategy.cancel(close > open ? "S" : "X")', exit: 'strategy.cancel("X")', all: 'strategy.cancel_all()', none: 'strategy.cancel()'})) for (const [w, when] of Object.entries(WHEN)) for (const ahead of [true, false]) write(`cancel-${n}-${w}-${ahead ? 'ahead' : 'behind'}`, script([`${enters}\nstrategy.exit("X", "L", limit = high, stop = low)`, when(t)].sort(() => ahead ? -1 : 0).join('\n')))
  },
  pairs(write) {
    const some = {qty: ['1', '5', 'na'], qty_percent: ['50', 'na'], profit: ['4', 'close * 0.02 / syminfo.mintick', 'na'], limit: ['close * 1.01', 'high', 'na'], loss: ['4', 'close * 0.02 / syminfo.mintick', 'na'], stop: ['close * 0.99', 'low', 'na'], trail_price: ['close * 1.005', 'na'], trail_points: ['3', 'na'], trail_offset: ['2', '20', 'na'], oca_name: ['"g"'], comment: ['"c"'], comment_profit: ['"p"'], comment_loss: ['"l"'], comment_trailing: ['"t"']}
    const keys = Object.keys(some)
    for (const [i, a] of keys.entries()) for (const b of keys.slice(i + 1)) for (const x of some[a]) for (const y of some[b]) {
      const price = /profit$|limit|loss$|stop/.test(a + ' ' + b) && !/comment/.test(a + b) || /trail_offset/.test(b) && /trail_/.test(a) ? '' : ', profit = 6, loss = 6'
      write(`exit-${a}-${b}-${some[a].indexOf(x)}${some[b].indexOf(y)}`, script(`${enters}\nstrategy.exit("X", ${bar(a, b)}${a} = ${x}, ${b} = ${y}${price.replace(new RegExp(`, (${a}|${b}) = 6`, 'g'), '')}${/trail_p/.test(a + b) && !/trail_offset/.test(a + b) ? ', trail_offset = 3' : ''})`))
    }
    function bar(a, b) { return (a + b).length % 3 ? '"L", ' : '' }
    for (const f of ['entry', 'order']) for (const side of [LONG, SHORT]) for (const [m, limit] of Object.entries(PRICES)) for (const [n, stop] of Object.entries(PRICES)) write(`${f}-${side.slice(9)}-${m}-${n}`, script(`if bar_index % 4 == 1\n    strategy.${f}("A", ${side}, 2, limit = ${limit}, stop = ${stop})\nif bar_index % 9 == 8\n    strategy.close_all()`))
  },
  both(write) {
    const D = {close: 'process_orders_on_close = true, pyramiding = 2', fills: 'calc_on_order_fills = true, pyramiding = 3', finer: 'use_bar_magnifier = true, calc_on_order_fills = true, pyramiding = 2', any: 'close_entries_rule = "ANY", pyramiding = 4', tight: 'initial_capital = 1500, margin_long = 15, margin_short = 20, default_qty_type = strategy.percent_of_equity, default_qty_value = 300, pyramiding = 2', fees: 'commission_type = strategy.commission.cash_per_order, commission_value = 12, slippage = 3, backtest_fill_limits_assumption = 2, pyramiding = 2'}
    const calls = {entry: ORDER, order: ORDER, exit: EXIT, close: ['comment', 'qty', 'qty_percent', 'immediately'], close_all: ['comment', 'immediately']}
    for (const [d, declared] of Object.entries(D)) for (const [f, names] of Object.entries(calls)) for (const k of names) for (const side of ['long', 'short']) for (const [n, v] of Object.entries(VALUES[k]).filter(([n], i) => i === 0 || n === 'na' || n === 'some' || n === 'reduce')) {
      const direction = side === 'long' ? LONG : SHORT, other = side === 'long' ? SHORT : LONG, id = side === 'long' ? '"L"' : '"S"'
      const price = {trail_offset: ', trail_points = 5', trail_points: ', trail_offset = 3', trail_price: ', trail_offset = 3', profit: '', limit: '', loss: '', stop: ''}[k] ?? ', profit = 8, stop = strategy.position_avg_price'
      const ahead = `if bar_index % 5 == 1\n    strategy.entry(${id}, ${direction})\nif bar_index % 11 == 7\n    strategy.entry("O", ${other}, stop = ${side === 'long' ? 'low' : 'high'})`
      const body = f === 'exit' ? `strategy.exit("X", ${k === 'from_entry' ? '' : id + ', '}${k} = ${v}${price})` : f === 'close' ? `if bar_index % 3 == 0\n    strategy.close(${id}, ${k} = ${v})` : f === 'close_all' ? `if bar_index % 4 == 0\n    strategy.close_all(${k} = ${v})` : `if bar_index % 2 == 0\n    strategy.${f}("A", ${direction}, ${k} = ${v}${k === 'oca_type' ? ', oca_name = "g", limit = close' : k === 'oca_name' ? ', oca_type = strategy.oca.cancel, limit = close' : ''})`
      write(`${d}-${f}-${k}-${n}-${side}`, script(`${ahead}\n${body}`, declared))
    }
  },
  options(write) {
    const O = {
      pyramiding: [0, 1, 2, 5, 100, 1.5], calc_on_order_fills: ['true', 'false'], calc_on_every_tick: ['true', 'false'], backtest_fill_limits_assumption: [0, 1, 3, 40], default_qty_type: ['strategy.fixed', 'strategy.cash', 'strategy.percent_of_equity', '"fixed"', '"percent_of_equity"'],
      default_qty_value: [1, 0.5, 3000, 0, 'na'], initial_capital: [1000, 100, 1e8, 0.5], currency: ['currency.NONE', 'currency.USD', 'currency.TWD', 'currency.JPY', '"EUR"', '"ZZZ"'], slippage: [0, 1, 5, 200], commission_type: ['strategy.commission.percent', 'strategy.commission.cash_per_contract', 'strategy.commission.cash_per_order'], commission_value: [0, 0.1425, 20],
      process_orders_on_close: ['true', 'false'], close_entries_rule: ['"FIFO"', '"ANY"', '"any"'], margin_long: [0, 1, 25, 100, 60], margin_short: [0, 1, 25, 100, 60], risk_free_rate: [0, 5], use_bar_magnifier: ['true', 'false'], fill_orders_on_standard_ohlc: ['true', 'false'], calc_bars_count: [0, 1, 7, 30], max_bars_back: [1, 50], max_labels_count: [1, 3], overlay: ['true'], format: ['format.price', 'format.volume', 'format.percent'], precision: [0, 5], shorttitle: ['"s"'], scale: ['scale.left', 'scale.none'], explicit_plot_zorder: ['true'], behind_chart: ['false'], dynamic_requests: ['false'],
    }
    const read = '\nplot(strategy.position_size)\nplot(strategy.margin_liquidation_price)\nplot(strategy.opentrades.capital_held)\nlabel.new(bar_index, close, strategy.account_currency)\nplot(strategy.default_entry_qty(close))'
    for (const [k, values] of Object.entries(O)) for (const [i, v] of values.entries()) for (const [t, body] of Object.entries(TRADE)) write(`${k}-${i}-${String(v).replace(/\W/g, '')}-${t}`, script(body + read, `${k} = ${v}${k === 'commission_type' ? ', commission_value = 1' : k === 'default_qty_type' ? ', default_qty_value = 40' : k === 'default_qty_value' ? ', default_qty_type = strategy.percent_of_equity' : k === 'initial_capital' ? ', default_qty_type = strategy.percent_of_equity, default_qty_value = 90, margin_long = 40' : ''}`))
    for (const [t, body] of Object.entries(TRADE)) { write(`none-${t}`, script(body + read, '')); write(`place-${t}`, script(body + read, '"s", true, format.price, 3, scale.right, 3')) }
  },
  settings(write) {
    const O = {pyramiding: ['pyramiding = 3', ''], size: ['default_qty_type = strategy.percent_of_equity, default_qty_value = 60', 'default_qty_type = strategy.cash, default_qty_value = 5000', 'default_qty_value = 7'], fee: ['commission_type = strategy.commission.percent, commission_value = 0.3, slippage = 2', 'commission_type = strategy.commission.cash_per_order, commission_value = 30', 'commission_type = strategy.commission.cash_per_contract, commission_value = 0.4'], close: ['process_orders_on_close = true', 'calc_on_order_fills = true', 'process_orders_on_close = true, calc_on_order_fills = true', 'use_bar_magnifier = true', 'use_bar_magnifier = true, calc_on_order_fills = true'], rule: ['close_entries_rule = "ANY"'], margin: ['margin_long = 20, margin_short = 20, initial_capital = 3000', 'margin_long = 0, margin_short = 0, initial_capital = 3000', 'margin_long = 50, margin_short = 100, initial_capital = 1000'], limit: ['backtest_fill_limits_assumption = 2'], currency: ['currency = currency.USD', 'currency = currency.TWD'], count: ['calc_bars_count = 25']}
    const keys = Object.keys(O)
    for (const [i, a] of keys.entries()) for (const b of keys.slice(i + 1)) for (const [m, x] of O[a].entries()) for (const [n, y] of O[b].entries()) for (const [t, body] of Object.entries(TRADE)) if (x || y) write(`${a}${m}-${b}${n}-${t}`, script(body, [x, y].filter(Boolean).join(', ')))
  },
  risk(write) {
    const R = {
      direction: ['allow_entry_in(strategy.direction.long)', 'allow_entry_in(strategy.direction.short)', 'allow_entry_in(strategy.direction.all)', 'allow_entry_in(strategy.long)'],
      days: ['max_cons_loss_days(1)', 'max_cons_loss_days(2, "m")', 'max_cons_loss_days(count = 3)', 'max_cons_loss_days(0)', 'max_cons_loss_days(na)'],
      drawdown: ['max_drawdown(50, strategy.cash)', 'max_drawdown(2, strategy.percent_of_equity)', 'max_drawdown(type = strategy.cash, value = 5)', 'max_drawdown(0, strategy.cash)', 'max_drawdown(20, strategy.percent_of_equity, "m")', 'max_drawdown(na, strategy.cash)'],
      orders: ['max_intraday_filled_orders(1)', 'max_intraday_filled_orders(3, alert_message = "m")', 'max_intraday_filled_orders(0)', 'max_intraday_filled_orders(2)'],
      loss: ['max_intraday_loss(10, strategy.cash)', 'max_intraday_loss(1, strategy.percent_of_equity)', 'max_intraday_loss(0, strategy.cash)', 'max_intraday_loss(value = 3, type = strategy.percent_of_equity, alert_message = "m")'],
      position: ['max_position_size(1)', 'max_position_size(2.5)', 'max_position_size(0)', 'max_position_size(contracts = 4)', 'max_position_size(na)'],
    }
    const O = {plain: 'pyramiding = 3', tight: 'pyramiding = 3, initial_capital = 2000, default_qty_type = strategy.percent_of_equity, default_qty_value = 90, margin_long = 30, margin_short = 30', close: 'pyramiding = 3, process_orders_on_close = true, default_qty_value = 3', again: 'pyramiding = 3, calc_on_order_fills = true, default_qty_value = 3', finer: 'pyramiding = 3, use_bar_magnifier = true, initial_capital = 5000, default_qty_value = 5'}
    for (const [k, rules] of Object.entries(R)) for (const [i, r] of rules.entries()) for (const [t, body] of Object.entries(TRADE)) for (const [o, declared] of Object.entries(O)) write(`${k}${i}-${t}-${o}`, script(`strategy.risk.${r}\n${body}`, declared))
    const all = Object.values(R)
    for (const [i, a] of all.entries()) for (const b of all.slice(i + 1)) for (const [t, body] of Object.entries(TRADE)) write(`two-${a[0].split('(')[0]}-${b[0].split('(')[0]}-${t}`, script(`strategy.risk.${a[1]}\nstrategy.risk.${b[1]}\n${body}`, O.tight))
    write('local', script('if bar_index == 1\n    strategy.risk.max_position_size(1)'))
    write('behind', script(`${TRADE.adding}\nstrategy.risk.max_position_size(1)`))
  },
  values(write) {
    const names = ['position_size', 'position_avg_price', 'position_entry_name', 'account_currency', 'equity', 'netprofit', 'netprofit_percent', 'openprofit', 'openprofit_percent', 'grossprofit', 'grossprofit_percent', 'grossloss', 'grossloss_percent', 'wintrades', 'losstrades', 'eventrades', 'avg_trade', 'avg_trade_percent', 'avg_winning_trade', 'avg_winning_trade_percent', 'avg_losing_trade', 'avg_losing_trade_percent', 'max_drawdown', 'max_drawdown_percent', 'max_runup', 'max_runup_percent', 'max_contracts_held_all', 'max_contracts_held_long', 'max_contracts_held_short', 'initial_capital', 'margin_liquidation_price', 'closedtrades', 'opentrades', 'closedtrades.first_index', 'opentrades.capital_held']
    const at = {
      plain: v => `plot(${v})`, declared: v => `x = ${v}\nplot(x)\nplot(x[1])`, history: v => `plot(${v}[1])\nplot(${v}[2] + ${v})`, sum: v => `plot(${v} + 1)\nplot(-${v} * 2)`, na: v => `plot(na(${v}) ? 1 : 0)\nplot(nz(${v}, -5))`, lazy: v => `plot(close > open ? ${v} : 0)`, and: v => `x = close > open and ${v} > 0\nplot(x ? 1 : 0)`,
      function: v => `f() => ${v} + 1\nplot(f())`, functionhistory: v => `f(x) =>\n    if x > 0\n        ${v}[1]\n    else\n        0.0\nplot(f(close - open))`, param: v => `f(x) => x + x[1]\nplot(f(${v}))`, block: v => `x = 0.0\nif close > open\n    x := ${v}\nplot(x)`, blockhistory: v => `x = 0.0\nif close > open\n    x := nz(${v}[1])\nplot(x)`, loop: v => `x = 0.0\nfor i = 0 to 2\n    x += nz(${v}) + i\nplot(x)`,
      while: v => `x = 0\nwhile x < 3 and nz(${v}) > x\n    x += 1\nplot(x)`, switch: v => `x = switch\n    ${v} > 0 => ${v}\n    => -1.0\nplot(x)`, ta: v => `plot(ta.sma(${v}, 3))\nplot(ta.change(${v}))`, taheld: v => `x = ${v}\nplot(ta.change(x))\nplot(ta.sma(x + 0, 3))`, var: v => `var x = 0.0\nif bar_index % 5 == 0\n    x := ${v}\nplot(x)`, varinit: v => `var float x = ${v}\nx += 1\nplot(x)`, array: v => `a = array.from(${v} + 0, 1.0)\nplot(a.sum())`, compare: v => `plot(${v} == 0 ? 1 : 0)\nplot(${v} != ${v}[1] ? 1 : 0)`,
      text: v => `log.info(str.tostring(${v}))`, // JavaScript prints the counts of trades without decimals, whatever the pattern (DESIGN.md §4.17).
      format: v => `log.info(str.tostring(${v}, "#.###"))\nlog.info("{0}|{0,number,${/(closed|open)trades$/.test(v) ? '#.#' : '0.0'}}", ${v})`, request: v => `plot(request.security(syminfo.tickerid, "D", ${v} + 0))`, requestcode: v => `f() =>\n    if bar_index % 4 == 0\n        strategy.entry("in", strategy.long, 2)\n    nz(${v}) + 1\nplot(request.security(syminfo.tickerid, "W", f()))`, label: v => `label.new(bar_index, ${v}, "a")\nhline(1)`, round: v => `plot(math.round(${v}, 2))\nplot(math.max(${v}, 0))`, index: v => `plot(close[math.min(3, math.max(0, int(nz(${v} + 0))))])`,
    }
    const texts = {text: v => `log.info(${v} + "|")`, history: v => `log.info(${v}[1] + "|")`, compare: v => `plot(${v} == "L" ? 1 : 0)`, label: v => `label.new(bar_index, close, ${v})`, lazy: v => `log.info(close > open ? ${v} : "no")`, function: v => `f() => ${v} + "."\nlog.info(f())`, length: v => `plot(str.length(${v}))`, declared: v => `x = ${v}\nlog.info(x + x[1])`, na: v => `plot(na(${v}) ? 1 : 0)`}
    for (const n of names) for (const [where, form] of Object.entries(/name|currency/.test(n) ? texts : at)) for (const t of ['bracket', 'adding']) write(`${n}-${where}-${t}`, script(`${TRADE[t]}\n${form('strategy.' + n)}`, 'pyramiding = 3, default_qty_type = strategy.percent_of_equity, default_qty_value = 30, commission_value = 0.1'))
    for (const n of names) write(`${n}-indicator`, `//@version=6\nindicator("t")\n${/name|currency/.test(n) ? `log.info(strategy.${n})` : `plot(strategy.${n})`}\n`)
  },
  trades(write) {
    const numbers = ['profit', 'profit_percent', 'size', 'commission', 'entry_price', 'entry_bar_index', 'entry_time', 'max_drawdown', 'max_drawdown_percent', 'max_runup', 'max_runup_percent'], closed = ['exit_price', 'exit_bar_index', 'exit_time']
    const all = [...['closedtrades', 'opentrades'].flatMap(k => numbers.map(n => [k, n, false])), ...closed.map(n => ['closedtrades', n, false]), ...['closedtrades', 'opentrades'].flatMap(k => ['entry_id', 'entry_comment'].map(n => [k, n, true])), ...['exit_id', 'exit_comment'].map(n => ['closedtrades', n, true])]
    const which = {last: k => `strategy.${k} - 1`, first: () => '0', second: () => '1', count: k => `strategy.${k}`, less: () => '-1', part: () => '0.7', na: () => 'na', none: () => '', named: () => 'trade_num = 0', bar: () => 'bar_index % 4', far: () => '1e9'}
    const at = {plain: v => `plot(${v})`, history: v => `plot((${v})[1])`, declared: v => `x = ${v}\nplot(x + nz(x[1]))`, lazy: v => `plot(close > open ? ${v} : 0)`, function: v => `f() => nz(${v}) * 2\nplot(f())`, block: v => `x = 0.0\nif close > open\n    x := ${v}\nplot(x)`, na: v => `plot(na(${v}) ? 1 : 0)`, request: v => `plot(request.security(syminfo.tickerid, "D", nz(${v})))`, ta: v => `plot(ta.change(${v}))`}
    const texts = {plain: v => `log.info(${v} + "|")`, na: v => `plot(na(${v}) ? 1 : 0)`, compare: v => `plot(${v} == "" ? 1 : 0)`, declared: v => `x = ${v}\nlog.info("{0} {1}", x, x[1])`, block: v => `if close > open\n    log.info(str.tostring(${v}))`}
    for (const [k, n, text] of all) for (const [i, index] of Object.entries(which)) for (const [where, form] of Object.entries(text ? texts : at)) if (where === 'plain' || ['last', 'first', 'none', 'na'].includes(i)) for (const t of ['trailing', 'reversing']) write(`${k}-${n}-${i}-${where}-${t}`, script(`${TRADE[t]}\n${form(`strategy.${k}.${n}(${index(k)})`)}`, 'pyramiding = 3, commission_value = 0.2'))
    for (const [k, n, text] of all) write(`${k}-${n}-loop`, script(`${TRADE.adding}\ns = ${text ? '""' : '0.0'}\nfor i = 0 to strategy.${k} - 1\n    s += ${text ? `strategy.${k}.${n}(i)` : `nz(strategy.${k}.${n}(i))`}\n${text ? 'log.info(s)' : 'plot(s)'}`, 'pyramiding = 4'))
    for (const f of ['convert_to_account', 'convert_to_symbol', 'default_entry_qty']) for (const [i, v] of ['close', '1', '0', 'na', '-5', 'strategy.equity', 'close > open ? close : na'].entries()) for (const c of ['', ', currency = currency.USD', ', currency = currency.TWD, default_qty_type = strategy.percent_of_equity, default_qty_value = 30', ', default_qty_type = strategy.cash, default_qty_value = 1000']) write(`${f}-${i}-${c.length}`, script(`${TRADE.long}\nplot(strategy.${f}(${v}))\nf() => strategy.${f}(${v}) + 1\nplot(f())`, `pyramiding = 1${c}`))
  },
  again(write) {
    const X = {size: 'strategy.position_size', equity: 'strategy.equity', close: 'close', open: 'strategy.openprofit'}, T = {in: 'strategy.position_size != 0', changed: 'strategy.position_size != strategy.position_size[1]', up: 'close > open'}
    const forms = {
      var: (x, t) => `var a = 0.0\na += 1\nif ${t}\n    a += ${x}\nplot(a)\nplot(a[1])`, varip: (x, t) => `varip float a = 0\na += 1\nif ${t}\n    varip int b = 0\n    b += 1\n    a += b\nplot(a)`, let: (x, t) => `a = ${x}\nb = ${t} ? a : nz(a[1])\nplot(b)\nplot(b[2])`, block: (x, t) => `if ${t}\n    var c = 0.0\n    c += ${x}\n    d = c + 1\n    log.info(str.tostring(d))\nplot(1)`,
      array: (x, t) => `var a = array.new<float>()\nif ${t}\n    a.push(${x})\nif a.size() > 3\n    a.shift()\nplot(a.sum())\nplot(a.size())`, letarray: (x, t) => `a = array.from(${x}, 1.0)\nif ${t}\n    a.push(2)\nplot(a.sum())\nplot(a[1].size())`, shared: (x, t) => `var a = array.new<float>(2, 0)\nvar b = a\nif ${t}\n    b.set(0, ${x})\n    b := a.copy()\nplot(a.get(0) + b.get(0) * 2)`, map: (x, t) => `var m = map.new<string, float>()\nif ${t}\n    m.put(str.tostring(bar_index % 3), ${x})\n    m.remove("1")\nplot(m.size())\nplot(nz(m.get("2")))`, matrix: (x, t) => `var m = matrix.new<float>(1, 2, 0)\nif ${t}\n    m.set(0, 1, ${x})\n    m.add_row(0, array.from(1.0, 2.0))\nplot(m.rows())\nplot(m.get(0, 1))`,
      object: (x, t) => `type P\n    float a = 0\n    array<float> b\nvar p = P.new(1, array.new<float>())\nif ${t}\n    p.a += ${x}\n    p.b.push(p.a)\nplot(p.a)\nplot(p.b.size())`, objects: (x, t) => `type P\n    float a = 0\nvar q = array.new<P>()\nif ${t}\n    q.push(P.new(${x}))\nfor o in q\n    o.a += 1\nplot(q.size() > 0 ? q.last().a : na)`, point: (x, t) => `var p = chart.point.new(time, bar_index, 0)\nif ${t}\n    p.price := p.price + ${x}\nplot(p.price)`, varipobject: (x, t) => `type P\n    varip float a = 0\n    float b = 0\nvar p = P.new()\np.a += 1\np.b += 1\nif ${t}\n    p.a += ${x}\nplot(p.a)\nplot(p.b)`, slice: (x, t) => `var a = array.new<float>(5, 1)\nvar s = a.slice(1, 3)\nif ${t}\n    s.set(0, ${x})\nplot(a.sum())`,
      label: (x, t) => `if ${t}\n    label.new(bar_index, close, str.tostring(${x}))`, heldlabel: (x, t) => `var label l = label.new(bar_index, close, "0")\nif ${t}\n    l.set_text(str.tostring(${x}))\n    l.set_x(bar_index)`, renewed: (x, t) => `var label l = na\nif ${t}\n    label.delete(l)\n    l := label.new(bar_index, close, str.tostring(${x}))`, line: (x, t) => `var line l = na\nif ${t}\n    l := line.new(bar_index, close, bar_index + 1, ${x})\nplot(na(l) ? 0 : l.get_y2())`, box: (x, t) => `if ${t}\n    box.new(bar_index, high, bar_index + 1, low, text = str.tostring(${x}))\nplot(box.all.size())`, linefill: (x, t) => `var a = line.new(0, 1, 1, 1)\nvar b = line.new(0, 2, 1, 2)\nif ${t}\n    f = linefill.new(a, b, ${x} > 0 ? color.red : color.blue)\n    linefill.set_color(f, color.green)\nplot(linefill.all.size())`, polyline: (x, t) => `if ${t}\n    polyline.new(array.from(chart.point.from_index(0, 1), chart.point.from_index(1, ${x})))\nplot(close)`, table: (x, t) => `var t = table.new(position.top_left, 1, 1)\nif ${t}\n    table.cell(t, 0, 0, str.tostring(${x}))`, many: (x, t) => `for i = 0 to 7\n    label.new(bar_index, i, str.tostring(${x}))\nplot(label.all.size())`,
      function: (x, t) => `f(k) =>\n    var n = 0\n    n += 1\n    a = array.new<float>(1, k)\n    n + a.get(0) + nz(k[1])\nif ${t}\n    f(${x})\nplot(f(${x}))`, functions: (x, t) => `g(k) =>\n    var s = 0.0\n    s += k\n    s\nf(k) => ${t} ? g(k) : g(k + 1)\nplot(f(${x}))`, switch: (x, t) => `a = switch\n    ${t} =>\n        var n = 0\n        n += 1\n        n + ${x}\n    => 0.0\nplot(a)`, loop: (x, t) => `a = 0.0\nfor i = 0 to 3\n    if ${t} and i == 2\n        break\n    a += ${x} + ta.cum(i)\nplot(a)`, loopvar: (x, t) => `var a = for i = 0 to 2\n    i\na += 1\nplot(a)`, plots: (x, t) => `plotshape(${t}, "s", text = "x")\nplotchar(${x} > 0, "c", "•")\nbgcolor(${t} ? color.red : na)\nplotarrow(${x})\nplotcandle(open, high, low, close)`, alerts: (x, t) => `alertcondition(${t}, "a", "m")\nalertcondition(${x} > 0, "b", "m")\nif ${t}\n    alert("x")`, logs: (x, t) => `log.info(str.tostring(${x}))\nif ${t}\n    log.warning("in")`, state: () => `plot(barstate.isnew ? 1 : 0)\nplot(barstate.isconfirmed ? 1 : 0)\nplot(barstate.islast ? 1 : 0)`, records: (x, t) => `plot((${x} + 1)[1])\nplot(nz(${x}, 1)[2])\nif ${t}\n    log.info(str.tostring((${x} * 2)[1]))`, request: (x, t) => `plot(request.security(syminfo.tickerid, "D", ${t} ? ${x} : 0))\nif ${t}\n    y = request.security(syminfo.tickerid, "W", close)\n    label.new(bar_index, y)`, inputs: (x, t) => `n = input.int(3, "n")\nplot(ta.sma(${x}, n))`, tuple: (x, t) => `f() => [${x}, ${t} ? 1 : 0]\n[a, b] = f()\nplot(a + b[1])`, once: (x, t) => `var a = 0.0\nif barstate.isfirst\n    a := 5\nif ${t}\n    a := a / 2 + ${x}\nplot(a)`, orders: (x, t) => `if ${t} and strategy.opentrades < 4\n    strategy.order("again", strategy.long, 1, limit = close)\nif strategy.closedtrades > nz(strategy.closedtrades[1])\n    strategy.entry("rev", strategy.short, 1)`, now: (x, t) => `if ${t}\n    strategy.close_all(immediately = true)\nplot(${x})`, random: (x, t) => `plot(math.random(0, 1, 5))\nif ${t}\n    log.info(str.tostring(math.random(0, 1, 7)))`,
    }
    for (const [f, form] of Object.entries(forms)) for (const [x, value] of Object.entries(X)) for (const [t, test] of Object.entries(T)) for (const trade of ['bracket', 'adding', 'reversing']) write(`${f}-${x}-${t}-${trade}`, script(`${TRADE[trade]}\n${form(value, test)}`, 'pyramiding = 3, calc_on_order_fills = true'))
    // On the way of finer bars, at the close, with an account to be called.
    for (const [f, form] of Object.entries(forms)) for (const d of ['use_bar_magnifier = true', 'process_orders_on_close = true', 'initial_capital = 2000, margin_long = 20, margin_short = 20, default_qty_type = strategy.percent_of_equity, default_qty_value = 200']) write(`${f}-with-${d.slice(0, 12).trim()}`, script(`${TRADE.trailing}\n${form(X.size, T.changed)}`, `pyramiding = 3, calc_on_order_fills = true, ${d}`))
  },
  ta(write) {
    const F = {accdist: 'ta.accdist', alma: 'ta.alma(#, 3, 0.85, 6)', atr: 'ta.atr(3)', barssince: 'ta.barssince(# > 0)', bbw: 'ta.bbw(#, 3, 2)', cci: 'ta.cci(#, 3)', change: 'ta.change(#)', cmo: 'ta.cmo(#, 3)', cog: 'ta.cog(#, 3)', correlation: 'ta.correlation(#, close, 4)', cross: 'ta.cross(#, close[1]) ? 1 : 0', crossover: 'ta.crossover(#, close[1]) ? 1 : 0', crossunder: 'ta.crossunder(#, close[1]) ? 1 : 0', cum: 'ta.cum(#)', dev: 'ta.dev(#, 3)', ema: 'ta.ema(#, 3)', falling: 'ta.falling(#, 2) ? 1 : 0', highest: 'ta.highest(#, 3)', highestbars: 'ta.highestbars(#, 3)', hma: 'ta.hma(#, 4)', iii: 'ta.iii', kcw: 'ta.kcw(#, 3, 1)', linreg: 'ta.linreg(#, 4, 1)', lowest: 'ta.lowest(#, 3)', lowestbars: 'ta.lowestbars(#, 3)', max: 'ta.max(#)', median: 'ta.median(#, 3)', mfi: 'ta.mfi(#, 3)', min: 'ta.min(#)', mode: 'ta.mode(#, 3)', mom: 'ta.mom(#, 2)', nvi: 'ta.nvi', obv: 'ta.obv', percentile: 'ta.percentile_linear_interpolation(#, 4, 30)', nearest: 'ta.percentile_nearest_rank(#, 4, 30)', percentrank: 'ta.percentrank(#, 4)', pivothigh: 'ta.pivothigh(#, 1, 1)', pivotlow: 'ta.pivotlow(#, 1, 1)', pvi: 'ta.pvi', pvt: 'ta.pvt', range: 'ta.range(#, 3)', rising: 'ta.rising(#, 2) ? 1 : 0', rma: 'ta.rma(#, 3)', roc: 'ta.roc(#, 2)', rsi: 'ta.rsi(#, 3)', sar: 'ta.sar(0.02, 0.02, 0.2)', sma: 'ta.sma(#, 3)', stdev: 'ta.stdev(#, 3)', stoch: 'ta.stoch(#, high, low, 3)', swma: 'ta.swma(#)', tr: 'ta.tr', trtrue: 'ta.tr(true)', tsi: 'ta.tsi(#, 2, 3)', valuewhen: 'ta.valuewhen(# > 0, close, 1)', variance: 'ta.variance(#, 3)', vwap: 'ta.vwap(#)', vwma: 'ta.vwma(#, 3)', wad: 'ta.wad', wma: 'ta.wma(#, 3)', wpr: 'ta.wpr(3)', wvad: 'ta.wvad', fixnan: 'fixnan(# > 0 ? # : na)', mathsum: 'math.sum(#, 3)', timeframechange: 'timeframe.change("W") ? 1 : 0'}
    const several = {macd: ['ta.macd(#, 2, 4, 2)', 3], bb: ['ta.bb(#, 3, 2)', 3], kc: ['ta.kc(#, 3, 1)', 3], dmi: ['ta.dmi(2, 3)', 3], supertrend: ['ta.supertrend(2, 3)', 2], pivots: null}
    for (const [x, value] of Object.entries({size: 'strategy.position_size', equity: '(strategy.equity + 0)', close: 'close', held: 'h'})) for (const t of ['bracket', 'reversing']) {
      const put = e => e.replaceAll('#', value), body = f => script(`${TRADE[t]}\nh = nz(strategy.openprofit) + close\n${f}`, 'pyramiding = 3, calc_on_order_fills = true')
      for (const [n, e] of Object.entries(F)) {
        write(`${n}-${x}-${t}-every`, body(`plot(${put(e)})`))
        write(`${n}-${x}-${t}-case`, body(`a = 0.0\nif strategy.position_size != 0\n    a := ${put(e)}\nplot(a)`))
        write(`${n}-${x}-${t}-loop`, body(`a = 0.0\nfor i = 0 to strategy.opentrades\n    a := nz(${put(e)}) + i\nplot(a)`))
        write(`${n}-${x}-${t}-function`, body(`f() =>\n    b = ${put(e)}\n    nz(b) + 1\nplot(strategy.opentrades > 1 ? f() : 0)\nplot(f())`))
      }
      for (const [n, s] of Object.entries(several)) if (s) {
        const names = ['a', 'b', 'c'].slice(0, s[1])
        write(`${n}-${x}-${t}-every`, body(`[${names}] = ${put(s[0])}\nplot(${names.join(' + ')})`))
        write(`${n}-${x}-${t}-case`, body(`k = 0.0\nif strategy.position_size != 0\n    [${names}] = ${put(s[0])}\n    k := ${names.join(' + ')}\nplot(k)`))
      }
    }
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m5.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
mkdirSync(directory, {recursive: true})
for (const [name, family] of Object.entries(FAMILIES)) if (!families.length || families.includes(name)) {
  const seen = new Set()
  family((file, text) => {
    const to = `${name}-${file}.pine`
    // Windows tells no capital letters apart.
    if (seen.has(to.toLowerCase())) throw Error(`twice: ${to}`)
    seen.add(to.toLowerCase())
    writeFileSync(path.join(directory, to), text)
  })
  console.log(`${name}: ${seen.size} scripts`)
}
