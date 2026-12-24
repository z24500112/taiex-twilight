// SPDX-License-Identifier: AGPL-3.0-only
//
// The grids of the requests of data (DESIGN-M3.md §M16), in the way of
// grid-m3.mjs, on the made-up datasets of events.cjs:
//
//   data      every request × dataset (each way events.cjs makes them) × gaps ×
//             lookahead × ignore × the bars it is asked on
//   written   every argument: left out, by name, na, "", computed, a constant
//   place     where the request stands × which one it is × where its value goes
//   prices    `currency =` × timeframe × ticker × gaps, lookahead, window × what
//             is asked of the bars
//   tickers   `FUND:`, `ECONOMICS:` × timeframe × merge × window × chart, inside
//   order     what is asked for first, what because of what, errors among them
//   effects   arguments that write what the others read × their order × where
//   seeds     `request.seed()`: every form × dataset × place
//
//   node pine-rs/tools/grid-m4b.mjs <directory> [family...]
//   node pine-rs/tools/fuzz-m3.mjs --dir <directory> --charts 1D:30,60:40,1W:12
import {mkdirSync, writeFileSync} from 'node:fs'
import path from 'node:path'

const script = (body, declared = '') => `//@version=6\nindicator("t"${declared})\n${body}\n`
const GAPS = {'': '', off: 'barmerge.gaps_off', on: 'barmerge.gaps_on'}, LOOK = {'': '', off: 'barmerge.lookahead_off', on: 'barmerge.lookahead_on'}
// Seven ways of a corporate dataset by the hash of the symbol, and the named ones.
const STOCKS = ['TWSE:2330', 'TWSE:2317', 'TPEX:6488', 'TWSE:1101', 'TWSE:1102', 'TWSE:1216', 'TWSE:1301', 'TWSE:2454', 'TWSE:3008', 'TWSE:5871', 'TWSE:DENSE1', 'TWSE:DENSE2', 'TWSE:DENSE3', 'TWSE:DENSE4', 'TWSE:NULLS1', 'TWSE:NULLS2', 'TWSE:OUTSIDE1', 'TWSE:OUTSIDE2', 'TWSE:FIRST1', 'TWSE:FIRST2', 'TWSE:EMPTY1']
const IDS = ['TOTAL_REVENUE', 'CURRENT_RATIO', 'GROSS_MARGIN', 'DENSE_INCOME', 'DENSE_RATIO', 'DENSE_MARGIN', 'DENSE_NET_MARGIN', 'NULLS_INCOME', 'OUTSIDE_INCOME', 'FIRST_INCOME', 'EMPTY_INCOME', 'EARNINGS_PER_SHARE_BASIC', 'NET_MARGIN', 'REVENUE_ONE_YEAR_GROWTH']
const SERIES = ['GDP', 'CPI', 'INTR', 'DENSE', 'NULLSX', 'OUTSIDEX', 'FIRSTX', 'EMPTYX']
/** `name(…)` on bars of its own: the chart's, or those of a request. */
const ON = {chart: e => e, day: e => `request.security(syminfo.tickerid, "D", ${e})`, week: e => `request.security(syminfo.tickerid, "W", ${e}, lookahead = barmerge.lookahead_on)`, month: e => `request.security(syminfo.tickerid, "M", ${e}, lookahead = barmerge.lookahead_on)`, hour: e => `request.security(syminfo.tickerid, "60", ${e})`, other: e => `request.security("TWSE:2317", "D", ${e}, barmerge.gaps_on)`}
const several = list => list.map(e => `plot(${e})`).join('\n')

