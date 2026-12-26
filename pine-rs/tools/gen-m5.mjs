// SPDX-License-Identifier: AGPL-3.0-only
//
// Strategies (DESIGN.md §1.16): `strategy()` with every setting, every order
// function with its arguments left out, given, `na` or computed, the rules of
// `strategy.risk`, every value of `strategy.*`, of `strategy.closedtrades.*` and
// of `strategy.opentrades.*`, with history, in functions, blocks, loops, lazy
// operands, requests, labels and logs.
//
// Scripts take one of these in turn as their subject, with others along; every
// fifth one is a script of an earlier generator turned into a strategy, with
// orders and reads put in.
//
// Each choice leaves a line `//@ <subject> <form> <detail>`; --stats counts them.
//
//   node pine-rs/tools/gen-m5.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m5.mjs --stats [seed] [count]    how often each form occurs
//   node pine-rs/tools/fuzz-m3.mjs --orders --generator gen-m5.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {generateScript as first} from './gen-m3a.mjs'
import {generateScript as positions} from './gen-m3b.mjs'
import {generateScript as drawings} from './gen-m4a.mjs'

const VALUES = ['position_size', 'position_avg_price', 'equity', 'netprofit', 'netprofit_percent', 'openprofit', 'openprofit_percent', 'grossprofit', 'grossprofit_percent', 'grossloss', 'grossloss_percent',
  'wintrades', 'losstrades', 'eventrades', 'avg_trade', 'avg_trade_percent', 'avg_winning_trade', 'avg_winning_trade_percent', 'avg_losing_trade', 'avg_losing_trade_percent',
  'max_drawdown', 'max_drawdown_percent', 'max_runup', 'max_runup_percent', 'max_contracts_held_all', 'max_contracts_held_long', 'max_contracts_held_short', 'initial_capital', 'margin_liquidation_price',
  'closedtrades', 'opentrades', 'closedtrades.first_index', 'opentrades.capital_held']
const NUMBERS = ['profit', 'profit_percent', 'size', 'commission', 'entry_price', 'entry_bar_index', 'entry_time', 'max_drawdown', 'max_drawdown_percent', 'max_runup', 'max_runup_percent']
const TEXTS = ['entry_id', 'entry_comment'], CLOSED = ['exit_price', 'exit_bar_index', 'exit_time'], CLOSED_TEXTS = ['exit_id', 'exit_comment']
const LONG = 'strategy.long', SHORT = 'strategy.short'
const FORMS = {
  declared: ['sizes', 'fees', 'margin', 'close', 'rule', 'currency', 'fills', 'capital', 'bars', 'cheap', 'refill', 'finer'],
  entry: ['market', 'limit', 'stop', 'both', 'na', 'sized', 'reverse', 'pyramid', 'same', 'oca', 'text'],
  order: ['market', 'limit', 'stop', 'both', 'oca', 'reduce', 'none', 'sized', 'zero'],
  exit: ['bracket', 'prices', 'mixed', 'trail', 'trailprice', 'part', 'percent', 'all', 'unknown', 'na', 'two', 'oca', 'comments', 'everything'],
  close: ['id', 'part', 'percent', 'now', 'all', 'allnow', 'unknown', 'comment'],
  cancel: ['id', 'all', 'unknown'],
  risk: ['direction', 'days', 'drawdown', 'orders', 'loss', 'position'],
  value: ['plain', 'history', 'na', 'function', 'ta', 'operand', 'block', 'text', 'compare', 'kept'],
  trade: ['last', 'first', 'loop', 'text', 'outside', 'history', 'function', 'nested', 'noindex'],
  convert: ['account', 'symbol', 'quantity'],
  place: ['function', 'method', 'for', 'while', 'switch', 'arm', 'twice', 'once', 'lazy', 'value'],
  request: ['value', 'function', 'orders', 'tuple', 'lower', 'trade', 'symbol'],
  shown: ['label', 'log', 'alert', 'mark', 'table'],
  again: ['count', 'varip', 'array', 'map', 'matrix', 'object', 'nested', 'label', 'line', 'fillbetween', 'ta', 'tacase', 'function', 'switch', 'once', 'plot', 'orders', 'log', 'loop', 'history'],
  count: ['format', 'joined', 'assigned', 'passed', 'returned', 'window', 'bound', 'request'],
}
const TURN = Object.keys(FORMS)

export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))

