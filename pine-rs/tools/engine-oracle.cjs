// SPDX-License-Identifier: AGPL-3.0-only
//
// One engine (the JavaScript worker or the Rust pine-host) kept running for a
// sequence of static executions: the batch runner of DESIGN.md §3 phase 0.
//
//   const {Oracle} = require('./engine-oracle.cjs')
//   const js = new Oracle({engine: 'js', dump: true, raw: true})
//   const run = await js.run(source, bars, market)   // {model, error, raw, code, ms}
//   js.close()
//
// Each run posts one `execute` (mode 'static', instanceId 'screener' as the
// server sends it) and waits for `done` or `error`. Reads are answered by the
// `answer` of the run (market.cjs: `answer(resource, args)` gives `{value}` or
// `{error, status}`), or with the error the browser harness gives for data it
// does not have. `result.reads` lists them. The Rust host gets bars as columns
// (columns.cjs) unless `rows` is set. The libraries a script imports stand behind
// it in its text (libraries.cjs): the engines get the script, their `library`
// reads the rest.
//
// raw: the plots as the engine holds them before the model turns them into
// chart points (DESIGN.md §3, L1 "raw context.plots"): for each key of
// context.plots in order, {key, title, data: [[time, value, color], ...]}.
// The JavaScript side takes them from the chart Context of the last bar loop
// (the prelude wraps the transpiled program to see its `$`); the Rust host
// prints the same message, {kind: '__raw', plots}, before `model` when
// started with --raw-plots.
//
// dump: the transpiled JavaScript of each run (DESIGN.md §0.3), JS only.
//
// strategy: the broker of a strategy() script after every bar of the chart
// ({kind: '__strategy', bars}, before `model`; result.strategy): the account,
// the pending orders, the open trades, the ledger, the trades the bar closed;
// null on a bar without one. The Rust host prints the same with --strategy.
//
// screen: after `done`, the host's questions of web/src/pine-screen-host.ts
// (`screener`, then `context` with select ['plots']); their answers are
// result.screener and result.context (M2 phase 7).
//
// now: what time it is for both engines (`timenow`, the calendar's forecast), in
// milliseconds; without it each reads its own clock.
//
// trace: the L2 trace of DESIGN.md §3 for the global variables: after every
// bar, each `$.let.glb1_x`/`$.var.glb1_x` that exists and its current value
// ({kind: '__trace', bars: [[[name, value], ...], ...]}, before `model`);
// the Rust host prints the same with --trace. Objects are '<object>'. The
// frames of user-function call paths follow as '@k.name' (M2 phase 4): k
// counts, in creation order, the frames holding a traced variable, so the
// two engines need not number their call paths alike.
'use strict'
const path = require('node:path')
const {startJsEngine, startRustEngine, defaultPreview} = require('./node-engine.cjs')
const {toColumns} = require('./columns.cjs')
const {splitLibraries, answerLibrary} = require('./libraries.cjs')

const root = path.resolve(__dirname, '..', '..')
const defaultRuntime = path.join(root, 'web', 'dist', 'pine-runtime.js')
const OUT_OF_MEMORY = 'not supported yet: a script that needs this much memory'

