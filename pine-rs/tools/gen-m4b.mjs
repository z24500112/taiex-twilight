// SPDX-License-Identifier: AGPL-3.0-only
//
// Scripts with the requests of data (DESIGN-M3.md §M16): `request.financial()`,
// `dividends()`, `earnings()`, `splits()`, `economic()`, `currency_rate()`,
// `quandl()`, `seed()`, `dividends.future_*` and `earnings.future_*`,
// `currency =` of `request.security()` and `request.security_lower_tf()`, the
// tickers `FUND:` and `ECONOMICS:`; where they stand (functions, blocks, loops,
// lazy operands, operands of other requests), what is done with them, what is
// asked for because of what another one gave.
//
// Even scripts take one of these in turn as their subject, with others along.
// Odd ones are scripts of the earlier generators with requests of data put in.
//
// Each choice leaves a line `//@ <subject> <form> <detail>`; --stats counts them.
//
//   node pine-rs/tools/gen-m4b.mjs [seed] [count]            print scripts
//   node pine-rs/tools/gen-m4b.mjs --stats [seed] [count]    how often each form occurs
//   node pine-rs/tools/fuzz-m3.mjs --generator gen-m4b.mjs --count 2000 --seed 1
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {generateScript as first} from './gen-m3a.mjs'
import {generateScript as positions} from './gen-m3b.mjs'
import {generateScript as rules} from './gen-m3c.mjs'
import {generateScript as dense} from './gen-m3c-dense.mjs'
import {generateScript as tickers} from './gen-m3d.mjs'
import {generateScript as drawings} from './gen-m4a.mjs'

const STOCKS = ['syminfo.tickerid', 'syminfo.tickerid', '"TWSE:2317"', '"TPEX:6488"', '"TWSE:1101"', '"TWSE:1216"', '"TWSE:2454"', '"TWSE:3008"', '"tpex:5483"', '"TWSE:DENSE1"', '"TWSE:NULLS1"', '"TWSE:OUTSIDE1"', '"TWSE:FIRST1"', '"TWSE:EMPTY1"', '"TWSE:USD1"', '""', 'na']
const BAD = ['"TWSE:E404"', '"TWSE:E422"', '"TWSE:E500"', '"2330"', '"a b"']
const IDS = ['TOTAL_REVENUE', 'NET_INCOME', 'EARNINGS_PER_SHARE_BASIC', 'GROSS_MARGIN', 'CURRENT_RATIO', 'TOTAL_SHARES_OUTSTANDING', 'DENSE_INCOME', 'DENSE_MARGIN', 'DENSE_RATIO', 'NULLS_INCOME', 'OUTSIDE_INCOME', 'FIRST_INCOME', 'EMPTY_INCOME', 'USD_CASH', 'NET_MARGIN', 'REVENUE_ONE_YEAR_GROWTH', 'BOOK_VALUE_PER_SHARE']
const BADID = ['INCOME_E404', 'INCOME_E422', 'INCOME_E500', 'ODD_THING', 'BARE_THING']
const PERIODS = ['"FQ"', '"FQ"', '"FY"', '"TTM"', '"FH"', '"D"'], CODES = ['"USD"', 'currency.USD', 'currency.TWD', 'currency.JPY', '"eur"', 'currency.NONE', 'currency.KWD', '"ZZZ"', 'syminfo.currency']
const FRAMES = ['"D"', '"W"', '"M"', '"60"', '"240"', '"3D"', '""', '"30"', '"2W"']
const FIELDS = {dividends: ['dividends.gross', 'dividends.net', 'na', '""', '"net"'], earnings: ['earnings.actual', 'earnings.estimate', 'earnings.standardized', '"actual"'], splits: ['splits.numerator', 'splits.denominator']}
const NEXT = ['dividends.future_amount', 'dividends.future_ex_date', 'dividends.future_pay_date', 'earnings.future_eps', 'earnings.future_revenue', 'earnings.future_time', 'earnings.future_period_end_time']
const FORMS = {
  financial: ['plain', 'gaps', 'ignore', 'currency', 'computed', 'bad', 'named', 'all'],
  corporate: ['dividends', 'earnings', 'splits'],
  rate: ['plain', 'own', 'same', 'none', 'ignore', 'unknown'],
  economic: ['plain', 'gaps', 'unknown', 'quandl'],
  next: ['value', 'argument', 'history', 'inside'],
  priced: ['same', 'other', 'inside', 'tuple', 'lower', 'with_rate', 'symbol', 'computed', 'adjusted'],
  source: ['fund', 'economics', 'gaps', 'inside', 'series', 'unknown'],
  inside: ['operand', 'function', 'mixed', 'lower', 'twice', 'ignored', 'count'],
  place: ['function', 'twice', 'if', 'elseif', 'for', 'bound', 'while', 'switch', 'lazy', 'and', 'history', 'argument', 'ta', 'array', 'object', 'forin', 'var', 'once', 'tuple'],
  led: ['na', 'value', 'later', 'symbol', 'last'],
  much: ['loop', 'calls', 'same'],
  unread: ['plain', 'function', 'bad', 'write'],
  seed: ['plain', 'average', 'unknown', 'ignored', 'count', 'tuple'],
}
const TURN = Object.keys(FORMS)