export function generateScript(rnd, index) {
  const int = n => Math.floor(rnd() * n), pick = list => list[int(list.length)], chance = p => rnd() < p
  const out = [], plots = [], ids = [], rules = []
  let n = 0
  const id = p => `${p}${++n}q`
  const say = text => out.push(...text.split('\n'))
  const tag = (subject, form, detail = '-') => out.push(`//@ ${subject} ${form} ${detail}`)
  const plot = e => { if (plots.length < 24) plots.push(e) }
  const indented = (text, by = '    ') => text.split('\n').map(l => l && by + l).join('\n')

  const settings = new Map()
  const declare = {
    sizes: () => {
      const type = pick(['strategy.fixed', 'strategy.cash', 'strategy.percent_of_equity', 'strategy.percent_of_equity'])
      settings.set('default_qty_type', type)
      settings.set('default_qty_value', type === 'strategy.fixed' ? pick([1, 2, 3.5, 1000, 0.25]) : type === 'strategy.cash' ? pick([1000, 50000, 777.7]) : pick([10, 50, 100, 33.3, 250]))
    },
    fees: () => {
      if (chance(0.8)) { settings.set('commission_type', pick(['strategy.commission.percent', 'strategy.commission.cash_per_contract', 'strategy.commission.cash_per_order'])); settings.set('commission_value', pick([0.1425, 1, 20, 0.05])) }
      if (chance(0.6)) settings.set('slippage', pick([1, 2, 7]))
    },
    margin: () => { settings.set('margin_long', pick([0, 10, 25, 50, 100, 12.5])); settings.set('margin_short', pick([0, 10, 50, 90, 100])); if (chance(0.6)) settings.set('initial_capital', pick([500, 2000, 20000])) },
    close: () => settings.set('process_orders_on_close', pick(['true', 'true', 'false'])),
    rule: () => settings.set('close_entries_rule', pick(['"ANY"', '"ANY"', '"FIFO"'])),
    currency: () => settings.set('currency', pick(['currency.NONE', 'currency.TWD', 'currency.USD', '"JPY"', 'currency.USD'])),
    fills: () => { if (chance(0.7)) settings.set('backtest_fill_limits_assumption', pick([0, 1, 2, 5])); if (chance(0.5)) settings.set('fill_orders_on_standard_ohlc', 'true'); if (chance(0.3)) settings.set('calc_on_every_tick', 'true') },
    capital: () => { settings.set('initial_capital', pick([100, 1000, 10000, 100000, 1234.5])); if (chance(0.3)) settings.set('risk_free_rate', pick([0, 3.5])) },
    refill: () => settings.set('calc_on_order_fills', pick(['true', 'true', 'true', 'false'])),
    finer: () => settings.set('use_bar_magnifier', 'true'),
    bars: () => settings.set('calc_bars_count', pick([5, 20, 40])),
    cheap: () => { settings.set('initial_capital', pick([100, 3000])); settings.set('default_qty_type', 'strategy.percent_of_equity'); settings.set('default_qty_value', pick([100, 200, 400])); settings.set('margin_long', pick([10, 25])); settings.set('margin_short', pick([10, 25])) },
  }
  const declareOne = form => { tag('declared', form); declare[form]() }

  const when = () => pick([`bar_index % ${2 + int(7)} == ${int(3)}`, `bar_index % ${3 + int(8)} == ${int(4)}`, 'close > open', 'close < open', 'ta.crossover(close, ta.sma(close, 3))', 'close > close[1]', 'strategy.position_size == 0', 'strategy.position_size > 0', 'strategy.opentrades < 3', `bar_index == ${2 + int(12)}`, 'bar_index > 2', 'volume > 0', 'high - low > close * 0.03'])
  const entryId = () => { const k = pick(['"L"', '"S"', '"A"', '"B"', '"L"', '"E" + str.tostring(bar_index % 3)', '"E" + str.tostring(bar_index)']); if (!ids.includes(k)) ids.push(k); return k }
  const known = () => chance(0.08) ? pick(['strategy.position_entry_name', 'strategy.opentrades.entry_id(0)', 'strategy.opentrades.entry_id(strategy.opentrades - 1)', 'strategy.closedtrades.entry_id(0)']) : ids.length && chance(0.85) ? pick(ids) : pick(['"L"', '"S"', '"A"'])
  const side = () => pick([LONG, LONG, SHORT, `close > open ? ${LONG} : ${SHORT}`, `bar_index % 2 == 0 ? ${LONG} : ${SHORT}`])
  const near = (up = pick([1, -1])) => pick([`close * ${1 + up * pick([0.005, 0.01, 0.03])}`, up > 0 ? 'high' : 'low', `close ${up > 0 ? '+' : '-'} ${pick([1, 2, 5])}`, up > 0 ? 'high[1]' : 'low[1]', 'open', 'hl2', `close ${up > 0 ? '+' : '-'} syminfo.mintick * ${pick([1, 3, 10])}`, 'strategy.position_avg_price'])
  const size = () => pick(['1', '2', '3', '0.5', '10', '1000', 'math.ceil(close / 50)', 'strategy.default_entry_qty(close)', 'bar_index % 3 + 1', 'na', '2.7', 'strategy.closedtrades + 1', 'strategy.opentrades % 3 + 1', 'nz(strategy.opentrades.size(0), 1)'].filter(e => !/size\(0\)/.test(e) || chance(0.5)).map(e => /size\(0\)/.test(e) ? `math.abs(${e})` : e))
  const comment = () => pick(['"c"', '"up " + str.tostring(close)', '""', 'na', '"出場"', 'close > open ? "u" : "d"'])
  /** The arguments given, some of them in place when they lead. */
  const args = (required, optional, order) => {
    const entries = Object.entries(optional).filter(([, v]) => v !== undefined)
    const lead = []
    while (chance(0.35) && entries.length && entries[0][0] === order[lead.length]) lead.push(entries.shift()[1])
    if (chance(0.2)) entries.reverse()
    return [...required, ...lead, ...entries.map(([k, v]) => `${k}${pick([' = ', '='])}${v}`)].join(', ')
  }
  const ORDER = ['qty', 'limit', 'stop', 'oca_name', 'oca_type', 'comment', 'alert_message', 'disable_alert']
  const EXIT = ['from_entry', 'qty', 'qty_percent', 'profit', 'limit', 'loss', 'stop', 'trail_price', 'trail_points', 'trail_offset', 'oca_name', 'comment', 'comment_profit', 'comment_loss', 'comment_trailing', 'alert_message', 'alert_profit', 'alert_loss', 'alert_trailing', 'disable_alert']
  const sorted = (o, order) => Object.fromEntries(order.filter(k => o[k] !== undefined).map(k => [k, o[k]]))
  const extra = o => {
    if (chance(0.25)) o.comment = comment()
    if (chance(0.08)) o.alert_message = pick(['"m"', '"at " + str.tostring(close)'])
    if (chance(0.05)) o.disable_alert = pick(['true', 'false', 'close > open'])
  }

  // An order waiting under an id cannot turn round: mostly one direction each.
  const sides = new Map()
  const sideOf = on => {
    if (chance(0.03)) return side()
    if (!sides.has(on)) sides.set(on, on === '"L"' ? LONG : on === '"S"' ? SHORT : pick([LONG, SHORT]))
    return sides.get(on)
  }

  const placed = (f, form) => {
    const o = {}, on = f === 'entry' ? entryId() : pick([entryId, () => '"O"', () => '"O" + str.tostring(bar_index % 4)'])()
    if (!ids.includes(on)) ids.push(on)
    let direction = ['market', 'reverse'].includes(form) && chance(0.4) ? side() : sideOf(on)
    switch (form) {
      case 'limit': o.limit = near(pick([-1, -1, 1])); break
      case 'stop': o.stop = near(pick([1, 1, -1])); break
      case 'both': o.limit = near(); o.stop = near(); break
      case 'na': o.limit = pick(['na', 'close > open ? low : na', 'close[5]']); o.stop = pick([undefined, 'na', 'close < open ? high : na']); break
      case 'sized': o.qty = size(); break
      case 'reverse': if (chance(0.4)) direction = `strategy.position_size > 0 ? ${SHORT} : ${LONG}`; o.qty = pick([undefined, '1', '3']); break
      case 'pyramid': settings.set('pyramiding', pick([1, 2, 5, 10])); break
      case 'same': o.qty = '1'; break
      case 'oca': case 'reduce': case 'none':
        o.oca_name = pick(['"g"', '"g"', '"h"', '"g" + str.tostring(bar_index % 2)', '""']); o.oca_type = form === 'reduce' ? 'strategy.oca.reduce' : form === 'none' ? pick(['strategy.oca.none', undefined]) : pick(['strategy.oca.cancel', 'strategy.oca.cancel', 'strategy.oca.none'])
        if (chance(0.7)) o[pick(['limit', 'stop'])] = near()
        if (chance(0.6)) o.qty = pick(['1', '2', '5'])
        break
      case 'zero': o.qty = pick(['strategy.position_size == 0 ? 1 : math.abs(strategy.position_size)', 'na', 'close > open ? 1 : na']); break
      case 'text': o.comment = comment(); o.alert_message = '"m"'; break
    }
    if (!o.qty && chance(0.25)) o.qty = size()
    extra(o)
    return `strategy.${f}(${args([on, direction], sorted(o, ORDER), ORDER)})`
  }
  const exits = form => {
    const o = {}, points = () => pick(['10', '50', '200', '3', '1000', 'close / syminfo.mintick * 0.02', 'na']), from = known()
    if (chance(0.75)) o.from_entry = from
    switch (form) {
      case 'bracket': o.profit = points(); o.loss = points(); break
      case 'prices': o.limit = near(1); o.stop = near(-1); break
      case 'mixed': o.profit = points(); o.limit = near(); o.loss = points(); o.stop = near(); break
      case 'trail': o.trail_points = points(); o.trail_offset = pick(['0', '5', '20', '100', 'close / syminfo.mintick * 0.01']); break
      case 'trailprice': o.trail_price = near(1); o.trail_offset = pick(['1', '10', '60']); break
      case 'part': o.qty = pick(['1', '0.5', '2', '100']); o.limit = near(); break
      case 'percent': o.qty_percent = pick(['50', '33.3', '100', '10']); o.loss = points(); o.profit = points(); break
      case 'all': o.from_entry = pick([undefined, '""', 'na']); o.stop = near(-1); break
      case 'unknown': o.from_entry = '"nothing"'; o.stop = near(); break
      case 'na': o.limit = pick(['na', 'close > open ? high : na']); o.stop = pick(['na', 'close < open ? low : na']); break
      case 'two': o.qty_percent = '50'; o.profit = points(); break
      case 'oca': o.oca_name = pick(['"g"', '"x"']); o.limit = near(); o.stop = near(); break
      case 'comments': o.profit = points(); o.loss = points(); o.trail_points = points(); o.trail_offset = '10'; for (const k of ['comment', 'comment_profit', 'comment_loss', 'comment_trailing']) if (chance(0.7)) o[k] = comment(); break
      case 'everything': o.qty = size(); o.qty_percent = '40'; o.profit = points(); o.limit = near(1); o.loss = points(); o.stop = near(-1); o.trail_price = near(1); o.trail_points = points(); o.trail_offset = '15'; o.oca_name = '"g"'; o.comment_loss = '"sl"'; o.alert_profit = '"p"'; o.alert_loss = '"l"'; o.alert_trailing = '"t"'; break
    }
    extra(o)
    // One more exit on every bar is as slow as it gets, in both engines.
    const on = pick(['"X"', '"X"', '"Y"', /bar_index\)$/.test(from) ? '"X"' : from]), first = `strategy.exit(${args([on], sorted(o, EXIT), EXIT)})`
    return form === 'two' ? `${first}\nstrategy.exit("Z", ${args([from], {limit: near(1), stop: near(-1)}, [])})` : first
  }
  const CLOSE = ['comment', 'qty', 'qty_percent', 'alert_message', 'immediately', 'disable_alert']
  const closes = form => {
    const o = {}
    if (form === 'part') o.qty = pick(['1', '0.5', '2', '1000', 'na'])
    if (form === 'percent') o.qty_percent = pick(['50', '25', '100', 'na'])
    if (form === 'now' || form === 'allnow') o.immediately = pick(['true', 'true', 'close > open'])
    if (form === 'comment') o.comment = comment()
    extra(o)
    if (form.startsWith('all')) return `strategy.close_all(${args([], sorted({comment: o.comment, immediately: o.immediately, alert_message: o.alert_message}, ['comment', 'alert_message', 'immediately']), [])})`
    return `strategy.close(${args([form === 'unknown' ? '"nothing"' : known()], sorted(o, CLOSE), CLOSE)})`
  }
  const any = subject => {
    const form = pick(FORMS[subject])
    tag(subject, form)
    return subject === 'exit' ? exits(form) : subject === 'close' ? closes(form) : subject === 'cancel' ? cancels(form) : placed(subject, form)
  }
  const cancels = form => form === 'all' ? 'strategy.cancel_all()' : `strategy.cancel(${form === 'id' ? pick(ids.length ? [...ids, '"X"', '"O"'] : ['"L"']) : '"nothing"'})`
  const act = (text, bare = false) => bare || chance(0.12) ? say(text) : say(`if ${when()}\n${indented(text)}`)
  const usual = () => pick(['entry', 'entry', 'entry', 'order', 'exit', 'exit', 'close', 'cancel'])

  const value = () => 'strategy.' + pick(VALUES)
  const plainValue = () => 'strategy.' + pick(VALUES.filter(v => !/trades/.test(v) || /win|loss|even/.test(v)))
  const which = () => pick(['closedtrades', 'opentrades'])
  const at = kind => pick([`strategy.${kind} - 1`, '0', '1', 'bar_index % 3', `strategy.${kind} - 2`])
  const figure = (kind = which(), k = at(kind)) => `strategy.${kind}.${pick(kind === 'closedtrades' ? [...NUMBERS, ...CLOSED] : NUMBERS)}(${k})`
  const text = (kind = which(), k = at(kind)) => `strategy.${kind}.${pick(kind === 'closedtrades' ? [...TEXTS, ...CLOSED_TEXTS] : TEXTS)}(${k})`

  const make = {
    declared: declareOne,
    entry: form => { tag('entry', form); act(placed('entry', form)) },
    order: form => { tag('order', form); act(placed('order', form)) },
    exit: form => { if (!ids.length) act(placed('entry', 'market')); tag('exit', form); act(exits(form), chance(0.6)) },
    close: form => { if (!ids.length) act(placed('entry', 'market')); tag('close', form); act(closes(form)) },
    cancel: form => { act(placed('entry', pick(['limit', 'stop']))); tag('cancel', form); act(cancels(form)) },
    risk: form => {
      tag('risk', form)
      const alert = pick(['', '', ', alert_message = "m"']), type = pick(['strategy.cash', 'strategy.percent_of_equity'])
      rules.push({
        direction: `strategy.risk.allow_entry_in(strategy.direction.${pick(['long', 'short', 'all'])})`,
        days: `strategy.risk.max_cons_loss_days(${pick([1, 2, 3])}${alert})`,
        drawdown: `strategy.risk.max_drawdown(${pick(['value = ', ''])}${type.endsWith('cash') ? pick([50, 500, 5000]) : pick([1, 5, 20])}, ${pick(['type = ', ''])}${type}${alert})`.replace(/value = (\S+), strategy/, '$1, strategy'),
        orders: `strategy.risk.max_intraday_filled_orders(${pick([1, 2, 4])}${alert})`,
        loss: `strategy.risk.max_intraday_loss(${type.endsWith('cash') ? pick([20, 300]) : pick([1, 3])}, ${type}${alert})`,
        position: `strategy.risk.max_position_size(${pick(['1', '2', '5', '1.5'])})`,
      }[form])
      rules.forEach(r => out.push(r)); rules.length = 0
      act(any('entry'))
    },
    value: form => {
      tag('value', form)
      const e = value(), v = id('v')
      switch (form) {
        case 'plain': for (let k = 2 + int(4); k > 0; k--) plot(value()); break
        case 'history': say(`${v} = ${e}`); plot(pick([`${v}[1]`, `${plainValue()}[${1 + int(3)}]`, `${e === 'strategy.opentrades.capital_held' ? 'strategy.equity' : e}[1]`, `nz(${v}[2], -1)`])); break
        case 'na': plot(pick([`na(${e}) ? 1 : 0`, `nz(${e}, -7)`, `nz(${e})`])); break
        case 'function': say(`${v}f(x) =>\n    ${pick([`y = ${e}\n    y + x`, `strategy.equity[1] + x * ${plainValue()}`, `var float m = 0.0\n    m := math.max(m, nz(${e}))\n    m - x`])}`); plot(`${v}f(${pick(['1', 'close'])})`); if (chance(0.4)) plot(`${v}f(${plainValue()})`); break
        case 'ta': plot(pick([`ta.${pick(['sma', 'ema', 'highest', 'lowest'])}(${plainValue()}, ${2 + int(4)})`, `ta.change(${e})`, `ta.crossover(${plainValue()}, 0) ? 1 : 0`, `ta.cum(nz(${plainValue()}))`, `ta.valuewhen(${e} > 0, close, 0)`, `ta.barssince(${e} == 0)`])); break
        case 'operand': plot(pick([`${e} + ${value()}`, `math.max(${e}, ${value()})`, `math.abs(${e}) * 2`, `-${e}`, `math.round(${plainValue()}, 2)`, `close > open ? ${e} : ${value()}`, `${e} / ${value()}`])); break
        case 'block': say(`${v} = 0.0\nif ${when()}\n    ${v} := ${e}\nelse\n    ${v} := ${pick([`${plainValue()}[1]`, value()])}`); plot(v); break
        case 'text': say(`if ${when()}\n    log.info(${pick(['"{0}"', '"{0} {1}"'])}, ${e}, ${value()})\nlog.info(${pick([`str.tostring(${e})`, `str.tostring(${plainValue()}, "#.##")`, 'strategy.account_currency', 'strategy.position_entry_name'])})`); break
        case 'compare': say(`${v} = ${e} ${pick(['>', '<=', '==', '!='])} ${pick(['0', value()])}`); plot(`${v} ? 1 : 0`); break
        default: say(`var float ${v} = na\n${v} := math.max(nz(${v}), ${e})\nvar array<float> ${v}a = array.new<float>()\n${v}a.push(${plainValue()})`); plot(v); plot(`${v}a.${pick(['sum', 'max', 'last'])}()`)
      }
    },
    trade: form => {
      tag('trade', form)
      const kind = which(), v = id('t')
      switch (form) {
        case 'last': for (let k = 2 + int(3); k > 0; k--) plot(figure(kind, `strategy.${kind} - 1`)); break
        case 'first': plot(figure(kind, '0')); break
        case 'loop': say(`${v} = 0.0\nfor i = 0 to strategy.${kind} - 1\n    ${v} += nz(${figure(kind, 'i')})`); plot(v); break
        case 'text': say(`log.info(${text()} + "|" + ${text(kind, '0')})`); break
        case 'outside': plot(figure(kind, pick(['99', '-1', 'na', 'strategy.' + kind, '0.5']))); break
        case 'history': plot(`(${figure(kind)})[1]`); say(`${v} = ${figure(kind)}`); plot(`${v}[${1 + int(2)}]`); break
        case 'function': say(`${v}f(i) =>\n    ${pick([figure(kind, 'i'), `a = ${figure(kind, 'i')}\n    b = ${figure(kind, 'i - 1')}\n    nz(a) - nz(b)`])}`); plot(`${v}f(${at(kind)})`); break
        case 'nested': plot(`${figure(kind)} ${pick(['+', '-', '*'])} ${figure()}`); plot(`na(${figure()}) ? ${value()} : ${figure(kind)}`); break
        default: plot(`strategy.${kind}.${pick(NUMBERS)}()`)
      }
    },
    convert: form => { tag('convert', form); plot(form === 'quantity' ? `strategy.default_entry_qty(${near()})` : `strategy.convert_to_${form}(${pick(['close', '1000', value(), 'na'])})`) },
    place: form => {
      tag('place', form)
      const v = id('w'), a = any(usual()), b = any(usual())
      switch (form) {
        case 'function': say(`${v}(x) =>\n${indented(`if x > 0\n${indented(a)}`)}\n    ${pick([`nz(${value()})`, `${value()} + x`, 'x', plainValue() + '[1]'])}`); say(pick([`${v}(close - open)`, `${v}r = ${v}(close - close[1])`])); break
        case 'method': say(`method ${v}(float x, string s) =>\n${indented(a.replace(/strategy\.(entry|order)\([^,]+,/, 'strategy.$1(s,'))}\n    x`); say(`if ${when()}\n    close.${v}(${entryId()})`); break
        case 'for': say(`for i = 0 to ${1 + int(3)}\n${indented(`strategy.${pick(['order', 'entry'])}("F" + str.tostring(i), ${pick([LONG, SHORT])}, ${pick(['1', 'i + 1'])}, ${pick(['limit = close - i', 'stop = high + i', 'comment = str.tostring(i)'])})`)}`); if (chance(0.5)) say(`for [i, x] in array.from("F0", "F1")\n    strategy.${pick(['close', 'cancel'])}(x)`); break
        case 'while': say(`${v} = 0\nwhile ${v} < ${pick(['2', 'strategy.opentrades', 'math.min(3, strategy.closedtrades)'])}\n    ${v} += 1\n${indented(a)}`); plot(v); break
        case 'switch': say(`switch bar_index % 4\n    0 =>\n${indented(a, '        ')}\n    ${1 + int(3)} =>\n${indented(b, '        ')}`); break
        case 'arm': say(`${v} = if ${when()}\n${indented(a)}\n    ${value()}\nelse\n${indented(b)}\n    0`.replace(/= (if [^\n]*)/, (_, t) => `= ${t}`)); plot(v); break
        case 'twice': say(`${v}(string s, int d) =>\n    strategy.entry(s, d > 0 ? ${LONG} : ${SHORT}, ${pick(['1', 'math.abs(d)'])})\n    strategy.exit("x" + s, s, ${pick(['profit = 30, loss = 20', 'stop = low - 1'])})\n    d`); say(`if ${when()}\n    ${v}("L", 1)\nif ${when()}\n    ${v}("S", -2)`); break
        case 'once': say(`if bar_index == ${1 + int(9)}\n${indented(a)}\nif barstate.islast\n${indented(b)}`); break
        case 'lazy': say(`if ${when()} ${pick(['and', 'or'])} ${value()} > ${pick([0, 1, 1000000])}\n${indented(a)}\nelse if ${figure()} > 0\n${indented(b)}`); break
        default: say(`var ${v} = 0.0\nif strategy.${pick(['closedtrades', 'opentrades', 'wintrades'])} > strategy.${pick(['closedtrades', 'opentrades'])}[1]\n    ${v} := ${value()}\n${indented(a)}`); plot(v)
      }
    },
    request: form => {
      tag('request', form)
      const v = id('r'), of = pick(['syminfo.tickerid', 'syminfo.tickerid', '"TWSE:2317"']), frame = pick(['"D"', '"W"', '"60"', '""']), options = pick(['', '', ', barmerge.gaps_on', ', lookahead = barmerge.lookahead_on', ', calc_bars_count = 9'])
      switch (form) {
        case 'value': say(`${v} = request.security(${of}, ${frame}, ${pick([`nz(${plainValue()})`, `${plainValue()} + close`, `${plainValue()}[1]`, chance(0.1) ? plainValue() : 'close * strategy.position_size', `ta.sma(${plainValue()}, 2)`])}${options})`); plot(v); break
        case 'function': say(`${v}f() =>\n${indented(any('entry'))}\n    ${plainValue()} + 1\n${v} = request.security(${of}, ${frame}, ${v}f()${options})`); plot(v); if (chance(0.5)) plot(`${v}f()`); break
        case 'orders': act(any(usual())); say(`${v} = request.security(${of}, ${frame}, strategy.position_size * close${options})`); act(any(usual())); plot(v); break
        case 'tuple': say(`[${v}a, ${v}b] = request.security(${of}, ${frame}, [${plainValue()}, ${pick([plainValue(), 'close'])}]${options})`); plot(`${v}a`); plot(`${v}b`); break
        case 'lower': say(`${v} = request.security_lower_tf(syminfo.tickerid, "${pick([10, 30])}", ${pick([`nz(${plainValue()})`, 'close', 'strategy.position_size + close'])}, ignore_invalid_timeframe = true)`); plot(`na(${v}) ? na : ${v}.size() > 0 ? ${v}.last() : -1`); break
        case 'trade': say(`${v} = request.security(${of}, ${frame}, ${figure()}${options})`); plot(v); break
        default: say(`${v} = request.security(${of}, ${frame}, ${pick(['strategy.convert_to_account(close)', 'strategy.default_entry_qty(close)', 'syminfo.pointvalue + strategy.initial_capital'])}${options})`); plot(v)
      }
    },
    // What a calculation on a fill leaves behind and what it puts back.
    again: form => {
      tag('again', form)
      settings.set('calc_on_order_fills', 'true')
      const v = id('a'), test = pick(['strategy.position_size > 0', 'strategy.position_size != 0', 'strategy.opentrades > 0', 'strategy.position_size != strategy.position_size[1]', 'close > open', 'strategy.closedtrades % 2 == 0']), x = pick(['close', plainValue(), 'strategy.position_size + close', 'bar_index'])
      switch (form) {
        case 'count': say(`var ${v} = 0\n${v} += 1\nvar float ${v}b = na\nif ${test}\n    ${v}b := nz(${v}b) + ${x}`); plot(v); plot(`${v}b`); break
        case 'varip': say(`varip int ${v} = 0\n${v} += 1\nif ${test}\n    varip float k = 0.5\n    k += 1\n    ${v} += int(k)`); plot(v); break
        case 'array': say(`var ${v} = array.new<float>()\nif ${test}\n    ${v}.${pick(['push', 'unshift'])}(${x})\nif ${v}.size() > ${2 + int(5)}\n    ${v}.${pick(['shift', 'pop', 'clear'])}()`); plot(`${v}.sum()`); plot(`${v}.size()`); break
        case 'map': say(`var ${v} = map.new<int, float>()\nif ${test}\n    ${v}.put(bar_index % 5, ${x})\nelse if ${v}.size() > 2\n    ${v}.remove(bar_index % 3)`); plot(`${v}.size()`); plot(`${v}.get(1)`); break
        case 'matrix': say(`var ${v} = matrix.new<float>(2, 2, 0)\nif ${test}\n    ${v}.set(bar_index % 2, ${int(2)}, ${x})${pick(['', `\nif bar_index % 9 == 8\n    ${v}.add_row(0, array.from(1.0, ${x}))`])}`); plot(`${v}.avg()`); plot(`${v}.rows()`); break
        case 'object': say(`type ${v}T\n    float a = 0\n    int n = 0\nvar ${v} = ${v}T.new()\n${v}.n += 1\nif ${test}\n    ${v}.a := ${x}`); plot(`${v}.a + ${v}.n`); if (chance(0.4)) say(`if bar_index % 4 == 3\n    ${v} := ${pick([`${v}.copy()`, `${v}T.new(1, ${v}.n)`])}`); break
        case 'nested': say(`type ${v}T\n    array<float> a\n    float k = 0\nvar ${v} = array.new<${v}T>()\nif ${test}\n    ${v}.push(${v}T.new(array.new<float>(1, ${x})))\nif ${v}.size() > 0\n    q = ${v}.last()\n    q.a.push(q.k)\n    q.k += 1`); plot(`${v}.size() > 0 ? ${v}.last().k + ${v}.last().a.size() : -1`); break
        case 'label': say(`var label ${v} = na\nif ${test}\n    ${v} := label.new(bar_index, high, str.tostring(${x}))\nelse if not na(${v})\n    ${v}.${pick(['set_text(str.tostring(strategy.equity))', 'set_y(low)', 'delete()'])}`); break
        case 'line': say(`var ${v} = line.new(bar_index, close, bar_index + 1, close)\n${v}.set_x2(bar_index)\nif ${test}\n    ${pick(['line', 'box'])}.new(bar_index - 1, high, bar_index, low)`); break
        case 'fillbetween': say(`var ${v}a = line.new(0, 1, 1, 2)\nvar ${v}b = line.new(0, 2, 1, 4)\nif ${test}\n    linefill.new(${v}a, ${v}b, close > open ? color.red : color.blue)${pick(['', `\nif bar_index % 6 == 5\n    ${v}a := line.new(bar_index, 1, bar_index + 1, 2)`])}`); break
        case 'ta': say(`${v} = ${pick([`ta.cum(${x})`, `ta.sma(${x}, 3)`, `ta.ema(${x}, 4)`, `ta.rsi(${x}, 3)`, `ta.barssince(${test})`, `ta.valuewhen(${test}, ${x}, ${int(2)})`, `ta.highest(${x}, 4)`, `ta.crossover(${x}, close[1]) ? 1 : 0`, `ta.rising(${x}, 2) ? 1 : 0`, `ta.falling(${x}, 2) ? 1 : 0`, `ta.percentrank(${x}, 5)`, `ta.percentile_nearest_rank(${x}, 5, 50)`, `ta.percentile_linear_interpolation(${x}, 4, 40)`, `ta.median(${x}, 4)`, `ta.change(${x})`, `ta.rma(${x}, 3)`, `ta.stdev(${x}, 4)`, `ta.linreg(${x}, 4, 0)`, `ta.vwma(${x}, 3)`, `ta.wma(${x}, 3)`, `ta.pivothigh(${x}, 1, 1)`, `ta.mode(${x}, 4)`, `ta.atr(3)`, `ta.obv`, `fixnan(${test} ? ${x} : na)`, `math.sum(${x}, 3)`, `ta.macd(${x}, 2, 4, 2)`, `ta.sar(0.02, 0.02, 0.2)`, `ta.vwap(close)`, `ta.cog(${x}, 3)`, `ta.swma(${x})`, `ta.hma(${x}, 4)`, `ta.lowestbars(${x}, 4)`, `ta.correlation(${x}, close, 4)`, `ta.tsi(${x}, 2, 3)`, `ta.cmo(${x}, 3)`, `ta.mfi(close, 3)`, `ta.nvi`, `ta.supertrend(2, 3)`, `ta.dmi(2, 3)`, `ta.max(${x})`, `ta.min(${x})`, `ta.range(${x}, 3)`, `ta.variance(${x}, 3)`, `ta.dev(${x}, 3)`, `ta.stoch(close, high, low, 3)`, `ta.wpr(3)`, `ta.cci(${x}, 3)`, `ta.bb(${x}, 3, 2)`, `ta.kc(close, 3, 2)`, `ta.kcw(close, 3, 2)`, `ta.bbw(${x}, 3, 2)`, `ta.alma(${x}, 3, 0.85, 6)`, `ta.mom(${x}, 2)`, `ta.roc(${x}, 2)`])}`.replace(new RegExp(`^(${v}) = (ta\\.(?:macd|bb|kc|dmi)\\()`), `[$1, ${v}m, ${v}n] = $2`).replace(new RegExp(`^(${v}) = (ta\\.supertrend\\()`), `[$1, ${v}m] = $2`)); plot(v); break
        case 'tacase': say(`${v} = 0.0\nif ${test}\n    ${v} := ${pick([`ta.cum(${x})`, `ta.sma(${x}, 3)`, `ta.ema(${x}, 3)`, `ta.crossover(${x}, close[1]) ? 2 : 1`, `ta.rising(${x}, 2) ? 2 : 1`, `ta.percentrank(${x}, 3)`, `ta.percentile_nearest_rank(${x}, 3, 50)`, `ta.highest(${x}, 3)`, `ta.change(${x})`, `ta.valuewhen(close > open, ${x}, 0)`, `ta.barssince(close > open)`, `ta.rsi(${x}, 2)`, `math.sum(${x}, 2)`])}`); plot(v); break
        case 'function': say(`${v}(k) =>\n    var c = 0\n    c += 1\n    m = 0.0\n    if ${test}\n        m := ta.sma(k, 2) + c\n    c + nz(m[1])`); plot(`${v}(${x})`); if (chance(0.6)) say(`if ${test}\n    ${v}(1)`); break
        case 'switch': say(`${v} = switch\n    ${test} => ${x}\n    => strategy.netprofit\nvar ${v}b = 0.0\n${v}b := ${v} > 0 ? ${v}b + 1 : nz(${v}[1])`); plot(`${v}b`); break
        case 'once': say(`var ${v} = 0\nif ${test}\n    var int w = bar_index\n    ${v} := w`); plot(v); break
        case 'plot': say(`plotshape(${test}, "p${v}", shape.circle, location.abovebar, text = "x")\nbgcolor(${test} ? color.new(color.green, 80) : na)\nalertcondition(${test}, "c${v}", "m")`); break
        case 'orders': say(`if strategy.position_size > 0 and strategy.opentrades < 3\n    strategy.${pick(['entry', 'order'])}("again", ${pick([LONG, SHORT])}, 1${pick(['', ', limit = strategy.position_avg_price', ', stop = strategy.opentrades.entry_price(strategy.opentrades - 1) * 1.01'])})\nstrategy.exit("ax", ${pick(['"L"', '"again"', '""'])}, ${pick(['profit = 5, loss = 5', 'stop = strategy.position_avg_price * 0.98', 'trail_points = 3, trail_offset = 2'])})${pick(['', '\nif strategy.closedtrades > strategy.closedtrades[1]\n    strategy.close_all(immediately = true)'])}`); break
        case 'log': say(`log.info("{0}|{1}|{2}", strategy.position_size, strategy.openprofit, ${x})`); break
        case 'loop': say(`var ${v} = 0.0\nfor i = 0 to strategy.opentrades\n    ${v} += ta.cum(i) + ${pick(['strategy.opentrades.profit(i)', 'ta.change(close)', 'strategy.equity'])}`); plot(v); break
        default: say(`${v} = strategy.position_size\n${v}b = ${v} != ${v}[1] ? ${x} : nz(${v}[2])`); plot(`${v}b`); plot('strategy.position_size[1]')
      }
    },
    // The counts of trades, objects that act as numbers.
    count: form => {
      tag('count', form)
      // A pattern that writes a whole number without decimals: JavaScript has an
      // object there and prints its text, whatever the pattern (DESIGN.md §4 T216).
      const kind = `strategy.${which()}`, v = id('k'), pattern = pick(['"#.##"', '"#"', '"#.#"'])
      switch (form) {
        case 'format': say(`${v} = ${kind}\nlog.info(${pick([`str.tostring(${v}, ${pattern})`, `str.tostring(${kind}, ${pattern})`, `str.tostring(${kind}[1], ${pattern})`, `str.tostring(${v}[1], ${pattern})`, `str.tostring(nz(${v}), ${pattern})`, `str.format("{0}|{1,number,#.##}", ${v}, ${kind})`, `"{0}|{1,number,#.#}", ${v}, ${kind}`, `str.tostring(close > open ? ${v} : ${v}, ${pattern})`])})`); break
        case 'joined': say(`${v} = close > open ? ${kind} : ${pick(['1', '0.5', 'na', kind, 'nz(' + kind + ')'])}\nlog.info(str.tostring(${v}${pick(['', '', ', ' + pattern])}))`); plot(v); break
        case 'assigned': say(`var ${v} = 0\nif ${kind} > ${v}\n    ${v} := ${kind}\n    label.new(bar_index, close, str.tostring(${v}${pick(['', '', ', ' + pattern])}))`); plot(v); plot(`${v}[1] + 1`); break
        case 'passed': say(`${v}f(x) => str.tostring(x, ${pattern})\n${v} = ${kind}\nlog.info(${v}f(${pick([v, kind, `${v}[1]`, `${kind}[1]`, `nz(${v})`, `${v} + 1`])}))`); break
        case 'returned': say(`${v}f() =>\n    k = ${kind}\n    ${pick(['k', '[k, 1]'])}`.replace(/\[k, 1\]$/, 'k')); say(`${v} = ${v}f()\nlog.info(str.tostring(${pick([v, `${v}f()`])}, ${pattern}))`); plot(`${v} * 2`); break
        case 'window': say(`${v} = ${kind}`); plot(pick([`ta.change(${v})`, `ta.valuewhen(${v} > 1, ${v}, 0)`, `ta.sma(${kind}, 3)`, `ta.sma(${v} + 0, 3)`, `ta.crossover(${v}, 2) ? 1 : 0`, `ta.rising(${v}, 1) ? 1 : 0`, `math.sum(${v} * 1, 3)`, `ta.highest(${kind}, 4)`])); break
        case 'bound': say(`${v} = ${kind}\n${v}s = 0\nfor i = 0 to ${pick([`math.min(${v}, 9)`, `math.min(${kind}, 9)`, `${v} % 5`, `math.min(${v}, 3)`])}\n    ${v}s += i\nwhile ${v}s > ${pick([v, kind])}\n    ${v}s -= 1`); plot(`${v}s`); plot(`close[${pick([v, `math.min(${kind}, 4)`, kind])}]`); break
        default: say(`${v} = request.security(syminfo.tickerid, ${pick(['"D"', '"W"'])}, ${kind}${chance(0.1) ? '' : ' + 1'})\nlog.info(str.tostring(${v}${pick(['', ', "0.0"'])}))`); plot(v)
      }
    },
    shown: form => {
      tag('shown', form)
      const v = id('s')
      switch (form) {
        case 'label': say(`if ${pick([when(), 'strategy.closedtrades != strategy.closedtrades[1]', 'barstate.islast'])}\n    label.new(bar_index, ${pick(['high', 'strategy.position_avg_price', figure()])}, str.tostring(${value()}) + ${text()})`); break
        case 'log': say(`log.${pick(['info', 'warning'])}(${pick(['"{0,number,#.##}"', '"{0}"'])}, ${plainValue()})`); break
        case 'alert': say(`if ${when()}\n    alert("p " + str.tostring(${value()}), alert.freq_once_per_bar)\nalertcondition(${value()} > 0, "a", "m")`); break
        case 'mark': say(`plotshape(${value()} > 0, "m${v}")\nbgcolor(strategy.position_size > 0 ? color.green : strategy.position_size < 0 ? color.red : na)\nhline(${pick(['0', '10'])})`); break
        default: say(`var table ${v} = table.new(position.top_right, 2, 2)\nif barstate.islast\n    table.cell(${v}, 0, 0, str.tostring(${value()}))\n    table.cell(${v}, 1, 1, str.tostring(${plainValue()}, "#.##") + strategy.account_currency)`)
      }
    },
  }
  if (chance(0.6)) settings.set('pyramiding', pick([0, 1, 2, 3, 5]))
  for (const form of FORMS.declared) if (chance(0.13)) declareOne(form)
  const turn = Math.floor(index / 5) * 4 + index % 5
  const declaration = () => {
    if (chance(0.06)) settings.set('calc_on_order_fills', 'true')
    const all = [...settings].map(([k, v]) => `${k} = ${v}`)
    if (chance(0.3)) all.reverse()
    return `strategy("t"${all.length ? ', ' + all.join(', ') : ''})`
  }
  const more = () => { for (let k = 1 + int(3); k > 0; k--) { const s = usual(); make[s](pick(FORMS[s])) } }
  if (index % 5 === 4) {
    // Another generator's script as a strategy, with orders among its statements.
    const k = Math.floor(index / 5), base = [first, positions, drawings][k % 3](rnd, k), lines = base.split('\n'), head = lines.findIndex(l => /^\s*indicator\(/.test(l))
    if (head >= 0 && /^\s*indicator\("[^"]*"\)/.test(lines[head]) && !/^\s*(import|library)\b/m.test(base)) {
      tag('mixed', ['m3a', 'm3b', 'm4a'][k % 3])
      make.entry(pick(FORMS.entry)); more()
      const ahead = out.splice(0)
      for (let j = 3; j > 0; j--) { const s = pick(['value', 'trade', 'place', 'request', 'shown', 'exit', 'close', 'count']); make[s](pick(FORMS[s])) }
      const body = lines.slice(head + 1).map(l => chance(0.2) ? l.replace(/(request\.security\([^,\n]+, "?[0-9DWM]+"?, )(close|open|high|low|hl2)\b/, (_, a, b) => { tag('mixed', 'operand'); return `${a}${b} + ${plainValue()}` }) : l)
      return [...lines.slice(0, head), declaration(), ...ahead, ...body, ...out, ...plots.map(e => `plot(${e})`)].join('\n').replace(/\n+$/, '\n') + '\n'
    }
  }
  // Two of the subjects have the most forms to go wrong.
  const subject = index % 10 === 3 ? 'again' : index % 20 === 8 ? 'count' : TURN[turn % TURN.length], forms = FORMS[subject]
  if (chance(0.15)) { const form = pick(FORMS.risk); make.risk(form) }
  make.entry(pick(FORMS.entry))
  if (chance(0.5)) more()
  make[subject](subject === 'again' || subject === 'count' ? pick(forms) : forms[Math.floor(turn / TURN.length) % forms.length])
  more()
  for (let k = 1 + int(3); k > 0; k--) { const s = pick(['value', 'value', 'trade', 'trade', 'place', 'convert', 'shown', 'request', 'count', ...settings.get('calc_on_order_fills') === 'true' ? ['again', 'again', 'again'] : []]); make[s](pick(FORMS[s])) }
  return ['//@version=6', declaration(), ...out, 'plot(strategy.equity)', ...plots.map(e => `plot(${e})`)].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const seed = +(args[0] ?? 1), count = +(args[1] ?? (stats ? 2000 : 3))
  const seen = new Map()
  const add = k => seen.set(k, (seen.get(k) ?? 0) + 1)
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 100003 + i), i)
    if (!stats) { console.log(`// ---- ${i}\n${script}`); continue }
    for (const [subject, form] of tags(script)) if (FORMS[subject] || subject === 'mixed') add(`${subject} ${form}`)
    // The settings, the arguments and the values each script has.
    const code = script.replace(/^\s*\/\/.*$/gm, '')
    for (const [, k] of (/^strategy\((.*)\)$/m.exec(code)?.[1] ?? '').matchAll(/(\w+) = /g)) add(`  setting ${k}`)
    for (const k of new Set([...code.matchAll(/strategy\.((?:\w+\.)*\w+)/g)].map(m => m[1]))) add(`  member ${k}`)
    for (const k of new Set([...code.matchAll(/strategy\.(entry|order|exit|close|close_all)\(([^\n]*)\)/g)].flatMap(m => [...m[2].matchAll(/(\w+) ?= ?(na\b)?/g)].map(a => `${m[1]}(${a[1]}${a[2] ? ' = na' : ''})`)))) add(`  argument ${k}`)
  }
  if (stats) for (const [k, n] of [...seen].sort()) console.log(`${k}: ${n}`)
}