// Captures the generated code and the chart Context. `new Function(..., code)`
// returns a factory whose result is the script's async arrow `$ => {...}`;
// the arrow is wrapped to remember its argument. Kept minimal: the bundle
// sees the same Function (prototype, instanceof) it always does.
function oraclePrelude({dump, raw, trace, strategy, now}) {
  return `{
${now === undefined ? '' : `const NativeDate = Date;
globalThis.Date = class Date extends NativeDate {
  constructor(...args) { if (args.length) super(...args); else super(${now}) }
  static now() { return ${now} }
};`}
const NativeFunction = Function;
let lastContext;
let traceBars = [];
let strategyBars = [];
const traced = name => /^glb1_/.test(name) && !/^glb1_temp_|___once_/.test(name);
const snapshot = context => {
  const bar = [];
  for (const kind of ['let', 'var']) for (const [name, series] of Object.entries(context[kind] ?? {})) {
    if (!traced(name) || !series || typeof series.get !== 'function') continue;
    const v = series.get(0);
    bar.push([name, v === null || !['object', 'function', 'symbol'].includes(typeof v) ? v : '<' + typeof v + '>']);
  }
  bar.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  // The frames of the user-function call paths (context.lctx, in creation
  // order), numbered among those holding a traced variable: '@k.name' for
  // $argument_* and the function-level fnN_x (as x).
  let rank = 0;
  for (const frame of context.lctx?.values?.() ?? []) {
    let found = false;
    for (const kind of ['let', 'var']) for (const [name, series] of Object.entries(frame[kind] ?? {})) {
      const local = name.startsWith('$argument_') ? name : (/^fn[0-9]+_(.*)$/.exec(name) ?? [])[1];
      if (local === undefined || /^temp_|___once_|__loopValue/.test(local) || !series || typeof series.get !== 'function') continue;
      const v = series.get(0);
      found = true;
      bar.push(['@' + rank + '.' + local, v === null || !['object', 'function', 'symbol'].includes(typeof v) ? v : '<' + typeof v + '>']);
    }
    if (found) rank++;
  }
  traceBars.push(bar);
};
// The broker's state at the end of each bar (behind the orders at its close),
// as pine-vm/src/broker/trace.rs writes it.
const number = id => +String(id).replace(/^trade_/, '');
const brokerState = (s, idx) => [
  [s.position_size, s.position_avg_price, s.position_entry_name, s.equity, s.netprofit, s.grossprofit, s.grossloss, s.openprofit,
    s.max_drawdown, s.max_runup, s.equity_peak, s.equity_trough, s.max_drawdown_percent_value, s.max_runup_percent_value,
    s.wintrades, s.losstrades, s.eventrades, s.wintrades_total_profit, s.losstrades_total_loss,
    s.max_contracts_held_all, s.max_contracts_held_long, s.max_contracts_held_short, s.closedtrades.length],
  s.pending_orders.map(o => [o.id, o.direction, o.qty, o.type, o.limit, o.stop, o.bar, o.category ?? '', o.from_entry, o.profit, o.loss,
    o.trail_price, o.trail_points, o.trail_offset, o._base_qty, o._stopTriggered === true]),
  s.opentrades.map(t => [number(t.id), t.entry_id, t.entry_comment, t.entry_price, t.entry_bar_index, t.entry_time, t.size, t.commission,
    t.max_drawdown, t.max_runup]),
  (s._ledger_entries ?? []).map(e => [e.entry_id, e.entry_price, e.qty, e.commission, e._fav, e._adv]),
  s.closedtrades.filter(t => t.exit_bar_index === idx).map(t => [number(t.id), t.entry_id, t.entry_comment, t.entry_price, t.entry_bar_index,
    t.entry_time, t.size, t.commission, t._entry_commission, t.max_drawdown, t.max_runup, t._pineDrawdownPercent, t._pineRunupPercent,
    t.exit_price, t.exit_bar_index, t.exit_time, t.exit_id, t.exit_comment, t.profit]),
];
const watchBroker = context => {
  strategyBars = [];
  // syncToPlot of the first drawing helper ends every bar of the loop; a
  // calculation on a fill is taken back with one too (rollbackDrawings).
  const helper = context._drawingHelpers?.[0];
  if (!helper || typeof helper.syncToPlot !== 'function') return;
  const sync = helper.syncToPlot, back = context.rollbackDrawings;
  let takenBack = false;
  context.rollbackDrawings = function (...args) {
    takenBack = true;
    try { return Reflect.apply(back, this, args); } finally { takenBack = false; }
  };
  helper.syncToPlot = function (...args) {
    if (!takenBack) strategyBars.push(context.strategy ? brokerState(context.strategy, context.idx) : null);
    return Reflect.apply(sync, this, args);
  };
};
const isProgram = code => typeof code === 'string' && code.startsWith('var _r');
const wrapFactory = factory => function (...args) {
  const program = Reflect.apply(factory, this, args);
  if (typeof program !== 'function') return program;
  return function (...inner) {
    const context = inner[0];
    if (context && typeof context === 'object' && context.plots && !context.isSecondaryContext && context !== lastContext) {
      // The script starts again when a year of the calendar was read (T194).
      lastContext = context;
      traceBars = [];
      if (${strategy ? 'true' : 'false'}) watchBroker(context);
    }
    const result = Reflect.apply(program, this, inner);
    if (${trace ? 'true' : 'false'} && context === lastContext) return Promise.resolve(result).then(value => { snapshot(context); return value });
    return result;
  };
};
const OracleFunction = function (...args) {
  const code = args[args.length - 1];
  if (isProgram(code) && ${dump ? 'true' : 'false'}) self.postMessage({kind: '__code', code});
  const made = Reflect.construct(NativeFunction, args);
  return isProgram(code) ? wrapFactory(made) : made;
};
OracleFunction.prototype = NativeFunction.prototype;
globalThis.Function = OracleFunction;
const primitive = v => typeof v === 'symbol' ? '<symbol>' : v === null || (typeof v !== 'object' && typeof v !== 'function') ? v : '<' + typeof v + '>';
const rawPlots = context => Object.entries(context.plots ?? {}).map(([key, p]) => ({key, title: primitive(p?.title),
  // A candle of plotcandle() or plotbar() is an array of its four prices.
  data: Array.isArray(p?.data) ? p.data.map(d => [d.time, Array.isArray(d.value) ? d.value.map(primitive) : primitive(d.value), primitive(d.options?.color)]) : []}));
const post = self.postMessage;
self.postMessage = message => {
  if (${raw ? 'true' : 'false'} && message && message.kind === 'model') {
    try { post({kind: '__raw', plots: lastContext ? rawPlots(lastContext) : null}) }
    catch (error) { post({kind: '__raw', plots: null, error: String(error)}) }
  }
  if (${trace ? 'true' : 'false'} && message && message.kind === 'model') post({kind: '__trace', bars: traceBars});
  if (${strategy ? 'true' : 'false'} && message && message.kind === 'model') post({kind: '__strategy', bars: strategyBars});
  if (message && ['model', 'error', 'done'].includes(message.kind)) { lastContext = undefined; traceBars = [] }
  return post(message);
};
}
`
}