export const tags = script => [...script.matchAll(/^\s*\/\/@ (\S+) (\S+) (\S+)/gm)].map(m => m.slice(1))

export function generateScript(rnd, index) {
  const int = n => Math.floor(rnd() * n), pick = list => list[int(list.length)], chance = p => rnd() < p
  const out = [], plots = []
  let n = 0, declared = ''
  const id = p => `${p}${++n}q`
  const say = text => out.push(...text.split('\n'))
  const tag = (subject, form, detail = '-') => out.push(`//@ ${subject} ${form} ${detail}`)
  const plot = e => { if (plots.length < 24) plots.push(e) }
  const indented = (text, by = '    ') => text.split('\n').map(l => l && by + l).join('\n')
  const gaps = () => pick(['barmerge.gaps_off', 'barmerge.gaps_on', 'barmerge.gaps_on']), look = () => pick(['barmerge.lookahead_off', 'barmerge.lookahead_on'])
  const stock = () => chance(0.04) ? pick(BAD) : pick(STOCKS), item = () => chance(0.04) ? pick(BADID) : pick(IDS)

  /** Arguments by place up to the last given one, or by name in any order. */
  const call = (name, required, optional) => {
    const given = Object.entries(optional).filter(([, v]) => v !== undefined)
    if (chance(0.45)) {
      const all = Object.entries(optional), last = all.findLastIndex(([, v]) => v !== undefined), defaults = {gaps: 'barmerge.gaps_off', lookahead: 'barmerge.lookahead_off', ignore_invalid_symbol: 'false', currency: 'currency.NONE'}
      return `request.${name}(${[...Object.values(required), ...all.slice(0, last + 1).map(([k, v]) => v ?? defaults[k])].join(', ')})`
    }
    const named = given.map(([k, v]) => `${k} = ${v}`)
    if (chance(0.3)) named.reverse()
    if (chance(0.15)) return `request.${name}(${[...named, ...Object.entries(required).map(([k, v]) => `${k} = ${v}`)].join(', ')})`
    return `request.${name}(${[...Object.values(required), ...named].join(', ')})`
  }
  const financial = (form = pick(FORMS.financial), symbol = stock()) => {
    const o = {gaps: undefined, ignore_invalid_symbol: undefined, currency: undefined}
    let field = `"${item()}"`, period = pick(PERIODS)
    if (form === 'gaps' || form === 'all' || chance(0.3)) o.gaps = gaps()
    if (form === 'ignore' || form === 'all' || chance(0.4)) o.ignore_invalid_symbol = pick(['true', 'true', 'false', 'close > 0'])
    if (form === 'currency' || form === 'all') o.currency = pick(CODES)
    if (form === 'computed') field = pick([`"DENSE_" + (close > open ? "INCOME" : "RATIO")`, `bar_index < 9 ? "NET_INCOME" : "DENSE_X"`, `"NET_" + "INCOME"`])
    if (form === 'bad') field = `"${pick(BADID)}"`
    return call('financial', {symbol, financial_id: field, period}, o)
  }
  const corporate = (kind = pick(FORMS.corporate), symbol = stock()) => {
    const o = {gaps: chance(0.5) ? gaps() : undefined, lookahead: chance(0.5) ? look() : undefined, ignore_invalid_symbol: chance(0.4) ? 'true' : undefined}
    if (kind !== 'splits') o.currency = chance(0.2) ? pick(CODES) : undefined
    return call(kind, chance(0.15) && !Object.values(o).some(Boolean) ? {ticker: symbol} : {ticker: symbol, field: pick(FIELDS[kind])}, o)
  }
  const rate = (form = pick(['plain', 'plain', 'own', 'unknown'])) => ({
    plain: () => `request.currency_rate(${pick(['"USD"', '"JPY"', 'currency.EUR', '"cny"'])}, ${pick(['"TWD"', 'syminfo.currency', 'currency.KWD'])})`,
    own: () => `request.currency_rate(${pick(['syminfo.currency', '""', 'na'])}, ${pick(['"USD"', 'currency.JPY'])})`,
    same: () => `request.currency_rate(${pick(['"usd", "USD"', 'syminfo.currency, "TWD"', '"", syminfo.currency'])})`,
    none: () => `request.currency_rate(${pick(['"NONE", "USD"', '"USD", currency.NONE'])}${pick(['', ', true', ', ignore_invalid_currency = true'])})`,
    ignore: () => `request.currency_rate(${pick(['"E404"', '"E422"', '"USD"'])}, "TWD", ${pick(['true', 'close > 0'])})`,
    unknown: () => `request.currency_rate("ZZZ", ${pick(['"TWD"', '"USD"'])})`,
  })[form]()
  const economic = (form = pick(['plain', 'gaps'])) => ({
    plain: () => `request.economic(${pick(['"US"', '"TW"', '"us"'])}, ${pick(['"GDP"', '"CPI"', '"INTR"', '"dense"', '"NULLSX"', '"EMPTYX"', '"OUTSIDEX"'])})`,
    gaps: () => `request.economic("US", ${pick(['"GDP"', '"DENSE"', '"FIRSTX"'])}, ${pick(['', 'gaps = '])}${gaps()})`,
    unknown: () => `request.economic(${pick(['"XX", "GDP"', '"US", "E404"', '"TW", "E422"'])}${pick(['', ', ignore_invalid_symbol = true', ', barmerge.gaps_on, true'])})`,
    quandl: () => pick([`request.quandl("TEST/A"${pick(['', ', barmerge.gaps_on', ', barmerge.gaps_off, 2'])})`, `request.quandl("CFTC/X", ignore_invalid_symbol = true)`, 'request.quandl("CFTC/X", barmerge.gaps_off, 0)']),
  })[form]()
  /** Any request of data that gives a number. */
  const value = () => pick([financial, financial, corporate, corporate, rate, economic])()
  const good = () => pick([() => `request.financial(${pick(['syminfo.tickerid', '"TWSE:2317"', '"TPEX:6488"'])}, "${pick(IDS)}", ${pick(PERIODS)}${pick(['', ', barmerge.gaps_on'])})`,
    () => `request.${pick(['dividends', 'splits'])}(syminfo.tickerid${pick(['', ', gaps = barmerge.gaps_on', ', lookahead = barmerge.lookahead_on'])})`, () => `request.earnings("TWSE:2454", earnings.actual${pick(['', ', barmerge.gaps_on, barmerge.lookahead_on'])})`, rate, economic])()
  const more = e => pick([e, `nz(${e})`, `nz(${e}, -1) + close`, `${e} * 2`, `math.max(${e}, 3)`, `(${e})[1]`, `na(${e}) ? 1 : 2`])

  const make = {
    financial: form => { tag('financial', form); const v = id('f'); say(`${v} = ${financial(form)}`); plot(v); if (chance(0.4)) plot(`${v}[${1 + int(4)}]`) },
    corporate: form => { tag('corporate', form); const v = id('c'); say(`${v} = ${more(corporate(form))}`); plot(v) },
    rate: form => { tag('rate', form); plot(more(rate(form))) },
    economic: form => { tag('economic', form); const v = id('e'); say(`${v} = ${economic(form)}`); plot(v) },
    next: form => {
      tag('next', form)
      const e = pick(NEXT)
      if (form === 'value') { const v = id('x'); say(`${v} = ${e}`); plot(pick([v, `${v}[1]`, `${v} + 1`])) }
      if (form === 'argument') plot(pick([`nz(${e})`, `math.max(${e}, 1)`, `ta.sma(${e}, 2)`, `math.abs(${e} * 2)`, e]))
      if (form === 'history') plot(pick([`${e}[1]`, `nz(${e}[2], 4)`]))
      if (form === 'inside') plot(`request.security(${pick(['syminfo.tickerid', '"TWSE:2317"', '"TPEX:6488"'])}, ${pick(FRAMES)}, ${pick([e, `${e} + close`, `nz(${e}[1])`])}${pick(['', ', currency = "USD"'])})`)
    },
    priced: form => {
      const frame = pick(FRAMES), code = pick(CODES), options = pick(['', '', ', barmerge.gaps_on', ', lookahead = barmerge.lookahead_on', ', calc_bars_count = 7']), v = id('p')
      tag('priced', form, frame.replaceAll('"', '') || 'own')
      const of = {same: 'syminfo.tickerid', other: '"TWSE:2317"'}[form] ?? pick(['syminfo.tickerid', '"TWSE:2317"', '"TPEX:6488"'])
      const operand = pick(['close', 'hl2', 'close[1]', 'ta.sma(close, 3)', 'volume', 'ta.cum(high - low)', 'open * 2'])
      switch (form) {
        case 'inside': say(`${v} = request.security(${of}, ${pick(['"D"', '"W"'])}, ${pick([`request.security(${pick(['syminfo.tickerid', '""', '"TWSE:2330"'])}, ${pick(['"60"', '"D"'])}, ${operand}${pick(['', ', currency = currency.JPY'])}) + close`, `request.security_lower_tf(syminfo.tickerid, "60", close).size()`, `close * ${good()}`])}, currency = ${code})`); plot(v); break
        case 'tuple': say(`[${v}a, ${v}b] = request.security(${of}, ${frame}, [close, ${operand}]${options}, currency = ${code})`); plot(`${v}a + ${v}b`); break
        case 'lower': say(`${v} = request.security_lower_tf(${of}, ${pick(['"30"', '"60"', '"D"'])}, ${operand}, currency = ${code}, ignore_invalid_timeframe = true)`); plot(`na(${v}) ? na : ${v}.size() > 0 ? ${v}.sum() : -1`); break
        case 'with_rate': say(`${v}r = request.currency_rate("TWD", ${pick(['"USD"', '"JPY"'])})\n${v} = request.security(${of}, ${frame}, ${operand}${options}, currency = ${pick(['"USD"', '"JPY"'])})`); plot(`${v}r`); plot(v); if (chance(0.5)) out.push(...out.splice(-2).reverse()); break
        case 'symbol': say(`${v} = request.security(${of}, ${frame}, ${pick(['syminfo.currency', 'syminfo.tickerid', 'str.tostring(syminfo.mintick) + str.tostring(close, format.mintick)', 'str.tostring(syminfo.pricescale)'])}, currency = ${code})\nlog.info(${v})`); break
        case 'computed': say(`${v} = request.security(${of}, ${frame}, ${operand}, currency = ${pick(['close > open ? "USD" : "JPY"', 'bar_index < 5 ? "NONE" : "USD"', 'input.string("USD", "c")', 'na', '""'])})`); plot(v); break
        case 'adjusted': say(`${v} = request.security(${pick(['ticker.modify(syminfo.tickerid, adjustment = adjustment.splits)', 'ticker.heikinashi("TWSE:2317")', 'ticker.new("TWSE", "2317", session.extended)', '"={\\"currency-id\\":\\"USD\\",\\"symbol\\":\\"TWSE:2317\\"}"', 'ticker.renko("TWSE:2317", "Traditional", 2)'])}, ${pick(['"D"', '"W"', '"60"'])}, ${pick(['close', 'syminfo.tickerid == "" ? 0 : close + ta.cum(1)'])}, currency = ${code})`); plot(v); break
        default: say(`${v} = request.security(${of}, ${frame}, ${operand}${options}, currency = ${code})`); plot(v)
      }
    },
    source: form => {
      tag('source', form)
      const fund = `"FUND:${pick(['TWSE;2317', 'TPEX;6488', 'TWSE;2330'])};${pick(IDS)}_${pick(['FQ', 'FY', 'D'])}"`, series = `"ECONOMICS:${pick(['US', 'TW'])}${pick(['GDP', 'CPI', 'DENSE', 'NULLSX', 'EMPTYX'])}"`, any = pick([fund, series]), v = id('s')
      const operand = pick(['close', 'close[1]', 'ta.cum(1)', 'time', 'ta.sma(close, 2)', '[close, time_close]'])
      const options = form === 'gaps' ? `, barmerge.gaps_on${pick(['', ', barmerge.lookahead_on'])}` : pick(['', ', lookahead = barmerge.lookahead_on', ', calc_bars_count = 3', ', currency = "USD"'])
      const frame = form === 'economics' ? pick(['"D"', '"D"', '"1D"', '"W"']) : any === series && form !== 'fund' ? '"D"' : pick(['"D"', '"D"', '"W"', '"M"', '"60"'])
      const of = {fund, economics: series, unknown: pick(['"FUND:TWSE;2317;INCOME_E404_FQ"', '"ECONOMICS:XXGDP"', '"FUND:X"', '"ECONOMICS:"'])}[form] ?? any
      if (form === 'inside') { say(`${v} = request.security("TWSE:2317", ${pick(['"D"', '"W"'])}, request.security(${any}, "D", close${pick(['', ', barmerge.gaps_on'])}) + close)`); plot(v) }
      else if (form === 'series') { say(`${v} = request.security(bar_index % 7 < 4 ? ${fund} : ${series}, "D", close)`); plot(v) }
      else if (operand.startsWith('[')) { say(`[${v}a, ${v}b] = request.security(${of}, ${frame}, ${operand}${options}${form === 'unknown' ? pick(['', ', ignore_invalid_symbol = true']) : ''})`); plot(`${v}a`); plot(`${v}b`) }
      else { say(`${v} = request.security(${of}, ${frame}, ${operand}${options}${form === 'unknown' ? pick(['', ', ignore_invalid_symbol = true']) : ''})`); plot(v) }
    },
    inside: form => {
      const frame = pick(FRAMES), of = pick(['syminfo.tickerid', '"TWSE:2317"', '"TPEX:6488"']), options = pick(['', '', ', barmerge.gaps_on', ', lookahead = barmerge.lookahead_on']), v = id('i')
      tag('inside', form, frame.replaceAll('"', '') || 'own')
      const symbol = pick(['syminfo.tickerid', '""', '"TWSE:2454"']), data = pick([() => financial(undefined, symbol), () => corporate(undefined, symbol), rate, economic])()
      switch (form) {
        case 'operand': say(`${v} = request.security(${of}, ${frame}, ${pick([data, `${data} + close`, `nz(${data}) + ta.cum(1)`, `(${data})[1]`])}${options})`); plot(v); break
        case 'function': say(`${v}f(x) =>\n    ${pick(['var float k = 0.0\n    k += nz(' + data + ')\n    k + x', data + ' * x', 'y = ' + data + '\n    nz(y[1], x)'])}\n${v} = request.security(${of}, ${frame}, ${v}f(${pick(['close', '2'])})${options})`); plot(v); if (chance(0.5)) plot(`${v}f(1)`); break
        case 'mixed': say(`${v}d = ${data}\n${v} = request.security(${of}, ${frame}, ${v}d + ${pick(['close', value()])}${options})`); plot(v); plot(`${v}d`); break
        case 'lower': say(`${v} = request.security_lower_tf(${of}, ${pick(['"30"', '"60"'])}, ${data}, ignore_invalid_timeframe = true)`); plot(`na(${v}) ? na : ${v}.size() > 0 ? ${v}.last() : -1`); break
        case 'twice': say(`${v} = request.security(${of}, ${pick(['"D"', '"W"'])}, request.security(${pick(['syminfo.tickerid', '"TWSE:2330"'])}, ${pick(['"60"', '"W"', '"D"'])}, ${data}) + nz(${data}))`); plot(v); break
        case 'ignored': say(`${v} = request.security(${of}, ${frame}, ${pick(['request.financial(syminfo.tickerid, "X_E404", "FQ")', 'request.dividends("TWSE:E404")', 'request.security("TWSE:9999", "D", close)', 'request.financial(syminfo.tickerid, "X_E422", "FQ")'])}, ignore_invalid_symbol = ${pick(['true', 'true', 'false'])})`); plot(v); break
        default: say(`${v} = request.security(${of}, ${pick(['"60"', '"D"', '"30"'])}, ${data}, calc_bars_count = ${pick([1, 5, 30])})`); plot(v)
      }
    },
    place: form => {
      tag('place', form)
      const v = id('v'), e = value(), g = good(), test = pick(['close > open', 'bar_index % 3 == 0', 'bar_index > 6', 'barstate.islast'])
      switch (form) {
        case 'function': say(`${v}f(s) => ${pick([`request.financial(s, "${item()}", "FQ")`, 'request.dividends(s, gaps = barmerge.gaps_on)', '(request.earnings(s, earnings.actual))[1]', 'nz(request.splits(s, splits.numerator), 1)'])}`); plot(`${v}f(syminfo.tickerid)`); plot(`${v}f(${pick(['"TWSE:2317"', '"TPEX:6488"'])})`); break
        case 'twice': say(`${v}g(k) =>\n    a = ${g}\n    a * k\n${v}h(k) => ${v}g(k) + ${v}g(k + 1)`); plot(`${v}h(1)`); plot(`${v}g(3)`); break
        case 'if': say(`${v} = 0.0\nif ${test}\n    ${v} := ${e}\nelse\n    ${v} += nz(${g})`); plot(v); break
        case 'elseif': say(`${v} = 0.0\nif close > 1000\n    ${v} := 1\nelse if ${g} > ${pick([0, 5])}\n    ${v} := 2\nelse\n    ${v} := nz(${e})`); plot(v); break
        case 'for': say(`${v} = 0.0\nfor i = 0 to ${1 + int(3)}\n    ${v} += nz(${pick([g, `request.financial(syminfo.tickerid, "ITEM" + str.tostring(i), "FQ")`])}) * i`); plot(v); break
        case 'bound': say(`${v} = 0\nfor i = 0 to ${pick([`int(math.min(5, nz(request.splits(syminfo.tickerid), 2)))`, `math.min(4, nz(${g}, 1))`])}\n    ${v} += i`); plot(v); break
        case 'while': say(`${v} = 0\nwhile ${v} < math.min(5, nz(${g}, 3))${pick(['', ` and nz(${e}, 1) != 0`])}\n    ${v} += 1`); plot(v); break
        case 'switch': say(`${v} = switch bar_index % 3\n    0 => ${e}\n    1 => ${pick(['close', NEXT[int(7)]])}\n    => ${g}`); plot(v); break
        case 'lazy': plot(`${test} ? ${e} : ${pick(['na', g, '0'])}`); break
        case 'and': say(`${v} = ${test} ${pick(['and', 'or'])} ${g} > ${pick([0, 2])}`); plot(`${v} ? 1 : 0`); break
        case 'history': plot(`(${e})[${pick(['1', '2', 'bar_index % 3'])}]`); break
        case 'argument': plot(pick([`math.max(close, ${e})`, `math.avg(${e}, ${g})`, `nz(${e}, ${g})`, `math.round(nz(${e}), 2)`, `math.abs(${g} - (${e} - 1))`])); break
        case 'ta': plot(pick([`ta.sma(${g}, 3)`, `ta.valuewhen(not na(${g}), close, 0)`, `ta.change(${g})`, `ta.cum(nz(${e}))`, `ta.barssince(${g} > 0)`, `fixnan(${g})`])); break
        case 'array': say(`${v} = array.from(${g}, close)\n${v}.push(${e})`); plot(`${v}.sum()`); break
        case 'object': say(`type ${v}T\n    float a\n    float b = 1\n${v} = ${v}T.new(${g})\n${v}.b := ${e}`); plot(`${v}.a + ${v}.b`); break
        case 'forin': say(`${v} = 0.0\nfor x in array.from("TOTAL_REVENUE", "DENSE_RATIO")\n    ${v} += nz(request.financial(syminfo.tickerid, x, "FQ"${pick(['', ', barmerge.gaps_on'])}))`); plot(v); break
        case 'var': say(`var ${v} = ${e}\nif ${test}\n    ${v} += nz(${g})`); plot(v); break
        case 'once': say(`${v} = 0.0\nif barstate.isfirst\n    ${v} := nz(${e})\n${v} := nz(${v}[1]) + nz(${g})`); plot(v); break
        default: say(`${v}f() => [${g}, ${e}]\n[${v}a, ${v}b] = ${v}f()`); plot(`${v}a`); plot(`${v}b`)
      }
    },
    led: form => {
      tag('led', form)
      const v = id('l'), g = good()
      switch (form) {
        case 'na': say(`${v} = ${g}\n${v}b = 0.0\nif na(${v})\n    ${v}b := ${value()}`); plot(`${v}b`); break
        case 'value': say(`${v} = ${g}\n${v}b = 0.0\nif not na(${v})\n    ${v}b := ${value()}`); plot(`${v}b`); break
        case 'later': say(`${v} = 0.0\nif bar_index > ${3 + int(9)}\n    ${v} := ${value()}`); plot(v); break
        case 'symbol': say(`${v} = ${g}\n${v}b = request.financial(${v} > 1 ? "TWSE:2317" : na(${v}) ? "TPEX:6488" : syminfo.tickerid, "NET_INCOME", "FQ")`); plot(`${v}b`); break
        default: say(`${v} = 0.0\nif barstate.islast\n    ${v} := ${value()}`); plot(v)
      }
    },
    much: form => {
      tag('much', form)
      const v = id('m'), k = pick([10, 25, 38, 39, 40, 41])
      if (form === 'loop') say(`${v} = 0.0\nfor i = 1 to ${k}\n    ${v} += nz(request.financial(syminfo.tickerid, "I" + str.tostring(i), "FQ"))`)
      else if (form === 'calls') say(`${v}f(s) => request.dividends(s)\n${v} = ${Array.from({length: 4 + int(6)}, (_, i) => `nz(${v}f("TWSE:${pick([1101, 1216, 2317])}"))`).join(' + ')}`)
      else say(`${v} = ${Array.from({length: 5}, () => 'nz(request.splits(syminfo.tickerid, splits.numerator))').join(' + ')}`)
      plot(v)
    },
    unread: form => {
      tag('unread', form)
      const v = id('u')
      if (form === 'plain') say(`${v} = ${value()}`)
      else if (form === 'function') say(`${v}f() =>\n    ${v}k = ${value()}\n    1\n${v} = ${v}f()`)
      else if (form === 'bad') say(`${v} = ${pick(['request.financial("TWSE:E404", "X", "FQ")', 'request.quandl("CFTC/X")', 'request.dividends("bad")'])}`)
      else say(`${v} = array.new<float>()\n${v}.push(${value()})`)
    },
    seed: form => {
      tag('seed', form)
      const v = id('z'), name = pick(['"AAA"', '"DENSE"', '"NULLSX"', '"EMPTYX"', '"FIRST"'])
      if (form === 'plain') say(`${v} = request.seed("seed_test", ${name}, ${pick(['close', 'close[1]', 'high - low', 'bar_index'])})`)
      else if (form === 'average') say(`${v} = request.seed("seed_test", ${name}, ta.sma(close, 3))`)
      else if (form === 'unknown') say(`${v} = request.seed(${pick(['"x"', '"seed_test"'])}, "E404", close)`)
      else if (form === 'ignored') say(`${v} = request.seed("x", ${name}, close, ${pick(['', 'ignore_invalid_symbol = '])}true)`)
      else if (form === 'count') say(`${v} = request.seed("seed_test", ${name}, ta.cum(1), calc_bars_count = ${pick([3, 20])})`)
      else { say(`[${v}, ${v}b] = request.seed("seed_test", ${name}, [open, time])`); plot(`${v}b`) }
      plot(v)
    },
  }
  const any = subject => make[subject](pick(FORMS[subject]))
  // The limit, unknown names and seeds end or empty many scripts.
  const usual = ['financial', 'corporate', 'corporate', 'rate', 'economic', 'next', 'priced', 'source', 'inside', 'place', 'place', 'led', 'unread']
  const turn = Math.floor(index / 2)
  if (index % 2 === 1) {
    // Another generator's script with requests of data among its statements.
    const base = [first, positions, rules, dense, tickers, drawings][turn % 6](rnd, turn), lines = base.split('\n'), at = lines.findIndex(l => /^\s*(indicator|strategy)\(/.test(l))
    if (at >= 0 && !/^\s*(import|library)\b/m.test(base)) {
      tag('mixed', ['m3a', 'm3b', 'm3c', 'dense', 'm3d', 'm4a'][turn % 6])
      const names = [...base.matchAll(/^(?:var )?(?:float )?([a-z]\w*) = (?!.*(?:array|matrix|map|input|=>|switch|if |request|str|new|na$|true|false|[<>=]|and|or))[^\n]*$/gm)].map(m => m[1]).filter(k => !/^(true|false|na)$/.test(k))
      let end = at
      while (end + 1 < lines.length && /^\s+\S/.test(lines[end + 1])) end++
      // Ahead of the other script's statements, behind them, and in the operands of its requests.
      const ahead = []
      if (chance(0.5)) { any(pick(usual)); ahead.push(...out.splice(1)) }
      for (let k = 1 + int(2); k > 0; k--) any(pick(usual))
      if (names.length && chance(0.7)) { const k = pick(names), v = id('w'); say(`${v} = ${k} + ${good()}`); plot(v) }
      const body = lines.slice(end + 1).map(l => chance(0.25) && !/request\.financial/.test(l) ? l.replace(/(request\.security\([^,\n]+, "?[0-9DWM]+"?, )(close|open|high|low|hl2)\b/, (_, a, b) => { tag('mixed', 'operand'); return `${a}${b} * nz(${good()}, 1)` }) : l)
      return [...lines.slice(0, end + 1), ...ahead, ...body, ...out, ...plots.map(e => `plot(${e})`)].join('\n').replace(/\n+$/, '\n') + '\n'
    }
  }
  const subject = TURN[turn % TURN.length], forms = FORMS[subject]
  if (chance(0.12)) { declared += `, calc_bars_count = ${pick([1, 5, 20])}`; tag('declared', 'bars') }
  if (chance(0.08)) { declared += ', dynamic_requests = false'; tag('declared', 'static') }
  if (chance(0.4)) any(pick(usual))
  make[subject](forms[Math.floor(turn / TURN.length) % forms.length])
  for (let k = int(3); k > 0; k--) any(pick(usual))
  return ['//@version=6', `indicator("t"${declared})`, ...out, 'plot(close)', ...plots.map(e => `plot(${e})`)].join('\n') + '\n'
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {random} = await import('./diff-run.mjs')
  const args = process.argv.slice(2), stats = args[0] === '--stats' && !!args.shift()
  const seed = +(args[0] ?? 1), count = +(args[1] ?? (stats ? 2000 : 3))
  const seen = new Map()
  for (let i = 0; i < count; i++) {
    const script = generateScript(random(seed * 100003 + i), i)
    if (!stats) { console.log(`// ---- ${i}\n${script}`); continue }
    for (const [subject, form, detail] of tags(script)) if (FORMS[subject] || subject === 'mixed' || subject === 'declared') for (const k of detail === '-' ? [`${subject} ${form}`] : [`${subject} ${form}`, `${subject} ${form} ${detail}`]) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  if (stats) for (const [k, n] of [...seen].sort()) console.log(`${k.split(' ').length === 2 ? '' : '    '}${k}: ${n}`)
}