const FAMILIES = {
  data(write) {
    for (const [on, wrap] of Object.entries(ON)) {
      for (const field of IDS) for (const g of ['', 'on']) write(`financial-${on}-${field}-${g}`, script(several(['FQ', 'D', 'FY'].map(p => wrap(`request.financial(syminfo.tickerid, "${field}", "${p}"${g && ', barmerge.gaps_on'})`)))))
      for (const s of STOCKS) for (const kind of ['dividends', 'earnings', 'splits']) for (const g of ['off', 'on']) {
        const field = {dividends: ['gross', 'net'], earnings: ['actual', 'standardized'], splits: ['numerator', 'denominator']}[kind]
        write(`${kind}-${on}-${s.replace(':', '')}-${g}`, script(several(field.flatMap(f => ['off', 'on'].map(l => wrap(`request.${kind}("${s}", ${kind}.${f}, ${GAPS[g]}, ${LOOK[l]})`))))))
      }
      for (const f of SERIES) write(`economic-${on}-${f}`, script(several(['US', 'TW'].flatMap(c => ['off', 'on'].map(g => wrap(`request.economic("${c}", "${f}", ${GAPS[g]})`))))))
      write(`rate-${on}`, script(several([['USD', 'TWD'], ['TWD', 'USD'], ['JPY', 'EUR'], ['KWD', 'CNY'], ['ZZZ', 'TWD'], ['USD', 'USD']].map(([a, b]) => wrap(`request.currency_rate("${a}", "${b}")`)))))
      write(`quandl-${on}`, script(several(['0', '1', '2'].map(i => wrap(`request.quandl("TEST/A", barmerge.gaps_${i === '1' ? 'on' : 'off'}, ${i})`)))))
      write(`next-${on}`, script(several(['dividends.future_amount', 'dividends.future_ex_date', 'dividends.future_pay_date', 'earnings.future_eps', 'earnings.future_revenue', 'earnings.future_time', 'earnings.future_period_end_time'].map(wrap))))
      // Money, by the unit of the dataset.
      for (const c of ['"USD"', 'currency.JPY', '"TWD"', 'currency.NONE', '"ZZZ"', '"eur"', 'na', '""', '"E404"', '"E422"']) write(`money-${on}-${c.replace(/\W/g, '')}`, script(several([`request.financial(syminfo.tickerid, "DENSE_INCOME", "FQ", currency = ${c})`, `request.financial(syminfo.tickerid, "DENSE_EPS", "FQ", barmerge.gaps_on, currency = ${c})`, `request.financial(syminfo.tickerid, "DENSE_RATIO", "FQ", currency = ${c}, ignore_invalid_symbol = true)`, `request.financial(syminfo.tickerid, "DENSE_USD", "FQ", currency = ${c}, ignore_invalid_symbol = true)`, `request.dividends("TWSE:DENSE1", dividends.gross, barmerge.gaps_on, currency = ${c}, ignore_invalid_symbol = true)`, `request.earnings("TWSE:DENSE2", earnings.actual, currency = ${c}, ignore_invalid_symbol = true)`].map(wrap))))
      for (const bad of ['request.financial(syminfo.tickerid, "ODD", "FQ", currency = "USD")', 'request.financial(syminfo.tickerid, "BARE", "FQ", currency = "USD")', 'request.financial(syminfo.tickerid, "BARE", "FQ", currency = "NONE")', 'request.dividends("TWSE:BARE1", currency = "USD")']) write(`unit-${on}-${bad.replace(/\W+/g, '-').slice(0, 70)}`, script(`plot(${wrap(bad)})`))
      // Reads that fail × ignored or not × who asks.
      for (const e of ['E404', 'E422', 'E500']) for (const i of ['', 'true', 'false', 'close > 0', 'na']) {
        const last = i && `, ignore_invalid_symbol = ${i}`
        write(`fails-${on}-${e}-${i.replace(/\W/g, '')}`, script(`plot(${wrap(`request.financial(syminfo.tickerid, "X_${e}", "FQ"${last})`)})`))
        write(`failsdividend-${on}-${e}-${i.replace(/\W/g, '')}`, script(`plot(${wrap(`request.dividends("TWSE:${e}"${last})`)})`))
        write(`failseconomic-${on}-${e}-${i.replace(/\W/g, '')}`, script(`plot(${wrap(`request.economic("US", "${e}"${last})`)})`))
        write(`failsrate-${on}-${e}-${i.replace(/\W/g, '')}`, script(`plot(${wrap(`request.currency_rate("${e}", "TWD"${i && `, ignore_invalid_currency = ${i}`})`)})`))
        write(`failsoutside-${on}-${e}-${i.replace(/\W/g, '')}`, script(`plot(request.security(syminfo.tickerid, "D", ${wrap(`request.financial(syminfo.tickerid, "X_${e}", "FQ")`)}${last}))`))
      }
      for (const [i, s] of ['2330', 'a b', 'TWSE:', ':2330', 'TWSE:2330;heikinashi', '={\\"adjustment\\":\\"splits\\",\\"symbol\\":\\"TWSE:2330\\"}'].entries()) write(`symbol-${on}-${i}`, script(`plot(${wrap(`request.financial("${s}", "DENSE_RATIO", "FQ", ignore_invalid_symbol = true)`)})\nplot(${wrap(`request.splits("${s}")`)})`))
    }
  },
  written(write) {
    const V = {
      symbol: ['syminfo.tickerid', '""', 'na', '"TWSE:2317"', '"twse:2317"', 'close > open ? "TWSE:2317" : "TWSE:2330"', 'input.symbol("TWSE:2317")', 'ticker.new("TWSE", "2317")', 'ticker.heikinashi(syminfo.tickerid)', 'ticker.modify("TWSE:2317", adjustment = adjustment.splits)', 'syminfo.prefix + ":" + syminfo.ticker', 's'],
      gaps: ['barmerge.gaps_on', 'barmerge.gaps_off', 'na', '"gaps_on"', '"on"', 'close > open ? barmerge.gaps_on : barmerge.gaps_off', 'barmerge.lookahead_on'], lookahead: ['barmerge.lookahead_on', 'barmerge.lookahead_off', 'na', '"lookahead_on"', 'bar_index > 9 ? barmerge.lookahead_on : barmerge.lookahead_off', 'barmerge.gaps_on'],
      ignore: ['true', 'false', 'close > open', 'na'], currency: ['"USD"', 'currency.USD', 'na', '""', '"none"', 'syminfo.currency', 'close > open ? "USD" : "JPY"', 'input.string("USD", "c")'],
    }
    const field = {financial_id: ['"DENSE_INCOME"', '""', 'na', '"DENSE_" + "RATIO"', 'close > open ? "DENSE_INCOME" : "DENSE_RATIO"', '"earnings_actual"', 'f'], period: ['"FQ"', '"FY"', '"fq"', '""', 'na', '"X"', 'bar_index > 5 ? "FQ" : "D"'],
      dividends: ['dividends.gross', 'dividends.net', '"gross"', '"dividends_net"', '"splits_net"', 'na', '""', '"x"', 'close > open ? dividends.gross : dividends.net'], earnings: ['earnings.actual', 'earnings.estimate', 'earnings.standardized', '"standardized"', 'na', '"earnings_earnings_actual"'], splits: ['splits.numerator', 'splits.denominator', '"numerator"', 'na', '"x"']}
    const S = {
      financial: {symbol: V.symbol, financial_id: field.financial_id, period: field.period, gaps: V.gaps, ignore_invalid_symbol: V.ignore, currency: V.currency},
      dividends: {ticker: V.symbol, field: field.dividends, gaps: V.gaps, lookahead: V.lookahead, ignore_invalid_symbol: V.ignore, currency: V.currency},
      earnings: {ticker: V.symbol, field: field.earnings, gaps: V.gaps, lookahead: V.lookahead, ignore_invalid_symbol: V.ignore, currency: V.currency},
      splits: {ticker: V.symbol, field: field.splits, gaps: V.gaps, lookahead: V.lookahead, ignore_invalid_symbol: V.ignore},
      economic: {country_code: ['"US"', '"us"', '""', 'na', 'close > open ? "US" : "TW"', '"U S"'], field: ['"DENSE"', '"dense"', '""', 'na', '"GDP "'], gaps: V.gaps, ignore_invalid_symbol: V.ignore},
      currency_rate: {from: ['"USD"', '"usd"', '""', 'na', 'syminfo.currency', 'currency.NONE', 'close > open ? "USD" : "JPY"', '"XX"'], to: ['"TWD"', '"twd"', '""', 'na', 'syminfo.currency', 'currency.NONE', '"USD"'], ignore_invalid_currency: V.ignore},
      quandl: {ticker: ['"TEST/A"', '"X/Y"', '""', 'na'], gaps: V.gaps, index: ['0', '1', 'na', '1.5', 'bar_index % 2'], ignore_invalid_symbol: V.ignore},
    }
    const head = 's = "TWSE:2317"\nif bar_index > 8\n    s := "TPEX:6488"\nf = "DENSE_RATIO"\n'
    const first = {financial: ['syminfo.tickerid', '"DENSE_INCOME"', '"FQ"'], dividends: ['syminfo.tickerid'], earnings: ['"TWSE:DENSE2"'], splits: ['"TWSE:DENSE3"'], economic: ['"US"', '"DENSE"'], currency_rate: ['"USD"', '"TWD"'], quandl: ['"TEST/A"']}
    const plain = {gaps: 'barmerge.gaps_off', lookahead: 'barmerge.lookahead_off', ignore_invalid_symbol: 'false', ignore_invalid_currency: 'false', currency: 'currency.NONE', index: '0', field: {dividends: 'dividends.gross', earnings: 'earnings.actual', splits: 'splits.numerator'}}
    for (const [name, all] of Object.entries(S)) {
      const names = Object.keys(all), given = Object.fromEntries(first[name].map((v, i) => [names[i], v]))
      for (const [k, values] of Object.entries(all)) for (const [i, v] of values.entries()) {
        const args = {...given, [k]: v}, order = names.filter(n => args[n] !== undefined)
        const placed = names.slice(0, names.indexOf(order.at(-1)) + 1).map(n => args[n] ?? (typeof plain[n] === 'object' ? plain[n][name] : plain[n]))
        const text = {place: placed.join(', '), name: order.map(n => `${n} = ${args[n]}`).join(', '), back: order.map(n => `${n} = ${args[n]}`).reverse().join(', '), mixed: order.map((n, j) => j < first[name].length ? args[n] : `${n} = ${args[n]}`).join(', ')}
        for (const [way, t] of Object.entries(text)) write(`${name}-${k}-${i}-${way}`, script(`${head}plot(request.${name}(${t}))`))
        write(`${name}-${k}-${i}-static`, script(`${head}plot(request.${name}(${text.mixed}))`, ', dynamic_requests = false'))
        write(`${name}-${k}-${i}-inside`, script(`${head}plot(request.security("TWSE:2454", "D", request.${name}(${text.mixed})))`))
      }
      for (const [i, t] of ['', 'close', 'syminfo.tickerid, "A", "FQ", barmerge.gaps_on, true, "USD", 1', 'x = 1', '1', 'true, 2'].entries()) write(`${name}-wrong-${i}`, script(`plot(request.${name}(${t}))`))
    }
  },
  place(write) {
    const E = {financial: 'request.financial(syminfo.tickerid, "DENSE_RATIO", "FQ", barmerge.gaps_on)', dividend: 'request.dividends("TWSE:DENSE1", lookahead = barmerge.lookahead_on)', rate: 'request.currency_rate("USD", "TWD")', economic: 'request.economic("US", "DENSE")', next: 'earnings.future_eps', money: 'request.financial(syminfo.tickerid, "DENSE_INCOME", "FQ", currency = "USD")', priced: 'request.security(syminfo.tickerid, "D", close, currency = "USD")', fails: 'request.splits("TWSE:E404")', twice: '(request.splits("TWSE:DENSE3") + request.splits("TWSE:DENSE3", splits.denominator))'}
    const P = {
      value: 'x = ~\nplot(x)\nplot(x[1])\nplot(x[bar_index % 3])', plot: 'plot(~)', hist: 'plot((~)[1])', nzhist: 'plot(nz((~)[1], 3))', dynamic: 'plot((~)[bar_index % 3])', negative: 'plot(-~)', nz: 'plot(nz(~, close))', max: 'plot(math.max(~, close))', nested: 'plot(math.abs(math.max(~, close) - (~ - 1)))', na: 'plot(na(~) ? 1 : 0)',
      text: 'label.new(bar_index, close, str.tostring(~))', format: 'log.info(str.format("{0}", ~))', color: 'plot(close, color = ~ > 1 ? color.red : color.blue)', var: 'var x = ~\nplot(x)', varip: 'varip x = ~\nplot(x)', assign: 'x = 0.0\nx := ~\nplot(x)', add: 'x = 0.0\nx += ~\nplot(x)', cum: 'plot(ta.cum(nz(~)))', sma: 'plot(ta.sma(~, 3))', change: 'plot(ta.change(~))', when: 'plot(ta.valuewhen(~ > 1, close, 0))',
      if: 'x = 0.0\nif close > open\n    x := ~\nplot(x)', else: 'x = 0.0\nif close > open\n    x := 1\nelse\n    x := ~\nplot(x)', elseif: 'x = 0.0\nif close > open\n    x := 1\nelse if ~ > 1\n    x := 2\nplot(x)', test: 'x = 0.0\nif ~ > 1\n    x := 1\nplot(x)', ifvalue: 'x = if close > open\n    ~\nelse\n    0.5\nplot(x)', ifstatements: 'x = if close > open\n    y = ~\n    y + 1\nplot(x)',
      lazy: 'plot(close > open ? ~ : 0)', lazyboth: 'plot(close > open ? ~ : ~ + 1)', and: 'x = close > open and ~ > 1\nplot(x ? 1 : 0)', or: 'x = close > open or ~ > 1\nplot(x ? 1 : 0)', switch: 'x = switch bar_index % 2\n    0 => ~\n    => 1\nplot(x)', switchtest: 'x = switch\n    ~ > 1 => 1\n    => 2\nplot(x)', switchon: 'x = switch math.round(nz(~))\n    1 => 1\n    => 2\nplot(x)',
      for: 'x = 0.0\nfor i = 0 to 2\n    x += nz(~) * i\nplot(x)', forto: 'x = 0\nfor i = 0 to math.min(4, nz(~, 2))\n    x += i\nplot(x)', forby: 'x = 0\nfor i = 0 to 9 by math.max(1, math.min(4, nz(~, 2)))\n    x += i\nplot(x)', forvalue: 'x = for i = 0 to 2\n    nz(~) + i\nplot(x)', whiletest: 'x = 0\nwhile x < math.min(4, nz(~, 2))\n    x += 1\nplot(x)', whileand: 'x = 0\nwhile x < 3 and nz(~, 1) != -99\n    x += 1\nplot(x)', while: 'x = 0\nwhile x < 3\n    x += math.max(1, nz(~, 1))\nplot(x)', forin: 'x = 0.0\nfor y in array.from(1, 2)\n    x += nz(~) * y\nplot(x)', break: 'x = 0.0\nfor i = 0 to 3\n    if i == 1\n        break\n    x += nz(~)\nplot(x)',
      fn: 'f() => ~\nplot(f())', fnhist: 'f() => (~)[1]\nplot(f())', fnlocal: 'f() =>\n    y = ~\n    y[1]\nplot(f())\nplot(f())', fnbranch: 'f() =>\n    if close > open\n        ~\n    else\n        1.0\nplot(f())', fnif: 'f() =>\n    if close > open\n        ~ + 1\nplot(f())', fntuple: 'f() => [~, close]\n[a, b] = f()\nplot(a + b)', fnlazy: 'f() => close > open ? ~ : 0\nplot(f())', fnunused: 'f() =>\n    y = ~\n    1\nplot(f())', fnnever: 'f() => ~\nplot(close)', fnargument: 'f(x) => nz(x[1]) + 1\nplot(f(~))', fndeep: 'f() => ~\ng(k) => f() * k\nplot(g(1) + g(2))\nplot(f())', method: 'type T\n    float v\nmethod m(T this) => this.v + ~\nplot(T.new(1).m())',
      array: 'a = array.from(~, 1.0)\nplot(a.get(0))', push: 'var a = array.new<float>()\na.push(~)\nplot(a.size())', map: 'm = map.new<string, float>()\nm.put("a", ~)\nplot(m.get("a"))', object: 'type T\n    float v\no = T.new(~)\no.v += 1\nplot(o.v)', objectvar: 'type T\n    float v\nvar o = T.new(~)\no.v := ~\nplot(o.v[1])', unused: 'x = ~\nplot(close)', unusedpush: 'a = array.new<float>()\na.push(~)\nplot(close)', bare: '~\nplot(close)', hidden: 'x = ~\ny = x + 1\nplot(close)',
      once: 'x = 0.0\nif barstate.isfirst\n    x := ~\nplot(x)', last: 'x = 0.0\nif barstate.islast\n    x := ~\nplot(x)', bgcolor: 'bgcolor(~ > 1 ? color.red : na)', hline: 'plotshape(~ > 1)', alert: 'alertcondition(~ > 1, "a", "b")', math: 'plot(~ * ~ - ~ / 2)', compare: 'plot(~ == ~ ? 1 : 0)', table: 'var t = table.new(position.top_right, 1, 1)\nt.cell(0, 0, str.tostring(~))',
      security: 'plot(request.security(syminfo.tickerid, "W", ~))', securitymore: 'plot(request.security("TWSE:2317", "D", ~ + close, barmerge.gaps_on))', securityvar: 'x = ~\nplot(request.security("TWSE:2317", "D", x[1]))', securityfn: 'f() =>\n    var n = 0.0\n    n += nz(~)\n    n\nplot(request.security(syminfo.tickerid, "60", f()))\nplot(f())', securityif: 'x = 0.0\nif close > open\n    x := request.security(syminfo.tickerid, "D", ~)\nplot(x)', securitytuple: '[a, b] = request.security(syminfo.tickerid, "W", [~, close], lookahead = barmerge.lookahead_on)\nplot(a)', securitydeep: 'plot(request.security("TWSE:2317", "D", request.security(syminfo.tickerid, "60", ~)))', securityunused: 'x = request.security("TWSE:2317", "D", ~)\nplot(close)', securityahead: 'x = ~\nplot(request.security("TWSE:2317", "D", close * 2))\nplot(x)', securityahead2: 'f() => ~\nx = f()\nplot(request.security("TWSE:2317", "D", close * 2))\nplot(x)', lower: 'a = request.security_lower_tf(syminfo.tickerid, "30", ~, ignore_invalid_timeframe = true)\nplot(na(a) ? na : a.size() > 0 ? a.last() : na)', intuple: 'type T\n    float v\no = request.security("TWSE:2317", "D", T.new(~))\nplot(o.v)', object2: 'type T\n    float v\no = request.security("TWSE:2317", "60", T.new(close))\nif not na(o)\n    o.v += 1\nplot(o.v)\nplot(~)', object3: 'type T\n    float v\no = request.security("TWSE:2317", "60", T.new(close))\nplot(o.v)\nplot(~)',
    }
    for (const [p, form] of Object.entries(P)) for (const [k, e] of Object.entries(E)) write(`${p}-${k}`, script(form.replaceAll('~', e)))
  },
  prices(write) {
    const of = {own: 'syminfo.tickerid', other: '"TWSE:2317"', empty: '""', adjusted: 'ticker.modify("TWSE:2317", adjustment = adjustment.dividends)', extended: 'ticker.new("TWSE", "2330", session.extended)', heikin: 'ticker.heikinashi("TWSE:2317")', renko: 'ticker.renko("TWSE:2317", "Traditional", 3)', written: '"={\\"currency-id\\":\\"JPY\\",\\"symbol\\":\\"TWSE:2317\\"}"', fund: '"FUND:TWSE;2317;DENSE_INCOME_FQ"', series: '"ECONOMICS:USDENSE"', missing: '"TWSE:9999"'}
    const code = {USD: '"USD"', JPY: 'currency.JPY', TWD: 'currency.TWD', NONE: 'currency.NONE', lower: '"usd"', ZZZ: '"ZZZ"', E404: '"E404"', E422: '"E422"', na: 'na', empty: '""', computed: 'close > open ? "USD" : "JPY"', KWD: '"KWD"'}
    const operand = {close: 'close', bar: 'hl2 + ohlc4 / 2', candles: '[open, high, low, close, volume, time_close]', state: 'ta.cum(close) + bar_index', inside: 'request.security(syminfo.tickerid, "60", close)', data: 'request.financial(syminfo.tickerid, "DENSE_INCOME", "FQ", currency = syminfo.currency)', rate: 'request.currency_rate(syminfo.currency, "TWD")', symbol: 'syminfo.mintick + syminfo.pricescale * 1000 + syminfo.minmove'}
    const shown = (k, call) => k === 'candles' ? `[a, b, c, d, e, f] = ${call}\n${several(['a', 'b', 'c', 'd', 'e', 'f'])}` : `plot(${call})`
    for (const [t, ticker] of Object.entries(of)) for (const [c, currency] of Object.entries(code)) for (const f of ['D', 'W', 'M', '60', '3D', '', '240']) {
      const more = c === 'USD' || c === 'JPY'
      for (const [k, e] of Object.entries(operand)) if (more && (f !== '3D' && f !== '240' || k === 'candles') || k === 'close' && ['D', 'W'].includes(f)) write(`${t}-${c}-${f || 'own'}-${k}`, script(shown(k, `request.security(${ticker}, "${f}", ${e}, currency = ${currency})`)))
      if (c === 'USD' && !['fund', 'series', 'missing'].includes(t)) for (const [m, o] of Object.entries({gaps: 'gaps = barmerge.gaps_on', look: 'lookahead = barmerge.lookahead_on', both: 'gaps = barmerge.gaps_on, lookahead = barmerge.lookahead_on', window: 'calc_bars_count = 6', windowlook: 'calc_bars_count = 6, lookahead = barmerge.lookahead_on', ignore: 'ignore_invalid_symbol = true'})) write(`merge-${t}-${f || 'own'}-${m}`, script(shown('candles', `request.security(${ticker}, "${f}", ${operand.candles}, ${o}, currency = ${currency})`)))
      if (c === 'USD' || c === 'ZZZ' || c === 'TWD') for (const s of ['close', 'close * 2']) write(`lower-${t}-${c}-${f || 'own'}-${s.length}`, script(`a = request.security_lower_tf(${ticker}, "${f}", ${s}, currency = ${currency}, ignore_invalid_timeframe = true)\nplot(na(a) ? na : a.size())\nplot(na(a) ? na : a.sum())`))
    }
    for (const [t, ticker] of Object.entries(of)) for (const kind of ['security', 'security_lower_tf']) write(`ignored-${t}-${kind}`, script(`a = request.${kind}(${ticker}, "60", close, ignore_invalid_symbol = true, currency = "E404")\nplot(${kind === 'security' ? 'a' : 'na(a) ? 1 : a.size()'})`))
    for (const [k, body] of Object.entries({firstrate: 'a = request.currency_rate("TWD", "USD")\nb = request.security(syminfo.tickerid, "D", close, currency = "USD")\nplot(a)\nplot(b)', laterrate: 'b = request.security(syminfo.tickerid, "D", close, currency = "USD")\na = request.currency_rate("TWD", "USD")\nplot(a)\nplot(b)', middlerate: 'a = request.currency_rate("TWD", "USD")\nb = bar_index < 6 ? na : 0.0\nif bar_index == 6\n    b := request.security(syminfo.tickerid, "D", close, currency = "USD")\nplot(a)\nplot(b)', two: 'plot(request.security(syminfo.tickerid, "D", close, currency = "USD"))\nplot(request.security(syminfo.tickerid, "D", close, currency = "JPY"))\nplot(request.security(syminfo.tickerid, "D", close))', same: 'plot(request.security(syminfo.tickerid, "D", close, currency = "USD"))\nplot(request.security(syminfo.tickerid, "D", close, currency = "USD"))', name: 'plot(str.length(request.security("TWSE:2317", "D", syminfo.tickerid + syminfo.currency, currency = "USD")))\nlog.info(request.security("TWSE:2317", "D", syminfo.tickerid + syminfo.currency, currency = "USD"))', static: 'plot(request.security("TWSE:2317", "D", request.security(syminfo.tickerid, "60", close), currency = "USD"))'}))
      for (const d of ['', ', dynamic_requests = false', ', calc_bars_count = 8']) write(`pair-${k}-${d.length}`, script(body, d))
  },
  tickers(write) {
    const T = {fund: 'FUND:TWSE;2317;DENSE_INCOME_FQ', eps: 'FUND:TPEX;6488;EARNINGS_PER_SHARE_BASIC_FQ', ratio: 'FUND:TWSE;2330;DENSE_RATIO_D', few: 'FUND:TWSE;2317;TOTAL_REVENUE_FQ', first: 'FUND:TWSE;2317;FIRST_INCOME_FQ', empty: 'FUND:TWSE;2317;EMPTY_INCOME_FQ', nulls: 'FUND:TWSE;2317;NULLS_INCOME_FQ', small: 'fund:twse;2317;dense_income_fq', dense: 'ECONOMICS:USDENSE', gdp: 'ECONOMICS:TWGDP', firstx: 'ECONOMICS:USFIRSTX', emptyx: 'ECONOMICS:USEMPTYX', nullsx: 'ECONOMICS:USNULLSX', lower: 'economics:usdense', unknown: 'ECONOMICS:XXGDP', nofund: 'FUND:TWSE;2317;X_E404_FQ', error: 'FUND:TWSE;2317;X_E422_FQ'}
    const merge = {plain: '', gaps: ', barmerge.gaps_on', look: ', lookahead = barmerge.lookahead_on', both: ', barmerge.gaps_on, barmerge.lookahead_on', window: ', calc_bars_count = 4', windowgaps: ', barmerge.gaps_on, calc_bars_count = 4', ignore: ', ignore_invalid_symbol = true'}
    for (const [t, ticker] of Object.entries(T)) for (const [m, o] of Object.entries(merge)) for (const f of ['D', '1D', 'W', 'M', '60', '3D']) for (const d of f === 'D' || f === 'W' ? ['', ', calc_bars_count = 10'] : ['']) write(`${t}-${m}-${f}${d && '-bounded'}`, script(`[a, b, c] = request.security("${ticker}", "${f}", [close, time, ta.cum(1)]${o})\n${several(['a', 'b', 'c'])}`, d))
    for (const [t, ticker] of Object.entries(T)) {
      write(`what-${t}`, script(`x = request.security("${ticker}", "D", syminfo.ticker + "|" + syminfo.tickerid + "|" + syminfo.prefix + "|" + syminfo.type + "|" + syminfo.timezone + "|" + str.tostring(syminfo.mintick) + "|" + str.tostring(hour) + "|" + str.format_time(time) + "|" + str.tostring(time("D")))\nlog.info(x)`))
      write(`inside-${t}`, script(`plot(request.security("TWSE:2317", "D", request.security("${ticker}", "D", close) + close))\nplot(request.security("${ticker}", "D", request.security("TWSE:2317", "D", close)))\nplot(request.security("${ticker}", "D", request.financial("TWSE:2317", "DENSE_RATIO", "FQ")))`))
      write(`intrabars-${t}`, script(`a = request.security_lower_tf("${ticker}", "D", close, ignore_invalid_symbol = true, ignore_invalid_timeframe = true)\nplot(na(a) ? na : a.size())`))
      write(`data-${t}`, script(`plot(request.security("${ticker}", "D", request.dividends("TWSE:DENSE1", gaps = barmerge.gaps_on)))\nplot(request.security("${ticker}", "D", request.economic("US", "DENSE", barmerge.gaps_on)))\nplot(request.security("${ticker}", "D", request.currency_rate("USD", "TWD")))\nplot(request.security("${ticker}", "D", request.currency_rate("USD", "NONE", true)))`))
    }
  },
  order(write) {
    const A = {a: 'request.financial(syminfo.tickerid, "DENSE_A", "FQ")', b: 'request.splits("TWSE:DENSE3")', c: 'request.economic("US", "DENSE")', r: 'request.currency_rate("USD", "TWD")', n: 'dividends.future_amount', bad: 'request.financial(syminfo.tickerid, "X_E404", "FQ")', worse: 'request.dividends("TWSE:E500")', p: 'request.security("TWSE:2317", "D", close, currency = "USD")', stop: 'array.from(1.0).get(bar_index == 3 ? 5 : 0)', name: 'request.security("TWSE:9999", "D", close)', week: 'time("W")', money: 'request.financial(syminfo.tickerid, "DENSE_B", "FQ", currency = "USD")'}
    const forms = {sum: 'plot(# + @)', lines: 'x = #\ny = @\nplot(x)\nplot(y)', max: 'plot(math.max(#, @))', deep: 'plot(math.max(# - (@ - 1), 2))', nested: 'plot(math.max(math.abs(#), math.abs(@ * 2)))', nz: 'plot(nz(#, @))', whenna: 'x = #\nif na(x)\n    x := @\nplot(x)', whennot: 'x = #\nif not na(x)\n    x := @\nplot(x)', late: 'x = #\nif bar_index > 5\n    x := @\nplot(x)', swapped: 'f(x, y) => x + y\nplot(f(y = #, x = @))', slice: 'x = #\nplot(request.security("TWSE:2317", "D", @ + close))\nplot(x)', both: 'plot(request.security("TWSE:2317", "D", nz(#) + nz(@)))', lazy: 'plot(close > open ? # : @)', call: 'f(x) => x + @\nplot(f(#))', sma: 'plot(ta.sma(#, 2) + ta.sma(@, 2))', symbol: 'plot(request.financial(nz(#) > 1 ? "TWSE:2317" : syminfo.tickerid, "DENSE_C", "FQ") + nz(@))'}
    for (const [i, a] of Object.entries(A)) for (const [j, b] of Object.entries(A)) if (i !== j) for (const [k, f] of Object.entries(forms)) write(`${k}-${i}-${j}`, script(f.replaceAll('#', a).replaceAll('@', b)))
    for (const n of [38, 39, 40, 41]) for (const [k, f] of Object.entries({own: `s = 0.0\nfor i = 1 to ${n}\n    s += nz(request.financial(syminfo.tickerid, "I" + str.tostring(i), "FQ"))\nplot(s)`, same: `s = 0.0\nfor i = 1 to ${n}\n    s += nz(request.financial(syminfo.tickerid, "I", "FQ"))\nplot(s)`, inside: `f() =>\n    s = 0.0\n    for i = 1 to ${n - 1}\n        s += nz(request.financial(syminfo.tickerid, "I" + str.tostring(i), "FQ"))\n    s\nplot(request.security("TWSE:2317", "D", f()))`, both: `f() =>\n    s = 0.0\n    for i = 1 to ${Math.floor(n / 2)}\n        s += nz(request.splits("TWSE:" + str.tostring(1100 + i)))\n    s\nplot(request.security("TWSE:2317", "60", f()))\nplot(f())\nplot(close)`, options: `s = 0.0\nfor i = 1 to ${n}\n    s += nz(request.currency_rate("USD", "TWD", i % 2 == 0)) + nz(request.dividends(syminfo.tickerid, currency = i > ${n - 2} ? "USD" : "NONE"))\nplot(s)`, prices: `s = 0.0\nfor i = 1 to ${n}\n    s += nz(request.security(syminfo.tickerid, "D", close, currency = i % 2 == 0 ? "USD" : "JPY"))\nplot(s)\nplot(request.financial(syminfo.tickerid, "I", "FQ"))` })) write(`limit-${k}-${n}`, script(f))
  },
  effects(write) {
    // Arguments that write what the others read: each parameter, two at once, in
    // and out of the order of the parameters × where the request stands.
    const f = v => `f(x) =>\n    a.push(x)\n    ${v}\n`, g = v => `g(x) =>\n    a.push(x)\n    a.push(x)\n    ${v}\n`
    const R = {
      security: {symbol: ['"TWSE:2317"', '"TPEX:6488"'], timeframe: ['"D"', '"W"'], expression: ['close * a.size()', 'nz(close[1]) + a.size()'], gaps: ['barmerge.gaps_off', 'barmerge.gaps_on'], lookahead: ['barmerge.lookahead_off', 'barmerge.lookahead_on'], ignore_invalid_symbol: ['true', 'false'], currency: ['"USD"', '"NONE"'], calc_bars_count: ['9', '6']},
      security_lower_tf: {symbol: ['"TWSE:2317"', '"TPEX:6488"'], timeframe: ['"60"', '"30"'], expression: ['close * a.size()', 'nz(close[1]) + a.size()'], ignore_invalid_symbol: ['true', 'false'], currency: ['"USD"', '"NONE"'], ignore_invalid_timeframe: ['true', 'true'], calc_bars_count: ['90', '60']},
      financial: {symbol: ['"TWSE:2317"', '"TPEX:6488"'], financial_id: ['"DENSE_RATIO"', '"DENSE_INCOME"'], period: ['"FQ"', '"D"'], gaps: ['barmerge.gaps_off', 'barmerge.gaps_on'], ignore_invalid_symbol: ['true', 'false'], currency: ['"USD"', '"NONE"']},
      splits: {ticker: ['"TWSE:DENSE1"', '"TWSE:DENSE2"'], field: ['splits.numerator', 'splits.denominator'], gaps: ['barmerge.gaps_off', 'barmerge.gaps_on'], lookahead: ['barmerge.lookahead_off', 'barmerge.lookahead_on'], ignore_invalid_symbol: ['true', 'false']},
      currency_rate: {from: ['"USD"', '"JPY"'], to: ['"TWD"', '"USD"'], ignore_invalid_currency: ['true', 'false']},
    }
    const at = {plot: 'plot(~)', declared: 'x = ~\nplot(x)', sum: 'plot(math.max(0, nz(~) + a.size()))', behind: 'plot(math.max(a.size(), ~))', local: 'h() => nz(~) + a.size()\nplot(h())', block: 'x = 0.0\nif close > open\n    x := ~\nplot(x)', lazy: 'plot(close > open ? ~ : a.size())', slice: 'plot(request.security(syminfo.tickerid, "D", ~))'}
    for (const [name, all] of Object.entries(R)) for (const [i, k] of Object.keys(all).entries()) for (const [j, l] of Object.keys(all).entries()) for (const [p, form] of Object.entries(at)) {
      if (j < i || (name === 'security' || name === 'security_lower_tf') && (k === 'expression' || l === 'expression')) continue
      const keys = Object.keys(all), test = 'a.size() % 3 < 2', value = n => n === k ? 'f(close)' : n === l ? 'g(open)' : all[n][0]
      const chosen = n => /calc|currency|symbol|ticker|from|to|time|field|id|period/.test(n) ? all[n][0] : `${test} ? ${all[n][0]} : ${all[n][1]}`
      for (const way of ['place', 'back']) {
        const list = way === 'place' ? keys.slice(0, Math.max(j + 1, 3)).map(value).join(', ') : keys.filter((n, m) => m < 3 || n === k || n === l).reverse().map(n => `${n} = ${value(n)}`).join(', ')
        const call = `request.${name}(${list})`, e = name === 'security_lower_tf' ? `nz(${call}.size())` : call
        write(`${name}-${k}-${l}-${p}-${way}`, script(`var a = array.new<float>()\n${f(chosen(k))}${k === l ? '' : g(chosen(l))}${form.replace('~', e)}\nplot(a.size())`))
      }
    }
  },
  seeds(write) {
    const names = ['AAA', 'DENSE', 'NULLSX', 'EMPTYX', 'FIRST', 'OUTSIDE', 'E404', 'E422'], operand = {close: 'close', hist: 'close[1]', index: 'bar_index', sma: 'ta.sma(close, 3)', tuple: '[close, time]', data: 'request.financial("TWSE:2317", "DENSE_RATIO", "FQ")', inside: 'request.security("TWSE:2317", "D", close)', symbol: 'str.length(syminfo.ticker)', last: 'barstate.islast ? 1 : 0', bool: 'close > open'}
    const forms = {plain: '(#, @, ~)', ignored: '(#, @, ~, true)', named: '(source = #, symbol = @, expression = ~, ignore_invalid_symbol = false)', back: '(ignore_invalid_symbol = close > 0, expression = ~, symbol = @, source = #)', count: '(#, @, ~, calc_bars_count = 5)', computed: '(#, close > open ? @ : "AAA", ~)'}
    for (const s of names) for (const [k, e] of Object.entries(operand)) for (const [f, form] of Object.entries(forms)) for (const source of f === 'plain' || f === 'ignored' ? ['seed_test', 'other'] : ['seed_test']) {
      const call = 'request.seed' + form.replace('#', `"${source}"`).replace('@', `"${s}"`).replace('~', e)
      write(`${s}-${k}-${f}-${source}`, script(k === 'tuple' ? `[a, b] = ${call}\nplot(a)\nplot(b)` : k === 'bool' ? `plot(${call} ? 1 : 0)` : `plot(${call})`))
    }
    const at = {inside: 'plot(request.security("TWSE:2317", "D", ~))', week: 'plot(request.security("TWSE:2317", "W", ~ + close))', fn: 'f(s) => request.seed("seed_test", s, close)\nplot(f("DENSE"))\nplot(f("AAA"))', if: 'x = 0.0\nif close > open\n    x := ~\nplot(x)', lazy: 'plot(close > open ? ~ : 0)', loop: 'x = 0.0\nfor i = 0 to 2\n    x += nz(~)\nplot(x)', hist: 'plot((~)[1])', two: 'plot(~)\nplot(~)', unused: 'x = ~\nplot(close)', text: 'plot(close) // request.seed(', string: 'log.info("request.seed(1)")\nplot(~)', spaced: 'plot(request . seed ("seed_test", "DENSE", close))', wrong: 'plot(request.seed("seed_test"))', wrong2: 'plot(request.seed("seed_test", "DENSE", close, x = 1))', wrong3: 'plot(request.seed(source = "seed_test", "DENSE", close))', empty: 'plot(request.seed("", "DENSE", close))', tilde: 'plot(request.seed("seed_test", "DEN~SE", close))', behind: 'x = ~\nplot(array.from(1).get(3))\nplot(x)', lower: 'a = request.security_lower_tf("TWSE:2317", "60", ~, ignore_invalid_timeframe = true)\nplot(na(a) ? na : a.size())'}
    for (const [k, f] of Object.entries(at)) for (const d of ['', ', calc_bars_count = 6', ', dynamic_requests = false']) write(`at-${k}-${d.length}`, script(f.replaceAll('~', 'request.seed("seed_test", "DENSE", close)'), d))
  },
}

const [directory, ...families] = process.argv.slice(2)
if (!directory) { console.error('grid-m4b.mjs <directory> [' + Object.keys(FAMILIES).join(' ') + ']'); process.exit(1) }
mkdirSync(directory, {recursive: true})
for (const [name, family] of Object.entries(FAMILIES)) if (!families.length || families.includes(name)) {
  let count = 0
  family((file, text) => { writeFileSync(path.join(directory, `${name}-${file}.pine`), text); count++ })
  console.log(`${name}: ${count} scripts`)
}