class Oracle {
  /**
   * engine: 'js' | 'rust'; runtime: the worker bundle (js); rustHost: the
   * pine-host executable (rust); dump, raw: see above; timing: the Rust
   * host's own microseconds per stage (result.timing); console: show the
   * worker's console output.
   */
  constructor({engine = 'js', runtime = defaultRuntime, rustHost, rustArgs = [], dump = false, raw = false, timing = false, trace = false, console = false, screen = false, rows = false, strategy = false, now} = {}) {
    this.engine = engine
    this.screen = screen
    this.rows = rows
    this.now = now
    this.columns = new WeakMap()
    this.queue = Promise.resolve()
    this.pending = undefined
    this.closed = false
    const settings = {runtime: path.resolve(runtime), rustHost, rustArgs: [...raw ? ['--raw-plots'] : [], ...timing ? ['--timing'] : [], ...trace ? ['--trace'] : [], ...strategy ? ['--strategy'] : [], ...rustArgs], console}
    this.start = () => {
      this.dead = undefined
      const deliver = m => {
        if (channel !== this.channel) return
        // The process ends after this answer (pine-host/src/memory.rs).
        if (engine === 'rust' && m.kind === 'error' && m.message === OUT_OF_MEMORY) this.dead = m.message
        this.pending?.message(m)
      }
      const fail = message => {
        if (channel !== this.channel) return
        this.dead = message
        this.pending?.message({kind: 'fatal', message})
      }
      const channel = this.channel = engine === 'rust'
        ? startRustEngine(settings, undefined, deliver, fail)
        : startJsEngine(settings, oraclePrelude({dump, raw, trace, strategy, now}), deliver, fail)
    }
    this.start()
  }

  /**
   * A Rust host that ended (its memory limit, code 3 after an answer) is
   * started again for the next run, as its host must do.
   */
  #revive() {
    if (this.dead && this.engine === 'rust' && !this.closed) this.start()
    return this.dead
  }

  /** Runs one static execution; resolves to {model, error, raw, logs, code, ms}. */
  run(source, bars, market, {timeout = 120_000, instanceId = 'screener', props = {}, inputs = {}, answer, requestLimit = 40} = {}) {
    const job = this.queue.then(() => this.#run(source, bars, market, {timeout, instanceId, props, inputs, answer, requestLimit}))
    this.queue = job.catch(() => {})
    return job
  }

  #run(text, bars, market, {timeout, instanceId, props, inputs, answer, requestLimit}) {
    if (this.#revive()) return Promise.resolve({error: this.dead, fatal: true})
    const {source, libraries} = splitLibraries(text)
    return new Promise(resolve => {
      const result = {model: undefined, error: undefined, raw: undefined, logs: [], code: [], reads: [], ms: 0}
      const started = process.hrtime.bigint()
      const finish = () => {
        clearTimeout(timer)
        result.ms = Number(process.hrtime.bigint() - started) / 1e6
        this.pending = undefined
        resolve(result)
      }
      const timer = setTimeout(() => { result.error = 'timeout'; result.timeout = true; finish() }, timeout)
      this.pending = {
        message: m => {
          switch (m.kind) {
            case '__code': result.code.push(m.code); break
            case '__raw': result.raw = m.plots; break
            case '__trace': result.trace = m.bars; break
            case '__strategy': result.strategy = m.bars; break
            case '__timing': result.timing = m; break
            case 'model': result.model = m.value; break
            // The Pine Logs, in the order they were published (M2 phase 8).
            case 'logs': result.logs = [...(m.replace ? [] : result.logs), ...(m.value ?? [])]; break
            // screen: after `done`, what pine-screen-host.ts asks (M2
            // phase 7): the screener view, then the context's plots.
            case 'done':
              if (this.screen) this.channel.post({kind: 'screener', id: 9001})
              else finish()
              break
            case 'reply':
              if (m.id === 9001) {
                result.screener = m.value ?? {error: m.error}
                this.channel.post({kind: 'context', id: 9002, select: ['plots']})
              } else if (m.id === 9002) {
                result.context = m.value ?? {error: m.error}
                finish()
              }
              break
            case 'error': result.error = m.message; finish(); break
            case 'fatal': result.error = m.message; result.fatal = true; finish(); break
            case 'read':
              result.reads.push([m.resource, ...m.args ?? []])
              if (m.resource === 'library') this.#answer(m, answerLibrary(libraries, m.args))
              else if (answer) this.#answer(m, answer(m.resource, m.args ?? []))
              else this.#refuseRead(m)
              break
            default: break
          }
        },
      }
      this.channel.post({kind: 'execute', source, instanceId,
        request: {mode: 'static', bars: this.#bars(bars), market, props, inputs, requestLimit, ...this.now === undefined ? {} : {now: this.now}}})
    })
  }

  /** The bars as the engine takes them. */
  #bars(bars) {
    if (this.engine !== 'rust' || this.rows || !Array.isArray(bars)) return bars
    if (!this.columns.has(bars)) this.columns.set(bars, toColumns(bars))
    return this.columns.get(bars)
  }

  #answer(m, {value, error, status}) {
    if (error !== undefined) return this.channel.post({kind: 'data', id: m.id, error, status})
    this.channel.post({kind: 'data', id: m.id, value: m.resource === 'bars' ? this.#bars(value) : value})
  }

  /** Outside resources (calendars, events) are not provided. */
  #refuseRead(m) {
    this.channel.post({kind: 'data', id: m.id,
      error: '測試行情未提供此外部資源 (' + [m.resource, ...(m.args ?? []).slice(0, 2).map(String)].join(' ') + ')'})
  }

  /** Sends `prepare`; resolves to the reply ({value} or {error}). */
  prepare(text, {timeout = 60_000} = {}) {
    const {source, libraries} = splitLibraries(text)
    const job = this.queue.then(() => this.#revive() ? {error: this.dead, fatal: true} : new Promise(resolve => {
      const timer = setTimeout(() => { this.pending = undefined; resolve({error: 'timeout'}) }, timeout)
      this.pending = {message: m => {
        if (m.kind === 'read' && m.resource === 'library') this.#answer(m, answerLibrary(libraries, m.args))
        else if (m.kind === 'read') this.#refuseRead(m)
        else if (m.kind === 'reply' || m.kind === 'fatal' || m.kind === 'error') {
          clearTimeout(timer)
          this.pending = undefined
          resolve(m.kind === 'reply' ? {value: m.value, error: m.error} : {error: m.message})
        }
      }}
      this.channel.post({kind: 'prepare', id: 1, source, instanceId: 'corpus'})
    }))
    this.queue = job.catch(() => {})
    return job
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.channel.close()
  }
}

// The market of DESIGN.md §0.3's probe, the server's shape.
const defaultMarket = {symbol: 'TWSE:2330', timeframe: '1D', symbolInfo: {ticker: '2330', tickerid: 'TWSE:2330', prefix: 'TWSE',
  root: '2330', description: '2330', type: 'stock', currency: 'TWD', timezone: 'Asia/Taipei', session: '0900-1330',
  session_extended: '0900-1330', pricescale: 100, minmove: 1, mintick: 0.01, pointvalue: 1, mincontract: 1, country: 'TW',
  volumetype: 'n/a', timeframes: {finest: '1S', default: '1D'}}}

module.exports = {Oracle, defaultMarket, defaultRuntime, defaultPreview, oraclePrelude}
