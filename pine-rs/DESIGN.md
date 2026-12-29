# pine-rs: design of the language core (milestone M2)

This document specifies what the Rust engine must reproduce of the current
JavaScript engine, and how the Rust engine is organised to do it. It is the
reference for milestone M2 (the language core: values, variables, history,
functions, control flow, the core built-ins, plots and labels) and fixes the
shape the later milestones (request.*, strategies, the rest of the library)
plug into.

The acceptance rule of the whole project is: **for every stock, the Rust
engine's output is identical to the JavaScript engine's** (plot values and
label texts bit for bit, the same errors). The reference is therefore not
TradingView and not upstream PineTS, but the engine as this site builds it.
Where the two disagree with the Pine manual, this document follows the
engine and says so. Since M7 both follow TradingView where it was asked (§1.10.1,
§1.11.7); what is left apart is in §4.17.

Contents

0. Reference, conventions, tools
1. Execution model of the current engine
2. Proposed Rust architecture
3. M2 implementation phases
4. Known traps (the checklist)
5. Open questions

---

## 0. Reference, conventions, tools

### 0.1 What "the JavaScript engine" is

| Layer | Where | Notes |
|---|---|---|
| PineTS 0.13.1 (LuxAlgo, AGPL-3.0-only) | `web/node_modules/pinets/dist/*.js`; its TypeScript extracted from the source map at `…/scratchpad/pinets-src/src/` (441 files) | Referred to below as **PTS** (`PTS/Context.class.ts:695`). The extracted TS is *upstream*: the site rewrites the bundled JS at build time, so the TS is not always what runs. |
| `@luxalgo/vela-pinets`, `@luxalgo/vela` | `web/node_modules/@luxalgo/vela-pinets/dist/index.js` | Runs PineTS and turns `ctx.plots` into the chart *model* (`pineCtxToModel`, `toScene`, `toLabels`, `markersToLabels`). |
| Build-time string patches (~900) | `web/pine-worker-build.ts` (`workerBundle()`, 45-1099), `web/pine-execution-build.ts`, `web/pine-math-build.ts`, `web/pine-window-build.ts`, `web/pine-collections-build.ts`, `web/pine-strings-build.ts`, `web/pine-direction-build.ts`, `web/pine-drawing-build.ts`, `web/pine-tick-build.ts`, `web/pine-realtime-build.ts`, `web/pine-display-build.ts`, `web/pine-screener-build.ts`, `web/pine-broker-build.ts` (`pine-legacy-*-build.ts` are v1–v5 only) | Each patch is an exact-string (or regex) replacement in the minified bundle; the build fails if a site is not found exactly once. |
| The site's own modules | `web/src/pine-*.ts` (~7,500 lines) | Called from the patched bundle through `globalThis.stock*` hooks: compile checks (`pine-booleans.ts`, `pine-overloads.ts`, `pine-format-diagnostics.ts`, `pine-request-rules.ts`, `pine-order-types.ts`), program rewrites (`pine-unused.ts`, `pine-loop-writes.ts`, `pine-request-expressions.ts`, `pine-seed.ts`), runtime helpers (`pine-numbers.ts`, `pine-libm.ts`, `pine-moments.ts`, `pine-colors.ts`, `pine-timestamp.ts`, `pine-clock.ts`, …). |
| Server load-time patch | `web/src/pine-server-runtime.ts` (`serverRuntime`, `historyFreePass`) | Applied by `pine-screen-host.ts` to `pine-runtime.js`; see §1.14. |
| **The artefact** | `web/dist/pine-runtime.js` (worker bundle), `web/dist/pine-screen-host.cjs` (Node host) | **When the TS, a patch and the bundle seem to disagree, the bundle is right.** Example: `PTS/Context.class.ts:807` rounds every `precision(x)` to 1e-10, but `web/pine-math-build.ts:20-21` makes `precision(x)` the identity unless a digit count is passed. |

### 0.2 Conventions

- `$` is the chart `Context` inside generated code, `$$` the local frame of a
  user-function call (`$.peekCtx()`), `y`/`L` the minified `Series` class.
- "na" means JavaScript `NaN` unless stated: the engine has no other na (§1.8).
- "Path" is a user-function call path (`"_fn0|_fn3"`), "call site" a
  syntactic call, "record" a series the engine keeps for an expression
  (`$.param(...)` storage), "slot" a variable's storage, "carry" the
  end-of-bar copy of every series' current value into the next bar's slot.
- File references are `path:line`; for a patch, the line of the patch in the
  site's build file (the bundle itself is minified).

### 0.3 Tool: see the code the engine really runs

The generated JavaScript is the most precise statement of the semantics. The
real (patched) generated code can be captured by running the built worker in
Node and intercepting `new Function`:

```js
// node dump.mjs web/dist/pine-runtime.js script.pine [bars]
import {readFile} from 'node:fs/promises'
import {Worker} from 'node:worker_threads'
const [runtimePath, scriptPath, n = '12'] = process.argv.slice(2)
const runtime = await readFile(runtimePath, 'utf8'), source = await readFile(scriptPath, 'utf8')
const day = 86400000, t0 = Date.UTC(2026, 0, 5, 1)
const bars = Array.from({length: +n}, (_, i) => ({time: t0 + i * day, closeTime: t0 + i * day + 16200000,
  open: 100 + i, high: 102 + i + i % 3, low: 98 + i - i % 2, close: 98 + i + (i * 7) % 5, volume: 1000 + 10 * i}))
const market = {symbol: 'TWSE:2330', timeframe: '1D', symbolInfo: {ticker: '2330', tickerid: 'TWSE:2330',
  prefix: 'TWSE', timezone: 'Asia/Taipei', session: '0900-1330', type: 'stock', currency: 'TWD', mintick: 0.01}}
const w = new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
const F=Function,H=function(...a){const b=a.at(-1);if(typeof b==='string'&&b.startsWith('var _r'))
parentPort.postMessage({kind:'__code',code:b});return F(...a)};H.prototype=F.prototype;globalThis.Function=H;
self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));\n` + runtime, {eval: true})
w.on('message', m => {
  if (m.kind === '__code') console.log(m.code)
  else if (m.kind === 'model' || m.kind === 'error' || m.kind === 'fatal') { console.log(JSON.stringify(m.value ?? m.message)); w.terminate() }
})
w.postMessage({kind: 'execute', source, instanceId: 'x', request: {mode: 'live', market, bars}})
```

Every example of generated code in this document was produced this way (the
static mode used by the server is `mode:'static'`, §1.12). It should become
`pine-rs/tools/dump-transpiled.mjs` and the Rust compiler should be able to
print its IR in a comparable shape (§3, phase 0).

### 0.4 Scope of the Rust engine

- Only `//@version=6` scripts. Anything else stays on the JavaScript engine.
- Static mode only: all bars are historical and confirmed, each bar runs once.
  Realtime ticks, `varip` rollback, `updateTail`, `calc_on_every_tick` are
  noted where the design must leave room, and deferred.
- M2 left out `request.*` (M3), drawings and data (M4), strategies (M5),
  libraries, `indicator(timeframe=)` and footprints (M6). What is still left
  out is refused with an "unsupported" status, and the host runs the script
  on the JavaScript engine; §3 lists it by count.

---

## 1. Execution model of the current engine

### 1.1 The pipeline

For a v6 script the worker (`web/src/pine-worker.ts`) runs, in this order:

| # | Stage | Where | Effect that matters for execution |
|---|---|---|---|
| 1 | Text rewrite | `pine-seed.ts:51-71` (`lowerPineSeeds`, `pine-worker.ts:155`) | CR LF and CR become LF; `request.seed(...)` is rewritten into `request.security("__PINE_SEED__~…", "1D", …)`. Every later column refers to the rewritten text. |
| 2 | Parse | PineTS `pineToJS/parser.ts` + parser patches | Already ported: `pine-syntax` (same tree, same errors). PineTS lowers while parsing: range loops, `once`, if-expressions (`ConditionalExpression` with `_stockIfBlock`/`needsIIFE`), loop values (`_stockLoopResult` temporaries). |
| 3 | `resolvePineBooleans` | `pine-booleans.ts:36` via `pine-worker-build.ts:368-375` | v6 type checks (compile errors) **and runtime rewrites**: else-less bool if → `false`, string `na` branches → `""`, carry-if, bool switch default `false`, object-field guards, tint folding (§1.8, §4). Returns the plot count. |
| 4 | Link libraries | PineTS `linker.ts` | §1.17: what the script uses of them becomes part of its body. |
| 5 | `resolvePineOverloads` | `pine-overloads.ts` | Renames overloads `name$overloadN`, rewrites method calls into plain calls, clones untyped functions per call signature (§1.11). |
| 6 | Validators | `pine-order-types.ts`, `pine-strings-build.ts` (`stockValidatePineStrings`), `pine-study-timeframe.ts`, `pine-request-rules.ts` | Compile errors only; `pine-request-rules.ts:229-240` also tags `x[n]` nodes with `_stockHistoryLimit` (§1.4). |
| 7 | `analyzeInputs` | PineTS `inputs/analyzeInputs.ts` + `pine-declaration.ts` | Binds `indicator()` arguments in TradingView's positional order, folds `calc_bars_count`/`timeframe`/`timeframe_gaps`. |
| 8 | Code generation to "PineTS syntax" JS | PineTS `pineToJS/codegen.ts`, after `prunePineLoopWrites` (`pine-execution-build.ts:135`) | **Re-associates operators** (`a + (b + c)` is emitted `a + b + c`, §4 T1); drops for-in writes TradingView drops (`pine-loop-writes.ts`). |
| 9 | Transpile | `PTS/transpiler/index.ts:122-298` | acorn parse → `AnalysisPass` (scopes, UDT registry) → `TypeInferencePass` (v6: only `array.from` element typing) → `LazyOperandPass` → `runTransformationPass` (hoisting, `$.get`, `$.init`, call ids) → `transformEqualityChecks` → display arithmetic → async propagation. |
| 10 | Site post-passes | `pine-execution-build.ts` | `*` → `$.stockPineMultiply`, `+`/`+=` → `$.stockCheckStringLength`, history offsets → `$.stockHistoryOffset`, function parameters → `$.stockFunctionParameter`, loop guards → `$.stockLoopDeadline`/`$.stockCheckLoop`, object-field guards → `$.stockObjectReceiver`. |
| 11 | Dead-code removal | `pine-unused.ts:749-891` (`removeUnusedPineCode`, wired at `pine-worker-build.ts:516-534`) | Removes every statement no output depends on (§1.11.4). **Observable.** |
| 12 | Request projections | `pine-request-expressions.ts`, `pine-unused.ts` | M3. |
| 13 | Compile | `new Function` | Plot budget checked before the first bar: `RE10140` above 64 plots (`pine-plot-budget.ts:34-37`). |
| 14 | Run | `PineTS._runComplete` → `_executeIterations` | §1.2. Discovery passes may restart the whole run (§1.13). |
| 15 | Model | vela `pineCtxToModel`/`toScene` (patched in `pine-worker-build.ts:63-283`) | §1.12. |

The Rust engine collapses stages 2–12 into: parse (done) → semantic analysis
→ IR. Stages 3, 5, 8 (re-association, loop-write pruning), 10 and 11 change
what runs; they are not optional.

### 1.2 The bar loop

`PTS/PineTS.class.ts:1283-1412` (`_executeIterations`), loop head patched by
`web/pine-realtime-build.ts:135-168` (strategy and live parts only):

For each bar `i` from `startIdx` to `endIdx-1`:

1. `context.idx = i`; `context._execTick++`.
2. Push the bar into the context's built-in series (`PineTS.class.ts:1290-1301`):
   `close, open, high, low, volume, hl2, hlc3, ohlc4, hlcc4, openTime,
   closeTime` and `bar_index` (pushes `i`). These are `Series` whose `data`
   holds every bar since the first. `time` and `time_close` are
   `TimeHelper`s over `openTime`/`closeTime`.
3. Strategy order processing (not M2).
4. `const result = await transpiledFn(context)` (`:1334`). The script body is
   one async arrow; it returns nothing for a Pine script, so the result
   collection at `:1351-1377` is inert. Outputs are side effects on
   `context.plots` (plots, markers) and on the drawing helpers.
5. Every drawing helper's `syncToPlot()` serialises the live objects into
   `context.plots['__labels__']` etc. (`:1379-1385`).
6. **The carry** (`:1387-1410`): for the main context and for **every** local
   frame ever created (`context.lctx`, one per user-function call path), for
   each container `const`, `var`, `let`, `params`, for every entry:
   a `Series` gets `data.push(series.get(0))`; a plain array (the scalar
   records of `$.param`) gets `push(last)`. Every variable therefore gets a
   new slot per bar that starts as a copy of the current value, whether or not
   its declaration ran on that bar.

`_runComplete` (`PineTS.class.ts:523-556`, patched) runs bars `0..n-2`, takes
a var snapshot, then runs the last bar. In static mode the snapshot has no
observable effect.

Bars. The bars are the host's (daily bars for the notification service, 500
by default; §1.12.5), after the `calc_bars_count` window
(`pine-declaration.ts:52-82`): `bar_index` 0 is the first bar of the window
and `model.anchorTime` its time.

Built-in variables read per bar (static mode):

| Variable | Value | Source |
|---|---|---|
| `bar_index` | `i` | `Context.class.ts:283-285` |
| `last_bar_index`, `last_bar_time` | per-bar series of the right edge as seen on that bar; constant in static mode (`marketData.length-1`, last bar's open time) | `web/pine-tick-build.ts:9-18` |
| `barstate.isfirst` / `islast` | `idx === 0` / `idx === length-1` | `PTS/namespaces/Barstate.ts`; `islast` redefined by `installBarState` (`web/src/pine-requests.ts:338-372`), same value without a live tick |
| `barstate.ishistory` / `isrealtime` | a static run has no forming bar and no live chart: `ishistory` is `true` and `isrealtime` `false` on **every** bar (PineTS's own getters, which made the last bar "realtime", are replaced) | `installBarState`, `web/src/pine-requests.ts:338-372` |
| `barstate.isnew` | `true` (no live ticks) | same |
| `barstate.isconfirmed` | `!bar.forming`: `true` on every bar of a static run (the server removes trailing forming bars, §1.12.5); **no clock** | same; `fixnan`'s state commit depends on it (`pine-execution-build.ts:154-168`) |
| `barstate.islastconfirmedhistory` | `idx === length-1` (nothing forming): the last bar only | same |
| `timenow` | `Date.now()` | `Context.class.ts:309-311` |
| `time_tradingday` | midnight UTC of the close's date in the symbol's time zone (series) | `pine-tick-build.ts:23-36` |

`Date.now()` (`timenow`, `pine-clock.ts`) must be a host input in Rust (§2.9); `barstate.*` reads no clock in a static run.

### 1.3 Storage: containers and names

Every Pine variable lives in an object keyed by a generated name:

| Pine construct | Generated storage | Example |
|---|---|---|
| global declaration `x = …`, `float x = …` | `$.let.glb1_x = $.init($.let.glb1_x, …)` | |
| `var x = …` / `varip x = …` | `$.var.glb1_x = $.initVar($.var.glb1_x, …[, true])` | varip sets `series.varip` |
| `type T` | `$.const.glb1_T = $.init($.const.glb1_T, Type({...}, "T"))` | |
| `enum E` | `$.let.glb1_E = $.init($.let.glb1_E, {up: 'Up', down: 'down'})` | members are their **titles** (§1.8) |
| declaration in a block (all are statements, §1.10.1) | `$.let.if2_t`, `$.let.for1_x`, `$.var.for1_c`, … | its own slot, distinct from a same-named global (a block local may shadow an outer name) |
| declaration in a function | `$$.let.fn1_x`, `$$.var.fn1_c`, block inside a function `$$.let.if2_t` | `$$ = $.peekCtx()`, one frame per call path |
| function parameter | `x = $.stockFunctionParameter($$, k, x)` → `$$.let["$argument_k"]` | §1.6 |
| tuple declaration `[a, b] = f()` | `$.let.glb1_temp_1 = $.init(…, $.toTuple(f(), 2))`, then `$.let.glb1_a = $.init(…, $.get(temp_1, 0)[0])` | the tuple itself is a slot |
| expression record `(e)[n]`, call argument `f(e)` | `const pN = $.param(e, undefined, 'pN')` → `$.params.pN` (array) | inside a function the key is `$$.id + 'pN'` but the array still lives in the **global** `$.params` |
| `for i = a to b` counter, `for x in xs` element | **plain JavaScript `let`/`const`**, no series | `i[1]` is CE10070 (§4 T59) |

Names are `${scopeType}${scopeCount}_${name}` (`PTS/transpiler/analysis/ScopeManager.ts:555-568`).
The counts are per scope type over the whole script, so every lexical
declaration gets its own storage; the Rust engine needs the identity, not the
spelling.

### 1.4 The life of a value: init, initVar, set, get, param, carry

| Operation | Generated for | Semantics (static mode, v6) | Source |
|---|---|---|---|
| `$.init(trg, src)` | every execution of a plain declaration | value = `src.get(0)` if `src` is a Series; `src[0]` if `src` is `[[…]]` (a tuple); `src[len-1]` for a flat array; else `src`. If `trg` is undefined: new `Series([value])` (first execution creates the slot). Else **overwrite the last element** (`data[len-1] = value`). A v6 boolean value sets `beforeStart = false`. No rounding. | `PTS/Context.class.ts:695-735` |
| `$.initVar(trg, src, varip)` | `var`/`varip` | If `trg` exists: return it (the carry already copied the last value). Else evaluate `src` if it is a thunk (drawings in `var` initialisers are wrapped `() => label.new(…)`; UDT field thunks are forced), then create `Series([value])`. `precision(value)` is the identity (`pine-math-build.ts:20-21`). **The initialiser expression's hoisted parts run on every bar** (§1.5). | `PTS/Context.class.ts:752-796`; loop initialisers: `pine-execution-build.ts:620-636, 935-944` |
| `$.set(trg, v)` | `:=`, `+=`, … | `data[len-1] = v` (v6: no rounding, `pine-execution-build.ts:639-640`). | `PTS/Context.class.ts:890-905` |
| `$.get(src, n)` | every read | `n` null/NaN → 0; fractional `n` → `Math.trunc`; Series → `series.get(n)`; flat array → `arr[len-1-n]` or NaN; anything else (a scalar, a JS loop counter) → returned as is, **`n` ignored**. | `PTS/Context.class.ts:858-887` |
| `Series.get(n)` | | `k = len-1-(offset+n)`; `k < 0` → `beforeStart` (NaN, or `false` for a v6 bool series); `k ≥ len` (negative offset) → NaN. | `PTS/Series.ts:9-24` |
| `$.param(src, n, name)` | the arguments of `nz`, `int`, `float`, `bool` and user calls, every `(expr)[n]` record | a string → returned as is; a Series → returned (or a **view** with `offset += n`, sharing the data); a scalar helper → its value; any other object (`null`) → returned as is; an array → a `Series` over it; a scalar → stored in `$.params[name]`: first call pushes, later calls **overwrite the last element**; returns `typedSeries` over that array (`beforeStart` `false` when this call's value is a boolean). | `PTS/Context.class.ts:825-850`; site version with a 4th "record history" flag in the bundle |
| `math.param(src, n, name)` | the arguments of `math.*` | the same record, without `typedSeries` (`beforeStart` NaN) | `rH`, bundle |
| `na.param`, `plot.param(src, n)` | the arguments of `na()`, `plot()` | `Series.from(src).get(n)`: a series' value `n` back; anything else is itself at `n = 0` and NaN (`beforeStart`) further back — no record | bundle (`Vi`, `da` classes) |
| `$.init(trg, src, k)` | a declaration whose value is `(literal)[k]` or `(x[a])[k]` with a literal `k` | `init` ignores `k` for a non-array: the value is the literal (or `x[a]`) itself (§4 T58) | probe |
| carry | end of every bar | `data.push(get(0))` for every Series and record, in every frame. | `PTS/PineTS.class.ts:1387-1410` |

Consequences:

- A series' length is the number of bars since its first execution. `x[k]`
  with `k` ≥ that length reads `beforeStart`.
- A variable whose declaration did not run on a bar still advances: its value
  on that bar is the previous bar's (carry-forward). `x[1]` inside a block
  that runs every other bar reads the value carried from the previous bar,
  not the block's previous execution. Probe (`if bar_index % 2 == 0` /
  `t = bar_index * 10` / `a := t[1]`) gives `[na, -, 0, -, 20, -, 40, …]`.
- `$.param` with a series argument aliases it: `f(close)` passes the `close`
  Series object itself; `nz(c1[1])` passes a view of `c1` at offset 1. A
  history reference of something that is not a series, written as an
  argument, depends on the namespace (§4 T59): `nz(i[1])` records `i`,
  `na(i[1])` is NaN.
  `$.param` with a computed argument creates a record keyed by the call
  site's `pN` (plus the path inside a function).
- Storage is never truncated: series grow by one element per bar for the whole
  run (§1.14 for the server's exception).

History bounds. `pine-request-rules.ts:229-240` tags each `x[n]` in a v6
script with a limit: 10000 when `x` is an unshadowed built-in price/time
series (`open high low close volume time time_close hl2 hlc3 ohlc4 hlcc4`),
5000 otherwise; a literal `n` within `[0, limit]` is not tagged. A tagged
offset is evaluated by `$.stockHistoryOffset(n, limit, "f():line")`
(`pine-execution-build.ts:221-230`), which throws `RE10007` ("…between 0
and 10000") or `RE10008` ("…too far from the current bar (N bars back)…
between 0 and 5000") for `n < 0` or `n > limit`. A literal out of range is
therefore a runtime error on the first bar that executes it, not a compile
error. There is no limit on how much history is kept.

### 1.5 Evaluation schedule: hoisting, records, laziness

The transformer does not evaluate expressions where they are written. For
each statement it emits a prelude of `const` temporaries, then the statement:

```
const p1 = ta.param(x, undefined, $$.id + 'p1');      // argument record or alias
const p2 = ta.param(3, undefined, $$.id + 'p2');
const temp_1 = ta.sma(p1, p2, $$.id + "_ta0");          // the call itself
$.set($$.let.fn1_r, $.get($$.let.if2_t, 1) + temp_1);   // the statement
```

Rules (`PTS/transpiler/transformers/ExpressionTransformer.ts`,
`StatementTransformer.ts`, `ScopeManager.ts:642-760`, `LazyOperandPass.ts`):

1. **Namespace calls** (`ta.*`, `math.*`, `str.*`, `array.*`, `label.*`,
   `plot`, …) and their argument records are hoisted ahead of the statement
   that contains them, left to right, inner calls first. Inside a call's
   arguments the order is `transformFunctionArgument`'s
   (`ExpressionTransformer.ts:1002-1225`): every argument's record is
   taken before the calls of the next argument (`math.max(f(close),
   ta.sma(array.size(a), 3))` runs `f`, then `ta.sma`: *corrected in M3*,
   `DESIGN-M3.md` R36, `Lowering::placed`), and the nested expressions of an
   argument are transformed before the calls at its own level, so
   `math.max(math.abs(c) - (math.floor(o) - 1), 1)` hoists `math.floor`
   before `math.abs`; a constant getter written as an argument itself
   (`math.max(math.e, 1)`, `plot(x, color=color.red)`) is always hoisted
   (`const temp_N = math.e()`), even inside a lazy operand, while one
   inside an argument's expression is called in place by the walk that
   reaches it and hoisted by the next enclosing walk, if any; nothing inside
   the arguments of a deferred (lazy) call is hoisted
   (`pine-sema/src/order.rs`).
2. **User-function calls** are not hoisted: `$.call(f, id, p3)` stays inline,
   but its argument records (`const p3 = $.param(close, …)`) are hoisted
   (inside a lazy operand they stay inline too:
   `c ? $.call(f, "_fn0", $.param(bar_index, undefined, 'p1')) : -1`).
3. **Lazy operands are not hoisted**: both branches of `?:` (and of an
   if-expression lowered to `?:`), the right operand of `and`/`or` (v6), a
   `while` condition (`StatementTransformer.ts:1037-1046`; a `for` header too,
   `:852-1007`). Calls in them are emitted inline, so they run only when the
   operand is evaluated. A `ta.sma` in the untaken branch of `?:` does not
   see that bar (probe: `cond ? ta.sma(close,2) : ta.sma(open,2)` →
   both calls inline with ids `_ta1`, `_ta2`).
4. `request.*` calls are never lazy (`LazyOperandPass.ts:75-89`).
5. **History records are eager even in lazy operands**: `(e)[n]` becomes
   `const pN = $.param(e, …)` hoisted with `addEagerHoistedStatement`
   (`ExpressionTransformer.ts:591-640`), so the record is taken on every bar
   the enclosing statement runs, then `$.get(pN, n)`. Not in a loop
   condition. In an `else if` condition the record goes to the frame of the
   first `if` of the chain (`ScopeManager.ts:652-664`), i.e. it is taken
   whenever the whole `if` statement runs — together with what its own
   expression hoisted (`(nz(v[1]) > x)[k]`: `const p3 = $.param(v, 1)` goes
   along, ahead of the record; probe and fuzzer, M2 phase 3).
6. A built-in *variable* with history (`ta.obv[1]`) is recorded at the script
   body's top level on every bar (`namespaceVariableHistory`,
   `ExpressionTransformer.ts:546-576`).
7. UDT field history `b.c[n]`: for a per-bar (`let`) instance, `$.get(b, n).c`
   (the object stored n bars ago, as it is *now*: objects are references);
   for a `var` instance or a parameter, a record of `b.c` hoisted to the
   function's or script's top-level statement (`udtFieldHistory`,
   `ExpressionTransformer.ts:222-260`).
8. Blocks with a value are statements before the code is generated (§1.10.1);
   what they hoist runs only when their branch does.
9. Dead-code removal (§1.11.4) runs after all this and may delete any of the
   hoisted statements whose value no output needs.

The Rust IR must carry this schedule explicitly (§2.4): which sub-expressions
run in a statement's prelude, in which order, and which stay inline.

### 1.6 User functions and call paths

Generated shape (patched):

```
function f(x) {
  const $$ = $.peekCtx();
  x = $.stockFunctionParameter($$, 0, x);
  $$.var.fn1_n = $.initVar($$.var.fn1_n, 0);
  …
  return …;
}
… $.call(f, ["_fn0", "#main():12"], p3) …
```

- **Call id.** Each written call gets `_fnN` (`ScopeManager.getNextUserCallId`),
  plus a frame label used only to extend error messages. `$.call`
  (`PTS/Context.class.ts:1039-1050`, replaced by `pine-execution-build.ts:328-339`)
  pushes the id; the **path** is the parent path joined with `|`
  (`Context.class.ts:969-978`). It calls the function, turns an `undefined`
  result into NaN, appends the frame to a thrown error and pops.
- **Frame.** `$.peekCtx()` (`Context.class.ts:996-1011`) returns
  `lctx.get(path)`, creating `{id: path, let: {}, const: {}, var: {}}` on the
  first call. A frame lives for the rest of the run and is carried every bar
  (§1.2 step 6). One frame per **path**: a function called from two places,
  or from the same place through two different callers, has independent
  `var`s, argument histories and built-in states; a call inside a loop uses
  one path for all iterations.
- **Arguments.** `stockFunctionParameter(frame, k, source)`
  (`pine-execution-build.ts:140-145`) stores the argument's current value
  (`Series.from(source).get(0)`) with `$.init` into `frame.let["$argument_k"]`
  and rebinds the parameter to that Series. So `x[1]` inside the function is
  the argument's value at the previous bar *for this path* (carried when the
  path was not called). Probe: `f` called every third bar with `bar_index`
  returns `x[1]` = 0, 3, 6 on bars 3, 6, 9.
  Default values are evaluated by JavaScript default parameters before the
  binding (`stockBindFunctionParameters`, `pine-execution-build.ts:798-…`).
- **State keys inside functions.** Built-in call sites use
  `$$.id + "_taN"`, argument records `$$.id + 'pN'`, i.e. the path string
  concatenated with the site's id.
- **Return.** The last statement's value; an `if` with no `else` whose test is
  false gives `undefined` → NaN. Tuples are returned as `[[a, b]]` and
  unpacked with `$.toTuple(value, arity)` (`Context.class.ts:680-688`): a flat
  array (from an if/switch value) is wrapped, a non-array (a block that
  returned nothing) becomes `[NaN × arity]`.
- **Methods.** A user method on a UDT receiver is a plain function marked
  `__pineMethod__`; calls are `$.call($M_name, id, receiverRecord, …)`
  (`receiverRecord = $.param($.get(p, 0))`). Where the receiver's type is not
  known statically, `$.callMethod` (`Context.class.ts:1060-1080`) dispatches at
  runtime: an na receiver → `undefined`; a matching user method → `$.call`;
  else the built-in method if its name is in `BUILTIN_METHOD_NAMES`.
  Overloaded functions are renamed and specialised before this (§1.11.3).
- **History of outer values inside a function.** `stockScopeFunctionHistory`
  (`pine-execution-build.ts:813-861`) rewrites every `$.get(X, n)` /
  `$.param(X, n)` with `n ≠ 0` in a function body, where `X` is `bar_index`,
  `session.isX` or a global Pine variable, to read a local series initialised
  at function entry with `$.stockFunctionParameter($$, "<key>", X)`. So
  `bar_index[1]` or `myGlobal[2]` inside a function is the value captured when
  this path last *entered* the function (carried on bars it was not called),
  while `close[1]` still reads the real bar history.
- **Recursion.** Pine forbids it; PineTS would grow the path. Out of scope
  (open question 5.6).

Completed in M2 phase 4 (probes with `tools/dump-transpiled.mjs`, then the
fuzzer; implemented in `pine-sema/src/func.rs`):

- **Call arguments** are `$.param` records hoisted ahead of the statement in
  *parameter* order (named arguments are moved to their parameter; missing
  ones take the JavaScript default parameter, a literal), inner calls
  first (`f(f(a), k(b))` numbers the inner calls `_fn0`, `_fn1`, the outer
  `_fn2`); inside a lazy operand they stay in the call
  (`$.call(f, "_fn2", $.param(open, …))`). At the top level the call gets
  the record (a series), inside a function `$.get(pN, 0)` (the value); the
  binding takes the current value either way. Call numbers follow the
  transformation order (function bodies where they are declared); only
  their identity matters, since a path is `caller path | _fnN`.
- **`$$`** is created by `$.peekCtx()` at entry only when the body needs it
  (parameters, locals, records); a function without parameters or locals
  (`f() => close`) has no frame at all.
- **Return value** of the last statement: an expression is returned; a
  declaration or an assignment (`:=`, `+=`, `var`) runs and returns
  `$.get(x, 0)`; an `if` statement returns from each branch the same way
  (an assignment in a branch: `$.set(x, v); return $.get(x, 0)`) and gives
  na without `else`; a tuple literal is `[[a, b]]`; a `switch` or a loop is
  written out as statements (§1.10.1). A bare built-in series is read
  (`return $.get(close, 0)`). An expression with a past or a call in a `?:`,
  an `and` or an `or` is a variable of its own first, so its past counts
  every turn of the function.
- **Captures** (`stockScopeFunctionHistory`) rewrite only `$.get(X, n)`
  and `$.param(X, n)` (callee object `$`): `math.abs(g[1])` (`math.param`)
  and `na(g[1])` read the global's real history. `bar_index` is captured
  for any `$.param(bar_index, …)`, even without an offset (`nz(bar_index)`,
  `f(bar_index)` inside a function: same value, but the capture slot
  `$argument_bar_index` exists); a global only with an offset that is not
  the literal 0 (`$.param($.let.glb1_g, undefined, …)` is excluded). The
  captures run before the parameters are bound.
- **Dead code** is removed inside function bodies (an unused `var` does not
  exist), every `return` being an effect; the parameter bindings are not
  pure and always stay.

### 1.7 Built-in stateful functions (`ta.*` and friends)

**Keying.** The transformer appends a call-site id as the last positional
argument of every `ta.*` call, `math.random`, `math.sum` and (site)
`timeframe.change` (`PTS/transpiler/transformers/ExpressionTransformer.ts:1919-1950`,
`pine-execution-build.ts:307-313`): the literal `"_taN"` in the script body,
`$$.id + "_taN"` anywhere inside a user function (including its `if`/`for`
blocks). `fixnan` gets `"fixnan#N"` / `$$.id + "fixnan#N"`
(`pine-execution-build.ts:170-177`). The state lives in
`context.taState[key]`. So the key is **(call path, static site)**: two
calls of a function from different sites have separate states, a call inside
a loop shares one state for all iterations. Exceptions with a literal key
even inside functions (shared by every path): built-in *variables*
auto-called without parentheses (`ta.tr`, `ta.obv`, `ta.vwap`, …) and their
history `ta.obv[1]` (`ExpressionTransformer.ts:1495-1530, 541-560`). The site
also appends a source-frame argument after the id for `ta.range`,
`percentrank`, `percentile_*`, `pivot_point_levels`, `mom`, `roc`, `change`
(error messages only).

**Bar protocol.** Most states hold a committed part (end of the previous bar
the site ran) and a tentative part (this bar):
`if (context.idx > state.lastIdx) { prev = current; lastIdx = idx }`, then the
call computes from `prev` and overwrites `current` (`ema.ts:30-39`, `rma`,
`rsi`, `atr`, `cum`, `barssince`, `valuewhen`; windows truncate back to
`savedEnd`, `nonNaWindow.ts:147-170`; `CarryHistory`, `history.ts:411-434`).
Consequences: **a second call on the same bar recomputes from the bar's
starting state and the last call wins** (probe: `for i = 0 to 2` / `s +=
ta.sma(close, 3)` equals `3 * ta.sma(close, 3)`); **a bar on which the site
does not run does not exist for it** (lazy operands, untaken branches,
functions not called): windows hold only values from bars where the call
ran — except the `CarryHistory`-based ones (`ta.change`, `mom`, `roc`, `dev`),
which fill the skipped bars with the site's last value. Two exceptions (`PTS/namespaces/ta/utils/naAware.ts:13-29`,
`percentileArray.ts:40-71`): the cross family and `rising`/`falling` use
`barState`; a second call with the same key in the same execution tick sets
`state.shared = true` **for good**, after which every call walks the source
series' history instead of using state; percentile arrays accumulate repeated
calls.

**Window sums.** `nonNaWindow`/`History` (`PTS/namespaces/ta/utils/history.ts:37-202`)
keep prefix sums in double-double form. Push (`:87-120`):
`y = na ? 0 : x; a = ph[p]; s = a + y; bb = s - a; e = (a - (s - bb)) + (y - bb) + pl[p]; hi = s + e; ph[p+1] = hi; pl[p+1] = e - (hi - s)`.
Window sum (`:171-186`): the same two-sum between `ph[p]` and `-ph[p-n]`,
plus `pl[p] - pl[p-n]`. **The prefix starts at the site's first push and is
never rebased**, so the rounding of `ta.sma` depends on the whole history of
the site. `wsum` (`:189-201`) uses Dekker's `twoProdLo`
(`SPLIT = 134217729`). `at(i)` keeps `max(5000, 2*length)` values. Windows
push only **finite** values (`pine-window-build.ts:50`); their first-call
backfill from the source series is removed (`pine-worker-build.ts:1046-1051`),
but `wma`, `dev`'s carry, `linreg`/`rci` and percentiles still backfill from
the source history (inconsistent, copy it).

Exact behaviour of the four examples (v6, after patches):

| Function | State and warm-up | Value | na / ±Inf input | Refs |
|---|---|---|---|---|
| `ta.sma(src, len)` | `nonNaWindow(key, src, len)` of finite values pushed on bars the site runs | `win.sum / len` (double-double window sum, no rounding); NaN while fewer than `len` values or `!(len >= 1)` | not pushed; once the window is full the previous average is returned again | `sma.ts:6-17`, `pine-execution-build.ts:471-472` |
| `ta.ema(src, len)` | `{lastIdx, prevEma, prevInitSum, prevInitCount, prevResidual, current…}`; seeding over the first `len` finite inputs: `residual += pine_sum_residual(sum, x, sum + x)`, `sum += x`; at `count == len`: `(sum + residual) / len` | after the seed `prev + (2/(len+1)) * (x - prev)` (this form, not `α·x + (1-α)·prev`) | returns NaN, `current = prev` (state unchanged) | `ema.ts`, `pine-window-build.ts:53-68` |
| `ta.change(src, len = 1)` | `CarryHistory`, **no backfill in v6**: history starts at the site's first evaluation; bars the site skipped repeat its last value | `x - h.at(len)`; NaN while `h.size <= len`. A bool source gives a **number** (`true - false`), e.g. `str.tostring(ta.change(c))` prints `0`/`1`/`-1` | NaN arithmetic | `change.ts`, `pine-window-build.ts:13-16, 69`; errors RE10003 (na length), RE10001 (≤ 0), RE10004 (> 5000), `:135-160` |
| `ta.crossover(a, b)` | `crossPair`: the previous pair is the site's last *valid* pair from an earlier bar (carried through na and skipped bars); first evaluation has none | `p1 <= p2 && c1 > c2` with **plain JS comparisons, no 1e-10 tolerance** | current na → `false` (v6); previous na → `false` | `crossover.ts`, `naAware.ts:66-104`, `pine-window-build.ts:19-25` |

Other built-ins in the first set (each implementation cites its source and
patch):

- `ta.rma`: seed is the plain `sum / len` (not compensated), then
  `(prev * (len - 1) + x) / len`; non-finite input → NaN, state kept
  (`pine-math-build.ts:25`, `pine-window-build.ts:59-60`).
- `ta.rsi`: seed averages are `reduce((a, b) => a + b, 0)` over the first
  `len - 1` committed gains plus the current one, `/ len`; then RMA;
  result `|down| <= 1e-10 ? 100 : |up| <= 1e-10 ? 0 : 100 - 100 / (1 + up/down)`
  (`rsi.ts`, `pine-math-build.ts:30-31`).
- `ta.stdev`/`ta.variance`: `pineWindowVariance(values newest first,
  win.sum, biased)` (`pine-moments.ts:21-27`): Neumaier sum of squares,
  `q/n - m*m` or `q/(n-1) - (sum*m)/(n-1)`, `max(0, ·)`; `stdev` = `Math.sqrt`
  (`pine-worker-build.ts:329-345`).
- `ta.highest`/`ta.lowest`: NaN while `context.idx < len - 1` (**the bar
  index, not the number of calls**); then the extreme of the newest
  `min(len, size)` values the site saw; `highestbars` returns `-0` when the
  current bar wins (`highest.ts`, `history.ts:294-376`, `extremeBars.ts:19-20`).
- `ta.valuewhen`: commits the previous call's pending value on a new bar;
  `occurrence` fractional indexes `values[1.5]` → `undefined` (`valuewhen.ts`).
- `ta.barssince`: `cond ? 0 : prev + 1` **per call, not per bar**; NaN until
  the first true (`pine-worker-build.ts:1056-1066`).
- `ta.cum`: naive `prev + x`; non-finite → NaN with the sum kept.
- `ta.tr`: **default `handle_na` is `false`** (`pine-direction-build.ts:81`):
  NaN on bar 0; `ta.atr` uses `high - low` on bar 0 and reads `close[1]` from
  the chart data directly.
- `ta.rising`/`ta.falling`: compare with the value at the site's previous
  evaluation (`pine-worker-build.ts:1054-1063`).
- `fixnan`: per-site `{bar, previous, current}`; `current` is committed only
  when `barstate.isconfirmed` (`pine-execution-build.ts:154-168`).
- `ta.dmi`, `ta.supertrend`: replaced by `web/src/pine-direction.ts`.

The Rust `BuiltinState` of a site reproduces exactly these structures (the
double-double prefix included); the catalogue records, per built-in, which
of the three repeat-call behaviours it has (recompute, shared walk,
accumulate) and whether it backfills.

Completed in M2 phase 6 (read from the pretty-printed bundle — `acorn` +
`astring` over `web/dist/pine-runtime.js`, the `ta` factories `RW` … `dY`
and their helpers `wr`/`ux`/`td` (windows), `Os` (carried history), `Ku`
(carried ring), `VS`/`ub`/`jS` (cross and trend), `xm` (percentiles),
`ox`/`hm` (mode), `dp`/`Zf`/`Jf` (`pine-direction.ts`); then the fuzzer):

- **Arguments.** Every argument is `ta.param(x, n, 'pN')` (`AG`; `math.sum`
  uses `math.param`, the same here): a variable's, a parameter's or a
  price series' `Series` is passed as is (`n` makes a view, whose
  `beforeStart` is NaN), anything else is a record of the value (strings
  and booleans too, no `typedSeries`). No entry capture inside functions
  (`stockScopeFunctionHistory` rewrites `$.param`, not `ta.param`).
  Named arguments are moved to their parameter (`["source", "length"]`
  tables of the bundle, line ~42340 of the pretty print). `fixnan(x)` takes
  a `$.param` argument and runs in place (`fixnan(p24, "fixnan#0")`).
- **Bar protocol** as above for every state; the exact rules of each
  built-in are in `pine-std/src/ta.rs` beside its port (cited by the
  bundle's name). Notable ones: `fixnan` replaces NaN only (±Infinity
  passes, correcting T12); `ta.change(bool)` stores `Number(x)` and returns
  `x - h.at(n)`; the windows of `wr` push finite numbers only (a boolean is
  not `Number.isFinite`); `ta.dev`, `ta.cci` take the mean from that window
  but the deviations from the carried history (NaN kept); `ta.stoch` keeps
  its previous value through a NaN result; `ta.cci` repeats its previous
  value (0 at first) on a zero deviation; `ta.obv` is NaN on bar 0.
- **History read back** (a source store kept whole, `store::FULL_HISTORY`):
  the first-call backfill of `Os` (`ta.roc`, `dev`, `cci`, `alma`, `cog`,
  `wma`, `hma`'s two WMAs, `linreg`, `percentrank`, the percentiles,
  `swma` through `Ku`'s `wH`), the series walks of the shared cross and
  trend sites, `math.sum` with a fractional length.

### 1.8 Types and values

#### 1.8.1 Numbers: int and float

There is no runtime integer type. Every number is an IEEE double; `int` is a
static type only. Consequences:

- `/` is JavaScript division in v6 (`PTS/transpiler/index.ts:186-188`:
  truncating division only for v5 const ints): `int a = 7, int b = 2, a / b`
  is `3.5`.
- `TypeInferencePass` (`PTS/transpiler/analysis/TypeInferencePass.ts`) has one
  v6 effect: `array.from(...)` with all-int arguments becomes
  `array.__from_int` (an int array, which `array.join` prints with
  `Math.trunc` and whose `push`/`set` reject non-integers), plus the site's
  extra int rules (`pine-worker-build.ts:464-492`).
- `int(x)` is `Math.trunc` (NaN stays NaN); `float(x)` is the identity.
- `str.tostring(1)` and `str.tostring(1.0)` are both `"1"`.
- `pine-overloads.ts` types `int / int` as float when it chooses overloads.

#### 1.8.2 Booleans (v6)

- A bool series reads `false` before its first value (`Series.beforeStart`,
  set by `init`/`initVar`/`typedSeries` when the stored value is a JS
  boolean, `Context.class.ts:722, 737-741`; copied to argument series,
  `pine-execution-build.ts:143`).
- Comparisons never return na in v6 (§1.9). `bool(na)` is `false`
  (`pine-execution-build.ts:185-186`); `bool(x)` of a number is `x !== 0`,
  of `""` is `true`.
- An else-less if-expression of type bool yields `false`
  (`pine-booleans.ts:667-668`); a bool `switch` without a default arm yields
  `false` (`pine-booleans.ts:692`, `pine-execution-build.ts:435-436`).
- But: a tuple whose `if` produced nothing is `[NaN, NaN]`, bool slots
  included (`Context.toTuple`); `ta.change(bool)` is a number; a function's
  bool result that fell off the end is NaN. Truthiness then decides.
- `bool x = na` is a compile error.

#### 1.8.3 `and`, `or`, `not`

v6 emits JavaScript `&&`/`||` with the right operand lazy
(`LazyOperandPass.ts:95-100`). The value is JavaScript's: the left operand if
it decides, else the right operand — not necessarily a boolean (`NaN && x`
is `NaN`). `not x` is `!x` (a boolean). Truthiness: `false`, `0`, `-0`,
`NaN`, `""`, `null`, `undefined` are false. Comparisons in v6 always give
booleans, so in typical code the operands are booleans.

#### 1.8.4 Strings

- JavaScript strings: UTF-16 code units for `str.length`, `str.substring`,
  `str.pos`, the 40960-unit limit of `+`/`+=`
  (`pine-execution-build.ts:563-568`).
- The na string is `""` for `na()`, `string(na)`, string `?:` branches
  (`pine-booleans.ts:670-676`), map `get` of a missing key in a string map,
  and string variables: PineTS's code generator writes a literal `na` as
  `""` in `string s = na` (declared `string`, or undeclared with a string
  literal), in `s := na` when the latest declaration of that name in source
  order was a string one (`isStringVariable`, `stringVarScopes`; not
  updated by a declaration it writes as an `if` statement, §1.10), and in a
  literal `na` branch of a string `?:`/if-expression. A colour declared
  `na` stays NaN; `str.tostring(na)` of a non-string is `"NaN"`.
- `str.tostring(x)` without format: `formatFloat`
  (`PTS/namespaces/numberFormat.ts:156-177`): non-finite → `String(x)`
  (`"NaN"`); |x| ≥ 1e21 → mantissa rounded half-up to 10 digits, `d.dddE21`;
  otherwise JS shortest digits of |x|, rounded to 10 fraction digits
  **half-even on the exact binary value** (`roundDecimal 'halfEven'`,
  `:52-75`, exact comparison via BigInt `:24-42`), trailing zeros stripped,
  `"0"` without sign if nothing is left. Probes: `0.1+0.2` → `0.3`,
  `1e-7` → `0.0000001`, `123456789.123456789` → `123456789.12345679`,
  `2/3` → `0.6666666667`, `5e-11` → `0`, `-0.0` → `0`, `1e20` →
  `100000000000000000000`, `1e21` → `1E21`.
- With a pattern (`"#.##"`, `"0.000"`, `"#,###.##"`): Java `DecimalFormat`
  emulation (`numberFormat.ts:121-150`), **half-up on the shortest decimal
  digits** (`"#"`: 0.5 → `1`, 1.5 → `2`, 2.5 → `3`).
  `format.mintick`: `stockFormatMinTick` (`pine-execution-build.ts:862-878`),
  snapping to the tick grid. `format.percent`: `0.00` + `%` (no ×100).
  `format.volume`: K/M/B/T. **`format.price` and `format.inherit` are treated
  as patterns without digits: `str.tostring(2.5, format.price)` is
  `"price3"`** (probe).
- `str.format`: Java `MessageFormat`; a plain `{0}` number uses
  `#,##0.###` half-even on the exact value; `{1,number,#.#}` of 2.25 is
  `2.2`; dates in UTC (`PTS/namespaces/Str.ts:176-245`,
  `pine-strings-build.ts`).
- `array.join` of a float array uses Java `Double.toString` (`5.0`,
  `1.0E7`).
- Concatenating a non-string with `+` uses JavaScript `ToString`
  (`"a" + undefined` is `"aundefined"`); the checker normally prevents it.

#### 1.8.5 Colours

Strings, upper case `#RRGGBBAA` in v6 (literals normalised by the lexer
patch; constants via `pineColorLiteral`, `pine-worker-build.ts:771-787`).
`color.new(c, t)`: `t` clamped to 0..100, **not truncated**, na → 100;
alpha byte `Math.round((1 - t/100) * 255)` (`pine-colors.ts:6-10`); na colour
→ `#000000`. Truncation of `t` happens only through compile-time tint folding
(`_stockTint`, const shade and const alpha, or a "straight" user function
called with const arguments; `pine-booleans.ts:259-354`,
`pine-worker-build.ts:799-805`). `color.rgb`: components packed with
JavaScript `|`/`<<` (ToInt32, no clamping; an out-of-range component spills
into the next byte; `pine-colors.ts:53-64`). `color.from_gradient`:
premultiplied, `Math.trunc` (`pine-colors.ts:66-78`). Colours compare as
strings (`===`).

#### 1.8.6 Objects

| Kind | Semantics | Refs |
|---|---|---|
| UDT | JavaScript object, **reference semantics** (assignment and history share the object). `T.new(...)`: positional in field order or named; missing fields take the default evaluated at construction; without a default: string `""`, v6 bool `false`, **int/float NaN** (site), **anything else `undefined`**. `copy()` is shallow. Field access on an na object throws `Cannot access the 'T.f' field of an undefined object. The object is 'na'.` where sema knows the type (`_stockObjectField`). | `PTS/namespaces/Core.ts:517-615`, `pine-worker-build.ts:807-811`, `pine-execution-build.ts:557-562` |
| array | `PineArrayObject {array, type}`, reference semantics. v6 negative indices count from the end; `array.set` out of range RE10045; `first()` of empty RE10108; method on na RE10052; size limit 100,000; `slice` is a **live view** onto the parent (writes go through; access after the parent shrank throws); `includes`/`indexof` compare numbers with `<= 1e-10`; `sort` stable, na last; `avg` plain sum/n; for-in iterates the live array (elements appended during the loop are visited). | `PTS/namespaces/array/*`, `pine-collections-build.ts` |
| map | JavaScript `Map`: SameValueZero keys (NaN = NaN), insertion order; `get` of a missing key → `""` for string maps else NaN; `map.size(na)` is 0, other methods on na RE10037. `map.new<string, float>()` is generated as `map.new('float', 'string')` (value type first; the patched `map.new` reads it that way, `pine-collections-build.ts:48-59`). | `PTS/namespaces/map/*`, `pine-collections-build.ts:48-59` |
| matrix | `any[][]`; site replacements for `det`, `inv`, `pinv`, `eigen*` (ml-matrix's JAMA algorithms for the non-symmetric case). Iteration yields rows lazily. | `pine-matrix.ts`, `pine-math-build.ts:87-88` |
| enum | A plain object `{member: title ?? "member"}`: **members are their title strings**; equality is string `===` (two members with the same title are equal); `str.tostring(E.m)` prints the title. | `PTS/transpiler/pineToJS/parser.ts:733-776` |
| tuple | JavaScript arrays; functions return `[[a, b]]`; `$.toTuple` for if/switch/loop values (no value → all NaN). | `Context.class.ts:680-688` |
| drawings | objects in the drawing helpers; styles are short codes (`label.style_label_down` is `"ldn"`, `xloc.bar_index` `"bi"`), visible to `str.tostring` and `==`; getters on na return NaN / `""`. | `pine-drawing-build.ts:3-12, 83-95`, `Context.class.ts:46-51` |

#### 1.8.7 na by type

There is one na, `NaN`, whatever the declared type (`float x = na`,
`color c = na`, `label l = na` all hold NaN), except that a literal `na`
assigned to a string variable is written `""` (§1.8.4, §4 T45). What
differs is how it is *seen*:

| Test / use | NaN | ±Infinity | `""` | `undefined`/`null` | `false` |
|---|---|---|---|---|---|
| `na(x)` | true | **true** | **true** | true | false |
| `nz(x, r)` | r | **r** | `""` | r | false |
| comparison operand (v6) | "missing" | a number | a string | "missing" | a bool |
| ta windows, ema/rma/cum | skipped | **skipped** | — | — | — |
| plot value | null | null (≥ 1e100 too) | — | — | 0/1 for shapes |
| `str.tostring` | `"NaN"` | `"Infinity"` | `""` | — | `"false"` |

### 1.9 Operators

| Pine | Generated | Semantics |
|---|---|---|
| `a + b` | `$.stockCheckStringLength(a + b)` | JavaScript `+` (number addition or string concatenation), then a string result longer than 40960 UTF-16 units throws `Error on bar N: String is too long L, max allowed length is 40960.` |
| `a - b`, `a / b`, `a % b` | native | IEEE; `/` fractional; `%` is fmod with the dividend's sign (`-7 % 3` is `-1`) |
| `a * b` | `$.stockPineMultiply(a, b)` | finite × finite overflowing → NaN; an infinite operand keeps its infinity (`pine-numbers.ts`, `pine_num::pine_multiply`) |
| `a *= b` | native `a * b` | **no overflow-to-na** (`_stockCompoundProduct`, `pine-execution-build.ts:475-488`) |
| `a += b`, `-=`, `/=`, `%=` | `$.set(a, a OP b)` (`+=` wrapped by the string check) | |
| `-a`, `+a` | native | `+a` is ToNumber |
| `==`, `!=`, `<`, `<=`, `>`, `>=` | `$.pine.math.__eq` … | two numbers: tolerance **`abs(a-b) <= 1e-10`** (equal; `<`/`>` false; `<=`/`>=` true), else native comparison; `Inf == Inf` is false (Inf−Inf is NaN). v6 missing operand (null/undefined/NaN): if the other operand is a boolean the missing one becomes `false`, otherwise the result is `false`. Non-numbers: `===`/native (`pine-execution-build.ts:96-118`, `PTS/namespaces/math/methods/__eq.ts` etc.) |
| comparisons in a `for` header, a `while` condition | native | no tolerance, NaN → false (`PTS/transpiler/transformers/MainTransformer.ts:180-203`) |
| `switch x` arm matching | native JS `switch` | **strict `===`**, no tolerance, NaN never matches (probe: `switch 0.1 + 0.2` / `0.3 =>` does not match) |
| `cond ? a : b` | native `?:` | test by truthiness; branches lazy |
| `and`, `or`, `not` | `&&`, `\|\|`, `!` | §1.8.3 |
| `a + (b + c)`, `a + (b - c)`, `a * (b * c)`, `a * (b / c)` | `a + b + c`, `a + b - c`, `(a*b)*c`, `(a*b)/c` | **re-associated by PineTS's code generator**: a right operand of the same precedence is parenthesised only for `-`, `/`, `%` (`PTS/transpiler/pineToJS/codegen.ts:1578-1590`; site adds `%` under `*`, `pine-direction-build.ts:86-87`). The re-parsed JavaScript evaluates left to right. Probe: `x = a + (b + c)` is generated `(a + b) + c`. |
| `x[n]` | `$.get(x, n)` / `$.get(pN, n)` | §1.4 |
| `math.exp/log/log10/pow` | `stockFinitePineNumber(stockLibm.f(x))` | java.lang.Math, ±Inf → NaN (`pine-execution-build.ts:119-127`); `sin`…`atan` Java without the wrapper |
| `math.round(x)` | `sign(x) * Math.round(abs(x))` | half away from zero; `Math.sign(-0)` is `-0` |
| `math.round(x, n)` | `pineRoundDecimals` | half away from zero on the shortest decimal digits (`pine-moments.ts:74-90`) |
| `math.todegrees/toradians` | `x*180/π`, `x*π/180` | multiply first (`pine-math-build.ts:16-17`) |
| `hl2`, `hlc3`, `ohlc4`, `hlcc4` | precomputed per bar | `(h+l)/2`, `(h+l+c)/3`, `(o+h+l+c)/4`, `(h+l+2*c)/4`, left to right (`pine-worker-build.ts:319-328`) |

### 1.10 Control flow

What PineTS's code generator writes for statements (the site's `rangeHeader`,
`web/pine-execution-build.ts:425-470`; blocks with a value are statements by then, §1.10.1),
then what the transformer makes of it; every row was probed with
`pine-rs/tools/dump-transpiled.mjs` (M2 phase 3) and is implemented in
`pine-sema/src/control.rs`.

| Construct | Generated | Value / semantics |
|---|---|---|
| `if` statement | JS `if (test)`; test by truthiness (`__gt` etc. give booleans), its calls hoisted ahead of the `if` | blocks get their own slots (`if2_x`, `els1_x`). `else if c2` is `else { <c2's prelude>; if (c2) … }`, except history records of `c2` (`(e)[n]`), which go ahead of the whole statement (§1.5 rule 5) |
| `for i = a to b [by s]` | `for (let i = a, [__for_read$N = () => b,] __for_up = i <= b, [__for_step$N = $.stockLoopStep(s)]; up ? i <= b : i >= b; up ? i += s : i -= s)` (`i++`/`i--` without `by`) | evaluation order: `a`, `b` (direction), `s`; `b` re-evaluated before **every** test when it is not an identifier or a literal, and an identifier is re-read (iterations + 2 evaluations); direction fixed once; **native** comparisons in the header (no tolerance, NaN → false); calls inline; `s <= 0` throws `Error on bar N: 'step' in loop must be greater than zero.`, a NaN step runs once; `i` is a JS local (`pine-execution-build.ts:450-466`) |
| `for x in coll`, `for [i, x] in coll` | `for (const x of $.iter(coll))`, `$.entries(coll)` | live iteration over the JS array / Map; a matrix yields rows lazily (`pine-execution-build.ts:597-613`); M2 phase 5 |
| `while c` | JS `while` | in `c`, **`<`, `<=`, `>`, `>=` are native, `==`/`!=` the engine's** (tolerance, `__eq`/`__neq`), `and`/`or`/`not` as everywhere; calls inline (not hoisted) |
| `break`, `continue` | native | |
| `once` | `var __once_N = false; if (!__once_N) { __once_N := true; … }` | PineTS syntax, not TradingView's |
| loop time limit | `let g = $.stockLoopDeadline()` before the loop (now + 500 ms), `$.stockCheckLoop(g)` at the start of each iteration and once after the loop | throws `Loop is too long (> 500 ms)` (no `Error on bar`); the clock excludes host-read waits and secondary-context time (`pine-execution-build.ts:1-7, 548-583`). No iteration cap. **Not deterministic** (§5.1) |

#### 1.10.1 Blocks with a value (`pine-value-blocks.ts`, M7)

PineTS writes an `if`, a `switch` or a loop with a value as a function called in place, where a `var` is a JavaScript
variable and a variable has no past. Since `18361338` every such block is written out as statements before the
code is generated, by rules tried on TradingView (2026-12-25 and 26); `pine-sema/src/blocks.rs` does the same on
the syntax tree, behind the checks and ahead of the lowering, so the lowering meets statements only.

| Written | Becomes |
|---|---|
| `x = if`, `switch`, loop | `x = na` (`false` for a bool, `""` for a text: `markEmpty`, `Front::boolean_blocks` and `text_blocks`, noted on the last `else if` where each branch is one expression), then the block, whose branches end in `x := v`. An `if` of one expression a branch stays a `?:` |
| the same where the past of an `if` without a last `else` is read | a `var`: T5. An inner `if` that runs no branch gives na |
| `x := `, `x += `, `t.v := ` of a block | the block, the assignment at the end of its branches (na, `false` or `""` where none runs); of a loop first into a variable |
| `[a, b] = ` of a block or of a `?:` | `a = na`, `b = na`, then the block; a branch's tuple one by one, a call's taken apart first |
| `var x = ` of a block or of what does something (T21) | `var first = true`, `var x = na`, `if first`: the block, whose branches end in `first := false` and `x := v`. No branch of a `switch` or of an inner `if`: na, taken as well. An outer `if` without a last `else` that does not hold is tried again on the next bar |
| `var x = ` of a loop | the same with `first := false`, `break` at the end of the turn: the first whole turn alone runs, the loops in it to their ends. A turn that `break` leaves is no whole one: the next bar tries again; `continue` goes on to the next turn |
| the end of a function | where a branch gives more than a name, a literal or a call: a variable, the block, the variable (for tuples one of each part; `Widths` knows how many a function gives). Else the branches return, those of a bool or a text with the `else` they lack |
| `switch` | `if` … `else if`, the discriminant in a variable (but for a name or a literal), compared with `==` |
| the last statement of a branch | an expression, what an assignment (of a field too) or a declaration sets, the branches of an `if`, the turns of a loop; else nothing |

A turn that `break` or `continue` leaves gives nothing, so the value of the one before stays; one whose last `if` runs no
branch gives na. `Pasts` in the same file writes the pasts that are those of a value: `(x[1])[1]`,
`timenow[1]`, `timeframe.*[1]`, `syminfo.*[1]`, in a function `barstate.*[1]` and `session.*[1]` (a variable at the
function's start: the past counts its turns, not those of a branch) and the past of a chart's variable that is
itself an argument of `math.*`, `ta.*`, `str.*`, `color.*`, `array.*`, `matrix.*`, `map.*` (the function's own turns count).

### 1.11 The compile-time front end: checks and rewrites

Why it matters: a compile error fails the script on every stock with the same
text, which the notification service stores and mails (§1.12.6); the
rewrites change what runs.

#### 1.11.1 Types and qualifiers as the checks see them

There is no general type checker. `pine-booleans.ts` (`typeOf`, 144-251, on
top of PineTS's `inferQualified`, `inputs/qualifiers.ts:93`) infers a
`{type, qual}` where it can: literals are `const`, `na` is `simple na`, UDT
fields and indexed values are `series`, `int / int` is float in v6
(`pine-overloads.ts:186, 246`), `for` counters are always `series` in v6
(`pine-booleans.ts:518-529`), user-function returns only for single-`return`
bodies, a reassigned colour/display/ticker-option binding becomes `series`.
**A check fires only when the operand's type is known**; unknown types pass
and JavaScript semantics apply at run time. The Rust sema needs a qualifier
lattice (`const < input < simple < series`) for exactly these checks, not a
stricter one: rejecting a script the JavaScript engine accepts is a
difference.

#### 1.11.2 Errors raised (v6) that real scripts hit

All are `第 L 行，第 C 欄：message (CEnnnnn)` (`pine-booleans.ts:356-370`);
the first failure in traversal order is thrown, except internal-name and
format diagnostics, which are collected and joined with `\n` (846-847).

| Check | Message (template) | Where |
|---|---|---|
| condition not bool (if/while/`?:`/and/or/not) | `The condition of the "if" statement must evaluate to a "bool" value.` / `Cannot call "operator and" with argument "expr0"=… An argument of "Q T" type was used but a "series bool" is expected.` | 457-463, 648-657 |
| typed declaration mismatch | `Cannot assign a value of the "Q float" type to the "x" variable. The variable is declared with the "Q' int" type. (CE10173)`; `bool x = na` (no code) | 573-579 |
| branch types | `Return type of one of the "if" or "switch" blocks is not compatible with return type of other block(s) (…) (CE10235)` | 465-480 |
| enums | duplicate member/title CE10283; `==` across enum types CE10123 | 545-565, 641-647 |
| `ta.mom/roc/change` arguments | CE10115, CE10120, CE10165, CE10123 | 376-402 |
| `ta.rsi`/`rci` length `simple int`; `ta.trix` unknown (CE10271) | | 749-775 |
| `plot*` `offset` simple int; `plot` title const string; `display` | CE10123, CE10068 | 825-835 |
| `na/nz/fixnan` of bool | argument errors | 20-24, 780-783 |
| internal PineTS names (`FLOAT_TOLERANCE`, `color_*`, …) | `Undeclared identifier "X" (CE10272)` | 491-496, `pine-name-resolution.ts` |
| `str.tostring`/`str.format`/`log.*` argument types | CE10123, CE10118, CE10122 | `pine-format-diagnostics.ts` |
| `timestamp("…")` literal not parseable | CE10275 | 711-715 |
| `str.repeat` negative literal | CE10039 | `pine-strings-build.ts` |
| overloads | `函式 NAME() 的引數無法對應任何覆載`, `無法判定函式 NAME() 的覆載` | `pine-overloads.ts:284-288` |
| declaration | `KIND() 的位置參數過多`, `KIND() 重複指定 NAME`, `calc_bars_count 必須是 const int`, … | `pine-declaration.ts:14-37` |
| parser | already in `pine-syntax` | |

#### 1.11.3 Overloads and specialisation (`pine-overloads.ts`)

Active only when a name is declared more than once, or a user method shares
a built-in method's name. Variants are renamed `name$overloadN`; a call binds
positional and named arguments, rejects unknown/duplicate names, prefers the
fewest int→float casts then the fewest unknown types; inside variant k only
earlier variants are candidates; a member call `x.m(a)` to a user group
becomes `m$overloadK(x, a)`; with no match on a built-in method name the
built-in is kept. **Specialisation**: an untyped function whose body
(transitively) calls an overloaded name is cloned per distinct argument-type
signature (`name$typeN`), call identity still per written call site
(`pine-overloads.ts:94-116, 343-373`). The Rust front end resolves the calls
the same way (`front/overloads.rs`) and hands the lowering, per instance of a
body and per call position, the declaration and the instance it runs.

#### 1.11.4 Dead-code removal (`pine-unused.ts`)

`removeUnusedPineCode` (749-891) works on the final JavaScript. A statement is
**live** if it has an effect or a live statement reads a value it writes
(JavaScript bindings and the `let`/`var`/`const` slots); enclosing statements,
loop guards and the functions a live call activates follow. Everything else is
deleted (a removed `else` becomes `null`).

- **Pure** (removable): `na nz fixnan int float bool string timestamp
  dayofweek … second`; the context methods `get param init initVar precision
  toTuple entries peekCtx stockCollectionReceiver stockFinitePineNumber
  stockPineMultiply stockLoopDeadline stockLoopStep stockRequestEvaluation
  stockRequestAccountCurrency drawingOrNa`; every `*.param`; the query methods
  of array/matrix/map/footprint/volume_row; `array/matrix/map.new*`; **every
  `ta.*`, `str.*`, `color.*`, and `math.*` except `math.random`**; every
  `request.*` data call (15-31, 260-292).
- **Effects**: `$.call` (every user-function call), `label/line/box/…`,
  `plot*`, `alertcondition`, `log.*`, `runtime.error`, `math.random`,
  `$.stockHistoryOffset`,
  `return`, `throw`, unknown statements.

Observable consequences: errors in dead pure code never fire (`array.get`
out of range, `str.substring` errors, `ta.change` length errors,
`stockCheckStringLength`…); dead loops (with their 500 ms guard) disappear;
**an unused `var lb = label.new(…)` is deleted and the label never exists**
(probe; a non-`var` unused `label.new` is kept because the call itself is an
effect statement); dead `request.*` calls neither fetch nor count. A user
function with a live call keeps all its effectful statements.

Probed in M2 phase 3 (implemented for phases 1–3 in `pine-sema/src/dead.rs`):
liveness is a fixpoint over readers — a declaration read only by a dead one
is dead too; a dead `t = s + s` inside a live loop is removed (no string
error); a dead loop is removed with its `'step' … greater than zero` error
and its time-out; a block with a value is statements like any other (M7: an
unused `x = switch …` goes, with what only it reads); a statement holding
`$.stockHistoryOffset` is kept (`y = s[-1]` unused still throws RE10008);
`break`/`continue` are live when their loop is (they do not make it live)
and keep their enclosing `if`s. Only statement units are pruned
(`removeUnusedPineCode`: the script body, blocks, loop bodies).

Extended in M2 phase 7 (`dead.rs`, `outputs::has_effect`): every `label.*`
call is an effect, the getters included (`label.get_x(lb)` unused stays;
the namespace `label` is not in `queries`), while `label.all` is a property
read (pure); so are `plotshape`, `plotchar`, `plotarrow`, `bgcolor`,
`hline`, `fill`, `alertcondition`, `runtime.error` and the method calls of
a label variable (`$.drawingOrNa(lb)?.set_x?.(v)`, an unknown call). `var
lb = label.new(...)` is `$.initVar(lb, temp)` with `const temp = () =>
label.new(p1, ...)` (PineTS `FACTORY_METHODS`): the thunk is a function
expression, pure, so the statement (`StmtKind::InitVarThunk`) is live only
when `lb` is read — an unused one is removed and the label never exists,
while its arguments' hoisted `label.param` records go with it (§4 T131).

#### 1.11.5 for-in write pruning (`pine-loop-writes.ts`)

v6, global `for x in A` over a top-level plain `let` array (`array.new*` /
`from` / alias): a standalone `A.push(atom)`, `A.pop()`, `A.set(atom, atom)`
(or a one-statement helper doing it) inside the loop becomes `if (false) {…}`
when `A` does not escape and nothing later reads it (31-122). The write is
dropped; its compile diagnostics remain.

#### 1.11.6 Declaration, inputs, plot budget

- `indicator()` arguments are bound in TradingView's positional order
  (`pine-declaration.ts:5-9`), `calc_bars_count`/`timeframe`/
  `timeframe_gaps` folded; `calc_bars_count` executes only the last N bars
  (`calculationWindow`, 52-82).
- Inputs: the server sends `inputs: {}`, so every `input.*` returns its
  default (`input.source` returns the series); the input "active" argument is
  evaluated once per call site (`pine-worker-build.ts:393-406`).
- Plot budget: counted per written call site, dead code included
  (`pine-plot-budget.ts:5-31`); above 64 → `RE10140 · The script creates too
  many plots (N). The limit is 64.` before the first bar.

#### 1.11.7 The compiler errors of TradingView (`pine-calls.ts`, M7)

What the transpiler takes as written and TradingView does not: `front/calls.rs`, on the linked tree, behind the
checks of types and ahead of the choice of the overloads. All of them are `PineTypeError`s with a place and a code
(`testdata/pine-tv-taiwan-call-errors-20261225.json`: 150 scripts and what TradingView says of each).

- **How many values** an expression gives (`shape`): a tuple's types, one value, or nothing known. A function is read
  with the types of its arguments, its last statement gives the shape (an `if` or a `switch` that of its branches where
  they agree); the variable the parser makes for a loop's value has no place and is no value.
  `[a, b] = …` of one value is CE10172, of another number of values CE10239, of branches of several sizes
  CE10235; a tuple given to a variable is CE10092, assigned CE10173 (where the variable has a type), given to a parameter
  CE10066, plotted CE10123.
- **The arguments of a function of the script or a library** that is declared once: too many CE10115, a name it has
  not CE10120, one it needs CE10165, a scalar of another type CE10123 (an int is a float). An imported call is named as
  it is written (`alias.name`), also within a type's text. What is written in a library is not looked at again
  (`Node::library`): it was when the library was read.
- **Methods** (CE10271): of a scalar only the script's own; of an object also `copy`; of a collection or a drawing the
  built-in ones, whatever it is of. A receiver spelled like a namespace is the namespace.
- **The history of a constant** is CE10167 (`5[1]`, `color.red[1]`, `E.a[1]`), of a field of a variable CE10290
  (`t.v[1]`; `(t[1]).v` is meant), an unknown field CE10198, an unknown argument of the declaration CE10120, a field's
  default that is a variable CE10132. The parser refuses a default that is a call, an operator or a history.
- **`x = na`** without a type is CE10097 at the statement's start, an `if` or a `switch` whose branches all give na
  too, and a name that every tuple of a `switch` or of a request gives na (at the name); a function that gives na, alone
  or in every branch, is CE10096, one that gives it in a tuple CE10097. One without types for its parameters is read
  only where something calls it.
- **A drawing's or a collection's function without the one it works on** is CE10165 (`label.get_y()`, also where a
  variable is named `label`), with a scalar there CE10123.
- **The past of a loop's counter or element** is CE10070; a copy of it (`j = i`) has one.
- Types are those of `overloads.rs` (`Overloads::value_type`) with one difference (`certain`): a value that comes from
  a `ta.*` whose type follows its source has none, where the table says float.
- The elements of a `for … in` have the types of the collection (`bind_elements`): the index an int, a matrix's rows
  arrays, a map's pairs its two types; so they choose an overload.

#### 1.11.8 Variables named like a built-in one (`pine-shadows.ts`, M7)

`close = high - low` in a function, a counter `time`: Pine keeps both, the built-in outside the variable's scope. The
JavaScript engine has one name, so the variable gets one of its own (`close$own`) where the script or a library reads the
built-in anywhere; `front/shadows.rs` renames in the tree and gives the places, `lib.rs` (`spelled`) renames there in the syntax
tree. A declaration behind a use of the built-in, by the script itself, is CE10190. Parameters keep their
names. A function of a library reads the built-in though the script has a variable of that name.

### 1.12 The output model and what the host reads

#### 1.12.1 Plots

`plot`, `plotshape`, `plotchar`, `plotarrow`, `plotbar`, `plotcandle`, …
(`PTS/namespaces/Plots.ts:228-420`) push, on every bar they run,
`{title, time: marketData[idx].openTime, value: Series.from(series).get(0),
options}` onto `ctx.plots[key].data`. The key (`_resolvePlotKey`, 158-170) is
the title, or `title + callsiteId` when another call site already took the
title, or the call-site id (`"#N"`, `"plotshape#N"`) without a title.
`Object.entries` order puts integer-like keys first. The model's
`series[].points[].value` is `stockPinePlotNumber(v)`: null for non-numbers,
NaN, ±Inf and |v| ≥ 1e100; booleans become 0/1 for shape/char plots
(`pine-worker-build.ts:180-181`); points are de-duplicated by time keeping the
last (`vela index.js:22-33`).

#### 1.12.2 Labels (`label.new`)

As implemented in M2 phase 7 (`pine-draw/src/label.rs`, `args.rs`,
`model.rs`; traps T129–T132): `label.new` binds its arguments with the
bundle's `sr` (positional ones checked against the parameter types, a
failed check ends the signature; named ones as they are), `_resolve`s them
(NaN is `null`) and applies the constructor's defaults to `undefined` ones;
the setters store raw values; a label's `id` is the worker's counter `dX`
(a new worker per stock, so 0 at the start of each run). After each bar
`LabelHelper.syncToPlot` writes the live labels into
`ctx.plots['__labels__']` (`PTS/namespaces/label/LabelHelper.ts:46-74`); the
model's `labels` come from the last data point (vela `toLabels`,
`index.js:483-515`). A label is **dropped** from the model when it is
deleted, its `x` is not finite, or its `yloc` is `price` and `y` is not
finite (`label.new(bar_index, na, "X")` never reaches the notification).
`text`/`tooltip` are kept only when non-empty strings. Each label shows its
**final** state (setters mutate it). Collection: when live labels exceed
`max_labels_count + 5` (default 50), the oldest are deleted down to
`max_labels_count` (`pine-worker-build.ts:709-719`). v6 defaults: colour
`#2962ff`, text `#ffffff` (`pine-drawing-build.ts:72-78`). `x` with
`xloc.bar_index` is `context.idx` (counted from the window's first bar).

#### 1.12.2a The other drawings (M4)

`line`, `box`, `linefill`, `polyline`, `chart.point`, and what phase 7 left of
`label` and `table`.

**What the server keeps and the host reads.** The server's build
(`web/src/pine-server-runtime.ts`) does not touch the drawings: each of them is
made, changed, collected and put into the model as in the browser. The host
(`web/src/pine-screen-host.ts`) reads of the model the labels of the last bar,
the series and their formats (§1.12.6), never `lines`, `boxes`, `linefills`,
`polylines` or `tables`. What a script *reads back* (`l.get_price()`, `na(b)`,
`line.all.size()`, `b.get_top()`) decides its plots and labels, though, and
with it the notification: the collection has to be exact. The Rust engine
therefore keeps them whole and writes the whole model, as phase M3 decided for
the tables: the comparison then covers every property, and the page may use
the engine one day.

*Objects* (`pine-vm/src/object.rs`): `Object::Label Line Box Linefill Polyline
Table`, each with an id counted per kind and `deleted`: `None` for what is no
drawing, `Some(true)` for one the script or the collection removed.
`chart.point` is an ordinary object of the script's kind (`UdtObject`), type 0
(`POINT`) of every program, with the fields `time`, `index`, `price`.
*The lists* (`pine-vm/src/outputs.rs`, `Drawings`): one `DrawingStore` a kind,
in the order made, with its limit and how many live.

*Collection* (`_enforceMaxCount` of each helper). Lines, labels and boxes:
when more than `max + 5` live and `max > 0`, the oldest go until `max` are
left. `linefill` uses `max_lines_count`. The limits are the numbers given to
`indicator()`: a fraction, a negative number or 0 are taken as they are (0 and
less never collect); `max_polylines_count` alone is checked (1 to 100). A line
that is deleted takes its fills along (`na(fill)` becomes true); one that is
*collected* does not, but a fill with such a line is not drawn. Polylines have
a budget of their own (`Drawings::settle`, from the bundle's `_budget`): how
many may still be made before the next round, moved by what the script deletes
itself, and those a `var` holds directly go last.

*Requested bars* (`Me` of the bundle): `new`, `copy`, `delete` and every
`set_…` give `null` there and do nothing; getters, `get_price`, `all` and
`chart.point.*` work as anywhere. A request whose operand is made by a drawing
stays refused (CE10057, `DESIGN-M3.md` R).

*Arguments* (`pine-sema/src/drawings.rs`, `Names`). A constructor with two sets
of parameters (coordinates or points) is bound at run time by `sr`
(`pine-draw/src/args.rs`); the code generator puts the named arguments of
`linefill.new`, `polyline.new`, `chart.point.*` and `line.get_price` in their
places; the setters and getters look their names up themselves (`Nj`, `ae`),
the arguments being evaluated as written. The defaults differ by argument:
`line` widths by `|| 1`, `box` border widths by `?? 1`, texts by `|| ""`.
A constructor's `xloc` decides which field of a point is its place.

*The model* (`pine-draw/src/scene.rs`): lines, boxes, fills, polylines with
their final state, those of `force_overlay` behind the others, those with a
place that is no finite number left out, numbers and colours made as the
bundle's `Yoe`, `Xoe`, `Koe` and `rle` make them. The ids count on per kind
over the runs of a worker; the comparison lines them up by one shift a kind
(a fill's two lines by the lines' shift).

Traps T175–T185.

#### 1.12.3 Markers as labels

vela `markersToLabels` (`index.js:1030-1074`, patched at
`pine-worker-build.ts:184-225`) turns each `plotshape`/`plotchar` data point
into a label when the plot's `display` includes the pane, the value is `true`
or a finite non-zero number (shapes skip 0), and the colour (per-bar option,
else the plot's) is undefined or visible (not `na`, not alpha 00).
`plotshape` text is its `text`; `plotchar` text is `char + "\n" + text`, or
just `char` (default `★`) — and **plotchar's text is frozen at its first
call** (per-bar options carry no `text`, `Plots.ts:229-256`). Position:
`{xloc: 'bar_time', x: bar open time}` (offset applied), or `bar_index`
when the offset goes past the last bar. Model order: marker labels in
`ctx.plots` key order (each by bar), then `__labels__` in creation order.

As implemented in M2 phase 7 (`pine-draw/src/plot.rs`, `model.rs`; T133):
`location.absolute` is the string `"Absolute"`, so `plotshape`'s per-point
options exist only on truthy values (the `=== "absolute"` branch is dead),
yet at that location a false point is drawn with the plot's options and the
value 0; `plotchar` draws 0 (only shapes skip it); `plotarrow` of a boolean
has no `height` option anywhere and is drawn as `plotshape` circles; each
of the three also gives a hidden value series (`marker-value`, the Data
Window). A positive `offset` makes the value series longer than the chart,
and the worker then times the extra points with the trading calendar
(`placeFuturePlots`, a `calendar` read): done in M4 (T145, T194).

#### 1.12.3a The rest of the model (M2 phase 7)

`bgcolor` points are `{value: color && color !== "na" &&
String(color) !== "NaN", options: {color}}`, runs of `true` of one visible
colour make a background (`tle`, the last one extended by the first gap);
`hline(...)` is `plot.any(price, {title, color, linestyle, linewidth,
editable, display, style: "hline"})` with every option present (the point's
colour is the colour when a string), shown as a price line (`ele`: its first
finite value); `fill(p1, p2, ...)` names the plots by key (`_plotKey ||
title`), its own key is its title or `"fill"`, else its call-site id; an
hline a fill names gets a hidden `hline-fill` series. `plot`, `hline` and
`fill` share the call-site counter `#N`; `plotshape`, `plotchar`,
`plotarrow`, `bgcolor` count their own (`plotshape#N`). The `display`
symbols reach the options as `g_`'s strings (`"none"`, `"pane"`, ...,
`"pine_screener"`). Every series made by `cv` (lines, marker values,
hline-fill endpoints) is registered for the screener view
(`stockScreenerPlot`). T134, T140.

`plotcandle` and `plotbar` (M4; `PlotKind::Candles`, `Bars`): a point's value
is the four prices `[open, high, low, close]` as an array, counted
`plotcandle#N` and `plotbar#N`; the options are the colour, for candles also
`wickcolor` and `bordercolor`, of each bar. The model's series has the prices of
every bar (`bars`) and the colours beside them. A `fill` takes two plots or two
lines, positional or named (`hline1`, `hline2` are written over to `plot1`,
`plot2`); it is a gradient when one of its gradient arguments is named, or when
it has four positional arguments of which the third and fourth are numbers; of
two lines it has no `show_last`. T193.

#### 1.12.4 Alerts

Patched `alertcondition` calls `stockAlertCondition("alertcondition_k",
title, cond, idx)` on every call (k counts calls in this execution;
`pine-screener-build.ts:11-15`); the worker keeps the last value and the
previous bar's (`pine-worker.ts:46-52`). Not used by the notification.
As implemented (T135): `k` restarts on every exec tick (each bar), a
falsy title is `""`, the screener view keeps for each id the last bar's
value and, when it ran on the bar before, that one (`previous`).

#### 1.12.5 How the server drives a run

`internal/pinenotify/worker.go:359-388` sends each stock to one of
`PINE_NOTIFY_PARALLEL` (default 4) Node hosts; each host
(`web/src/pine-screen-host.ts`) creates a **new worker thread per stock**
(no state survives between stocks) and posts
`{kind:'execute', source, instanceId:'screener', request:{mode:'static',
bars, market:{symbol, timeframe:'1D', symbolInfo}, props:{}, inputs:{},
requestLimit:40}}` with the last N daily bars (500 by default; 500/1000/
2000/5000 offered), trailing forming bars removed; Node time-out
`min(max(limit,10),900)` s (360 s for the notification), process kill at
420 s. Bars: `{time, closeTime, open, high, low, close, volume, flags…}`, a
null price or volume becomes NaN; `symbolInfo.mintick` follows the Taiwan
tick grid of the reference price. Data reads (`read` messages) go through the
host to Go.

#### 1.12.6 What the notification service needs

`ScreenResult` (`pine-screen-host.ts:42-45, 159-197`), of which
`internal/pinenotify` uses:

| Field | Meaning | Exactness needed |
|---|---|---|
| `error` | any engine or host error; stored and mailed; if every stock fails with one error the run aborts (`worker.go:425-441`) | exact text |
| `time` | the last host bar's time (not engine output) | — |
| `labels[]` | `lastBarLabels(model, bars)` (`pine-last-labels.ts:11-26`): labels whose `x` ≥ the last bar (time or index from `anchorTime`), in model order, `{text, tooltip?, xloc, x}` | exact text, tooltip, order, duplicates (`match.go` splits on `\n`, trims, de-duplicates in order) |
| `requests[]` | `{symbol, timeframe, rows}` summed over every `read('bars')`, including discarded discovery passes; only `rows == 0` for minute timeframes matters (`match.go:64-73`) | zero vs non-zero |

`plots`/`alerts` are the Pine Screener's (same host). A null model (the
script never called `indicator()`) is `'腳本沒有輸出'`.

As implemented in M2 phase 7: a script without `indicator()` runs (its
errors are reported) and the worker sends `logs` and `done` with no
`model` message at all (`declarationExecuted`), which the host turns into
`'腳本沒有輸出'` (T136). After `done` the host asks `screener` (the
registered series and the alerts) and `context` with `select: ['plots']`
(each non-`__` key's de-duplicated `{time, value}` points): the Rust host
answers both. `ScreenResult.plots` reads a plot's values from the context
by its *title* when that title is unique, else from the model's points;
`labels` is `lastBarLabels(model, bars)`. The comparison harness
(`diff-run.mjs`) computes the `ScreenResult` of both engines with the
host's own `lastBarLabels` (`web/src/pine-last-labels.ts`).

### 1.13 request.security (high level; milestone M3)

Detailed in `DESIGN-M3.md`, which decides where the two differ; its §M12 describes what
is implemented (phase A: requests in the script body).

- Lowering: the requested expression becomes
  `const pN = request.param(expr, undefined, $$.id + 'pN')`, a record in the
  *secondary* context; `request.*` calls are never lazy
  (`LazyOperandPass.ts:75-89`); a same-symbol same-timeframe request returns
  the expression directly (`security.ts:204-209`).
- Secondary contexts: a new `PineTS` on the other symbol/timeframe, run over
  its own bars with either the call site's **slice** (the script prefix up to
  the call, `transpiler/slicing/buildLtfSlices.ts`, after
  `removeUnusedPineCode(slice, site)`) or the full script, or no script at all
  for builtin-only expressions (`stockRunDirectSecurity`,
  `pine-requests.ts:83-95`). The value for a chart bar is
  `secContext.params[name][idx]` at the index chosen by `findSecContextIdx`
  (lookahead off: the last *closed* requested bar) or the Taiwan calendar
  overrides (`pine-requests.ts:700-760`).
- Site machinery: request projections and deferred expressions
  (`pine-request-expressions.ts`), reuse of identical requests in a block
  (`pine-unused.ts:545-736`), request budget 40 (`pine-requests.ts:121-129`),
  bool/string merges (`pine-booleans.ts:791-802`), the record written at the
  source bar index (`pine-worker-build.ts:849-858`), discovery passes that
  restart the whole run when data is missing (`pine-worker.ts:300-308`).
- Design consequence for M2: the VM's `Context` must support several
  independent runs (chart and secondaries) sharing the compiled program, with
  a record-capture hook per request site and a `RequestProvider` trait.

### 1.14 The server's history-free optimisation

`web/src/pine-server-runtime.ts` (`serverRuntime` 289-310, `historyFreePass`)
is installed by the server host only, and **only at the code-generation site
of request slices** (the main chart program is not processed). It walks the
generated JavaScript and classifies every slot (`$.let/var/const.x`), every
function-argument copy (`$argument_k`) and every `pN = X.param(…)` record:
a use is "today" if it is `$.get(x, 0)`, an `init`/`initVar` source, a
qualifying `$.call` argument, `nz(x, y)`, `na.param`, a `math.*` argument,
or one of the listed argument positions of `ta.sma/ema/highest/lowest/macd/
stdev/percentrank/roc/atr/barssince/change` (130-135, 198-213); anything else
(`$.get(x, n)`, a bare read, a return, an unknown call) keeps history, which
also flows back from a record to its sources. Values without history get
`stockInitFree`/`stockFunctionParameterFree`/`'pN~'`, and the carry loop
skips them (no `push`; one slot overwritten each bar). It never changes a
value. The Rust engine gets the same effect, everywhere, from the static
history analysis of §2.6.

### 1.15 Runtime errors, limits, non-determinism

| Item | Behaviour | Source |
|---|---|---|
| Error text | `CODE · Error on bar N: message（第 L 行）` + ` at #main():L` for some built-ins + ` at frame` per user-call level | `pine-execution-build.ts:728-743` |
| History offset | RE10007 / RE10008 (§1.4) | `pine-execution-build.ts:221-230` |
| String length | 40960 UTF-16 units on `+`/`+=` | `pine-execution-build.ts:563-568` |
| Loops | 500 ms wall-clock per loop execution; `step <= 0` error | `pine-execution-build.ts:1-7` |
| na object field | `Cannot access the 'T.f' field of an undefined object. The object is 'na'.` | `pine-execution-build.ts:557-562` |
| Collections | RE10045, RE10052, RE10053, RE10037, RE10108, 100,000 elements | `pine-collections-build.ts` |
| `runtime.error` | RE10142 | `pine-execution-build.ts:372-379` |
| Plots | RE10140 above 64 | `pine-plot-budget.ts` |
| Clock reads | `timenow`, `pine-clock.ts` `forecastStart` (`barstate.isconfirmed`, and with it `fixnan`/`timeframe.change`, is `!forming` in a static run, §1.2) | §1.2 |
| Time zones | `Intl` for every zone except UTC/GMT offsets | `pine-session-clock.ts:12-41` |
| `timestamp("…")` | V8 `Date.parse` heuristics; v6 rejects `YYYY-MM-DDTHH:MMZ`; strings without offset are UTC | `pine-timestamp.ts:10-17` |
| Host time-out | `'Pine 執行逾時，已停止該腳本'` | `pine-screen-host.ts:162-165` |

### 1.16 `strategy()`: the broker (M5)

PineTS's `namespaces/strategy` as this site changes it (`web/pine-broker-build.ts`,
`pine-risk-build.ts`, `pine-order-path-build.ts`, `pine-math-build.ts`, `web/src/pine-order-types.ts`),
read in the server's bundle (`96085b01`; the names in brackets are its functions). In Rust:
`pine-vm/src/broker/`, a port function by function; the calls in `pine-draw/src/strategy.rs`; the
lowering in `pine-sema/src/strategy.rs`; the checks ahead of it in `pine-sema/src/front/orders.rs`.

#### 1.16.1 A bar

`_executeIterations`, for the chart and for the bars of every request alike (a slice keeps `strategy()`
and what it needs of the orders: a request has an account and orders of its own):

1. From the second bar on, once `strategy()` has run: the bar is put on the symbol's ticks (`wo`: the
   four prices, each rounded to a multiple of `mintick`), the equity's course on the bar begins (`Lx`),
   a new day resets the day's rules (`Rx`), what a margin call left for the close before is sold (`pE`).
2. The fills (`L0`, §1.16.4), or those of the legs of the bar (§1.16.6).
3. The open trades are valued at the close, the bar's highest and lowest equity are worked out fill by
   fill (`rK`, `nK`), and the bar is as traded again.
4. The script runs. The account does not change while it does: every `strategy.*` value is the same
   wherever it is read on the bar, and an order placed there is only put in the queue. Its bar is this one.
5. A drawdown rule's close (`lE`), a margin call at the close (`qp`), then the orders that fill at the
   close of the bar they were placed on (`aE`): all of it with `process_orders_on_close`, else only the
   closes with `immediately = true`.

An order at the market of bar *n* thus fills at the open of *n* + 1, or at the close of *n*.

#### 1.16.2 The settings

`strategy()` runs on every bar: the first makes the account, a later one only changes the settings. The
defaults are PineTS's: `pyramiding` 1 (the settings panel shows 0, the default of its list), the size
`fixed` 1, capital 1,000,000, commission percent 0, slippage 0, margins 100, FIFO.

| Setting | Effect |
|---|---|
| `pyramiding` | how many trades one side may have open, looked at when an entry is placed, not when it fills (T229); 0 lets nothing be added, but a first entry always |
| `default_qty_type`, `_value` | the size of an order without `qty`: contracts; money ÷ (price × point value); a percentage of the equity, less what the fee will take. The price is the close, slipped for an order without a limit, or the order's own. With a margin of 0 no more than 100 % |
| `initial_capital`, `currency` | the account; `currency.NONE` or none: the symbol's own. An account in another currency reads the pair's rates (`request.currency_rate`, one read, in the script's first pass) and multiplies by the rate of the bar's opening; only for tickers of Taiwan, elsewhere the point value alone counts |
| `slippage` | ticks added against the order at the market, at a stop, at a trailing stop; none at a limit |
| `commission_type`, `_value` | percent of the money, an amount a contract, an amount an order, shared among the trades one order closes or by how much of a reversing order closes and opens; at ten significant digits (`Gu`) |
| `process_orders_on_close` | step 5 above |
| `close_entries_rule` | `"ANY"` (whatever its case): what an exit that names an entry closes is booked against that entry; else against the first ones in the ledger (§1.16.4), though its price and its size are of the trades it names |
| `margin_long`, `margin_short` | per cent of the money a position needs. 0: never asked. An entry the equity does not cover is cancelled; a position it no longer covers is sold in part (§1.16.5) |
| `backtest_fill_limits_assumption` | a limit fills when the price has gone so many ticks beyond it, at the limit |
| `calc_on_order_fills`, `use_bar_magnifier` | §1.16.6 |
| `calc_bars_count`, `max_bars_back`, `overlay`, `format`, `precision`, `scale`, titles | as `indicator()`'s |
| `calc_on_every_tick`, `fill_orders_on_standard_ohlc`, `risk_free_rate`, `max_*_count`, `explicit_plot_zorder`, `behind_chart` | nothing in a run over history (the counts are T217) |
| `calc_on_every_history_tick = true` | the script ends: 「本站尚未實作 calc_on_every_history_tick=true …」 |

A script without `strategy()` that reads `strategy.*` gets the values of an account nobody opened (0, na
or the empty text); one that places an order ends with `strategy.entry() called before strategy()
declaration`. The arguments are typed as `indicator()`'s are (§1.11.6).

#### 1.16.3 The orders

- `strategy.entry(id, direction, qty, limit, stop, oca_name, oca_type, comment, …)`: nothing when the side
  has `pyramiding` trades already (T229). Against a position, that which the orders at the market of this bar
  will leave (`position_ahead`), it closes it and opens its own size (`reversal`); at the market it is dropped when
  the equity does not cover its margin now.
- `strategy.order(…)`: the same without pyramiding, without the direction rule and without reversing: the
  size is added to the position whatever it is.
- One id has one direction while its order waits: another ends the script (`The 'strategy.entry' call
  already generated an order …`). An order takes the place of the waiting one of its id.
- `strategy.exit(id, from_entry, qty, qty_percent, profit, limit, loss, stop, trail_price, trail_points,
  trail_offset, …)`: one order with up to three legs for each trade it is for. Without one of the
  prices (or a trailing pair) the script ends; with all of them na the waiting one of its id is
  cancelled. An entry that is neither open nor waiting: nothing. `profit` and `loss` are ticks rounded up,
  `trail_offset` ticks cut off; of two prices for one leg the nearer counts. It waits until one leg fills or its
  trades are gone, and moves with every call of its id; what a trailing stop had reached stays when
  its arguments are the same.
- `strategy.close(id, comment, qty, qty_percent, …)`: an exit at the market for the trades open now under
  that entry id; without a part it cancels the exits of that entry. `strategy.close_all()`: for all.
- `strategy.cancel(id)` takes every waiting order of the id, exits and closes too, and the rest of its
  `oca.cancel` groups; `cancel_all()` all.
- Sizes are cut to the symbol's `mincontract` (none: 0.000001). `qty` of 0 or less, `qty_percent` outside 0–100
  end the script. na is an argument left out; a na text is not (T225).
- Prices are put on ticks: a limit towards the market, a stop away from it (`nd`); those of an exit whose
  side is not known yet away from the price now (`sE`).
- `alert_message`, `alert_*` and `disable_alert` do nothing: the engine sends no alerts for fills.

What the checks refuse ahead of the run (§1.11, `front/orders.rs`): a direction that is not
`strategy.long` or `strategy.short` (nor a value made of them), `when`, a variable of another type that gets
a direction, `strategy.risk.*` in a block or function, `strategy.close(id, true)` by its place.

#### 1.16.4 The fills of a bar (`L0`)

The price goes from the open to the nearer of high and low, to the other, to the close (`_a`; as far from
both: the low first). Places on the way are 0 to 3.

1. **The open.** The closes at the market (`Em`, first phase), then the entries (`oT`) in the order of where
   their level is first met: at the market first, buys ahead of sales; of those met at the same place the
   stops ahead of the limits, then the nearer to the open, then the older. Beyond its level at the open an
   order fills at the open; else at its level. A stop-limit waits for its stop, then fills at its limit where the
   rest of the way touches it, on a later bar if need be.
2. An entry whose level comes behind an exit's waits until that exit has filled, and is looked at again (`HY`).
3. **Margin and the day's loss** at the open; at the bar's worst price, ahead of the exits when the bar goes
   against the position first.
4. **The exits** (`Em`, second phase) in the order in which the way meets their legs; a stop and a target met
   at the same place: the stop. A trade opened within the bar is followed from there on. A trailing stop starts at
   its price, follows the way's extremes and fills where the way comes back by its offset. Each exit closes a trade
   once: it is marked on the trade, and an exit placed later gets what the earlier ones leave.
5. A fill of `oca.cancel` cancels the group, one of `oca.reduce` takes its size off the others; every
   `strategy.exit()` with an `oca_name` is of the latter kind.

`strategy.risk.allow_entry_in`: an entry against it only closes. The equity must cover the margin of what is opened
where it fills (`Nx`): of an order at the market the equity at the price where the bar's orders were placed; one that
cannot open but reverses still closes.

A fill opens a trade or closes trades first in first out. Two books are kept: `opentrades` (what an exit
sees) and the ledger (`_ledger_entries`), from which the money, the closed trades' rows and the averages come;
with an exit that names a later entry they differ in what is left. One close makes a row for every part of the ledger
it takes.

#### 1.16.5 Margin calls and rules

`qp`: with the equity below the margin at the open, at the bar's extremes or at the close, four times the size
that would cover the lack is sold there, whole contracts (at least one, no more than there is); behind it only the
exits of the first trade still open fill on that bar. Of the worst price the rest beyond the first trade is sold at the bar's
close (`pE`). Its rows have the exit id `Close position order`, the comment `Margin call`.

The rules are calls at the top of the script, run on every bar; a later value takes the place of an earlier one.
A day is that of the bar's opening in the symbol's time zone (`QY`).

| Rule | When |
|---|---|
| `max_position_size` | an entry gets what is left up to it |
| `max_intraday_filled_orders` | at that many fills in a day the position is closed behind the last one, and nothing is placed until the next day |
| `max_intraday_loss` | the loss of the day from its highest equity, at each fill and at the bar's worst price: the position is closed there, for the day |
| `max_drawdown` | at each fill from the highest balance: the position is closed, for good |
| `max_cons_loss_days` | at the first bar of a day: a close at the market of that bar's open, for good |

#### 1.16.6 Within a bar

`use_bar_magnifier = true` (the chart only): the bars of one minute for days and minutes, of a day for weeks and
months (`tV`; none for one minute), one read `bars [ticker, "1", {from: the first opening, to: the last close}]`,
errors ignored. A bar whose finer bars have its own high and low goes the way of all their corners (`nV`); each stretch
of it is filled as a bar of its own. Any other bar goes as in §1.16.4.

`calc_on_order_fills = true` (`_processBarWithOrderFills`): the way of the bar in four parts (or those of the
finer bars), each filled as a bar of its own; behind each on which an order was filled, but the last, the script
runs once more on the bar, with the account of that place, the price there in `openprofit` and `equity`, and the whole
bar in `close` and the rest. What it orders counts from the bar before, so the next part may fill it. Then the
variables, the plots and the drawings of that calculation are taken back: `let` and `var` have what they had, a slot it made is
gone, the arrays, maps, matrices and objects a `var` holds have what was in them. What stays: a `varip`, the records of
arguments (`(x + 1)[1]`), the states of `ta.*` (each calculates the bar anew, as in a loop; `rising`, `falling`,
`cross*` and the percentiles tell the calculations apart by `_execTick`), the logs, what was done to an
older drawing, the orders. In Rust: `pine-vm/src/again.rs`, `Vm::calculate_on_fills`.

#### 1.16.7 The values

- `equity` = capital + `netprofit` + `openprofit`; `openprofit` has the entry's fee, not the exit's; `netprofit` both of
  what is closed. The sums are kept by the engine's own order of additions, which decides their last bits.
- `position_size`, `position_avg_price` (na when flat), `position_entry_name` (of the first open trade), counts and sums of
  won, lost and even trades; the averages at ten significant digits (`b0`), those in per cent the means of each trade's return on
  what it cost.
- `max_drawdown`, `max_runup` (from the peak and the trough of the equity within bars), their percentages each of the peak
  or the trough it began at.
- `strategy.closedtrades.*(n)` and `opentrades.*(n)`: 0 or na or `""` for a number that is none (which, by
  function: `plain_figure`); na is trade 0; the closed trades' rows are kept from the last 9,000 on (`first_index`).
  Of an open trade the profit has the fee of closing it now.
- `margin_liquidation_price`, `opentrades.capital_held`, `convert_to_account()`, `convert_to_symbol()`,
  `default_entry_qty(price)` (the size with that price in the place of the close).
- `strategy.closedtrades` and `strategy.opentrades` are objects that act as numbers (T216).
- A read with a history is recorded by the script's body on every bar (T215); as an argument of `ta.*` the getter gives a
  number without one (T215).

#### 1.16.8 What the host gets

The model of §1.12 with the properties of `strategy()` in place of `indicator()`'s, and `trades` where there are any
(`Uoe`, `ule`): one mark `{time, price, side, kind, label, qty, tradeId}` for each entry and exit, those of one time, side and
label in one with their sizes added, an entry's price ahead of an exit's; sorted by time. The label is the comment, else the id.
The report of the strategy (`HF`, the equity's curve) is the page's work and no part of the run. The notification service takes no
strategies so far (`internal/pinenotify/rule.go`).

### 1.17 Libraries (M6)

PineTS's `pineToJS/linker.ts` and `scanImports`, with this site's checks around them
(`web/pine-worker-build.ts`). In Rust: `pine-syntax/src/imports.rs`, `pine-sema/src/front/link.rs`; the
reads in `pine-sema/src/lib.rs` (`libraries`), answered by `pine-host` (`library` read).

#### 1.17.1 Where they come from

1. `import user/Name/version [as alias]`, found by a scan of the tokens alone (`scanImports`), before the
   script is parsed: `read('library', [user, name, version])` for each, in the order written, then for the
   imports of each that has come, breadth first. A path is read once in a run, however often it is
   imported. The site answers with the text, `null`, or 404 「找不到腳本或指定的函式庫版本」.
2. A read that fails ends the run with the host's text; so does that of a library of a library, also of one
   nothing uses. `null` ends it as well (`Import "U/None/1" could not be resolved: the import
   resolver returned no source`), but of a library that a library imports only where it is used: `Library "U/A/1"
   uses b.g() from "U/None/1", which could not be resolved`.
3. The version is part of the path: two versions of a library are two libraries. Without `as` the alias is
   the library's name. Two imports with one alias are an error (`Duplicate import alias "a"`), and so is a
   library that comes to import itself (`Circular library import: U/A/1 -> U/B/1 -> U/A/1`).
4. A library of version 5 is refused here (it is translated by other rules: the JavaScript engine takes it).

#### 1.17.2 The order of the checks

The script alone, without its libraries, first (`resolvePineBooleans`): what it says of a call `alias.f(…)`
is nothing. Then, import by import and depth first, each library: its version, its syntax, that it is one
(`library()`), the booleans, `str.repeat`, the rules of requests — every error with `Library "path": ` or
`Failed to parse library "path": ` ahead. Then they are linked, and the overloads, the other checks and
the inputs run on the whole. The settings (`prepare`) are those of the script *alone* (T232).

#### 1.17.3 Linking

- The names a library declares at its top level (functions, types, enums, variables) get the prefix
  `user$Name$version$`; a character that no identifier has becomes `_`, and a prefix that is taken gets a
  number. Methods keep their names: `method m()` of a library is found by its receiver's type as any
  other; one that is not exported gets the prefix too, unless it is named like a built-in one.
- From what the script uses, the declarations that those use are followed. Only these go into the script, in
  the order of the libraries and in each in the order written, where the script's first `import`
  stands. So a `var` of a library's top level that an exported function reads runs on every bar with the
  script; a `plot()`, a `label.new()` or a `runtime.error()` there does not come along.
- Functions, methods, types and enums can be exported; a constant cannot. What an exported function
  may not do is checked in the library even when nothing calls it: the operand of a `request.security()` in it
  may not read its parameters; its state, its requests, its drawings and its orders are otherwise those
  of a function of the script, one per call path (§1.6).
- A name that is not exported is an error of its own (`Could not find function or function reference "a.g":
  library "U/A/1" does not export it`); a name of the
  script that is like one of a library, like the alias or like the library is no conflict: the prefix
  tells them apart. An alias hides a namespace of the same name (`import … as ta`).
- `alias.f(…)` is a call without a place (`_loc`): T231.
- A script that is itself a library (`library()` in the place of `indicator()`) runs: its exports are
  ordinary functions, its settings are the defaults.

#### 1.17.4 In Rust

`Pos.file` tells the texts apart (0: the script). The checks run on one arena of nodes that holds all of the
texts (`Tree::add`), so that a site number, a note or a type is of one node; the linker then renames twice by the
same tables, in the arena and in the syntax tree the lowering reads. A script without a line that imports pays for a
search of its text. After the linking nothing in the lowering, the dead code, the slices or the analysis of histories
knows of libraries but for three places: a call without a place, a variable the generator renames, and
`RequestSite::imported` (T235).

### 1.18 `indicator(timeframe=)` (M6)

`web/src/pine-study-timeframe.ts`; `pine-host/src/study.rs`.

- The timeframe is a constant text (`timeframe 必須是 const string`), `timeframe_gaps` a constant bool, true
  without one. With another timeframe than the chart's (by its canonical name: `1D` is `D`, the empty text the
  chart's) the script runs on the bars of that one: `read('bars', [symbol, timeframe, {to, limit: 32000}])`,
  `to` one millisecond before the last bar of the chart closes. That read precedes the errors of the
  compilation where the script alone is right (a library that fails comes after it).
- To the script the declared timeframe is the chart's: `timeframe.*`, `barstate.*`, `last_bar_index`, the
  requests' "own bars" and `timeframe.main_period`.
- Then every plot gets a point for each bar of the chart: the value of the last bar of the script that has
  closed by the time the chart's bar closes. With gaps, and always where the declared timeframe is the shorter, it is
  shown only on the chart's bar in which that bar closed. An `offset` of the plot's last point is the
  plot's; `hline()` keeps its points, but those a `fill()` shows past the chart's last bar go behind it.
- Drawings are not allowed (`indicator() 指定 timeframe 時不可呼叫 label.new()`). The logs keep the times of the bars
  the script ran on.
- `strategy(timeframe=)`, whatever the timeframe, is refused here; the JavaScript engine runs it.

### 1.19 `request.footprint()` (M6)

PineTS's `FootprintObject` and `VolumeRowObject` as `web/pine-worker-build.ts` changes them for prices of
Taiwan; `pine-std/src/footprint.rs`, `pine-request/src/footprint.rs`, `pine-sema/src/footprints.rs`.

- The first call of a run (the chart's, or one on a request's bars) reads the volumes of all its bars:
  `read('footprints', [symbol, timeframe, {from, to, limit, ticksPerRow}])`; the answer has `{openTime,
  levels: [{price, buyVolume, sellVolume}]}` for the bars that have any. A read that fails is no error: every bar is na.
- A pass may ask for one kind of footprint only: the symbol, the timeframe and the three arguments together are
  its key, on the chart and in all requests; another one ends the script (`The script executes too many
  request.footprint() function calls.`). Below 0 an argument is an error, 0 or na ticks give na.
- A level belongs to the row `floor(round(price / mintick) / ticks)`. For `TWSE`, `TWSE_DLY` and `TPEX` the
  rows are those with a level, their edges worked out from `pricescale` and `minmove`, and an imbalance is
  *more* than the factor; elsewhere every row between the bar's low and high is there, and the factor itself
  counts. More than 2,000 rows are na.
- The point of control is the largest row, the nearest to the middle of those alike; the value area grows
  from it to the side with more volume, on a tie to the nearer, while it stays within the share + 0.01.
- `footprint` and `volume_row` are types of objects whose fields a script cannot name. Their functions, called on na, end the
  script or give `undefined`, depending on what the generator knows of the variable: left to the JavaScript engine when
  it happens.

---

## 2. Proposed Rust architecture

### 2.1 Principles

1. **Copy the engine, not the manual.** The unit of truth is the generated
   JavaScript of §1 plus the patched runtime. Every rule in §1 and §4 is a
   requirement; anything not covered is decided by running the JavaScript
   engine (§0.3), not by reading the Pine reference.
2. **Resolve everything once.** Names, slots, call sites, record ids, the
   evaluation schedule, the history each slot needs and every per-site state
   are fixed at compile time. Nothing is looked up by string at run time.
3. **Dynamic values, static fast paths.** PineTS is dynamically typed
   JavaScript; values of unexpected types do reach operators (`undefined` from
   `i[1]`, NaN in bool positions, strings where a number was declared but the
   checker did not know the type, §4). The interpreter carries a JS-like
   `Value` everywhere; sema proves types where it can and the IR then uses
   typed operations, which must give the same result as the dynamic ones.
4. **Every source of non-determinism is an input**: the clock (`Date.now`,
   loop deadlines), the time-zone database, the random seed, the bars, the
   symbol info. The engine is a pure function of them.
5. **One run, one thread.** A run (one script on one stock) is
   single-threaded (`Rc`, `RefCell`, no locks); the host runs many stocks on a
   pool of threads, one VM per stock.

### 2.2 Crates

Dependencies (`A → B`: A depends on B):

```
pine-num                                   (none)
pine-syntax                                (none)
pine-vm      → pine-num                    values, IR, interpreter
pine-std     → pine-vm, pine-num           built-ins + their catalogue
pine-draw    → pine-vm, pine-std           outputs, drawings, model
pine-request → pine-vm, pine-std           M3 (syminfo.*, timeframes)
pine-sema    → pine-syntax, pine-vm, pine-std, pine-draw   (IR types, catalogues)
pine-session → all of the above            the messages of a run, whatever is around it
pine-host    → pine-session                its messages on two pipes
pine-wasm    → pine-session                its messages in a browser (§2.13)
```

| Crate | Responsibility |
|---|---|
| `pine-num` (done) | java.lang.Math bit for bit, `pine-numbers.ts`. To add: JavaScript number semantics used by the engine itself (§2.8): `Number.prototype.toString`, `toFixed`, `toPrecision`, `toExponential`, `Math.round`, JS `Math.min/max`, `Math.sign`, ToInt32, V8's own `Math.pow`/`Math.exp`/`Math.log` where the bundle still calls them, Neumaier/Kahan helpers of `pine-moments.ts`. |
| `pine-syntax` (done) | Lexer, parser, AST (`ast.rs`), identical to PineTS's parser on the corpus. `seed.rs`: `lower_seeds` (stage 1). |
| `pine-sema` | Everything between the tree and the IR: scopes and slots (§1.3), type and qualifier inference, the site's compile checks with their exact messages (§1.11), overload resolution and specialisation, the semantic rewrites (bool/string branch defaults, carry-if, bool switch default, re-association, loop-write pruning, dead-code removal), the evaluation schedule (§1.5), call-site and record numbering, history analysis (§2.6), lowering to IR. |
| `pine-vm` | The IR types, `Value`, series storage, frames and call paths, the interpreter loop, the bar loop, runtime errors (message format), loop guards, the trace hook used by the comparison harness. |
| `pine-std` | Built-ins: `ta.*`, `math.*`, `str.*`, `array/map/matrix.*`, `color.*`, `na/nz/fixnan/int/float/bool/string`, time and calendar functions, `input.*` (defaults and supplied values), `syminfo/timeframe/barstate/chart` variables, `runtime.error`, `log.*`. Also the **catalogue**: each built-in's signature(s), qualifiers, purity class (for dead-code removal), hoisting class, and the shape of its per-site state. |
| `pine-draw` | Output side: `plot*`, `bgcolor`, `fill`, `hline`, `alertcondition`, label/line/box/table/polyline/linefill objects with their limits and collection (`max_labels_count + 5`), and the model serialisation the host reads (§1.12). |
| `pine-request` | M3: `request.security` and friends: datasets, secondary runs, alignment (`DESIGN-M3.md` §M12). The VM defines the trait it calls (`pine_vm::Requests`); the slices are compiled by `pine-sema`. |
| `pine-host` | The process: the same JSON messages as the worker (`execute` with bars and symbol info → `read`s → `model`, `screener`, `context` answers), so `pine-rs/tools/capture-engine.cjs` captures replay against it; plus a batch mode for the comparison harness. |

The IR lives in `pine-vm` (`pine_vm::ir`); sema depends on `pine-vm` and on the
catalogue in `pine-std`. Built-in implementations do not depend on sema.

### 2.3 Values

```rust
/// A JavaScript value as the engine sees it. 16 bytes.
pub enum Value {
    Num(f64),          // int and float alike; na is Num(NaN)
    Bool(bool),
    Str(JsStr),        // one pointer to the text and its UTF-16 length
    Undef,             // JavaScript undefined (a few escapes, §4 T7)
    Null,              // JavaScript null (resolved drawing arguments)
    Obj(ObjRef),       // Rc<RefCell<Object>>: UDT, array, map, matrix, label, line, …
    Tuple(Tuple),      // a function's [[a, b]] / a request tuple, one pointer
}
```

| Pine type | Representation | na | Notes |
|---|---|---|---|
| `int` | `Num(f64)` holding an integral value | `Num(NaN)` | **Not i64.** PineTS ints are JS doubles: `int` overflow, `int/int` (always fractional in v6), `2^53` rounding, `-0` all behave as doubles. `int(x)` is `Math.trunc`. |
| `float` | `Num(f64)` | `Num(NaN)`; ±Infinity is "na" for `na()`/`nz()`/`fixnan`/windows but not for comparisons (§4 T12) | |
| `bool` | `Bool` | v6 has no na bool: `beforeStart` is `false`, comparisons with na give `false`, `bool(na)` is `false`. A `Num(NaN)` can still reach a bool position through untyped paths; truthiness then applies. | |
| `string` | `Str` | `Num(NaN)` (`na` is NaN for every type); `na(x)` is also true for `""` (`pine-execution-build.ts:148-153`) | `str.tostring(na)` is `"NaN"`. String `?:` branches that are literally `na` become `""` (§4 T4). |
| `color` | `Str` (`#RRGGBBAA`, upper case in v6) | `Num(NaN)` | §1.8.5 |
| `enum` | `Str` holding the member's **title** (member name if untitled) | `Num(NaN)` | §4 T9 |
| UDT | `Obj` (shared reference); `.copy()` is shallow | `Num(NaN)`; field access on na throws (`stockObjectReceiver`) | |
| `array/map/matrix` | `Obj` | `Num(NaN)` | reference semantics, live slice views (§1.8) |
| drawings | `Obj` | `Num(NaN)` (or a deleted object) | getters on na return na / `""` (`NA_DRAWING`, `Context.class.ts:46-51`) |
| tuple | `Tuple` | `[NaN × n]` | |

`Null` and `Undef` exist because the engine produces them (§4 T4, T7, T41):
they must follow JavaScript exactly — ToNumber(`null`) is 0 (so an else-less
if-expression's `null` plus 1 is 1), ToNumber(`undefined`) is NaN,
ToString gives `"null"`/`"undefined"`, both are na for `na()`/`nz()`, both
plot as null, and `===` distinguishes them from NaN.

As implemented (M2 phase 5, `pine-vm/src/object.rs`): `Obj(Rc<RefCell<Object>>)`
with `Object::Array(PineArray {items, kind})` (`kind` is the bundle's `Xe`
element type that `push`/`set` check), `Object::Udt(UdtObject {udt,
names, values})`, `Object::Map(PineMap)` (entries in insertion order, holes
left by `clear`) and `Object::Matrix(PineMatrix {rows})`; `ToString` of an
array is its `toString()` (T93), of an object its JSON (`ki.toString`), of a
matrix its rows (T108). Strings stay UTF-8 with their UTF-16
length (T88).

Typed fast paths: where sema proves a slot is always `Num`, it uses an
`F64` ring and `f64` arithmetic; `Bool` likewise. The dynamic path is the
specification (it implements JavaScript's `+`, ToNumber, ToString, truthiness
exactly) and the typed path must be observationally equal; a debug build can
run both and assert.

### 2.4 The IR

A tree IR over arenas, fully resolved:

```rust
pub struct Program {
    pub main: Body,                    // the script body
    pub functions: Vec<Function>,      // after overload specialisation
    pub slots: SlotTable,              // every variable/record/argument slot
    pub sites: SiteTable,              // every built-in call site with state, record, plot, label, …
    pub consts: ConstPool,
    pub decl: Declaration,             // indicator() arguments, folded
}
pub struct Body { pub stmts: Vec<Stmt> }
pub struct Stmt { pub prelude: Vec<Step>, pub kind: StmtKind, pub line: u32 }
pub enum Step {                        // the hoisted part, in emission order
    Temp { id: TempId, expr: ExprId },             // const temp_N = ns.call(…)
    Record { site: RecordId, expr: ExprId },       // const pN = $.param(expr) (scalar → record)
    Alias { site: RecordId, of: SeriesRef, offset: ExprId },  // $.param(series[, n]) (view)
}
pub enum StmtKind {
    Init { slot: SlotId, value: ExprId },          // $.init / declaration
    InitVar { slot: SlotId, value: ExprId, thunk: bool },
    Set { target: Place, value: ExprId },          // := and compound
    Expr(ExprId),
    If { test: ExprId, then: Body, otherwise: Option<Body> },
    For { counter: LocalId, from, to, step, body: Body, value: Option<SlotId> },
    ForIn { … }, While { … }, Switch { … }, Once { flag: SlotId, body: Body },
    Break, Continue, Return(ExprId),
}
pub enum Expr {
    Const(ConstId), Local(LocalId),                 // JS locals: loop counters, temps
    Read { series: SeriesRef, offset: Offset },     // $.get(x, n)
    Unary(..), Binary { op: BinOp, l, r },          // op already PineTS's: Mul = stockPineMultiply, …
    Logical { and: bool, l, r },                    // lazy, JS value semantics
    Cond { test, then, otherwise },                 // lazy branches
    CallUser { func: FuncId, site: CallSiteId, args: Vec<ExprId> },
    CallBuiltin { f: BuiltinId, site: Option<StateSiteId>, args: Vec<Arg> },
    Field { obj, field: FieldId, guard: Option<Str> }, // stockObjectReceiver when guarded
    …
}
pub enum Arg { Value(ExprId), Series(SeriesRef) }  // a built-in that reads history gets a SeriesRef
pub struct SeriesRef { pub slot: SlotId, pub offset: i32 }  // slot in the current frame or global
```

- **Places.** `SlotId` is an index into the frame's slot vector; global slots
  live in the main frame. Each slot has a kind (`Let`, `Var`, `Varip`,
  `Argument(k)`, `Record`, `Tuple`), a static type (if known), and a history
  need (§2.6).
- **Schedule.** `Stmt.prelude` reproduces §1.5 exactly; lazily evaluated
  operands keep their calls inside the expression tree. A record's `Step`
  carries the identity the JavaScript engine uses (`pN` and its frame), so
  traces line up (§3).
- **Statement granularity** is that of the generated JavaScript; blocks with a
  value are statements (§1.10.1).

Why a tree-walking interpreter over this IR, not bytecode or a JIT:

- Per bar the cost is dominated by built-ins (ta windows, strings, drawings),
  by user-function calls and by loops; the JavaScript engine spends its time
  on `Series` objects, string-keyed `lctx`/`params` maps and closures, which
  the resolved IR removes. A resolved tree walker is expected to be one to two
  orders of magnitude faster than the current engine, which is the goal.
- Exactness depends on evaluation order, laziness and JavaScript value rules.
  A tree IR keeps the one-to-one correspondence with the generated JavaScript
  that the comparison harness and debugging rely on.
- A later step can compile the IR into closures (`Box<dyn Fn(&mut Vm) -> Value>`)
  without changing its semantics, if profiling says so.

### 2.5 Frames and call paths

```rust
struct PathTable { child: HashMap<(PathId, CallSiteId), PathId> }   // interned call paths
struct Frame {
    func: FuncId,
    slots: Vec<SeriesStore>,      // Let/Var/Argument/Record/Tuple slots of this function
    states: Vec<BuiltinState>,    // one per stateful built-in site in the function
    records: Vec<SeriesStore>,    // $$.id + 'pN' records
    born_bar: u32, last_bar: u32,
}
```

- A call resolves `(current path, call site)` to a `PathId` (hash once, then
  cached per call site per caller frame), creates the `Frame` on first use
  and keeps it for the run, exactly like `lctx`.
- **Carry without touching every frame.** The JavaScript engine copies every
  series of every frame at the end of each bar. The same values are obtained
  lazily: each store remembers the last bar it was advanced to; on first
  access in a later bar it repeats its last value for the missing bars
  (bounded by its capacity). This is exact because the carry only ever copies
  the current value. Frames of paths not called on a bar cost nothing.
- Global records keyed `pN` and frame records keyed `path + 'pN'` are the same
  mechanism with the frame chosen by the IR.
- Loops: a call inside a loop uses the same path every iteration; built-in
  states and frames are shared across iterations (§1.7: a second evaluation
  on the same bar recomputes from the bar's starting state).

### 2.6 Series storage and history analysis

```rust
enum SeriesStore {
    Scalar { cur: Value, before_start: Value },             // no history read anywhere
    Ring   { buf: Box<[Value]>, len: u64, before_start: Value }, // capacity = max lookback + 1
    Full   { buf: Vec<Value>, before_start: Value },        // dynamic offsets (≤ 5000 / 10000)
    F64Ring { … }, BoolRing { … },                          // typed variants
}
```

Sema computes, for every slot and record, the maximum offset any read uses:

- `x[k]` with a literal `k` → `k`.
- `x[expr]` (dynamic) → the limit of §1.4 (5000, or 10000 for the built-in
  price series) — a `Ring` of that size or `Full`.
- An alias passes the need to the aliased slot (`nz(c1[1])`: `c1` needs 1).
- A slot passed as `Arg::Series` to a built-in needs what that built-in reads
  (`ta.change(x, n)` needs nothing from `x` in v6 — it keeps its own state —
  but a built-in that reads `src.get(length)` needs `length`, dynamic if
  `length` is not constant). The catalogue declares each built-in's history
  needs per argument.
- Function arguments: `x[k]` in the body gives `$argument_i` that need, per
  function (all paths share the layout). The entry captures of
  `bar_index`/globals/`session.isX` (§1.6) are argument-like slots with the
  need of their reads.
- Built-in price series (`close`, …) are kept in full; they are shared and
  cheap.

`beforeStart` is NaN, or `false` for a slot that a v6 boolean initialised
(decided at the first `init`, as in `Context.class.ts:695-744`; sema can
usually decide it statically).

This generalises the server's `historyFreePass` (§1.14), which applies the
same idea to request slices only.

**As implemented (M2 phase 2, `pine-vm/src/store.rs`).** One `Store` per
slot, record and tuple slot: a ring of `history + 1` `Value`s, the count of
values since creation (`Series.data.length`), `beforeStart`, a `created`
flag (before its declaration first runs, a read is `undefined` and `$.set`
does nothing; `var x = if …` with statements destroys it every bar) and
the pending flag of a `var` loop initialiser. `history` is the largest
literal offset of any read of the store, or 5000 when an offset is dynamic
(`$.stockHistoryOffset` throws above 5000, so 5000 values always suffice,
§4 T70); a store nobody reads back keeps one value. The carry is eager: at
the end of each bar every created store moves its ring head and copies the
current value (no copy at all for a one-value store). Records written in
place (`nz(i[1])`, `math.abs(i[1])`, `Expr::Record`) and hoisted ones
(`(e)[n]`, `Step::Record`) are stores like slots; a record's
`beforeStart` is computed at each read from the value just written
(`typedSeries`). The built-in series read the host's bars directly.
Typed rings (`F64Ring`, `BoolRing`) and the lazy carry of §2.5 are left
for when profiling asks for them. Since M8 the layout is that of §2.12.1.

### 2.7 Built-in call sites and their state

Every stateful built-in call site gets a `StateSiteId` at compile time; its
state lives in the frame of the path that executes it (`states[i]`), or in the
main frame. A state is a Rust struct per function family:

```rust
enum BuiltinState { Sma(SmaState), Ema(EmaState), Change(ChangeState), Cross(CrossState), … }
trait BarState { fn begin(&mut self, bar: u32); /* commit-on-new-bar, recompute-on-same-bar */ }
```

The rules each state must copy (seeding, warm-up, na handling, summation
order, what a second call on the same bar does) are in §1.7 and §4; each
built-in's implementation cites the PineTS function and the patch it copies.

**As implemented (M2 phase 6).** `Expr::Ta { f, site, state, main, args }`
(`pine-vm/src/ir.rs`): the arguments are `TaArg { source, offset, dynamic }` (a
literal offset, or a checked computed one, T114) with
`TaSource::Series` (a price series), `Slot` (a variable's or parameter's
store), `Record` (a value recorded in its own store, the `pN` record) or
`Value` (no history: `fixnan`'s `$.param` value, a hoisted getter). The
interpreter evaluates and records the arguments in order, takes the site's
state out of the running frame (`Frame.ta`, or the script's `Vm.ta` when
`main`: the built-in variables every path shares), calls the built-in with a
`TaCall` (`pine-vm/src/ta.rs`: the bar, the site, the state as
`Option<Box<dyn Any>>`, the arguments as `TaSeries` views implementing
`L.get`) and puts the state back. `Program.ta_states` and
`Function.ta_states` size the state vectors; sema allocates a state per
written call in the function being lowered (`pine-sema/src/ta.rs`), so a
state is per (call path, site) exactly like `$$.id + "_taN"`. The built-ins
and their catalogue (`TaDef`: parameters, accepted kinds, result type,
which arguments' history they read, the call's shape) are
`pine-std/src/ta.rs`.

### 2.8 Exact floating point

- Rust never contracts `a*b+c` into an FMA unless asked; never call
  `mul_add`, never enable fast-math style flags; keep `-C target-cpu`
  generic for the release build (no behavioural effect on scalar IEEE ops, but
  it prevents surprises in vectorised code).
- Evaluate in the order of the generated JavaScript, including PineTS's
  re-association (§4 T1) and the order of the patched built-ins' sums.
- JavaScript functions with no Rust equivalent are ported, not approximated:
  - `Math.round(x)` = round half up towards +∞ (`-2.5 → -2`), with `-0`
    preserved; not `f64::round` (half away from zero).
  - `Math.max/min`: NaN if any argument is NaN, `-0 < +0`; not `f64::max`.
  - `Math.sign(-0)` is `-0` (`f64::signum(-0.0)` is `-1.0`).
  - `%` is IEEE `fmod` with the dividend's sign in both languages (`-7 % 3`
    is `-1`): Rust `%` on `f64` matches.
  - `Math.trunc/floor/ceil/abs/sqrt` match Rust.
  - Number to string: `String(x)` (shortest round-trip, ECMAScript
    Number::toString: exponent form from 1e21 and below 1e-6) and
    `toFixed(n)` (exact decimal expansion, ties away from zero on the exact
    binary value; Rust's `{:.n}` rounds ties to even, so `(2.5).toFixed(0)`
    is `"3"` in JS and `"2"` in Rust).
  - The bundle's remaining `Math.pow`, `Math.exp`, `Math.log`, `Math.hypot`
    calls inside built-ins are V8's implementations (fdlibm ports in
    `v8/src/base/ieee754.cc`), not java.lang.Math; `pine-num` needs both
    families and the catalogue must record which one each built-in uses
    (the site routed `math.*`, `ta.alma`'s weights and a few others to Java,
    `pine-math-build.ts:9-23`, `pine-execution-build.ts:119-127`).
- Integer conversions: `int(x)` is `Math.trunc`; anything in the bundle using
  `|0`, `>>>`, `<<` (e.g. `color.rgb` byte packing) is ToInt32/ToUint32.

### 2.9 Inputs that must be explicit

| Input | JavaScript source | Rust |
|---|---|---|
| Wall clock | `Date.now()` in `timenow` and `forecastStart` of `pine-clock.ts` (static runs: `barstate.*` reads `forming`, not the clock, §1.2) | `RunInput.now_ms`, captured once per run by the host and recorded in captures |
| Loop deadline clock | `globalThis.stockLoopClock()`, read-waiting time excluded (`pine-worker.ts:62-65`) | a monotonic clock, see §4 T57 and open question 5.1 |
| Time zones | V8 `Intl` (ICU tzdata of the Node build) | `chrono-tz` or an embedded zoneinfo **pinned to the same tzdata version** as the deployed Node |
| `Date.parse` | V8 | a port of the formats §1.8 lists (and a test corpus) |
| Random | `math.random` (seeded per the site's patch) | same generator, same seed |
| Bars, symbol info, inputs | `execute` message | same message |

### 2.10 Errors

Runtime errors are values of one Rust type carrying the code (`RE10008`,
…), the bar index and the message *exactly* as the JavaScript engine builds
it (`stockBuiltinRuntimeError`, `pine-execution-build.ts:728-743`: `CODE ·
Error on bar N: message（第 L 行）[ at frame…]`), because the notification
service stores and mails the error text (§1.12.6). Compile errors likewise
carry PineTS's `第 L 行，第 C 欄：message (CEnnnnn)` text.

The VM stops the run at the first runtime error (the JavaScript engine
throws out of the bar loop); outputs already produced are discarded by the
host, which reports only the error.

### 2.11 Room left for realtime

Taken up in §2.14, a strategy on ticks too (`calc_on_every_tick`, the orders of a bar that is still
forming; `pine-realtime-build.ts`).

### 2.12 Speed (M8)

The aim: the notification service runs one script on some 2,000 stocks, and a large rule took
16.4 s a stock, most of it in the slices of its requests on 48,000 one-minute bars. Nothing here
changes a value, an error text or the order of the reads: the executable of `62f2ad37`
(`b6541db2cacc`) and this one are compared in `tools/README.md`.

#### 2.12.1 Values, errors, stores

- `Value` is two words and so is `Result<Value, RunError>` (a compile-time assertion): it
  travels in registers. A text, a tuple and an error are one pointer each (`JsStr`, `Tuple`,
  `RunError(Box<Failure>)`).
- `Store`: the current value lies in the store, the `history` values before it in a ring that
  grows to its size. It is `undefined` where there is no series, so a read of now asks nothing
  else. Only stores with a past are carried at a bar's end (`Vm::carried`): a store without one is
  read at 0 alone, and there the carry changed nothing.
- The stores of the script and of every frame lie in one vector, those of a frame side by side
  (`Frame`, `Place`); so do the states of `ta.*`. The callee of a call path is found in a table by
  the number of the call (`Calls`), not by a hash.

#### 2.12.2 The interpreter

- The few arguments of a built-in lie on the machine's stack, those of a user function and of a
  wide call on one of the VM's own (`few_args`, `push_args`: after an error it is as before).
- `eval` handles the smallest expressions on the spot; what is common is in `eval_more`, each of
  the rest in a function of its own, so that a step down the tree takes little stack.
  `truth` gives a condition as a `bool`.
- Two numbers go through `ops::numbers`; a test compares it with the way of two values for every
  operator and every kind of number.
- A field of an object of the very type is read by its place (the names are the same pointer);
  the size and an element of an array that is no slice are read in place, all else by the built-in.
- An input whose arguments are constants is asked once a run. A tuple nothing holds any more leaves
  its memory to the next.
- A loop's time limit (T57) is looked at with the clock as last read: when a loop begins, at every
  sixty-fourth turn of whatever loop, and behind every loop. A loop that took longer and ends is
  stopped as before; one that is left by a `return` may go on for up to 63 turns more than it did.

#### 2.12.3 Calls that do the same (`pine-sema/src/same.rs`)

Rules call the same average or the same state in several places, and a slice runs all of them on
every bar. A later call takes the value of an earlier one (`Program::same`, `Vm::values`) where it
is proved that both do the same on every bar. A call path is a state of its own (§1.6), and what a
function gives follows from its state, its arguments, the outer variables it reads and the bar; so
two paths of one function that are called once on every bar from the first, each time with the same
arguments and outer variables, have the same state and give the same.

The proof numbers the values (`Walk`): it follows the slice as it runs on a bar, into every function
called on each, and gives an expression a number made of its operation and the numbers of its parts.
A variable has the number of its last value; one written in a block gets a new number behind it.
What is not proved is called as before:

| Not merged | Why |
|---|---|
| in a branch, a loop, the right side of `and`/`or`, a branch of `?:`, the start of a `var`, behind a `return` in a block | not once on every bar |
| an argument, an outer variable or a result that may be an object (`Objects`) | its content may change between the calls; a result would be shared |
| a function that makes a request or asks for data, logs, reads an input or the strategy, draws random numbers, reads what all paths share (`ta.obv`) | more than its arguments decides, or something else sees it |

An error of the earlier call ends the run before the later one is reached, so its text and place are
the same. The later call has no frame; when it takes the value, the VM asserts that it is of this very
bar. Only slices are treated so: the chart's run is short, and its frames are in the L2 trace.
`--keep-calls` turns it off, so every comparison of the two ways (`fuzz-m3.mjs`) checks it.

#### 2.12.4 Calls that cannot fail (`fallible.rs`, DESIGN-M3 §M8.5.3)

A call kept for its errors alone goes where it is proved to have none. Added: `ta.percentrank`, the
two `ta.percentile_*`, `mode`, `rci`, `cog`, `cmo`, `tsi`, `hma`, `alma`, `dmi`, `sar`, `pivothigh`,
`pivotlow`, `valuewhen`, `supertrend`, for lengths known to be whole numbers from 1 to 5000, other
numbers known, and the factor of `supertrend` above 0. Those that fail at all do so for other lengths
and factors only; with any other the call stays.

#### 2.12.5 Small expressions as one node (`pine-sema/src/short.rs`)

The last step of the compiler writes a variable, a variable or a price a literal number of bars back,
and an operation on two variables, prices or numbers as one node (`Expr::Now`, `Back`, `Price`,
`Two`). No analysis comes behind it; `Options::short` leaves it out where a program is looked at
(`--ir`, `__ir`, `pine_sema::readable`).

#### 2.12.6 One process for many stocks

The host keeps the program it compiled last. The next `execute` with the same text takes it, once the
libraries, which are asked for as always, are the same too; what is compiled depends on nothing else
(the settings of a run are refused, the options are those of the process: whoever adds settings adds
them to what is compared). A program holds no object a run could change (`holds_no_object`), and
everything of a run is made anew.

`done` says whether the process may take another stock: `"reusable": true`, unless more than 512 MB
are still in use. After an error, a time-out or the end of the process its host starts another, as
before. The memory limit counts from what was in use when the run began, but for the program
(`memory::begin`), as in a process of its own. `tools/reuse.mjs` compares the two ways.

### 2.13 In the browser (B0, B1)

`pine-session` is the engine as a session of messages; what is around it is a `Port` (`send`, `read`,
the time). `pine-host` is the session behind two pipes, `pine-wasm` the same behind functions of the
page, with texts in the module's memory and no library in between (`pine-wasm/src/lib.rs`,
`pine-wasm/engine.mjs`). Both answer alike to the last byte.

- `std::time::Instant` does not work there: `pine_vm::instant` is the standard one, and in the module
  `performance.now()`.
- `read` waits for its answer within the call. The page has it at once, or suspends the engine until it
  has (JSPI, `WebAssembly.Suspending`): nothing is run twice.
- A trap (`out_of_memory`, a panic, the browser's stack: some 200 to 500 calls of functions in one
  another) ends the instance; the page makes another of the same module.
- A module has no limit of time: the page ends its worker.

**The stock page (B1).** `web/src/pine-rust-worker.ts` stands in for `pine-worker.ts` in the same
sandboxed frame; the page (`pine-engine.ts`) gives it the module as a blob ahead of the first
message. What this engine says it does not do (`not supported yet: …`), traps included, goes to the
JavaScript engine: ahead of any result, with the inputs and the bars as they are by then. The worker
turns `update` and `range` into another `execute`; it stays, with the program, for the script's next
run. Of a chart that goes on: §2.14.

What the page needs beyond the server (`Options::whole_context`; `--whole-context` of `pine-host`,
pinned in `pine-host/tests/page-cases.txt`):

- **The dialog.** `request.inputs` and `request.props` are values of a run (`pine_vm::Given`), not of
  the program: an input's is looked for under its site (`in_N`), its variable, its title; one of
  `input()` and `input.source()` may name a series of the bar. A setting the dialog would refuse is
  as declared. `calc_bars_count`, `timeframe` and `timeframe_gaps` are inputs of the site's own
  (`@pine/…`). The program is compiled for any input (`pine_sema::Options::any_input`): what proves a
  helper's call harmless (§2.12) may then use only the kinds of the inputs' values.
- **`context`** (`pine-draw/src/context.rs`): the variables, a strategy's account and trades
  (`broker/report.rs`), the plots, the declaration, the warnings. `Math.pow` of the yearly growth is
  the page's. Known to differ, and read by nothing on the page: the numbers in the names of the
  variables of blocks and tuples and of renamed ones (`if4_x`, `temp_1`, `x_$0`), the plots and
  polylines the JavaScript engine puts among the variables whole, and which unused variables are
  there at all.
- **The last bar still forming**: `barstate.*`, `alert()` and `alertcondition()` tell on it; warnings
  (`ignore_invalid_symbol`, footprints that cannot be read) are the chart's own runs' alone.
- **`chart.left_visible_bar_time`** and its like, `session.islastbar` on minutes (the close of the
  exchange's hours decides), a Heikin Ashi chart (`syminfo.tickerid` carries its candles; `chart.is_*`
  is the main chart's in every context).
- **`prefetch`** (`Options::prefetch`): ahead of a run the first and the last bar are tried with a host
  that has one made-up bar for every request, those on its bars included, and notes what is asked for;
  the worker asks the page for all of it at once. What only other bars ask for is read as it is met.
  The run knows from the try what the JavaScript engine finds out in a pass of its own, for which it
  runs the whole script again: the data a script asks for (`request.financial()` and its like) is read
  where it is asked for, and the requests of a dataset have the widest window from the start
  (`RequestEnv::expect`). A window the script does not come to makes it run again without them.

### 2.14 A chart that goes on (B2)

A live chart (`mode: 'live'`), whose last bar comes again and again, and bar replay (`static`, with
`replay: true`), which shows one more. Any other chart ends with its answer: the machines that stay take
memory, and the chart is calculated anew when its replay begins. What the page is told is what the JavaScript engine tells: of a live one with
`openLiveStream` and `stockApplyChartUpdate` of `web/pine-realtime-build.ts`, the bar states of
`web/src/pine-requests.ts`; of a replayed one with `continuePineStatic` of `web/pine-worker-build.ts`.

**The run stays** (`Options::goes_on`; `--goes-on` of `pine-host`; `pine-session/src/going.rs`). Behind its
answer the run waits for the next message (`Port::next`; in the browser the call is suspended, as in a
read), with the machine and those of its requests as they are. `{kind: 'bars', bars}` has the bars
from the last one it knows on; `context` is answered from the machine; any other message ends the run
and is the next one's. `done` says whether it can go on (`goesOn`).

- **A bar once more** (`Vm::go_on`). Ahead of the last bar the machine keeps what the bar before left
  (`Vm::keep`), and `put_back` before each run of it: the variables, but no `varip` (of an object the
  fields that are none go back); the records of arguments, which are the history of an expression
  (`ta.sma(close, 3)[1]`, also in a request); the states of `ta.*`; the plots; the drawings made on it,
  by the bar each was made on; which value a request with `barmerge.gaps_on` gave last. What closes a
  bar (`carry`) waits until the next one comes. Every older drawing goes back as well, deletions,
  texts, places and cells, and a seeded `math.random()` goes on, as on TradingView
  (`testdata/live-20261228`).
- **A strategy** (`Vm::meet_prices`, `Broker::update_fills`; `stockProcessBrokerTick`). Its orders do not go
  back. On each update they meet the bar from its new extreme (`met_of`; a new bar has its open) to its last
  price, and one placed on this very bar counts too (`price_met`). Then the script runs, where it is calculated on every tick, at the
  bar's close, or behind a fill (`calc_on_order_fills`). An update of another stock alone (`reason: 'secondary'`) meets
  nothing. `done` says `everyUpdate`. In replay a bar that was not over starts everything over.
- **What has a value of every bar is not copied**: the history of a window (`Trail`, `pine-vm/src/ta.rs`)
  keeps its length, and is cut to it. With 48,000 minutes behind a request an update had taken 390 ms
  of copies; it takes 20.
- **Of a window only what can still be read stays** (`Hist::compact`, the bundle's `keepFor` and
  `compact`): 5,000 values, or twice the longest window. The sums from the first value on are not made
  anew, so every result keeps its last bit. Six requests of 48,000 minutes with 16 windows each keep
  34 MB and not 206.
- **A program of its own** (`pine_sema::Options::goes_on`): a slice keeps the requests that it leaves out
  ([`Expr::Skipped`]), which a bar to come may be the first to reach (R46), and of the rest what it needs,
  as any slice. A script without such a request has one program for all charts (`goes_on_alike`).
- **A slice in a `var`** goes back with its array: how many of its elements it has (`Inside::View`).
- **`State::live`, `update`, `version`**: `barstate.isrealtime` on the chart is a bar that came as an update,
  and in a request one that was asked for while it formed; `isnew` its first run. A request of longer
  bars has the one that is still forming once the run has gone on and the bar is realtime
  (`State::developing`).
- **Requests** (`Values::Going`, `Caller::gone_on`): each goes on where the script asks for it, with the
  bars from its own last one on: `{from}` on a live chart, `{from, to}` in replay, `to` the chart's end,
  read once for each dataset; one on the caller's bars with these. In replay a requested bar that
  went on behind the chart's end is run again at the next step where the script makes requests on
  it (`Going::now`): these had come no further. What nobody has read, or a wider window: all starts
  over, as history. A bar to come may ask for no request that is new (`Vm::meet`), nor for data
  (`request.financial()` and its like) that no bar before asked for, from wherever it asks (`Data::seen`).
- **`last_bar_index[1]`** is what that bar saw (`BarData::ends`), `timenow` that of each message.
- **A bar that was over and is another now** starts everything over; the logs of a live chart stay.
- **Told**: of a live chart the logs that are new, the model, the warnings, the alerts; of a replayed one the
  alerts, the warnings, the logs of the new bars in the place of all, the model. An alert once per
  bar close comes with the run that closes the bar.
- **The model as the page is told it** (`Options::patches`; `--patches` of `pine-host`;
  `pine-draw/src/patch.rs`, `web/src/pine-model-patch.ts`). With 36 series on 10,716 minutes a model is
  19 MB of text: of the 1.2 s an update took, 0.08 were the script's. The page has the model before, and
  is told what the update changes of it (`{kind: 'model', patch}`, a few thousand characters); the points
  of a long series come as columns, those of a chart that stands as well. What the page puts together
  is the model of the other engine, bit for bit: `tools/going.mjs --patches` compares it after every
  update, `web/tests/browser/pine-browser-engine.cjs` through the page. The chart writes on the model it is
  given (the pane of each part), so the page keeps one for itself; the points are shared.

- **A price chart that is requested** (`ticker.renko()` and its like) keeps with its bars when the candle of
  each closed and which of its bricks each is (`BarData::followed_by`): a chart bar that is over takes the
  brick by that. A forming brick that is gone stays, as the host is asked for those from it on alone.
- **A request in a currency** reads the prices from its last bar on and converts them
  (`Caller::quoted`, `on`), the days of a week or a month to its end, whatever the chart shows. Pine Seeds
  were read whole. Footprints are read again from the first bar on that asks after an update
  (`Bars::version`), with no end.
- **A declared timeframe** (`indicator(timeframe = "W")`; `going::Own`): the script's bars are read from the
  last one on with each update, and the plots lined up with the chart's bars anew. On a live chart
  the last bar shows the one that is forming; in replay a bar that is still forming and has the same
  prices is not run again (`BarData::change_of_past`).

**What does not go on**, and has `goesOn: false`: a chart that is itself one of prices (Renko and its
like), which the page does not offer.

**The page** (`web/src/pine-engine.ts`). `channel` gives the engine one calculation at a time, each with all
of the limit of time. What comes meanwhile it makes one of (`wanted`): only more bars, and the run goes
on with them; new settings, or other bars, and it calculates anew, and what it was at is not shown.
A replayed chart's new bars go to the engine where those before are the same, else all of them; what
does not go on goes to the JavaScript engine, with the run before and the bars it lacks. A worker takes
another chart when nothing is under way or waits.
`relay` sends a live chart's updates one at a time: of those that wait, the last one of each bar, so
that no bar is left out nor how it ended; a strategy (`everyUpdate`) has every one, as an order may be
filled at a price that the next one has left. It leaves a script that does not go on to the JavaScript
engine at the first bar that changes, which calculates it behind the chart and takes its place when
it has caught up; so too where the engine fails on an update (the last 20 are kept for that).

**A live chart is static while it is replayed** (`web/pine-vela-replay-build.ts`), in both engines: a live
session has the week or month a request asks for as it stands today, and showed Friday's close on
the Monday of a replay. Behind the replay it is live again, with the bars that came meanwhile.

**Where the JavaScript engine was wrong** (found by comparing every update; a script of a few lines
for each in `tools/going-js-errors.txt`, for `tools/going.mjs`), and what it does now
(`web/tests/pine-chart-goes-on.test.mjs`: step by step what a script has on all the bars at once):

- a request in a request did not go on with the chart's own bars: these were given to the first alone
  that asked for them in an update (`dirty` of `makeLiveProvider`), and in replay the requests had one
  list with the chart. Each now has them, in a list of its own;
- `request.security_lower_tf()` of a price as it is had its window read again on every update: with
  `calc_bars_count = 5` the bar had the last five and no more, whatever came since. The count is the
  history a request begins with (as of `close + 0`, which was right): the first bar stays;
- in replay, a script that was run twice for its data kept a request of the chart's own symbol (with
  a setting of its ticker) as it was at the start: the bars of the chart are one record now for all
  runs (`stockSeries`);
- in replay, a request in a request is read up to the chart's end, though the bar around it may go on
  behind that: such a bar is run again at the next step (`stockReadEnd`), as here (`Going::now`);
- new settings while it calculated: the logs of the run cut short were told with those of the new one.
  That run is stopped now and says nothing more (`stockStopped`).

---

## 3. M2 implementation phases

Every phase ends with a differential check against the JavaScript engine on
the same bars. The Node harness (assumed) runs `web/dist/pine-runtime.js`
exactly as `pine-screen-host.ts` does (`mode:'static'`), and the Rust host
reads the same `execute` message. Three levels of comparison, from coarse to
fine:

| Level | Compared | Equality |
|---|---|---|
| L1 output | `model.series[].points[].value`, the raw `context.plots[*].data[*].value`, `model.labels`, the `ScreenResult` of the notification job, error text | numbers by bit pattern (NaN = NaN; ±0 distinguished where the channel keeps it), strings byte for byte, arrays in order |
| L2 trace | per bar, every slot write (`init`/`initVar`/`set`), every record (`param`), every built-in call with its state key and result, every user call with its path | first divergence reported as (bar, statement line, slot, JS value, Rust value) |
| L3 schedule | per statement, the ordered list of hoisted steps and their ids (`pN`, `_taN`, `_fnN`) | static, no bars needed |

The trace is produced on the JavaScript side by wrapping `Context.prototype`'s
`init`, `initVar`, `set`, `param`, `call` and the namespace objects inside
the worker (the harness already evaluates the runtime with a prelude, §0.3);
slot names are PineTS's (`glb1_x`, `fn2_s`), which `pine-sema` can compute
(`pine_syntax::ast::Name::pinets_name` already spells the `_var` suffix). L3
compares the Rust IR dump with the generated JavaScript parsed by acorn.

Corpora: (a) generated scripts per phase (a small grammar-based generator over
the phase's feature set, many bars of synthetic data with edge values: NaN
volume, flat stretches, ties within 1e-10, huge/tiny magnitudes, ±0);
(b) the v6 scripts of `testdata/*.pine` (2,520 files; 1,237 v6) restricted to
the phase's features, using the bars their JSON fixtures carry; (c) the
scripts in `web/tests`; (d) the user's notification rules on captured stocks
(`tools/capture-engine.cjs`, `twstock pine-notify-measure`), run locally and
never committed. A script that the Rust front end does not yet support is
skipped with a reason, and the skip count is reported per phase.

### Phase 0: oracle and plumbing

- `pine-rs/tools/dump-transpiled.mjs` (§0.3), a batch runner that returns
  model, `context.plots` and (opt-in) the L2 trace, and a differ.
- `pine-host` reads the `execute` message and writes a `model`; `pine-vm` has
  `Value`, the bar loop and the built-in price series.
- Verification: the JavaScript engine run twice on the same input gives the
  same L1/L2 output (flags scripts depending on `Date.now()`, §2.9); an empty
  `indicator()` script gives the same model in both engines.

### Phase 1: expressions over bars, `plot()`

- Sema: global plain declarations, `:=` and compound assignment, literals,
  colours as strings, built-in series (`open … hlcc4` with the patched
  `ohlc4`/`hlcc4` sums, `bar_index`, `time`, `time_close`, `last_bar_index`,
  `barstate.*`).
- Operators exactly as §1.9: PineTS re-association, `*` → `pine_multiply`
  except `*=`, `/` always fractional, `%`, unary minus/plus, string `+` with
  the 40960 limit, comparisons with the inclusive 1e-10 tolerance and the v6
  na rules (and native comparisons in loop headers later), `and`/`or` with
  JavaScript value semantics and laziness, `not`, `?:` lazy.
- `na`, `na()`, `nz()`, `int()`, `float()`, `bool()`, `math.*` (Java libm,
  `math.round` both forms, `max/min/abs/sign/avg/sum…`).
- `plot(series, title, color, …)` into `context.plots` and the model's series.
- Verify (L1, L3): generated expression scripts (depth ≤ 6, int/float/na/bool
  mixes) × synthetic bars; corpus scripts made of these features only.

### Phase 2: history and persistence

- `x[n]` on variables, built-ins and expressions (records), aliasing views
  (`nz(c1[1])`), the carry, `beforeStart` (`false` for v6 bools), `var`,
  `varip` (as `var` in static mode), `once`, tuple declarations,
  `$.stockHistoryOffset` limits and errors, the history analysis and store
  sizing of §2.6.
- Verify (L2): slot-by-slot trace on generated scripts with literal and
  dynamic offsets, offsets inside conditional blocks, `var` re-assignment
  patterns; the RE10007/RE10008 texts.
- **Done** (with phase 3): `pine-vm/src/store.rs`, `pine-sema/src/lower.rs`
  (`index`, `offset`, `param_value`, declarations), §4 T58–T64, T70.
  `once` is PineTS syntax (no condition form). Verification: L1 on
  generated scripts that plot every global variable, and an L2 trace of the
  global slots (`$.let/var.glb1_*`: existence and value after every bar,
  `engine-oracle.cjs` `trace`, `pine-host --trace`,
  `fuzz-phase23.mjs --trace`). Block slots are not traced by name (PineTS's
  scope counters, `if2_`, `for1_`, are not reproduced: only identity
  matters); they feed the globals. Results in `tools/README.md`.

### Phase 3: control flow

- `if`/`else` statements, if-expressions (IIFE scopes; v6 bool `false`
  default; string `na` → `""`; carry-if), `switch` with and without
  discriminant (bool switch default `false`), `for … to … by`, `for … in`
  (both forms, live iteration), `while`, `break`, `continue`, loop values
  (`__result`), `var` loop initialisers (pending), block-local slots,
  `prunePineLoopWrites`, `stockLoopStep` errors, the loop deadline.
- Verify (L2): generated control-flow scripts; corpus scripts with loops;
  a loop that times out in JavaScript is reported, not compared.
- **Done**: `pine-sema/src/control.rs`, `pine-vm/src/interp.rs` (`Flow`,
  loops, IIFE blocks), §1.10 rewritten from the generated code, §4 T58–T70.
  `for … in` and `prunePineLoopWrites` need arrays (phase 5) and are refused
  until then. Dead-code removal is implemented as far as phases 1–3 can
  observe it (`pine-sema/src/dead.rs`, §1.11.4), and the value-changing
  rewrites use the type checker's types (`jstype.rs`, T71; since phase 8 `front/`). Not supported
  yet (refused with a position): the raw built-in series of T61 stored by
  `:=` or kept in a local, `time`/`time_close` as an IIFE's value, history
  records in loop headers, `once` with a condition, tuple declarations
  inside IIFEs and switch statements, loops as the last statement of an
  if/switch branch, the history of a history other than as a plain
  declaration's value, a computed history offset on a literal or a local,
  switch statements over operators of built-in series other than `%`, `-`,
  `/`, unary `-` (T65).

### Phase 4: user functions

- Declarations, `_fnN` ids, call paths and frames (§2.5), argument series
  (`$argument_k`), captured external history at function entry, default
  arguments, returns (tuples, implicit na), methods (static dispatch and the
  `callMethod` fallback), overload renaming and specialisation, field guards
  on na objects.
- Verify (L2 keyed by path): functions with `var`s and `x[n]` called from
  several sites, conditionally, in loops and through wrappers.
- **Done**: `pine-sema/src/func.rs` (declarations, calls, specialisation per
  argument-type signature, parameters, captures, returns), the frames and
  call paths of `pine-vm/src/interp.rs` (`Frame`, `call_user`: a frame per
  `(caller frame, call number)`, created by the first call, carried every
  bar), `Store::bind` (`$.stockFunctionParameter`), the function tails of
  `control.rs` (`Tail::Function`, `Tail::LoopValue`) and dead-code removal
  inside function bodies (`dead.rs`). §1.6 below was completed from the
  generated code; traps T74–T85 (and T60, T72 corrected). Verification: `tools/gen-phase4.mjs`
  (functions declared after the seed globals, called from several places,
  in `?:` branches, in `if` blocks and loops, through wrappers, with named
  and defaulted arguments, tuple functions) through `fuzz-phase23.mjs
  --generator gen-phase4.mjs --trace`; the L2 trace now includes the frames
  (`@k.name`: `k` counts, in creation order, the frames holding a traced
  variable, so the two engines need not number their paths alike; `name`
  is `$argument_*` or a function-level `fnN_x` as `x`). Results in
  `tools/README.md`. Not supported yet (refused with a position): methods
  and anything needing objects or arrays (phase 5), overloads (a name
  declared twice), recursion, declared return types, functions declared in
  a block, `:=` on a global or a parameter inside a function, default
  values that are not literals, string or colour results (the type checker
  types those calls, `returnedType`), `na` in a returned tuple literal
  (T77), built-in series inside operators of a branch's `return` other
  than `%`, `-`, `/`, unary `-` (T78), the history of an expression as a
  branch's value (T74), a loop ending a function whose body ends with
  `break`, `continue` or another loop, `na()` in a `for` header (T85), a
  computed history offset or `time[k]` as a lazy argument in a function's
  own `return` (T84).
- **Corrected in M3 phase A** (`DESIGN-M3.md` R36): an argument that calls a
  user function ran *after* the calls hoisted out of the arguments to its
  right, unless the callee's `param` was the plain one (`str.*`, `color.*`,
  `array.*`). With a function that writes an array or logs, `math.max(f(x),
  ta.sma(array.size(a), 3))` gave wrong values on the chart itself.
  `gen-phase4.mjs` cannot write such a script (no arrays, no `ta.*`, no logs:
  its functions have no effect another argument sees); `gen-phase6.mjs` can,
  but did so in 2 of 3,000 scripts. `tools/gen-order.mjs`, at the end of its
  scripts and of those of phases 7 and 8, now does in almost half of them.

### Phase 5: types, objects, strings, colours

- UDTs (`new` with defaults, NaN numeric fields, `false` bool fields, field
  guards, `copy`, field history), enums (titles), arrays/maps/matrices (the
  operations the corpus uses first; v6 negative indices, error codes, slice
  views, iteration), strings (`str.*` with UTF-16 semantics, `str.tostring`
  and `str.format` with the Java `DecimalFormat` rules), colours
  (`color.new/rgb/from_gradient`, constants, tint folding).
- Verify (L1 with label texts, L2): generated scripts that print values into
  labels; error-path scripts.
- **Done** (strings, colours, arrays, maps, matrices, user-defined types, methods, enums; probes with
  `tools/dump-transpiled.mjs`, then the fuzzer). Strings: `pine-std/src/string.rs`
  (`str.tostring` with `formatFloat` and the `DecimalFormat` patterns,
  `format.percent/volume/price/inherit/mintick`, T106; `str.format`, the bundle's own
  `MessageFormat`; `length pos contains startswith endswith upper lower
  trim substring repeat replace replace_all tonumber split format_time`,
  T109), the number
  formatting in `pine-num/src/format.rs` (`xS`, `ju`, `TV`, `im`, `SV`,
  `CV`, `RV`). Colours: `pine-std/src/color.rs` (`new`, `rgb`,
  `from_gradient`, `r g b t`) and the tint folding of the compiler
  (`folded_tint` in `lower.rs`, T89). Arrays: `Value::Obj`
  (`pine-vm/src/object.rs`), `pine-std/src/array.rs` (constructors `new<T>`,
  `new_float/int/bool/string/color`, `from` and `__from_int`, `copy`;
  `size get first last includes indexof lastindexof sum avg min max join
  push unshift pop shift set insert remove clear reverse sort concat fill
  abs`, the statistics `stdev variance range median mode percentrank
  percentile_nearest_rank percentile_linear_interpolation covariance
  standardize sort_indices binary_search* some every`, T105), arrays of
  objects (`array.new<T>` of a type, T107), method calls and `for … in`
  (`pine-sema/src/collections.rs`,
  `Expr::Method`, `StmtKind::ForIn`), the dead-code table of collections
  (T95). Maps: `pine-std/src/map.rs` (`map.new<K, V>`, `put get contains
  remove size keys values clear copy put_all`, `for [k, v] in m`, T102).
  Matrices: `pine-std/src/matrix.rs` (`matrix.new<T>`, `get set rows
  columns elements_count row col add_row add_col remove_row remove_col fill
  copy transpose reverse swap_rows swap_columns reshape submatrix concat
  sum diff avg min max trace median mode sort is_* det inv rank kron
  mult pow`, `str.tostring` of a matrix, `for row in m`, T108).
  User-defined types and enums: `pine-sema/src/udt.rs`
  (`Expr::New/Field/CopyObject`, `StmtKind::SetField`, `Program::types`);
  user methods (`method m(T this, …)`, `func.rs`, T103).
  Functions returning strings or colours (the type checker's `returnedType`
  and `stringReturns`, `returned_type` in `jstype.rs`), objects and arrays
  (T110). Runtime errors carry
  their source frames through user calls (`RunError::frames`, T87).
  Traps T86–T111 (§4.9). Verification: `tools/gen-phase5.mjs` through
  `fuzz-phase23.mjs --generator gen-phase5.mjs --trace` (values printed as
  plots: the raw plots carry strings and colours; arrays through
  `str.tostring`); results in `tools/README.md`. Not supported yet (refused
  with a position): methods named like a built-in method on a built-in
  type, called as functions, or beside an untyped collection's call of
  the same name, overloads called as functions or twice on one type
  (T103); `matrix.pinv`, `eigenvalues`, `eigenvectors` (the site's
  `stock-pine-matrix` module over `ml-matrix`), matrices of objects, matrix writes that would leave holes (refused at run time,
  T108); map keys of other than `int float bool string color`, values
  of other than these or objects, `map<K, T>` annotations of objects,
  array slices,
  sorting arrays of objects (by their first field, T107), arrays of
  arrays; maps or matrices returned by user functions, the history of a
  field of an object the transformer does not type by name (T110); method
  calls on anything but a variable, a variable's collection field or a
  built-in's collection,
  `for … in` over anything but a variable or its collection field, or
  writing what it iterates (T51), `for … in` as a value; `str.match`, `str.format_time` in an IANA zone other than
  `Asia/Taipei` or with named arguments (T109), `str.format` with a
  pattern that is not a literal or an unknown format type, `str.tostring`
  with a format that is not a literal, `str.tostring` of a colour (an
  object prints its JSON, T96); field defaults that are not constants, the field of a history
  inside a call's argument (T97), a dynamic history offset on a field;
  `color.new` whose folding cannot be decided (T89), functions returning
  a constant getter (T86); labels (phase 7).

### Phase 6: the core `ta.*`

- Per-site state in the executing frame (§2.7): `sma`, `ema`, `rma`, `wma`,
  `change`, `mom`, `roc`, `crossover`, `crossunder`, `cross`, `highest`,
  `lowest`, `highestbars`, `lowestbars`, `stdev`, `variance`, `dev`,
  `valuewhen`, `barssince`, `cum`, `rsi`, `tr`, `atr`, `rising`, `falling`,
  `fixnan`, then the rest of the built-ins the user's scripts call (about 60
  for MuPan V2.8).
- Verify: per-function differential tests over random arguments (lengths 0,
  1, negative, fractional, na, > 5000) and random sources with NaN/±Inf runs,
  calls under `?:`/`and`/`or`, in loops (same-bar re-evaluation), in
  functions called from several paths; then real stocks.
- **Done** (the code read from the pretty-printed bundle, §1.7; then
  probes and the fuzzer): `pine-std/src/ta.rs` (the built-ins and their
  catalogue `TaDef`), `pine-sema/src/ta.rs` (binding, `ta.param`
  arguments, states per site, getters, tuples), `pine-vm/src/ta.rs` and
  `Expr::Ta` (§2.7), `store::FULL_HISTORY`. Supported: `ta.sma ema rma wma
  change mom roc crossover crossunder cross highest lowest highestbars
  lowestbars stdev variance dev valuewhen barssince cum rsi tr atr rising
  falling vwma swma hma alma linreg macd bb bbw kc kcw stoch cci mfi
  supertrend dmi sar pivothigh pivotlow percentrank
  percentile_linear_interpolation percentile_nearest_rank median mode
  range correlation cog tsi wpr cmo max min rci`, the built-in variables
  `ta.tr obv accdist nvi pvi pvt wad iii wvad vwap` (and `ta.vwap(source[,
  anchor[, stdev_mult]])`), `fixnan`, `math.sum`; named arguments; the
  tuple ones in tuple declarations. Traps T112–T128 (§4.10).
  Verification: `tools/gen-phase6.mjs` through `fuzz-phase23.mjs
  --generator gen-phase6.mjs --trace`, `tools/stocks-phase6.mjs` on the
  captured stocks; results in `tools/README.md`. Not supported yet at the
  end of this phase (refused with a position, or at run time with `not
  supported yet`; the variables' histories, those in an argument's expression
  and computed offsets came with M4):
  `ta.pivot_point_levels`, a `ta.*` call in a loop header, a
  computed history offset on a local or in a function's twice-walked
  `return` (T114), `time`,
  `time_close`, `last_bar_index`, `last_bar_time` as `ta.*` arguments, the
  history of a built-in variable (`ta.obv[1]`), a stateful built-in
  variable written inside an argument's expression (T113; as an argument
  inside blocks and functions it is hoisted since phase 7), named
  arguments that leave a
  gap, `ta.vwap()` with parentheses and no source, `ta.change(bool)` as a
  condition (T115), momentum calls and `ta.rsi` lengths whose types the
  type checker would refuse (T122), `ta.mode`/`ta.percentrank` of a
  fractional length (T120), `ta.vwap` sessions in a time zone other than
  UTC, `UTC±h[:mm]` and `Asia/Taipei` from 1980 (T125).
- **Corrected in M3 phase A** (`DESIGN-M3.md` R39): a built-in variable with a
  state as an argument (`ta.sma(ta.pvt, 2)`, T113) inside an `else if` of the
  script's body, in its test, or in the statements of an if or switch value
  was hoisted only as far as the inner `if`, so it missed the bars of the
  other branches: wrong values on the chart itself, since phase 7 made the
  hoisting. `gen-phase6.mjs` put one into such a chain in 9 of 3,000 scripts,
  and no recorded run found the difference;
  `tools/gen-order.mjs` now does in a sixth of them.

### Phase 7: outputs and the notification contract

- `label.*` (defaults, style codes, setters/getters, `delete`, collection at
  `max_labels_count + 5`), `plotshape`/`plotchar`/`plotarrow` records and the
  marker-to-label conversion, `alertcondition` records, `bgcolor`, `fill`,
  `hline` (model only), `lastBarLabels`, `'腳本沒有輸出'`.
- Dead-code removal (§1.11.4), which decides whether unused drawings exist and
  whether errors in unused code fire.
- Runtime error texts with frames.
- Verify (L1): the whole model and the `ScreenResult` of the notification job
  on captured stocks; the label order.
- **Done** (probes with `tools/dump-transpiled.mjs`, the pretty-printed
  bundle's `sr`, `rn`/`Hu`, `da`, `Sm`, `Tm`, `G8`, `zoe`, `cv`, `rle`,
  `Doe`, `ele`, `tle`, `Joe`; then the fuzzer). The VM: `Object::Label`,
  `Object::Plot` (`pine-vm/src/object.rs`), `State.labels` (the label list,
  the id counter, the collection) and `State.alerts`
  (`pine-vm/src/outputs.rs`), `StmtKind::InitVarThunk`, the generalised
  `context.plots` entries (`PlotKind`, `PointOptions`, `plots.rs`). The
  outputs: `pine-draw/src/args.rs` (the binder `sr`), `label.rs`
  (`label.new copy delete get_x get_y get_text set_x set_y set_xy set_text
  set_color set_textcolor set_size set_style set_textalign set_tooltip
  set_xloc set_yloc set_text_font_family set_text_formatting`, `label.all`
  in `array.size(label.all)`, the method forms on a label variable),
  `plot.rs` (`plotshape plotchar plotarrow bgcolor hline fill
  alertcondition`, `plot` returning its handle), `model.rs` (the whole
  model of these outputs, the screener view, the context's plots). The
  compiler: `pine-sema/src/outputs.rs` (arguments, constants `label.style_*
  xloc.* yloc.* size.* text.* font.* shape.* location.* hline.style_*
  display.*`, the thunks, `p = plot(...)`/`h = hline(...)`), the `label`
  type (`Ty::Label`, annotations), `indicator(max_labels_count=)`, scripts
  without `indicator()` (no model), `runtime.error` (RE10142 with frames,
  `pine-std/src/core.rs`), the dead-code table (§1.11.4). The host answers
  `screener` and `context` (`pine-host`). Also the hoisting of §4 T113 out
  of blocks, IIFEs and function bodies (`ta.rs`). Traps T129–T141 (§4.11).
  Verification: `tools/gen-phase7.mjs` through `fuzz-phase23.mjs
  --generator gen-phase7.mjs --trace` (the comparison now covers the whole
  model with the label ids aligned by one shift per run, and the
  `ScreenResult`), `tools/stocks-phase7.mjs` on the captured stocks;
  results in `tools/README.md`; unit tests `pine-sema/tests/phase7.rs`.
  Not supported yet at the end of this phase (done in phase 8 or M4; refused
  with a position): `label.new(point)`
  (`chart.point`), `force_overlay`, a positive marker `offset` (the
  calendar of `placeFuturePlots`), a `display` other than one constant,
  titles, chars and messages that are not string literals, the drawing
  constants through variables (a `?:` of them is accepted), output calls
  in blocks, functions or expressions, `label.all` other than in
  `array.size(label.all)`, method calls on anything but a label variable,
  setters and `delete` as values, a `label.new`/`label.copy` written
  inside a `var` initialiser other than as the whole value or in a lazy
  operand (the transformer would make it a thunk where it is), gradient
  fills, `hline` of anything but a number literal; `line`, `box`, `table`,
  `polyline`, `linefill`, `barcolor`, `plotbar`, `plotcandle`, and
  `plot()`'s options other than `series title color linewidth`.

### Phase 8: front-end parity

- The compile checks of `pine-booleans.ts`, `pine-overloads.ts`,
  `pine-format-diagnostics.ts`, `pine-declaration.ts`, `pine-request-rules.ts`
  (v6 parts), the plot budget, with PineTS's message text and position.
- Verify: accept/reject and message on the whole corpus plus mutated scripts
  (the parser's fuzzer, `tools/parse-fuzz.mjs`, extended to type errors).
- **Done (2026-12-22).** The front end is a port of the site's checks, walk
  for walk, on a tree shaped like PineTS's (`pine-sema/src/front/`: `tree.rs`
  the tree, `types.rs` the inference and the constant folding, `booleans.rs`
  the type checks, format diagnostics, plot count and tint plans,
  `overloads.rs` the overloads and specialisations, `rules.rs` the v6 rules,
  `inputs.rs` and `declaration.rs` the input analysis and the declaration's
  arguments, `loops.rs` the pruned writes of T51, `names.rs` the names
  nothing declares). It runs first and leaves notes keyed by source position
  that the lowering reads (`Front`), in place of the lowering's own copies of
  these rules (`fold.rs`, `jstype.rs`, removed). The lowering's own type
  refusals are loosened where the checks have spoken: a value of another type
  stays what it is at run time, as in JavaScript.
  (A) `indicator()` with every argument (`calc_bars_count` runs the last N
  bars; `timeframe` other than the chart's is refused, M3), the settings,
  inputs and texts `prepare` reports (`settings.rs`).
  (B) `input.*` and `input()` (`pine-std/src/input.rs`), the calendar
  (`pine-vm/src/calendar.rs`: UTC, fixed offsets, `Asia/Taipei` with its
  whole history, the other zones of `Intl` from 1890 to 2040, `zones.txt`), `year … second` as series and functions,
  `time_tradingday`, `timestamp()` with a port of V8's `Date.parse`
  (`timestamp.rs`), `timeframe.*`, `syminfo.*`, `session.*`, `chart.*`
  (`environment.rs`, filled in by the host), `log.*`, the namespaces'
  constants (`constants.rs`), `max_bars_back()`, `alert()`, `string()`,
  `color()`, `label()`, every option of `plot()`, `force_overlay`, titles and
  options that are not literals, sums of `display.*`.
  (C) overloads, specialisations and methods on any type, resolved by the
  front end (`Calls`).
  (D) of the forms earlier phases refused: named arguments of the built-ins,
  `for … in` over any expression, as a value, ending a function, with writes
  to its array; functions passing on another's tuple, `[a, b] = c ? f() :
  g()`; the history of
  `barstate.*`, `syminfo.*` and the like; variables and parameters named like
  built-ins; `once` with a condition; `barcolor`, gradient fills,
  `ta.pivot_point_levels`, seeded `math.random`, `math.round_to_mintick`,
  matrices of objects, arrays and fields of labels, methods of the
  script on collections and labels, functions giving strings, colours, maps
  or matrices from their branches, `f(x).sum()`.
  Traps T142–T174 (§4.12), and T85, T89, T91, T97, T101, T103, T116 amended.
  Verification: `tools/gen-phase8.mjs` through `fuzz-phase23.mjs --generator
  gen-phase8.mjs --trace` (the comparison now covers the Pine Logs),
  `tools/type-fuzz.mjs` (the corpus scripts with their types damaged),
  `tools/timestamp-vectors.mjs` (a million date strings against Node), the
  corpus; results in `tools/README.md`. Unit tests: `pine-host/tests/phase8.rs`
  replays `phase8-cases.txt` against what the JavaScript engine gave
  (`tools/pin-cases.mjs`).
  Not supported yet at the end of this phase (most of it is since M4, below;
  refused with a position, or at run time with `not
  supported yet`): `request.*` other than `request.security()` and
  `request.security_lower_tf()` (M3, `DESIGN-M3.md`), `strategy`, libraries, `line`,
  `box`, `linefill`, `polyline`, `chart.point`, `plotcandle`,
  `plotbar`; what reads the exchange's calendar or events (a plot offset past
  the last bar T145,
  `session.islastbar` on minutes, `dividends.future_*`,
  `earnings.future_*`); `ask`, `bid`; `array.slice`, `matrix.eigenvalues`, `eigenvectors`,
  `pinv`, `str.match`; `str.format_time` before 1980 in Taipei time; a
  built-in's name alone out of the scope of a variable of that name (T148); a
  computed offset of a
  plain value's history; an output inside a block; a member or a label
  method on a function's result (`f(x).v`), a colour constant returned by an
  `if` branch of a function (`return color.red;`, the getter itself, T86);
  scripts Pine itself refuses but the JavaScript engine runs (a string as a
  length, a wrong number of tuple names, unknown arguments).

### M4, first part: drawings, outputs, the rest of the core

- **Done (2026-12-24).** The drawings of §1.12.2a (`pine-draw/src/drawing.rs`,
  `line.rs`, `boxes.rs`, `scene.rs`, `label.rs`, `table.rs`;
  `pine-sema/src/drawings.rs`): every function and method of `line`, `box`,
  `linefill`, `polyline`, `label`, `table` and `chart.point`, on anything that
  gives one (a variable, a field, an element, a function's result, a history,
  `line(na)`), arrays, maps, matrices and fields of them, `.all`, the limits
  and the collection, `na()`, `==` and histories, drawings made in the
  arguments of a `var` object (`var h = Holder.new(line.new(…), 1)`).
  `plotbar`, `plotcandle`, every form of `fill`, plots shifted past the last
  bar (`pine-std/src/projection.rs`, `next_open`).
  Of the core: a loop as the value of an `if`, a `switch` or a function's
  branch (`pine-sema/src/trailing.rs`, the rewrite `__loopValue_N` of the
  parser); `array.slice()` as a view of its array (`PineArray::slice`);
  `matrix.eigenvalues`, `eigenvectors`, `pinv` (`pine-std/src/eigen.rs`);
  `str.match()` (`pine-std/src/regex.rs`); `str.format_time()` in any zone of
  `zones.txt` from 1900 to 2040; `syminfo.prefix()`, `syminfo.ticker()`;
  `bid`, `ask`, `aggressor_side` (na: the site has no quotes); named arguments
  of `array.*`, `matrix.*`, `map.*` and their methods; methods of a
  collection in a field of anything (`a.get(i).items.push(x)`, `o.p.q.size()`),
  of its history (`a[1].size()`); fields of what a call gives (`f(x).v`); the variables of `ta` inside arguments and
  their histories (`ta.vwap * 2`, `ta.obv[1]`); computed offsets in the
  arguments of `ta.*`; a function that returns a `switch` of built-in series;
  a local that holds one; comparisons in the calls of a loop's header.
  Traps T175–T198 (§4.13), and T3, T27, T60, T88, T91, T144, T145 amended.
- Verification: `tools/gen-m4a.mjs` (the subjects one after the other; every
  second script is one of the earlier generators' with drawings put in),
  `tools/grid-m4a.mjs` (every function of a drawing by how it is written and
  where the drawing comes from; every argument of the constructors; the
  counts; the outputs; the core), through `fuzz-m3.mjs`;
  `pine-host/tests/m4a-cases.txt` and `m3d-review-cases.txt`, replayed by
  `m3a.rs` with the drawings of the model; results in `tools/README.md`.
- Not supported yet (refused with a position, or at run time with `not
  supported yet`): `strategy.*`, libraries, `request.*` other than
  `security` and `security_lower_tf`, `currency=`, `indicator(timeframe=)`,
  `footprint`, `volume_row`, `dividends.future_*`, `earnings.future_*`; an
  output inside a block; what the original loses or breaks and a script can
  hardly mean: named arguments of the box setters of T177, a local of an IIFE
  as a named argument (T178), `var a = array.from(line.new(…))` (T182), a
  bare built-in series stored by a `switch` or `if` through `:=` or added to a
  local (T61, T78, T189), a request of `ta.vwap` itself (R28), an argument that
  runs its call twice (T198); a request in
  the condition of a `while`; `ta.*` in a loop's header, a history of an
  expression there; `na()` in the header of a `for` (T85); a pattern of
  `str.match()` that JavaScript refuses, one with a look behind or a reference
  by name; a zone's name (`z`) for zones but the fourteen of `CALLED`
  or before 2000; `array.slice()` at a fraction; a decomposition that never
  ends (T191); a method on a na collection an expression gives; the history of
  a call's field (`f().v[1]`); a method of an element of an array a call gives
  (`f().get(0).v.size()`); sorting objects by a field; a text cut inside a
  character of two units (T88).
- **What is refused, by count** (2026-12-24, the first reason met in each
  script). Of the 1,237 scripts of version 6 in `testdata/` 943 are taken (799
  before) and 294 are not:

  | Reason | Scripts |
  |---|---|
  | `strategy.*`: `strategy.entry()` 38, `strategy.commission` 18, `strategy.risk` 12, `strategy.order()` 11, `strategy.position_size` 9, `strategy.fixed` 5, `strategy.cash` 3, seven more names 10 | 106 |
  | `request.financial()` | 80 |
  | libraries: `import` 28, `library()` 5 | 33 |
  | `request.earnings()` 18, `request.splits()` 10, `request.dividends()` 8 | 36 |
  | `request.currency_rate()` 7, `currency=` of a request 3 | 10 |
  | `ECONOMICS:` and `FUND:` tickers 6, `request.economic()` 1 | 7 |
  | `indicator(timeframe=)` of another timeframe | 5 |
  | `request.footprint()` | 4 |
  | a request of a value a drawing makes (CE10057 in JavaScript) | 3 |
  | `dividends.future_amount` | 2 |
  | one each: a request in the condition of a `while`; of ticks or seconds; of `runtime.calculation.mode` in a tuple; `timestamp()` of the year 50; in a zone that does not exist; `aggressor.buy`; a field of `chart.point.copy(p)` in place; `barstate.isfirst[n]` with a computed `n` | 8 |

  All but 11 of the 294 wait for a feature of a later phase. Next by count:
  `strategy.*`, then `request.financial()` with the other data requests (done:
  the second part, below), then libraries.

  Of 2,600 generated scripts (200 of each of the thirteen generators, seed
  777001) 161 (6.2 %) are refused, many of them written to be wrong (`phase8`):
  two meanings of one name side by side 6, a global variable assigned in a
  function 5, a history record in a loop's header 4, locals that share their
  names beside another request 4, a function that returns a constant's getter 3,
  a negative `calc_bars_count` beside drawings 3, an array of objects for a
  parameter `array<float>` 3; the other reasons stand once or twice.

### M4, second part: the requests of data

- **Done (2026-12-24).** `request.financial()`, `dividends()`, `earnings()`, `splits()`, `economic()`,
  `currency_rate()`, `quandl()`, `seed()`, `dividends.future_*`, `earnings.future_*`, `currency =` of the
  requests of prices, the tickers `FUND:` and `ECONOMICS:`, wherever they stand, with the reads of the
  JavaScript engine one by one: `DESIGN-M3.md` §M16, traps T199–T214 (§4.14).
- Verification: `tools/gen-m4b.mjs`, `tools/grid-m4b.mjs` on the made-up datasets of `tools/events.cjs`,
  through `fuzz-m3.mjs`; `corpus-m3.mjs`; `pine-host/tests/m4b-cases.txt`. Results in `tools/README.md`.
- Refused of these: an argument of a type the parameter does not have (`request.splits(s, close)`); one
  behind an argument of a `ta.*` that may fail; bars of a price chart without a close time in another
  currency on weeks and longer; writing into the objects of a request in a script that runs again
  (T203); `request.footprint()`.

- **What is refused, by count** (2026-12-24, the first reason met in each script). Of the 1,237
  scripts of version 6 in `testdata/` 1,077 are taken (943 before) and 160 are not:

  | Reason | Scripts |
  |---|---|
  | `strategy.*`: `strategy.entry()` 38, `commission` 18, `risk` 12, `order()` 11, `position_size` 9, `fixed` 5, `cash` 3, `strategy()`, `cancel_all()`, `direction`, `percent_of_equity` 2 each, `account_currency`, `closedtrades` 1 each | 106 |
  | libraries: `import` 28, `library()` 5 | 33 |
  | `indicator(timeframe=)` of another timeframe | 5 |
  | `request.footprint()` | 4 |
  | a request of a value a drawing makes (CE10057 in JavaScript) | 3 |
  | one each: a request in the condition of a `while`; of ticks or seconds; of `runtime.calculation.mode` in a tuple; an `if` with statements inside an expression; `aggressor.buy`; `timestamp()` of the year 50; in a zone that does not exist; a field of `chart.point.copy(p)` in place; `barstate.isfirst[n]` with a computed `n` | 9 |

  Next by count: `strategy.*`, libraries. Nothing of this part's requests is refused in `testdata/`.

  Of 2,800 generated scripts (200 of each of the fourteen generators, seed 777001) 166 (5.9 %) are
  refused, 5 of the 200 of `gen-m4b.mjs`: a built-in series in an operator of a branch's value 22, a
  request of a value a drawing makes 22, assigning a built-in series a `switch`, `if` or loop gives 20,
  a drawing inside a `var` initialiser 12, a history as an operand of an argument's `and`/`or` 6, a name
  with two meanings 6, a global variable assigned in a function 6, a history record in a loop's header
  4, locals that share their names beside another request 4, a negative `calc_bars_count` beside
  drawings 4; the others three times or less.
### M5: strategies

- **Done (2026-12-25).** `strategy()` with all its settings, every order function, `strategy.risk.*`, every value of
  `strategy.*` with its history, `strategy.closedtrades.*`, `strategy.opentrades.*`, the constants, the
  conversions; `calc_on_order_fills` and `use_bar_magnifier`; strategies on the bars of a request; `trades` and the
  strategy's properties in the model: §1.16, traps T215–T230 (§4.15).
- No new node of the IR: every member of `strategy` is an `Expr::Call` whose site is named `strategy.…`, which the dead
  code (`dead.rs`), the slices and the analysis of what may fail take for an effect that may fail (`outputs::has_effect`,
  `fallible.rs`); a history of one is a `Record` of the script's body, put ahead of the function or the block it is
  read in (`strategy_record`); an argument of `ta.*` is a plain value. New in the types: `Ty::Trades` and its two mixtures
  (T216).
- Verification: `tools/gen-m5.mjs`, `tools/grid-m5.mjs` (ten families) on the charts of `fuzz-m3.mjs --orders`: two stocks, one
  in dollars, a future; days at the limit, gaps, wild days, days without a trade, suspensions. Every run of every tool
  compares the broker's state after each bar: the account, the waiting orders, the open trades, the ledger, the trades closed on it
  with every field (`strategy` of `engine-oracle.cjs`, `--strategy` of the host). `slices-m3.mjs`,
  `pine-host/tests/m5-cases.txt`, `m5-forms-cases.txt`. Results in `tools/README.md`.
- Refused of these: a count of trades where only the run knows whether it is the object (T216), in arrays, fields, `switch`, a
  tuple of a request, as an argument of an order, as a width or a length; `request.security(…, strategy.equity)` itself (T226); a function or a method that ends with a bare
  `strategy.x` (T86); `strategy.*` in a statement ahead of `strategy()`; a second declaration; arguments of a type the
  parameter does not have (a na direction too); with `calc_on_order_fills = true` a slice of an array in a `var`, an object in a
  `varip`, polylines.

- **What is refused, by count** (2026-12-25, the first reason met in each script). Of the 1,237 scripts of version 6 in
  `testdata/` 1,182 are taken (1,077 before) and 55 are not:

  | Reason | Scripts |
  |---|---|
  | libraries: `import` 28, `library()` 5 | 33 |
  | `indicator(timeframe=)` of another timeframe | 5 |
  | `request.footprint()` | 4 |
  | a request of a value a drawing makes (CE10057 in JavaScript) | 3 |
  | one each: a request in the condition of a `while`; of ticks or seconds; of `runtime.calculation.mode` in a tuple; an `if` with statements inside an expression; two scripts of constants (`aggressor.buy`); `timestamp()` of the year 50; in a zone that does not exist; a field of `chart.point.copy(p)` in place; `barstate.isfirst[n]` with a computed `n` | 10 |

  Next by count: libraries. Of the 106 scripts that `strategy.*` stopped before, 105 run; the other also prints
  `aggressor.buy`.

  Of 3,000 generated scripts (200 of each of the fifteen generators, seed 777001) 175 (5.8 %) are refused, 9 of the
  200 of `gen-m5.mjs`: a request of a value a drawing makes 24, a built-in series in an operator of a branch's value 22,
  assigning a built-in series a `switch`, `if` or loop gives 20, a drawing inside a `var` initialiser 12, a history as an
  operand of an argument's `and`/`or` 6, a name with two meanings 6, a global variable assigned in a function 6, a history
  record in a loop's header 4, locals that share their names beside another request 4, a negative `calc_bars_count` beside
  drawings 4; the others three times or less (a count of trades with a format 3).
### M6: libraries and the rest

- **Done (2026-12-25).** Libraries (§1.17), `indicator(timeframe=)` (§1.18), `request.footprint()` (§1.19), and what was left
  one by one: the errors of a request that draws (CE10057, CE10061), a request in the condition of a `while`,
  `switch` and `if` with statements behind a `?:`, `runtime.calculation.mode` in a request's tuple, a computed
  offset on what is no variable in an argument (`f(barstate.isfirst[n])`), `chart.point.*(…).price`,
  `aggressor.buy`, `timestamp()` before 1900 in every zone and in one that does not exist (RE10133), a tuple
  declared in a `switch`, `if` or loop that is a value, an assignment to a field as a value, a built-in variable as
  a default. Traps T231–T260 (§4.16).
- Wrong before, right now: T233, T237–T240, T242–T260.
- **The time to compile.** The checks of what a request asks for (`rules.rs`) follow its operand through variables and
  functions; a script with a drawing now always goes through them (CE10057). Four things keep that from walking every way
  there is, of which a script of 185 KB has enough for a minute and a half: `facts_needed` (what a value changes with is
  asked only where a rule does: a request in a loop, one with `dynamic_requests = false`, in an exported function,
  or with a `calc_bars_count` that must not change), `returned_facts` (what a function gives, by the facts of its
  arguments; kept only when nothing it reached was still being read), `memo` and `known` (the same of a variable), as in
  `pine-request-rules.ts`; and `undrawn`, which the JavaScript has not: the nodes a search for drawings went through
  without finding one, which no later search has to look at. `tools/bench-compile.mjs` measures it on scripts of 200 KB.
- Verification: `tools/gen-m6.mjs` (what a library exports × where it is used, one and two layers; every fourth script an earlier
  generator's with its functions and types moved to libraries), `tools/grid-m6.mjs` (ten families),
  `tools/gen-rules.mjs` (loops, functions in layers and drawings around requests),
  `pine-host/tests/m6-cases.txt`. Results in `tools/README.md`.
- Refused of these: a library of version 5; `f() => alias.x` of a getter and `f() => strategy.position_size` (T86: the
  JavaScript engine gives the function that reads it, so `f() + 1` is a text); a method on the history of a field that
  is a footprint (`t.r[1].up_price()`, T236); `strategy(timeframe=)`; a footprint in a request's operand; ticks and seconds
  (`request.security_lower_tf(…, "1T", …)`: bars that open at one time, another rule for each step of the alignment); a request in
  the condition of a `while` that is a statement whose arguments change from test to test, call the script's functions or read objects, one for
  arrays or tuples; `f(x) => g(x).m().field` (T233).

- **What is refused, by count** (2026-12-25, the first reason met in each script). Of the 1,237 scripts of version 6 in
  `testdata/` 1,236 are taken (1,182 before) and one is not: `request.security_lower_tf(…, "1T", …)`, bars of trades.
  Two more reasons show on other charts than the daily one: `session.islastbar` on minutes (T145), one script.

  Of 3,200 generated scripts (200 of each of the sixteen generators, seed 777002) 141 (4.4 %) are refused, 9 of the 200 of
  `gen-m6.mjs`:

  | Reason | Scripts |
  |---|---|
  | assigning a built-in series a `switch`, `if` or loop gives (`x := if c ⏎ close …`: the variable holds the series itself) | 22 |
  | a built-in series in an operator of a function's branch value (T74) | 14 |
  | a drawing made in a `var` initialiser's block | 8 |
  | a global variable assigned in a function | 7 |
  | a history record in a loop's header | 5 |
  | a value of an unknown type declared `string` | 5 |
  | an `if` or `switch` with statements inside an expression, but for a branch of a `?:` | 5 |
  | a call of what is no function here (`t.r[1].m()`, `label.all`'s elements) | 5 |
  | four times: a function that returns a getter (T86); `str.tostring()` of an unknown value; locals that share their names beside another request | 12 |
  | three times or less, 32 reasons | 58 |

  All of these run in JavaScript with a value that is not what the script says (a series where a number is meant, the text of a
  function, `undefined`), or need its exact order of hoisting: each is a trap to copy for a handful of scripts.

### M7: what TradingView says of it

- **Done (2026-12-26).** The compiler errors (§1.11.7) and the names (§1.11.8) of `pine-calls.ts` and
  `pine-shadows.ts`; blocks with a value, first values and pasts as on TradingView (§1.10.1), in both engines at once:
  the comparison found what the JavaScript engine did otherwise, TradingView was asked, both follow it. The traps marked
  "Gone (M7)" in §4 were copies of the old behaviour.
- With them went the raw series, the bare objects, the double walk of a `return`, JavaScript locals, the counts of trades
  as objects, and in the VM `Block`, `StrictEq`, `AssignLocal`, `SetSlot`, `InitVarLoop`, `InitVarThunk` and `Destroy`: a value has no form
  of its own by where it is written.
- Taken now: named arguments of methods, calls of `ta.*`, drawings, `strategy.*` and pasts in the header of a loop, a
  counter named like a variable, a declaration that reads the outer variable of its name, a built-in value itself as an
  operand or an offset, `(x[1])[1]`, drawings in what a `var` starts with, the field of a field of a call as an
  argument, `make().items.get(0).v.push(1)`, `array.from(…).get(0).v`, a script's method named like a collection's (the built-in one is called where the
  script's cannot take the arguments: `own_method_takes`, grid `overlaps`), a function whose last loop,
  `switch` or `?:` gives tuples or calls a function that does.
- Verification: `testdata/pine-tv-taiwan-value-blocks-20261226.json` (`tools/value-blocks.mjs`,
  `pine-host/tests/tradingview.rs`), `testdata/pine-tv-taiwan-call-errors-20261225.json`, `tools/grid-m7.mjs` (seventeen
  families), `pine-host/tests/m7-cases.txt`. Results in `tools/README.md`.
- Refused of the generators' scripts: 36 to 39 of 1,600 (seeds 779555 and 779556, a hundred of each of the sixteen):
  values of the wrong type that TradingView would refuse too, the past of coming events, requests whose locals share
  their names, a request of a computed past in the condition of an `else if`. New: a request in the condition of a loop
  with a value whose operand the loop changes, which is a statement now (T234).
- The last round (`tools/README.md`): some 117,000 runs of the generators' and grids' scripts, the corpus (1,236 of
  1,237 scripts supported) and TradingView's own results. Three kinds of difference are left, four runs: T214 (since
  M4), T272 and T274; and one slice with a return nobody uses (since M6).
- The comparison of both engines does not show what both do worse than before: M6 against M7, the JavaScript engine of
  before against that of now found four such (`README.md`).
- Known differences between the engines: §4.17.

### M8: speed

- **Done (2026-12-26).** What was done and why it is safe: §2.12. In the order it was measured on a large rule
  of a member (170 daily bars, 48,000 one-minute bars, by the coordinator): arguments without a `Vec`, small errors and
  values, the stores and the ways of numbers, calls that do the same, calls that cannot fail, one process for
  many stocks, small expressions as one node.
- Verification: `pine-host/tests/m8-cases.txt`, `tools/grid-m8.mjs`, `tools/reuse.mjs`, the executable of before against
  this one. Results in `tools/README.md`.
- Left: one run for several requests on the same bars (DESIGN-M3 §M8.5.2); the bars from the website's host as columns
  (`tools/columns.cjs`, which the host takes already).

### Phase 9: market scale

- The user's rules that use no `request.*` on every stock and date of a
  replay set; performance (expect ≥ 20× on rule-sized scripts) and memory
  (stores sized by §2.6).
- Exit criterion of M2: every result identical, or explained by an entry of
  §5 that the user accepted.

---

## 4. Known traps (the checklist)

Each entry is behaviour of the JavaScript engine that a straightforward Pine
implementation would get wrong. "Probe" means verified by running
`web/dist/pine-runtime.js` (§0.3) on 2026-12-21. The Rust code implementing an
entry should cite its number.

### 4.1 Expressions and operators

| # | Trap | Source |
|---|---|---|
| T1 | **Re-association.** A right operand of the same precedence is not parenthesised for `+` and `*`: `a + (b + c)` → `(a + b) + c`, `a + (b - c)` → `(a + b) - c`, `a * (b * c)` → `(a * b) * c`, `a * (b / c)` → `(a * b) / c`. `-`, `/`, `%` (and `%` under `*`) keep their parentheses. Lower the AST the same way before anything else. Probe. | `PTS/transpiler/pineToJS/codegen.ts:1578-1590`; `pine-direction-build.ts:86-87` |
| T2 | `*` is `pine_multiply` (finite overflow → NaN); `*=` is a raw product (→ ±Inf). | `pine-execution-build.ts:475-488` |
| T3 | Comparisons: tolerance `abs(a-b) <= 1e-10` (inclusive); `Inf == Inf` is false; v6 na operand → `false`, or `false` substituted when the other side is a boolean; non-numbers compare with `===`. **Native** comparisons (no tolerance) in `while` conditions, the arguments of the calls there included (`while n < nz(a > b ? 5 : 7)`; `==` and `!=` are not native there), in `switch` arm matching (`===`) and inside the built-ins (crossover etc.). The bounds and the step of a `for` compare as elsewhere: `for i = 0 to a > b ? 3 : 7` with `a = 0.1 + 0.2`, `b = 0.3` runs to 7. Until M4 the Rust engine took them for native: wrong values for nearly equal numbers. | `pine-execution-build.ts:96-118`; `MainTransformer.ts:180-203`; `grid-m4a.mjs` "header" |
| T4 | **Gone (M7).** An `if` without an `else`: na where no branch runs, `false` for a bool, `""` for a text, one expression or many statements (§1.10.1). A literal `na` branch of a text is still written `""` (T45). | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T5 | **Carry-if**, wider than before (M7): a plain declaration of an `if` without a last `else`, of one expression or of statements, `else if`s too, of type int, float, bool, string or colour, whose past is read with a literal offset above 0, is a `var` and keeps its last value where no branch runs. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T6 | `and`/`or` return JavaScript operand values (`NaN && x` is NaN), not booleans; right operand lazy in v6. | `LazyOperandPass.ts:95-100` |
| T7 | **Gone (M7).** The variables a block declares have a past like any other. That of a loop's own counter or element is CE10070. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T8 | `int` is a double: `/` fractional in v6, `int()` truncates, `1` and `1.0` print the same, overflow follows doubles. | `PTS/transpiler/index.ts:186-188` |
| T9 | **Enums are their title strings** (`Dir.up` is `"Up"`); members with equal titles are equal; `str.tostring` prints the title. | `parser.ts:733-776`; probe |
| T10 | **No 10-decimal rounding anywhere.** Upstream PineTS rounds `precision()` results, `$.set`, function returns and `ta.sma`; the site removed all of it (the TS source is misleading here). | `pine-math-build.ts:20-21`; `pine-execution-build.ts:468-472, 639-640` |
| T11 | `hl2/hlc3/ohlc4/hlcc4` are `(h+l)/2`, `(h+l+c)/3`, `(o+h+l+c)/4`, `(h+l+2*c)/4`, left to right. | `pine-worker-build.ts:319-328` |
| T12 | **±Infinity is na** for `na()`, `nz()`, windows, `ema`, `rma`, `cum`, plots — but not for comparisons and arithmetic, and not for `fixnan`, which replaces NaN only (M2 phase 6, the bundle's `fixnan`: `i == null \|\| Number.isNaN(i)`). `""` is na for `na()`. | `pine-execution-build.ts:146-153`; `pine-window-build.ts:50-71` |
| T13 | `math.round(x)` = `sign(x) * Math.round(abs(x))` (half away from zero; `Math.sign(-0)` is `-0`); `math.round(x, n)` rounds half away from zero on the **shortest decimal digits** (`-1.005` → `-1.01`). JS `Math.round` (half up towards +∞) is used inside built-ins (colour alpha). | `math/methods/round.ts`; `pine-moments.ts:74-90` |
| T14 | `math.exp/log/log10/pow` are java.lang.Math with ±Inf → NaN; `sin…atan` java without the wrapper; `todegrees` = `x*180/π`. Other `Math.pow/exp/log` calls inside built-ins are V8's. | `pine-execution-build.ts:119-127`; `pine-math-build.ts:9-23` |
| T15 | String `+`/`+=` longer than 40960 UTF-16 units throws; checked only where the `+` survives dead-code removal. | `pine-execution-build.ts:491-516, 563-568` |

### 4.2 Variables, history, scopes

| # | Trap | Source |
|---|---|---|
| T16 | **Carry-forward.** Every series of every frame gets a new slot each bar holding the previous value, whether or not its declaration ran. `x[1]` in a block that ran two bars ago reads the value carried through the skipped bar. | `PineTS.class.ts:1387-1410`; probe |
| T17 | A series starts at its first execution: older offsets read `beforeStart` (NaN, `false` for v6 bools). | `Series.ts:9-24`; `Context.class.ts:695-744` |
| T18 | `x[na]` is `x[0]`; fractional offsets truncate; negative offsets and offsets above 5000 (10000 for the built-in price/time series) throw RE10008/RE10007 at run time, also for literals. | `Series.ts:9-24`; `pine-request-rules.ts:229-240`; `pine-execution-build.ts:221-230` |
| T19 | `$.param` aliases a series argument (no copy): `nz(c1[1])` is a view of `c1`; a computed argument is a record keyed by the site. A string argument is returned as is (no history) except for namespace history reads. | `Context.class.ts:825-850`; `pine-strings-build.ts:72-75` |
| T20 | `(expr)[n]` records `expr` **eagerly** ahead of the statement, even in a lazy operand; in an `else if` condition, ahead of the whole `if`. Plain calls in lazy operands stay lazy. | `ExpressionTransformer.ts:591-640`; `ScopeManager.ts:652-664` |
| T21 | **Gone (M7).** What a `var` starts with is computed once, where its value does or reads something another bar changes (a drawing, a function of the script, a collection) or is a block; else its hoisted parts still run on every bar, which nothing shows. Of a loop the first whole turn alone runs (§1.10.1); without a value the variable is na. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T22 | UDT field history: per-bar instance → the object stored n bars ago *as it is now*; `var` instance → a per-bar record of the field. | `ExpressionTransformer.ts:222-260` |
| T23 | Tuples from an `if` that produced nothing are `[NaN, …]`, bool slots included (`str.tostring(b)` is `"NaN"`, probe). | `Context.class.ts:680-688` |

### 4.3 Functions and call sites

| # | Trap | Source |
|---|---|---|
| T24 | State (frames, `var`s, argument series, built-in states, records) is per **call path**: same function from two sites (or via two callers) → independent; same site in a loop → shared. Frames live for the whole run and are carried every bar. | `Context.class.ts:969-1011` |
| T25 | Parameters are re-bound to per-path series of argument values (`$argument_k`): `x[1]` is the argument at this path's previous bar, carried when the path was not called. | `pine-execution-build.ts:140-145` |
| T26 | Inside a function, `bar_index[n]`, `global[n]`, `session.isX[n]` with `n ≠ 0` read a **per-path copy captured at function entry** (`stockScopeFunctionHistory`), while `close[n]` reads the real bar history. | `pine-execution-build.ts:813-861` |
| T27 | Auto-called built-in variables (`ta.tr`, `ta.obv`, …) and their history use literal ids even inside functions: one state shared by all paths. For which are hoisted with a state of their own, and for their history, T188. | `ExpressionTransformer.ts:1495-1530, 541-560` |
| T28 | A function falling off the end returns NaN (`undefined` → NaN in `$.call`). | `pine-execution-build.ts:328-339` |
| T29 | Overloads are renamed and untyped callers cloned per argument signature; with no match the built-in method of the same name wins. | `pine-overloads.ts:85-373` |

### 4.4 Built-ins

| # | Trap | Source |
|---|---|---|
| T30 | A built-in call site only sees bars on which it ran (lazy operands, untaken branches, uncalled functions). Windows hold only those values: **no first-call backfill** for `sma/stdev/variance/highest/lowest/*bars/median/mode/vwma/correlation/math.sum/pivots/stoch/wpr` and `ta.change` (v6); **backfill still present** for `wma`, `dev`, `linreg`, `rci`, percentiles. | `pine-worker-build.ts:1046-1051`; `pine-window-build.ts:13` |
| T31 | Same-bar repeat calls recompute from the bar's starting state (last call wins), except cross/rising/falling (switch permanently to a series walk) and percentiles (accumulate). | `naAware.ts:13-29`; `percentileArray.ts:40-71` |
| T32 | Window sums are double-double prefix sums from the site's first push, never rebased. | `history.ts:87-186` |
| T33 | `ta.ema`: compensated seed `(sum + residual)/n`, then `prev + α(x - prev)`; non-finite input → NaN, state kept. `ta.rma`: plain seed, `(prev(n-1)+x)/n`. `ta.rsi`: 1e-10 thresholds. | `pine-window-build.ts:53-68`; `pine-math-build.ts:25-31` |
| T34 | `ta.crossover/crossunder/cross`: first evaluation `false`; previous pair = the site's last valid pair; plain comparisons; `cross` skips ties. | `naAware.ts:66-104`; `pine-window-build.ts:19-25` |
| T35 | `ta.highest/lowest` warm up by **bar index** (`idx < len - 1` → NaN); `ta.barssince` counts **calls**; `highestbars` can return `-0`. | `highest.ts`; `pine-worker-build.ts:1056-1066` |
| T36 | `ta.tr` defaults to `handle_na = false` (NaN on bar 0); `ta.atr` uses `high - low` on bar 0. | `pine-direction-build.ts:81`; `atr.ts` |
| T37 | `ta.change(bool)` returns a number. | `change.ts`; probe |
| T38 | `fixnan` and `timeframe.change` commit state only when `barstate.isconfirmed`, which in a static run is `!forming`: always (`installBarState`; no wall clock). | `pine-execution-build.ts:154-168`; `pine-worker-build.ts:826-839`; `web/src/pine-requests.ts:338-372` |
| T39 | `ta.dmi`/`ta.supertrend` are the site's (`wilder()` holds through NaN; supertrend 0/1 at bar 0, direction 1 until `idx >= length`). | `pine-direction.ts`; `pine-direction-build.ts` |
| T40 | Arrays: v6 negative indices; live `slice` views; numeric `includes` with tolerance; `array.from` of ints is an int array (`join` truncates); RE10045/10052/10108; `map.size(na)` = 0. | `pine-collections-build.ts`; `TypeInferencePass.ts:249-251` |
| T41 | UDT fields without defaults: numbers NaN, strings `""`, v6 bools `false`, **everything else `undefined`**. | `pine-worker-build.ts:807-811`; `Core.ts:517-615` |

### 4.5 Strings, colours, time

| # | Trap | Source |
|---|---|---|
| T42 | `str.tostring(x)`: 10 fraction digits **half-even on the exact binary value**, from JS shortest digits; `1e21` → `1E21`; `-0` → `0`; NaN → `"NaN"`. Patterns: Java `DecimalFormat`, **half-up on the shortest digits**. `format.price`/`format.inherit` print `"price3"`/`"inherit3"` for 2.5. `format.mintick` snaps to the tick grid. | `numberFormat.ts:10-177`; `pine-execution-build.ts:862-878`; probes **Since 2026-12-28 a script's own patterns, in `str.tostring` and `str.format`, are Java's `DecimalFormat` (`pine-num/src/java_format.rs`, `web/src/pine-number-format.ts`):** 115 patterns with ten values each measured on TradingView (`testdata/pine-tv-number-formats-20261228.json`), the refused ones included: `RE10050 · Error on bar N: Incorrect `` `format` `` used in …` for `str.tostring`, Java's message for `str.format`. A pattern with a point and no `%` rounds the number half up in decimal first; the others go by the exact value. |
| T43 | `str.format`: `MessageFormat`, `#,##0.###` half-even; dates/times in UTC. `array.join` of floats: Java `Double.toString`. | `Str.ts:176-245`; `pine-strings-build.ts` |
| T44 | Strings are UTF-16; `str.trim` strips only U+0000–U+0020; `str.substring` uses `Number(x) \|\| 0` and RE10124; `str.replace_all` is literal. | `pine-strings-build.ts:68-110` |
| T45 | **String `na` is `""`**: `string s = na`, `s := na` on a string variable (the latest same-named declaration in source order decides), and a literal `na` branch of a string `?:`/if-expression are written `""` by the code generator; a colour declared `na` stays NaN; `str.tostring(na)` is `"NaN"`; `na("")` is true. | `codegen.ts` (`isStringVariable`, `generateVariableDeclaration`); `pine-booleans.ts:670-676`; probes |
| T46 | Colours: `color.new` transparency not truncated (only tint folding truncates); alpha `Math.round((1 - t/100) * 255)`; `color.rgb` packs with ToInt32 (spill between bytes); upper-case `#RRGGBBAA`. | `pine-colors.ts:6-78`; `pine-booleans.ts:259-354` |
| T47 | `timestamp("…")`: V8 `Date.parse` heuristics, strings without offset are UTC; v6 rejects `…THH:MMZ`; components: na → 0 and JavaScript `Date` overflow normalisation; Julian correction before 1582. | `pine-timestamp.ts` |
| T48 | Time zones come from ICU (`Intl`); pin the same tzdata. | `pine-session-clock.ts:12-41` |
| T49 | Static runs (`installBarState`): `barstate.isrealtime` is `false` and `ishistory` `true` on every bar; `isconfirmed` is `!forming` (no clock), `true` everywhere; `islastconfirmedhistory` is true on the last bar only; `isnew` is `true`. `last_bar_index`/`last_bar_time`/`time_tradingday` are series. | `web/src/pine-requests.ts:338-372`; `pine-tick-build.ts` |

### 4.6 Program-level rewrites and outputs

| # | Trap | Source |
|---|---|---|
| T50 | **Dead-code removal** decides what exists: an unused `var l = label.new(…)` is deleted (no label); errors in removed code never fire (a dead `t = s + s` over 40960 units, a dead loop's step error); removed loops never time out; an unused IIFE value and anything with `$.stockHistoryOffset` are kept (§1.11.4). Purity table: `pine-unused.ts:15-31, 260-292`. | `pine-unused.ts:749-891`; probes |
| T51 | for-in write pruning (`if (false)` around unobserved writes to the iterated array); the conditions in T163. | `pine-loop-writes.ts:31-122` |
| T52 | Source normalisation (CRLF → LF; `request.seed` rewrite, T212) before parsing; positions refer to the rewritten text. | `pine-seed.ts:51-71` |
| T53 | Plot values: null for NaN, ±Inf, non-numbers and \|v\| ≥ 1e100; plot keys by title with call-site suffix on collision; integer-like titles sort first. | `Plots.ts:158-170`; `pine-worker-build.ts:180-181` |
| T54 | Labels: dropped from the model when `x` is not finite or `yloc` is price and `y` is not finite; collection at `max + 5`; final state shown; default colours. | vela `index.js:483-515`; `pine-worker-build.ts:709-719` |
| T55 | Markers: `plotchar` text frozen at its first call, default char `★`, label text `char + "\n" + text`; shapes skip 0; invisible colour drops the marker; offset from the last data point. | `Plots.ts:229-331`; `pine-worker-build.ts:184-225` |
| T56 | Error texts (compile and run time) are stored and mailed; they include the bar index, the Chinese line suffix and call frames. | `pine-execution-build.ts:728-743` |
| T57 | Loop limit is 500 ms of wall clock per loop execution; there is no iteration limit. | `pine-execution-build.ts:1-7, 548-583` |

### 4.7 History and control flow (found in M2 phases 2 and 3)

All probed with `pine-rs/tools/dump-transpiled.mjs` and the differential
fuzzer (`tools/fuzz-phase23.mjs`); implemented in `pine-sema/src/lower.rs`,
`control.rs` and `pine-vm/src/interp.rs`, `store.rs`.

| # | Trap | Source |
|---|---|---|
| T58 | **Gone (M7).** A literal has no past (CE10167). `(x[1])[1]` is the past of a value: what `x[1]` was the last time this expression ran. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T59 | **Gone (M7).** A loop's counter has no past (CE10070). | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T60 | **Gone (M7).** A block's variable in an offset is itself. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T61 | **Gone (M7).** A price series a branch gives is its value. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T62 | **Gone (M7).** An assignment that ends a branch, an arm, a loop or a function gives what it sets. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T63 | `plot(x)` of `null` (an else-less if-expression's value) or of an array: the argument binder (`sr`, `rx.series`) leaves the series unbound, so the raw point is `undefined` (the model shows null). | bundle `plot.any`; probe |
| T64 | `nz(x, r)` with a written `r` whose value is `undefined` returns `undefined`: the argument is a record (`$.param`), so `nz`'s default `r = 0` applies only when `r` is missing. | bundle `nz`; probe |
| T65 | **Gone (M7).** The arms of a `switch` statement have variables of their own, and prices are numbers in it (§1.10.1). | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T66 | **Gone (M7).** `var x = if …` with statements is computed once. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T67 | Loop headers: `for` bounds and steps are evaluated in place (calls not hoisted), relational operators native; `while` conditions likewise, but `==`/`!=` keep the engine's tolerance. A history record in a header (`(e)[n]`) is not hoisted there (not supported by the Rust engine). | probes |
| T68 | **Gone (M7).** The conditions of a `switch` are read one after the other, as far as the first that holds, whether its value is wanted or not. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T69 | `string` na rules follow the code generator's single map of names (`isStringVariable`): a declaration written as an `if` statement (an if-expression with statements, a carry-if) does not record its name, tuple declarations neither. | `codegen.ts` (`generateVariableDeclaration`) |
| T70 | A declaration's slot exists only once its statement ran (`$.get($.let.x, n)` before that is `undefined`, `$.set` does nothing); from then on the carry gives it a value every bar. A dynamic offset beyond the values so far reads `beforeStart`; `$.stockHistoryOffset` refuses an offset above 5000 (10000 for the built-in price/time series), so 5000 values of history suffice for any slot or record. | `Context.class.ts:695-905`; `Series.ts:9-24` |
| T71 | **The rewrites that change values use the type checker's types, not real ones** (`typeOf` of `pine-booleans.ts` over PineTS's `inferQualified`): a name whose initialiser it cannot type (`v = na * low`) stays untyped, and so is everything built from it; a history reference is typed only as a whole (`x[1]` has `x`'s type) but is untyped as an operand (`x[1] + 1`); `a / b` of two ints is int; comparisons, `and`/`or`/`not` are bool whatever their operands. So the carry-if rewrite needs a *typed* int/float/bool consequent (`x = if c ⏎ (v1 + v0) / 2` with an untyped `v0` is not rewritten), the else-less if-expression's `false` needs a consequent typed bool, the string `na` → `""` needs the whole `?:` typed string, a bool switch needs every arm's value typed bool. Implemented in `pine-sema/src/front/` (phase 8; `jstype.rs` before). | `pine-booleans.ts:144-251`; `vi` in the bundle; fuzzer |
| T72 | **Gone (M7).** `time[i]` within an argument is read as anywhere else. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T73 | **The plot budget's colour qualifiers** (`pinePlotCount` over `pine-booleans.ts` `typeOf`): a declaration takes its annotation's qualifier, else its value's, whatever the mode (`var color c = color.lime` stays const); `c := …` on a colour makes it series only for the plots that come after it in source order. | testdata plot-budget v6 |

### 4.8 User functions (found in M2 phase 4)

Probed with `pine-rs/tools/dump-transpiled.mjs` and the fuzzer
(`tools/gen-phase4.mjs`); implemented in `pine-sema/src/func.rs`,
`control.rs`, `dead.rs` and `pine-vm/src/interp.rs`; tests in
`pine-sema/tests/phase4.rs`.

| # | Trap | Source |
|---|---|---|
| T74 | **Gone (M7).** `x[k]` that a function or a branch gives is read as anywhere else. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T75 | **Gone (M7).** A past as a side of an argument's `and`/`or` is read as anywhere else. (`plotshape(b and b[1])` never drew before.) | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T76 | **Gone (M7).** A loop that ends a function gives its last turn's value; a turn that `break` or `continue` leaves keeps the one before; one whose last `if` runs no branch gives na (`trailing.rs`). | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T77 | **Gone (M7).** `na` in a tuple a function gives is CE10097. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T78 | **Gone (M7).** Prices in the operators of a function's branch are numbers. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T79 | **Hoisted steps are dead-code units of their own**: a statement can be removed while the hoisted step that holds an effect stays. Each argument of a built-in is a record of its own, and the computed offset of an argument `x[i]` is hoisted apart (`const temp = $.stockHistoryOffset(…)`, then a pure `$.param(x, temp)`), so a dead `m += math.min(m[5], 10 - bar_index[bar_index % 4])` keeps only the offset check: `m` (and its `var`) disappear. Applies to the script body too. | fuzzer; `dead.rs` |
| T80 | **Gone (M7).** There are no functions in place any more: what a block does is statements, each kept or not as any other. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T81 | Captures and `stockFunctionParameter` copy the source's `beforeStart === false` (a bool series), and a capture of a global that does not exist yet is `undefined`. | `pine-execution-build.ts:140-145` |
| T82 | **The constant checks see function bodies**: `p / 0.0` inside a function is `Division by zero` at compile time, whether or not the function is called. | fuzzer |
| T83 | **Gone (M7).** The past of an expression that ends an arm is one. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T84 | **Gone (M7).** The last expression of a function is read once. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T85 | **Gone (M7).** `na(x)` in the header of a `for` is the function. (`nz`, `int`, `float` and `bool` there still keep the loop alive.) | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |

### 4.9 Types, objects, strings, colours (found in M2 phase 5)

Probed with `pine-rs/tools/dump-transpiled.mjs` and the fuzzer
(`tools/gen-phase5.mjs`); implemented in `pine-std/src/string.rs`,
`color.rs`, `array.rs`, `pine-num/src/format.rs`, `pine-vm/src/object.rs`,
`interp.rs`, `pine-sema/src/collections.rs`, `udt.rs`, `lower.rs`; tests
in `pine-sema/tests/phase5.rs`.

| # | Trap | Source |
|---|---|---|
| T86 | **Gone (M7).** A function that gives `color.red` or `math.pi`, or a parameter's default that is one, gives the value. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T87 | **Source frames of runtime errors.** The errors of `stockBuiltinRuntimeError` (RE10007/RE10008 of `$.stockHistoryOffset`, RE10045 `array.set`, RE10052 na collections, RE10108 `array.first`, RE10124 `str.substring`, RE10126 `str.repeat`) end with `（第 L 行）` and keep their frame (`"f():4"`, `"#main():12"`); each tagged `$.call` they leave appends ` at <frame>`, the first one also the builtin's own (`… at f():4 at #main():6`). User calls are tagged only when the source text, comments and strings included, has one of the words of `stockBuiltinFrames` (`box`, `table`, `first`, `set`, `substring`, `repeat`, `array`, `matrix`, `map`, `change`, `mom`, `roc`, `range`, …) between JavaScript word boundaries (`lib.rs` `frames_on`). `array.set` and `ta.mom/roc/change` name their `#main()` frame at once. Every other error is its bare message: `vt` (`Index 5 is out of bounds, array size is 2.`, `The requested size exceeds the 100000 element limit.`, `Cannot call \`pop()\` if array is empty.`) and JavaScript's own (`Invalid array length` of `str.repeat(s, 2.5)`). | `pine-execution-build.ts:214-300, 728-743`; probes |
| T88 | Strings are UTF-16 in JavaScript, UTF-8 in `JsStr`: a cut through a surrogate pair (`str.substring`, `str.replace` and `str.replace_all` with an empty target, `str.split(s, "")` of an emoji) leaves a lone surrogate in JavaScript, which a `JsStr` cannot hold. Until M4 it became U+FFFD (two of them compared equal, and the text of a log differed); now the run is refused: `not supported yet: str.split() of half a character`. | `testdata/pine-tv-taiwan-strings-20261126-v6.pine` |
| T89 | **Tint folding** (`color.new(shade, t)` written `color._stockTint(shade, t, true)` when the type checker sees a `const` colour and a `const` number: `t` truncated, a na shade na; `constantTintAlpha`). The qualifier is the type checker's: `na` is `simple`, so a colour built with `na` (`color.rgb(17.9, na, 300)`) is not constant and `color.new(it, 99.9)` keeps 99.9 (fuzzer); `color.from_gradient` is always `series` (fuzzer), `str.format` at least `simple`, most other built-ins untyped; only `color.new/rgb/r/g/b/t`, `str.tostring`, `na`, `bool`, `nz`, `fixnan`, `int`, `float` and `math.*` take their arguments' qualifier (`is_const_js` in `lower.rs`); a variable has its initialiser's qualifier, a colour turns `series` once assigned (T73). A `const color` is never na, so folding only truncates: harmless for an integer literal. Inside a *straight* function (declarations, then the returned expression) called with constant arguments, the tints planned on its parameters fold per call (`traceColorCall`, `withPineColorPlan`): refused when the transparency or the shade names a parameter (a shade parameter given a constant colour folds per call: `f(color c) => color.new(c, math.log(12))` called with `color.white` gives `#FFFFFFFA`, fuzzer `seed 91`), or when the shade or transparency is a user function's result. *Phase 8*: the folding is the ported walk of `pine-booleans.ts` itself (`front/booleans.rs`: `Front::tints` and the per-call plans), so the plans on parameters and the results of user functions are followed instead of refused; a user function returning a constant colour gives a constant (`c41 = f()`, then `color.new(c41, 50.5)` folds to 50: phase-5 fuzzer `seed 511` script 30). | `pine-booleans.ts:259-354, 725, 853-866`; `pine-worker-build.ts:800-805`; fuzzer |
| T90 | **`str.param`, `color.param` and `array.param` are `Series.from(x).get(n)`**, like `na.param`: an argument `x[n]` of a value that is not a series is itself at 0 and na further back, no record; inside a function `bar_index` as such an argument is not captured (fuzzer: `array.from(p, bar_index)` had made an extra `$argument_bar_index`). Such a record is still a hoisted `const pN = color.param(<expr>)` statement in the arguments' order: an argument that calls a user function (its frame, its effects) runs before a later argument's hoisted calls; the Rust engine makes it a temporary in place (large comparison `seed 5` script 811, where the frames' order differed). | bundle `sd.param`, `Q_.param`, `kj`; fuzzer |
| T91 | **Array method calls** are written two ways, by the receiver's static type, which the transformer keeps *by name* over the whole script (`setVarStaticType`, `zx`): a name declared with `array.new*`, `array.from`, `array.copy` (or a `?:` of two) or annotated `array<T>`/`T[]` gets `$.stockCollectionReceiver(id, "array", "m", "#main():L").m(args)` — the receiver checked (RE10052 with its line) before the arguments, which are plain values (no records), in place (not hoisted); `set` gets the frame as well (RE10045 ` at #main():L`), `first` does not (RE10108 without a line). Any other name (`str.split(...)`, a field) gets `$.get(id, 0)?.m?.(args)`: na gives `undefined`, no check, no frame at all (fuzzer: RE10045 without a line). Namespace calls (`array.get(id, i)`) are hoisted with `array.param` arguments and the frame. A collection field (`o.items.push(x)`, `o.m.get(k)`) is checked the same way (`$.stockCollectionReceiver(o.items, "array", "push", frame)`) when the transformer types `o` by name (T110), else — `this` in a method, an untyped object — it is the optional form; for the other ways to reach a field, an annotated parameter and a JavaScript name, T190. A method of a collection a built-in returns (`m.values().size()`, `str.split(s, ",").size()`, `a.copy().set(i, x)`) is a plain call `….size()`: no check, no frame (RE10045 without ` at …`); the result is never na. `hasEffects` (T95) does not know such a call's namespace: an unused one is an effect (phase-5 fuzzer `seed 142`). **The name's last typed declaration counts, wherever it stands** (`__pineTypedVar`): `var float m = 0.0` in one function, or a global `float m`, takes the check from `m.put(…)` in another above it, which is then `$.get(m, 0)?.put?.(…)` (na passes, and it is no write of a collection for the requests, DESIGN-M3.md R40). A name that is an object of the script's types anywhere (`T m`, `m = T.new(…)`, `m = f()` where `f` gives one; not a parameter) is no collection anywhere (`markVariableAsUdtInstance`). | probes; fuzzer  |
| T92 | `array.from(...)` whose arguments `TypeInferencePass` sees as ints (int literals, `bar_index`/`time`…, `int()`, `math.floor/ceil`, `array.size`, `str.length`, integer arithmetic but `/`, names declared with them, assigned ones demoted from constant to int, in source order) is `array.__from_int`: an int array — `join` truncates, a pushed fraction is an error (`Cannot call 'array.push' with argument 'value'='1.5'. An argument of 'literal number' type was used but a 'int' is expected.`). Any other `array.from` takes its element type from the values at run time (all numbers: float). The pass sees the arguments of a call, not a function called where it is written: nothing inside `(() => {…})()` is `__from_int` — a `switch` with a discriminant (statement or value), one without as a value, a loop as a value, an `if` value with statements that is assigned with `:=` or stands behind `else if` — and an assignment there demotes nothing (`n := math.round(x)` leaves `n` an int). An `if` value of one expression a branch is `?:`: an int if both are (found in phase M3c by `gen-phase6.mjs` seed 9745 script 16; `phase8-cases.txt` "int arrays"). So one name can hold either kind: the type is `array<float>` and the array itself knows. **The type written for an array of numbers counts for nothing**: `array<float> a = array.from(1, 2)`, a parameter `array<int> a` given floats, `:=` of the one to the other are all accepted, and the array stays what it was made as (DESIGN-M3.md §M15.2). | `PJ` in the bundle (`collections.rs` `from_int_sites`); probe |
| T93 | Printing arrays: `str.tostring(a)` and `+` use `toString()` (`[98, 101]`: numbers by `formatFloat`, a string array's na `""`, any other na `NaN`); `str.format("{0}", a)` and `array.join` use Java `Double.toString` for a float array or one holding a fraction (`[1.5, 98.0]`) and `String(Math.trunc(x))` for an int array; `str.tostring(a, format)` formats every element. | `IV`, `bS`, `MV`, `DQ` |
| T94 | `for x in a` is `for (const x of $.iter(a))`: live (the array iterator reads the length at every step); `$.iter(na)` is not iterable (`$.iter is not a function or its return value is not iterable`), while `for [i, x] in a` (`$.entries`) iterates nothing over na. A write to the iterated array inside the loop may be pruned (T51, T163). The variables its body declares are the enclosing block's (T171). Over a variable's collection field (`for x in o.items`, `for [i, x] in this.items`) the iterable is the field read (guarded as any field read), never pruned. | `iter`, `entries` in the bundle; probes |
| T95 | Dead code (T50) for collections: the array constructors and queries (`get size first last includes indexof lastindexof … join copy slice from`) are pure, every other array method (`push set pop shift unshift insert remove clear reverse sort concat fill abs`) is an effect, in either form; a `?.m?.()` call is an unknown call (an effect); `$.iter` is not a known pure call, so a `for x in` loop is never removed, while a `for [i, x] in` loop is; `T.new(...)` and `obj.copy()` (`?.new?.()`, `?.copy?.()`) are effects (an unused `x = T.new(...)` stays and keeps what it reads); a guarded field read is pure (an unused `w = z.x` of a na `z` goes with its error), an assignment to a field is an effect (probe). | `pine-unused.ts:15-31, 260-292` |
| T96 | **User-defined types.** `T.new(args)` keeps the written arguments as values (named ones by field), the others take the defaults (`Type(...)` evaluates them at the type statement, every bar), then a string field's na becomes `""`, a number field's `undefined` NaN, a v6 bool field's na `false`; colour and other fields stay `undefined`. A field access is guarded (`$.stockObjectReceiver(obj, "T.f").f`: na is `Error on bar N: Cannot access the 'T.f' field of an undefined object. The object is 'na'.`, no code) where the type checker types the object (`T.new`, a `T` annotation, a `?:` of two, a field of type `T`, a history of one), and a plain JavaScript member otherwise: a `copy()` is untyped, so `r.x` of a na `r` is `undefined` and `r.x := v` does nothing. Compound assignments are guarded alike and `+=` is string-checked. `copy()` is `?.copy?.()`, shallow; objects compare by reference. `str.tostring(obj)` (with or without a format) and `str.format`'s `{n}` print the object's JSON (`ki.toString`: an object or array field by its own text, `undefined` fields left out, NaN `null`) over the keys of its *definition*: the fields that had a value when it was made, so a colour, object or array field assigned later is not printed (phase-5 fuzzer `seed 153`), while `copy()` (`_fieldValues`, the own properties) passes the assigned ones on (`UdtObject::defined`, `own`). | `Type.new` in the bundle; `pine-execution-build.ts:557-562`; probes |
| T97 | **Gone (M7).** `(q[1]).v` within an argument is read as anywhere else. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T98 | **Enums**: `enum E` is `$.let.glb1_E = $.init(…, {m: title})`, an object stored every bar (a traced global variable); `E.m` reads it (`$.get($.let.glb1_E, 0).m`): the title. | probe |
| T99 | **Gone (M7).** See T75. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T100 | `str.format` is the bundle's own `MessageFormat`: quotes, nested braces, `{n}` past the arguments kept as `{n}`, `number`/`integer`/`percent`/`currency`/a pattern half even, a plain number `#,##0.###`, a bool or a string by `String`; `date`/`time` with a pattern format a finite number as a time in UTC (`R_`, T109), without one (or of another value) keep the placeholder; an unknown format type and a bad argument number are JavaScript errors. `str.tostring`: a pattern that is not a literal is refused. | `sd.format`, `_formatArgument` |
| T101 | The JavaScript `prepare` does not report a syntax error: it fails `execute` only, and `prepare` answers with the defaults (found by the phase-5 generator writing a `switch` inside a call). Reproduced since phase 8 (T160). | fuzzer |
| T102 | **Maps**: `map.new<K, V>()` is `map.new('V', 'K')` (value type first); a JavaScript `Map` (SameValueZero keys, insertion order), a key naming the same colour as a present key finds it (`#ff0000` and `#FF0000FF`, `yd`); `get` of a missing key is `""` in a string map, else NaN (a map of objects too: `map.new<string, T>` is `map.new('T', 'string')`, a value's field is a plain member, `m.get(k).f` included); `put` and `remove` return the previous value or NaN; `keys()`/`values()` are arrays of the declared type (`ZC`); `map.size(na)` and `na_map.size()` are 0, any other method on na is RE10037; `for [k, v] in m` is live (an entry removed inside the loop before it is reached is skipped, an added one is visited); a write inside the loop is not pruned (T51 is for arrays). `str.tostring(m)` would be `PineMapObject(n)`. | `So`, `J_` in the bundle; probes |
| T103 | **User methods** are functions `$M_m(self, …)` called `$.call($M_m, id, receiver, args…)`; the arguments' records are hoisted *before* the receiver's (`x.m(1.0)`: `const p4 = $.param(1.0); const p5 = $.param(x)`), while `m(x, 1.0)` keeps the written order. A method's source frame is its Pine name (`bump():8`). The typed receiver makes its fields guarded inside (T96). The dispatch is static on a variable, also for a method named like a built-in method (`Ju`: `get`, `push`, `size`, `clear`, …, written `$M_clear$overload1`; even when the variable is not typed by name, probe). Overloaded methods (one per receiver type, `$M_m$overload1`, `$M_m$overload2`) are resolved the same way, statically by the receiver's type (`method_key`, `lower.rs`; each overload is its own declaration for the `fnN_` names). Refused: such a method on a built-in type or named `copy`, a call on a receiver that is not an object of the method's type (`this.items.push(v)`), called as a function (`clear(s)`, `grow(a)` of an overload), an optional-form collection call of its name (`a.size()` on an array not typed by name, which `$.callMethod` could dispatch at run time), a call of its name on an array of objects (even typed by name the transformer calls the user method: `oa.last()` is `$.call($M_last$overload1, …)` on the array, phase-5 fuzzer `seed 155`), and two overloads on one type. *Phase 8*: the calls are resolved by the port of `pine-overloads.ts` (`front/overloads.rs`): an overloaded or specialised method's call is written `m$overloadK(x, args…)`, a plain call with the receiver's record *first*, on any receiver type and from either form; only a call the resolution leaves alone on a name the script overloads is still refused. The frames of run-time errors show the generated names (`at f$overload2():5 at g$overload1$type1():7`, `Resolution::names`). A method's parameter `this` is written `self`, which the transformer does not type by name: its collection methods take the optional form (`$.get(self, 0)?.first?.()`, na gives na), any other name is checked (`type-fuzz.mjs` seed 91). | probes |
| T104 | Inside a function an annotated collection parameter (`array<float> a`, `map<…>`) is typed by its annotation (`setFunctionParamStaticTypes`): `a.push(x)` checks the receiver and names the function's frame (`f():4`); an unannotated one keeps whatever static type its *name* has in the whole script (usually none: `b?.get?.(0)`), and the outer type comes back after the body. | probe |
| T105 | Array statistics are the bundle's plain loops: `stdev` sums x and x² (NaN when the biased variance `q/n - m²` is negative), `variance` sums twice; `Number(x)` counts a `null` element (a colour array's default) as 0; `percentile_nearest_rank` ranks over the array's whole length (na elements included) and `percentile_linear_interpolation` pads the sorted values with NaN, a fractional rank then giving NaN when the array has na; a percentage outside 0..100 is a `vt` error; `sort_indices` is stable with ties by index, reversed for descending; `standardize` gives NaN everywhere for a NaN deviation and ones for a zero one; the binary searches order NaN last and compare with `===`; `some`/`every` test `!isNaN(x) && x`; `standardize`, `some`, `every` are not queries for dead code (effects). | `nj`, `aj`, `VV`, `UV`, `_V`, `rj`, `tj`, `pV`, `dV`, `fV`, `JV`, `xV` |
| T106 | `format.mintick` (`yre`) reads `syminfo` from the `execute` message's `market.symbolInfo` (the Rust host now passes `mintick`, `minmove`, `pricescale` to `State::syminfo`): `mintick || 0.01` gives `-floor(log10(tick))` digits; when `minmove / pricescale === mintick` the digits are `ceil(log10(pricescale))` and a fraction is first snapped to the grid (`Math.round(|x| / (1 / pricescale) / minmove)`), so `-1.005` prints `-1.00`; then `DecimalFormat` half up. | `yre`; probe |
| T107 | **Arrays of objects**: `array.new<T>` of a user-defined type is the untyped `array.new(size, initial)` (`pj`: NaN elements of no type, or the one initial object shared by every element); an element's field is a plain JavaScript member (`a.get(0).x`, `o.x` in `for o in a`: the type checker does not type the element), so a na element's field is `undefined` and an `undefined` element (`a.get(1.5)`) is JavaScript's `Cannot read properties of undefined (reading 'x')`; `str.tostring(a)` prints each object's JSON (`ki.toString`). Sorting and searching an array of objects go by its first field (`sh`): refused. | probes |
| T108 | **Matrices** (`Ut`): an array of row arrays without an element type (`matrix.new<T>` is `matrix.new_T`, all the same constructor `sa`: `Pn(rows·columns)` on the positive sizes, then `ceil(rows)` rows of `Array(columns).fill(initial)`, so a fractional column count is `Invalid array length`); `matrix.param` is `Series.from(x).get(n)`; the receiver forms and RE10053 are the arrays' (T91), a na second matrix of `concat` is the context-free `matrix.concat() cannot use a matrix ID that is 'na'.`. Indices are property keys behind numeric range checks (`r < 0 \|\| r >= rows`): a fraction or na passes them and reads `undefined` — a missing row is JavaScript's `Cannot read properties of undefined (reading '<column>')` (`set`, `fill`: `Cannot set properties …`), a missing element NaN; `remove_row`/`remove_col` are `splice(i, 1)` without a check (negative from the end, a fraction truncated, past the end `reading '0'`); `add_row`/`add_col` check the index (`Index i is out of bounds. Insertion requires 0 <= index <= n.`), the array's size when the matrix has elements, then `Pn`; a na array is `[]`, a missing one NaN elements; `reshape` pads with NaN (a negative or fractional element count is `Invalid array length`, a na row count empties it); `submatrix` checks integer ranges; `sum`/`diff` are element-wise with a matrix of the same shape or a number; `avg`/`min`/`max`/`median`/`mode` skip NaN (`mode`: SameValueZero counts, the smaller of a tie), the `is_*` predicates compare with `!==` (a NaN element is not 0; an empty matrix is `is_zero` only), `sort(column, order)` orders the rows by a column like `sort_indices` (refused by a column outside the matrix); `det` is `Wj` (elimination with partial pivoting, `matrix.det requires a square matrix.`), `rank` Gaussian elimination with pivots above 1e-10, `kron` the Kronecker product, `mult` by a matrix (`The column count in id1 must match the row or element count in id2.`, then `Pn`), by an array (a float array) or by a number, `pow` by squaring `floor(power)` (negative or infinite: NaN; not square: empty), `inv` the site's `pineMatrixInverse` (`web/src/pine-matrix.ts`: LU with partial pivoting, forward then back substitution; singular: NaN; not square: a NaN matrix of its shape); an operand that is the receiver itself is copied first; `row`/`col`/`remove_*` give arrays typed by their first element (`Ic`: a float matrix's integral row is an `int` array, so pushing 1.5 to it fails); `str.tostring(m)` joins each row with JavaScript's `String` (`[1, NaN]` on lines), with a format each element formatted; `for row in m` (`for [i, row] in m`) iterates copies of the rows, live (`_matrixRows`), refused when the body changes the matrix (T51). Writes that would leave holes or non-index properties in the JavaScript arrays (`swap_rows(0, 5)`, `set(0, 0.5, x)`, `fill` with a fractional column) are refused at run time (`not supported yet: …`). Dead code: `queries.matrix` (`get rows columns elements_count row col submatrix copy … avg max min sum diff transpose`) are pure. | `web/pine-collections-build.ts:100-160, 296-345`; probes |
| T109 | **`str.format_time(time, format, timezone)`** (`R_`): a na time is 0 (the epoch), a missing format `yyyy-MM-dd'T'HH:mm:ssZ`, a na one `""`; a missing zone is `syminfo.timezone` (the `execute` message's `market.symbolInfo.timezone`, now in `State::syminfo`) when `lT` accepts it, else `"UTC"`; a na zone is `""` (invalid). The pattern (`AQ`) is Java `SimpleDateFormat`'s letters `GyMdkHmsSEDFwWahKzZYuXL` (another letter, `XXXX` or an open quote: ``Invalid `format` value for the str.format_time() function: `…`.``; `''` is a quote, in quotes too), over the proleptic Gregorian calendar with the US weeks (`w`, `W`, `Y`: weeks from Sunday, week 1 holds January 1st); `z` is the zone's short name (`zzzz` long), `Z` `+0800`, `X`/`XX`/`XXX` `+08`/`+0800`/`+08:00` or `Z` at offset 0. Zones (`lT`): `Z` (`UTC`), `UTC…` read as `GMT…`, `GMT`/`UT` (`GMT`, `Greenwich Mean Time`), `GMT±h[h][[:]mm]`, `GMT±hh:mm:ss`, `GMT±hhmmss` up to 18 hours (named `GMT+05:30`; zero is `GMT`; beyond: ``Incorrect `timezone` value …``), or an IANA name resolved through `Intl` with the bundle's name table. Only `Asia/Taipei` is modelled (`CST`, `Taipei Standard Time`, +08:00 at 1970-01-01 and from 1980 on; another time is refused at run time); other IANA names are refused (a literal one by the compiler), named arguments too. `str.format`'s `{n,date,pattern}` and `{n,time,pattern}` format a finite number with the same `R_` in `"UTC"` (the pattern as written, a leading space kept); without a pattern, or of another value, the placeholder stays as written. | `R_`, `AQ`, `lT`; probes |
| T110 | **Functions returning objects and arrays** need nothing special at run time (a `var` one inside the function is the same object every call, a per-bar one new), but the transformer marks variables as objects **by name** (`markVariableAsUdtInstance`) only when `Wp` types the declaration: `T.new(...)`, `T.copy(...)`, a call of a function whose returned expressions all are (`getFunctionReturnType`, to a fixed point), a conditional of two of one type, or a declaration annotated with the type. `o = make()` with `make` returning a local variable, `c = o.copy()` (a method call) and `x = cond ? T.new() : na` are untyped: `h = c.a[1]` is then `$.init(h, $.get(c, 0).a, 1)`, which is the current value (`init` ignores the index of a number), while a typed one reads the history; the history of an untyped object's field is refused (`js_object_names`, `udt.rs`; the copy case was wrong before). Arrays returned by a function are not typed by name (`zx`): their method calls are the optional form (T91). Maps and matrices returned by a function are refused. | `Wp`, `AJ`, `zx`; probes |
| T111 | **V8's longest string** is 2^29 − 24 UTF-16 code units: a built-in producing a longer one throws `RangeError: Invalid string length`, reported as that bare message. `+` stops far earlier (40960, `stockCheckStringLength`), but `str.tostring` of an array that holds its own earlier text, `str.format`, `array.join`, `str.replace`/`replace_all` (an empty target inserts between every character) can grow exponentially; the Rust engine checks their results (`string::limited`; an array's text is measured before it is built, so no string JavaScript could not hold is allocated; large comparison `seed 5` script 578, where Rust had kept going until the oracle's timeout and then aborted on memory). | probe; V8 `String::kMaxLength` |

### 4.10 Stateful built-ins (found in M2 phase 6)

Read from the pretty-printed bundle and probed with
`pine-rs/tools/dump-transpiled.mjs`, then the fuzzer (`tools/gen-phase6.mjs`);
implemented in `pine-std/src/ta.rs`, `pine-sema/src/ta.rs`,
`pine-vm/src/ta.rs`; tests in `pine-sema/tests/phase6.rs`. T112, T116–T119,
T126–T128 are earlier phases' behaviour the phase-5 and phase-6 fuzzers
met.

| # | Trap | Source |
|---|---|---|
| T112 | **`stockValidatePineStrings` walks the whole tree** (stage 6, after the type checks): a `str.repeat` whose `repeat` — the named argument, else the second positional one — is a negative number literal or `-literal` is CE10039 (no position) even in a function or method that is never called, or in a field default. The Rust check runs once lowering succeeded (`check_string_repeats`, `lib.rs`); it no longer happens in `builtin_checks` (phase-5 fuzzer `seed 55` script 18). | `web/pine-strings-build.ts:127-153`; fuzzer |
| T113 | **A built-in variable of `ta` written as an argument itself** (`ta.sma(ta.accdist, 3)`, `nz(ta.pvt)`, `plot(ta.obv)`) is hoisted with the site's key (`const temp_1 = ta.accdist("_ta0")`), out of lazy operands, blocks, loops, IIFEs **and function bodies** to the script body's statement that encloses it (it runs on every bar that statement runs); anywhere else it is `ta.accdist()` in place, whose state is the script's single key (`"accdist"`, `"nvi"`, `"pvi"`, `"pvt"`, `"wad"`, `"vwap_0"`). `ta.obv` ignores the key: one state for the whole script. The Rust engine refuses a stateful one inside an argument's expression (`ta.sma(ta.wad * 2, 3)`); `ta.tr`, `ta.iii`, `ta.wvad` have no state (phase-6 fuzzer `seed 61` scripts 145, 190). Since M2 phase 7 the hoisting itself is implemented: out of a block, an IIFE or a lazy operand the call joins the enclosing script-body statement's prelude (`Lowering::main_hoists`, after the steps already there: once a bar, before a loop, whether the block runs or not); out of a function body it goes into a statement standing at the function's declaration (`function_hoists`, filled when the body is lowered at its first call; one script-body state per lowered body, as each clone of `resolvePineOverloads` has its own site). *M3*: the `if` of an `else if` and the statements of an IIFE are inside that statement too (`DESIGN-M3.md` R39; `Lowering::nesting`). | probes; fuzzer |
| T114 | **`ta.param`** passes a variable's, a parameter's or a price series' `Series` itself (no entry capture in functions, unlike `$.param`); a written offset makes a view whose `beforeStart` is NaN; a computed one is `$.stockHistoryOffset(...)` hoisted apart (a dead-code unit of its own, T79) whose value is passed as is (`ta.param(close, temp)`: na is the series itself, a fraction a view that `get` truncates); the history of a literal `(1.5)[k]` is `ta.param(1.5, k)`, a record of it; anything else (strings and booleans included) is a record with NaN `beforeStart`. In the lazy operands of a function's own `return` (walked twice, T84) a parameter or a price series is `ta.param($.get(x, 0), k)`: a record of its current value, viewed `k` back. `time`/`time_close` are `time.__value` (refused), `last_bar_index`/`last_bar_time` too. | probes |
| T115 | **`ta.change(bool)` is typed float by the `?:` check** (`Cannot call "operator ?:" with argument "expr0"=…`), while `typeOf` gives the source's type (`momentumCall`): the Rust static type is float, so a condition made of it is refused (phase-6 fuzzer `seed 6` script 14). | fuzzer |
| T116 | **`c := color.new(c, t)` folds**: `pine-booleans.ts` scans an assignment's value before it marks the target written, so the tint folding of T89 still sees `c` constant there (only later uses see it `series`). The ported walk of phase 8 does the same (phase-6 fuzzer `seed 6` script 27). | fuzzer |
| T117 | **`array.mode`** counts in a JavaScript `Map`, whose key `-0` is `+0`: the mode of `[-0, 0]` is `+0` (T105; phase-5 large comparison `seed 302` script 69). | `BV` in the bundle; fuzzer |
| T118 | **The constant checks walk `for … in` bodies too** (`x / -0.0` in one is `Division by zero`; phase-6 fuzzer `seed 6` script 213). | fuzzer |
| T119 | **Gone (M7).** See T84. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T120 | **The windows** (`wr`): only finite numbers are pushed (`Number.isFinite`, no coercion: a boolean is not); a length that is not `>= 1` gives NaN without pushing; `"bars"` mode (`highest`, `lowest`, `*bars`, `pivot*`, `stoch`, `wpr`) is ready from bar `length - 1` on with `min(length, size)` values, `"values"` mode when `size >= length`; the extremes are the newest among equal values (the monotonic deques pop equal values); a fractional length reads its window from `ceil(end - length)`, and an array made of it (`values()`: `stdev`, `variance`, `bb`, `bbw`, `correlation`) is `Invalid array length`; `median` of a fractional length is `undefined` (`hm.sync` reads fractional indices), `mode`'s and `percentrank`'s are refused at run time. | `wr`, `ux`, `dm`, `hm` |
| T121 | **The carried histories** (`Os`): `push(idx, value, length, series)` fills the bars the site skipped with its last value (at most `max(5000, 2 (length + 1))`, NaN for a na length: none) and backfills from the source series on the first call (same bound) unless no series is passed — `ta.change`/`mom` in v6 pass none, `roc`, `dev`, `cci`, `alma`, `cog`, `wma` (with `uY`: non-finite values replaced by the last one), `linreg`, `percentrank`, the percentiles do; values are `Number(x)` (`null`/`undefined` NaN). `ta.dev`/`ta.cci` take the mean from the window of finite values but the deviations from the carried history (NaN kept); `cci` repeats its previous value (0 at first) on a zero deviation. | `Os`, `YW`, `DW` |
| T122 | **Momentum lengths** (`G_`, v6): na is RE10003 `… in the ''change'' function. It must not be na` (no period), `<= 0` RE10001 `… (L) … It must be > 0.`, `> 5000` RE10004 `The 'change' / 'mom'->'change' / 'roc'->'offset' function references too many historical candles (L), the limit is 5000.` — `roc` of a price written as is (`directPrice`, `_stockRocPrice`) says `The roc function …`; the error names the `#main()` frame at once. `ta.mom` is `ta.change` of the same site (its wrapper runs twice, the inner one without frame). `ta.range`, `ta.percentrank` (and the percentiles, but na passes) have the same RE10003/RE10001 checks (`$0`). The type checker's CE10123 on a momentum call (source not float/int/na — bool for `change` —, length not int/na) and on `ta.rsi`'s and `ta.rci`'s length (not a simple int) are refused unless the types are known to pass. | `G_`, `$0`, `validateMomentum` |
| T123 | **Repeated calls on one bar**: every state recomputes from the bar's committed part (`t.idx > lastIdx`), but the cross and trend sites switch for good to walking the sources' histories when called twice in one tick (`VS`), the percentiles accumulate (`xm` rolls back only on a new tick), and `ta.macd`'s signal EMA runs only on bars where the MACD line is a number. | `VS`, `xm`, `hG` |
| T124 | **`ta.supertrend` / `ta.dmi`** keep `{index, previous, current}` per site (`pine-direction.ts`): the factor of the first call is kept; a non-positive factor or ATR length on the first call is the plain `Error on bar N: Invalid value of the 'factor' argument (X) in the ''supertrend'' function. It must be > 0.`; `x \|\| 0` for the previous bands. `ta.stoch` keeps its previous value through a NaN result (`S_`), `ta.obv` is NaN on bar 0, `ta.pvt` NaN on bar 0. | `Jf`, `Zf`, `ZG` |
| T125 | **`ta.vwap`**'s sessions are the calendar days of the bar's open time in `syminfo.timezone` (`Ll`: UTC, `UTC±h[:mm]`, else `Intl`): the Rust engine models UTC, fixed offsets and `Asia/Taipei` from 1980 on, and stops with `not supported yet` otherwise. `ta.vwap(source, anchor, stdev_mult)` is a tuple. | `sY`, `Ll` |
| T126 | **Gone (M7).** See T65 and T84. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T127 | **`math.asin` / `math.atan` return their argument itself** below 2^-26 / 2^-27 (fdlibm's `if (1e300 + t > 1) return t`, `m6`/`y6` in the bundle): `math.atan(false)` is `false`, of `null` `null` (a variable declared float that holds a boolean; phase-6 fuzzer `seed 63` script 286, an L2 difference). | `m6`, `y6`; fuzzer |
| T128 | **Earlier phases' gaps the phase-6 fuzzer met.** A tuple declaration's call (`[a, b, c] = ta.kc(x + (y + 7), …)`) has its arguments re-associated like any expression (T1; the Rust tuple path had lowered the raw tree: `seed 6` script 313, last bits). In the arguments of a function's returned `T.new(...)` (T84), `time[k]`/`time_close[k]` are `$.get(time.__value, k)`: their real history, not the current value (`seed 6` script 801). A function whose returned value is a built-in variable of `ta` (`f() => ta.vwap`) returns the getter function itself, like T86's constant getters: refused (`seed 6` script 639). The history of a literal as a `ta.*` argument is `ta.param(1.5, k)` (T114; the Rust lowering had read `(1.5)[0]` as T58's `undefined`, `seed 6` script 43). | probes; fuzzer |

### 4.11 Outputs and the notification contract (found in M2 phase 7)

Read from the pretty-printed bundle and probed with
`pine-rs/tools/dump-transpiled.mjs`, then the fuzzer (`tools/gen-phase7.mjs`)
and the captured stocks (`tools/stocks-phase7.mjs`); implemented in
`pine-draw/src/args.rs`, `label.rs`, `plot.rs`, `model.rs`,
`pine-vm/src/outputs.rs`, `pine-sema/src/outputs.rs`; tests in
`pine-sema/tests/phase7.rs`. The fuzzer found no difference the probes had
not already shown.

| # | Trap | Source |
|---|---|---|
| T129 | **The drawing and plot built-ins bind their arguments at run time** (`sr`, PineTS `parseArgsForPineParams`): positional arguments are matched against each signature in turn (`label.new` has two: `x, y, text, …` and `point, text, …`), each checked against its parameter's type (`rx`: a number, a string, a colour — a string, `null`, NaN or a series —, a size, a boolean, an object); a failed check ends that signature and the *later* positional arguments are ignored, while what was bound stays: `label.new(bar_index, close, na, xloc.bar_time, color = color.red)` has no text, the default `xloc` and a red colour. `undefined` is skipped (the next argument takes the next position; the other signature may then bind it). Named arguments (the options object) are taken unchecked. A series argument (`$.param` of a number, a boolean, `undefined`) is unwrapped for the number/string/boolean/size checks and passes the colour check whatever it holds; `$.param` returns strings, `null` and objects as they are. `label.new` then `_resolve`s each value (NaN is `null`) and applies the constructor's defaults to `undefined` ones (v6: colour `#2962ff`, text colour `#ffffff`; `text_formatting` falsy is `"none"`). | `sr`, `rx`, `z$`, `rn._createLabel` in the bundle; probes |
| T130 | **Label ids and collection.** `id` is the module counter `dX`: a worker counts every label it ever made, so the model's `<instance>:label:<id>#0` depends on the runs before in the same worker (the server starts a worker per stock: 0; the comparison harness reuses one and aligns the ids by one shift per run). A label made and then dropped by the model (na `x`, or na `y` at `yloc.price`) still takes an id. Above `max_labels_count + 5` live labels (v5/v6, `max_labels_count > 0`) the oldest live ones are deleted down to `max_labels_count`, at the creation of the label that crosses it (`label.copy` too); the declaration's `max_labels_count` is also the settings' default. `label.all` lists the live labels; `label.copy(na)` is `undefined` (no label), a copy of a deleted label is a new live one. | `_enforceMaxCount`, `pine-worker-build.ts:709-719`; probes |
| T131 | **Gone (M7).** A `var`'s drawing is made once, whether the variable is read or not, wherever the call stands in what the variable starts with. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T132 | **Methods of a label variable**: `lb.set_x(v)`/`lb.get_x()` are `$.drawingOrNa($.get(lb, 0))?.m?.(args)` with plain arguments in place; `drawingOrNa` turns na (`null`, `undefined`, NaN) into `NA_DRAWING`, whose getters give NaN (`get_text`: `""`) and whose setters do nothing; `lb.delete()` and `lb.copy()` are `$.get(lb, 0)?.delete?.()`/`?.copy?.()` (na: `undefined`). Namespace getters on na: NaN (`""` for the text); setters on a deleted label do nothing; the setters store the raw value (`set_text(lb, na)` makes the text NaN: no text in the model), only `set_xloc`, `set_text_font_family`, `set_text_formatting` resolve theirs. | `drawingOrNa`, `yZ`, `Hu` in the bundle; probes |
| T133 | **Markers.** `location.absolute` is `"Absolute"`: `plotshape`'s per-point options are set only on truthy values; at that location a false point is drawn anyway (value 0, the plot's options). Shapes skip 0, `plotchar` draws it; `plotarrow` of a boolean has no `height` option and is drawn as circles at `true`; arrows are sized against the largest absolute value (`minheight`/`maxheight`), coloured `#089981`/`#f23645` by sign unless `colorup`/`colordown`; an undefined colour passes the visibility check, na or alpha 00 drops the point. The label's text is `char + "\n" + text` (`plotchar`: the first call's `text`), its id `<key>#<n>` with `n` counting the plot's labels. Every marker plot also gives a hidden `marker-value` series (pane and price scale off; `display` decides the legend and Data Window). An offset past the last bar places the label by `bar_index`, but the value series then has points past the chart whose times the worker takes from the trading calendar: positive offsets are refused. | `rle`, `Qoe`, `placeFuturePlots`; probes |
| T134 | **`bgcolor`, `hline`, `fill`.** `bgcolor`'s value is `color && color !== "na" && String(color) !== "NaN"` (na: NaN, no background); runs of `true` points of one visible colour make one background ending one gap after the last. `hline` records through `plot.any` with every option present (`"color" in options`: a non-string colour is `undefined`) under its title or `#N`; its price line takes the first finite value, `lineStyle` defaults to dashed. `fill`'s key is its title or `"fill"`, else its call-site id when another site holds it; its entry's title is `title || "Fill"`; the plots it names are `_plotKey || title`; an hline among them gets a hidden `hline-fill` series (registered for the screener view); per-bar colours become `colors` (with `null`) unless all equal. `plot`, `hline`, `fill` share the `#N` counter. | `da`, `Sm`, `Tm`, `tle`, `ele`, `Joe`, `zoe`; probes |
| T135 | **`alertcondition`**: `alertcondition_k`, `k` counting the calls of the current exec tick (bar); the title is `title || ""`; the screener view's `previous` is the value of the bar before when the same id ran then. | `alertcondition`, `stockAlertCondition`; probe |
| T136 | **No `indicator()`**: the script runs (errors are reported) but the worker sends no `model` (`declarationExecuted`), only `logs` and `done`: the host's `'腳本沒有輸出'`. `prepare` gives the default declaration (`"Indicator"`). | `bv` callers, `pine-screen-host.ts`; probe |
| T137 | **`runtime.error(message)`** is RE10142 `String(message ?? "")` with the call's frame (`runtime` is one of `stockBuiltinFrames`' words, so every user call of the script is framed): `… at g():5 at f():8 at #main():10`. | `pine-execution-build.ts:372-379`; probe |
| T138 | **Model order.** The drawing stores (`__labels__`, `__lines__`, …) enter `context.plots` at the end of the first bar (`syncToPlot` of each helper), after every plot created on that bar; `Object.entries` puts integer-like keys first. With every output at the top level (the compiler refuses them in blocks, where JavaScript would create a key on a later bar, after `__labels__`), the labels are the marker labels in plot order, then the `label.new` labels in creation order. Series, price lines, backgrounds and fills follow the plots' order; the `hline-fill` series come after all others. | `_executeIterations`, `zoe`; probes |
| T139 | **The ids of the model** come from one `IdentityMap`: per kind and trimmed lower-cased title an ordinal (`line:#0`, `marker-value:s`, `label:s#0`, `label:12`, `hline-fill:h`, `fill:fill`, `background:bgcolor#0`), the title's blanks turned into `-`; two plots titled alike are keyed `title + callsite` but keep their title, so their ids differ by ordinal only. | `Coe`, `ov`; probes |
| T140 | **`display`** constants are symbols that `sr` turns into the names of their surfaces (`g_`: `"none"`, `"all"`, `"pane"`, `"data_window"`, `"status_line"`, `"price_scale"`, `"pine_screener"`); the model parses them back (`rR`, the tokens `pine_screener` and `~` naming no surface); the screener view shows a plot unless its display is a string other than `"all"` without `pine_screener`. | `T0`, `g_`, `rR`, `inScreener`; probes |
| T141 | **`ScreenResult`**: `plots` come from the screener view (every `cv` series, marker values and hline-fill endpoints included), each value read from the context's plots by its *title* when that title is unique among them, else from the model's points; `alerts` from the view; `labels` from `lastBarLabels(model, bars)` (labels with a non-blank text whose `x` is at or after the last bar: by time, or by index from `anchorTime`). | `pine-screen-host.ts:159-197`, `pine-last-labels.ts` |

### 4.12 Front-end parity (found in M2 phase 8)

Found by probes, by `tools/gen-phase8.mjs` and by `tools/type-fuzz.mjs`; the
snippets of each are in `pine-host/tests/phase8-cases.txt`.

| # | Trap | Source |
|---|---|---|
| T142 | **Names nothing declares** are left bare by the transformer; the sandbox that validates the generated program refuses it with `Undeclared identifier "x"` — no position, no `Failed to transpile` — whether or not the code runs, before the plot budget. What the generated program declares itself (functions, parameters, loop counters, the locals of IIFEs) passes there and fails at run time where it is out of scope (`x is not defined`): refused as not modelled, as is a name in a history offset, a default, an assignment's target or an argument of `T.new` (`?.new?.($.let.foo)`: undefined, accepted). `true := x` fails in the JavaScript parser first (`Assigning to rvalue (4:0)`, a position of the generated code): refused before any name is looked up. | `f2` in the bundle; probes |
| T143 | **Gone (M7).** A field of a past or of what a call gives is a function's value like any other. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T144 | **Gone (M7).** Each loop with a value has a variable of its own. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T145 | **Points past the last bar.** A plot whose offset is positive has points after the last bar; `placeFuturePlots` gives them the times of the exchange's next sessions, which the worker reads from the host (`calendar`), running the script again. Done in M4 (T194): the Rust host asks for the calendar when it makes the model. | `pine-worker.ts:79-108`; probe |
| T146 | **Inputs.** A constant default is written into the call by the analysis (`inlineDefval`), the call's id is `in_N` (sites in source order, an input inside a specialised function once per copy); typed inputs evaluate their arguments once and keep them (`_inputOptionsCache`), `input()` and `input.source()` every bar; `input.color` sends the opacity through whole percents (`#AA` → `#AB`); `active` is evaluated last and recorded per id (`stockInputActivity` → `inputs[].pineActive` of the model). An input in the branch a constant `?:` never takes has no site. `input.*` calls are effects for dead code and keep what their arguments read. | `ax`, `$i`, `Fs`, `d0`, `pine-worker-build.ts:397-430`; probes |
| T147 | **Gone (M7).** `syminfo.*[k]`, `timeframe.*[k]` and `timenow[k]` are the value from bar `k` on. `barstate.*[k]` and `session.is*[k]` are recorded by the script's body on every bar; in a function they are the past of a variable at its start (`blocks.rs`, `Pasts`). | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T148 | **Variables named like built-ins.** The code generator renames a variable named like a namespace or an output (`line`, `size`, `position`, `color`, `plot`, …: `Y0`) wherever the name stands *alone*. A member (`position.top_right`, `label.new(…)`) and a call (`plot(…)`) keep the built-in's meaning everywhere, also where the variable is in scope, whether it is declared before or after, in a function, a block or at the script's level: `position = x * 2` in a function beside `position.top_left`, `label = label.new(…)`, `color = color.red` are all fine. So a field or a method of an object in such a variable is not reached (`position.x` is `undefined`, `map.push(x)` "not a function"): refused. The name alone out of the variable's scope is `Undeclared identifier "dayofweek_$0"`: refused. The transformer resolves a price series' name to neither the variable nor the series before its declaration or outside its scope (`x = close[1]` before `close = 5` is `undefined`; `plot(close)` beside a function's own `close` is `Undeclared identifier "close"`): refused. Declaring a name twice in one scope is a syntax error of the generated program (refused). | `renameConflictingVariables`, `renameVariableRefsInAST`; `phase8-cases.txt` "names", `m3b-cases.txt` "names" |
| T149 | **`dayofmonth`, `hour`, … are helper objects** like `time`: read as `x.__value`, a series over the open times in `syminfo.timezone` (an unknown zone is UTC there); `hour(time, zone)` is `hour.any(…)`, hoisted, na for a na time *before* the zone is looked at, an empty zone the symbol's. `time_tradingday` is a plain series: midnight UTC of the close's local date. Wherever the name stands alone it is `$.get(time.__value, 0)`, a number, also where another series stays an object (T61, T65, T74): an IIFE's `return`, the value of a function's branch and its operators, a switch's discriminant, a tuple's element. | `ha`, `Ll`; probes |
| T150 | **`timeframe.change(tf)`** keeps the open time of the bar its call last *ran* on, per site and path (it shares `ta`'s site numbers), and compares the periods the two times fall in: periods of days and longer count from January 1 (`D`), the year's first Monday (`W`), January (`M`) in the symbol's time zone; shorter ones from midnight UTC. Without an argument the site's key becomes the timeframe (an error): refused. | `Ix.change`, `ix`, `Jp`; probes |
| T151 | **`timestamp()`**: a date string without a zone is UTC (`YYYY-MM-DDTHH:MMZ` is NaN in v6), read by V8's lenient `Date.parse`; parts are wall time in the zone (`UTC+0530` allowed here, not in `hour()`), na parts are 0, months and days carry over, dates before October 15, 1582 are Julian, before 1900 the zone's standard offset applies, a wall time that occurs twice is the later; a bad zone is RE10133. Evaluated in place. | `pine-timestamp.ts`; `tools/timestamp-vectors.mjs` |
| T152 | **`display` arithmetic**: `display.all - display.status_line` is `display.__minus(…)` on symbols, one per set of places, turned into the text `g_` where a plot takes it (`paneprice_scaledata_windowpine_screener~`: `~` marks a set that is not a plain sum). A symbol beside anything else throws `Cannot convert a Symbol value to a number`. | `pine-display.ts`; probes |
| T153 | **`plot()`'s arguments are bound at run time** like the markers' (T129): an else-less if-expression (`null`) as the series ends the binding, and the title written after it is lost. The options are the first call's, the title every call's: a title that changes starts another plot. `force_overlay` labels come after the others (`__labels_overlay__`). | `da.any`; probes |
| T154 | **`once` with a condition** is `if (!done) { if (test) { done := true; … } }`: the condition is evaluated on every bar until it holds. | probe |
| T155 | **A number as `str.tostring`'s format** has no characters to walk: the value is rounded to an integer (`str.tostring(1.6, 2)` is `"2"`), 0 and na give the plain text. | `ju`; type fuzzer |
| T156 | **Imports come first**: the worker fetches the libraries before it parses the script, so not even a syntax error precedes them (§1.17.1). | type fuzzer |
| T157 | **`indicator(calc_bars_count = n)`** runs the last n bars only: `bar_index` starts at 0 there, the model's `anchorTime` is the first of them. The setting itself is reported as an input. | `pine-declaration.ts:52-82`; probes |
| T158 | **`math.random(min, max, seed)`** is Java's 48-bit generator, one per site and path, seeded by the first call, two draws a number, committed once a bar; without a seed `Math.random()` (refused at run time). It is an effect for dead code. `math.round_to_mintick` judges a half on the exact binary value against the tick's decimal text. | `lH`, `oH`, `fH`, `mH`; probes |
| T159 | **`dividends.future_*`, `earnings.future_*`** look like constants of their namespaces but read the next event (an `events` read). Done in M4 (T206; `DESIGN-M3.md` §M16). | type fuzzer |
| T160 | **`prepare`** fails only on a type error; any other error of the transpilation leaves it the default settings and no inputs, with the title and `overlay` found by scanning the text; an error of the sandbox does not show there. | `ple`, `hR`; probes |
| T161 | **Functions passing on a tuple** (`f(x) => ta.kc(x, 3, 2)`, `g(x) => f(x)`, a branch's `ta.bb(…)`): the built-in's `[[a, b, c]]` or the inner `$.call(…)` is returned as is. | probes |
| T162 | **`ta.pivot_point_levels`** keeps the finished period and the running one per site; a period starts on the bar whose anchor is `true` and includes it; `"Woodie"` uses the new period's open. Its error texts carry the source line. | `OG`, `H6`; probes |
| T163 | **`for … in` pruning (T51) in full**: only loops of the script body over an array declared once with `array.new*`/`array.from` that never escapes; the statements `a.push(x)`, `a.pop()`, `a.set(i, x)` of names and literals (or a one-line function doing just that), directly in the loop or in its `if` blocks, when nothing reads the array after the header; the statement then sits in an `if (false)`, its arguments still checked. | `pine-loop-writes.ts`; probes |
| T164 | **`na(lb)` is true for a deleted label** (`_deleted`), as for na; `nz`, `==` and the array methods see the object. The label functions and methods take a label from a field (`t.l.set_y(3)`: `$.drawingOrNa`) or an array (`ls.get(0).set_text("z")`: a plain call, a TypeError on na, refused at run time; `array.get(ls, 0).delete()` is `?.`). In `for l in ls` the variable is a plain JavaScript name: `l.delete()` and `l.copy()` are plain calls too, while `l.set_x(v)` goes through `$.drawingOrNa` (fuzzer `seed 8` scripts 495 and 743). `array.new_label(n)` holds `null`, not NaN: seen in the trace only (fuzzer `seed 8` script 2). | `na.any`; probes |
| T165 | **A bool where a number is declared** (`int i = close > 0`, `i := close > open`, `f(int x)` called with one: errors in Pine) is accepted by the checks and stays `true` at run time: `array[true]` is a property (undefined; a write goes nowhere), `count === true` never holds (the first value of `ta.ema`/`ta.rma`/`ta.macd`), `Number.isInteger(true)` is false (`matrix.add_row`), `Array(true)` has one element (`str.repeat`), `year(true)` is na. The variable keeps the type bool, so that what takes a number refuses it (`kept`, `lower.rs`); arithmetic, conditions and plots take it as before. | `type-fuzz.mjs` seed 21; probes |
| T166 | **What a function may end in**: a string, a colour, a map, a matrix or an array from any branch, loop or switch (the type checker's view of such calls is the ported one); a call as a branch's value has its arguments written as anywhere else (only operators outside a call leave series objects, T74); a label function or method without a value (`l.set_x(v)`, `label.delete(l)`, also ending a loop or a switch arm) gives `undefined`, na for the caller. A collection method on such a call (`f(x).sum()`) is a plain call without the na check: a TypeError on na, refused at run time. A method of the script whose name is no built-in member (`BUILTIN_METHOD_NAMES`) is called on any receiver: arrays, maps, matrices, labels (`own_method`). | `ExpressionTransformer.ts:2075-2260`; probes |
| T167 | **The history of a call is the call's value on the bars before**, whatever it gives: `label.new(…)[1]`, `str.tostring(x)[1]`, `color.new(…)[1]`, `array.from(…)[1]`, `T.new(…)[1]`, `f(x)[1]` of any of them, in a branch, a loop or a function too. The records of such histories are flagged (`$.param(x, undefined, 'pN', true)`) and keep objects, strings and `null` as they keep numbers. Until engine `65b48543` (2026-12-22) an object went through unrecorded and `[1]` was the object just made; Rust followed and changed with it. Two forms still go through: the history of a field of a `var` object (`$.param(obj.f)`, no flag) and an argument `$.param(x, n)` of a JavaScript local, where an object is itself. | `Context.param`, `Context.get`, `pine-execution-build.ts`; `phase8-cases.txt` "T167"; `gen-history.mjs` |
| T168 | **A window as long as a time** (`ta.linreg(close, time, 0)`: accepted) is `new Array(n)` in JavaScript, `Invalid array length` past 2^32 - 1, minutes and gigabytes below. The rings of `ta.linreg` and `ta.rci` and the weights of `ta.alma` are refused past 4,194,304 values (`LONGEST`, `pine-std/src/ta.rs`): an allocation that fails ends the host, for the release build aborts on a panic. | `type-fuzz.mjs` seed 23 |
| T169 | **Gone (M7).** See §1.10.1. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T170 | **Objects under operators** go through their text (`plot(close) + 33` is `"[object Object]33"`, an array `"[1, 2]33"`), `plot(lb)` takes the label's own style: refused (`object_operand`). | `type-fuzz.mjs` seed 25; 330 probes |
| T171 | **The body of a `for … in` statement has no scope of its own**: the transformer opens none for it, so its variables are the enclosing block's (`$.let.glb1_w`, `fn1_w`), where a `for … to` has `for2_w`. Two such loops that declare one name share its history (`w[1]` in the second loop reads what the first wrote last), a `var` in the second keeps the first's value, and so does a declaration of the name behind them. Since M7 Rust gives each loop its own (T261). | L3 of `gen-m3b.mjs` seed 9003 scripts 18, 52, 54; `phase8-cases.txt` "for in" |
| T172 | **Gone (`931fda97`)**: the target of an assignment keeps the frame. **A function may lose its frame.** The dead-code pass drops `const $$ = $.peekCtx()` when it finds no use of `$$`, and the target of an assignment is none for it: `f() => ⏎ h = 0.0 ⏎ h := g() ⏎ bar_index` keeps `$.set($$.let.fn1_h, $.call(g, …))` for the call and loses both declarations. The whole script then ends with `Undeclared identifier "$$"` (the sandbox), or `$$ is not defined` where the line runs. It takes a function without parameters that reads no variable of its own and hoists no argument; also in the slice of a request (DESIGN-M3.md §M1.5), which has fewer statements. An error of the engine, not of Pine: refused, on the chart and in a slice. M2 gave values. | probes; `gen-m3b.mjs` seed 9302 script 467; `pine-host/tests/m3a.rs` |
| T173 | **Gone (`931fda97`)**: such a call goes through `$.call` like any other, once for every time the bound is read. **A user function in the bounds of a `for` has no call path.** The header is written `$.get(f, 0)(x)`, not `$.call(f, "_fn0", …)` (as T85 for `int`), so `f` runs in the frame of its caller: `var`s, histories and `ta` states of every such call of `f` on a path are the same ones (`for i = 0 to count(1) % 3` twice counts on), while a call anywhere else has its own. Its parameters are kept by place (`$argument_0`): they write over the caller's own, `f(x) => ⏎ for i = 0 to int(half(6)) … ⏎ s + x` adds 6 and not `x`. And a function that makes a request gives a promise there. In a loop used as a value, or anywhere in an IIFE, the header is written as elsewhere. Shared in Rust; refused: arguments over a caller's arguments, or over another function's whose history is read; a request; one function for two types. M2 gave every call its own frame. | `grid-m3.mjs position`; `phase8-cases.txt` "bounds"; `gen-scopes.mjs` |
| T174 | **A function with a typed parameter, and a method, need what they read though nothing calls them.** The text sets a property of each (`f.__pineParamTypes__ = {"v": "float"}` where any parameter has a type, `$M_f.__pineMethod__ = true`), an effect that names the function: the dead-code pass keeps it, and with it every global statement its live statements read, transitively. `x = a.get(bar_index) ⏎ f(float v) => v + x ⏎ plot(close)` ends with `Index 1 is out of bounds …`; with `f(v) => v + x`, or where `f` does not read `x`, or reads it into a variable nothing reads, it does not. In the slice of a request too, for the functions declared ahead of it. Rust compiles the functions nothing calls for the sandbox's errors (T143); a marked one now stays in the program (`Function::marked`) and counts as called for the dead-code pass only. One that cannot be compiled: the script is refused where a variable it names may depend on something that fails. | matrix of 26 scripts (`m3c-cases.txt` "a marked function"); `pine-sema/tests/m3c.rs` |

### 4.13 Drawings and the rest of the core (found in M4)

Found by probes, by `tools/gen-m4a.mjs` and by `tools/grid-m4a.mjs`; the
snippets are in `pine-host/tests/m4a-cases.txt`.

| # | Trap | Source |
|---|---|---|
| T175 | **On requested bars nothing is drawn**: `new`, `copy`, `delete`, `set_…` of every drawing give `null` without looking at their arguments; getters, `get_price`, `.all` and `chart.point.*` run. | `Me`; probes |
| T176 | **A method of a na drawing** goes through `$.drawingOrNa(x)`, a proxy whose every method gives NaN (`get_text`, `get_tooltip` `""`); `delete` and `copy` are `$.get(x, 0)?.delete?.()`; on `false` (what an `if` without `else` leaves) a method gives `undefined` and the function form NaN. A plain call (`a.get(0).delete()`, `x.copy()` of a loop's local) is a TypeError on na. | probes; grid "methods" |
| T177 | **Gone (M7).** The setters of a box take named arguments. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T178 | **Gone (M7).** A block's variable as a named argument is itself. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T179 | **Gone (M7).** See §1.10.1. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T180 | **Collected and deleted are not the same**: §1.12.2a. `na(x)` is true for either, of every kind of drawing, **tables too**: a table that was deleted, or whose place another took. (Until M4 `na(t)` of such a table was false in Rust.) | probes |
| T181 | **The history of a hoisted call is the call**: `line.new(…)[1].delete()`, `label.new(…)[1].delete()`, `array.get(ls, 0)[1].delete()` delete the drawing just made, not the one of the bar before: `$.get(temp, 1)` of a value that is no series is the value. Of `f()[1]`, `l.copy()[1]`, `ls.get(0)[1]` there is a record. | probes |
| T182 | **Gone (M7).** See T21. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T183 | **`x = polyline.all` twice in a scope** (of polylines alone): the plain declarations that are never assigned again share the first one's array, `y = polyline.all` after another polyline was made does not hold it. Written in place, or of another kind, each reads the list anew. | `pine-request-rules.ts`; probes |
| T184 | **Places too far**: of a box alone, with `xloc.bar_index`: more than 500 bars ahead is RE10020, more than 10,000 back RE10026 (both with the source line, from the constructor and the setters); lines and labels go anywhere. `l.get_price(x)` needs `xloc.bar_index` (RE10119). | probes |
| T185 | **`chart.point.*` runs where it stands** and is an effect for dead code; a field of a na point says `Cannot access the 'price' field of an undefined object. The object is 'na'.` (no type's name); a requested point is not copied. A `polyline` copies its points. | probes |
| T186 | **`array.slice()` is a view** (a proxy, `_j`): reads and writes go to the array, `push`, `insert`, `pop`, `clear` … change its length too, in every array above. A slice keeps its place by index: an array that got shorter makes every function of the slice fail with `Slice is out of bounds of the parent array.` (`stockCheckArrayView`) — but not `for … in`, `str.tostring()` or `str.format()`, which read na there. The start must name an element (`slice(3, 3)` of three fails, `slice(2, 2)` is empty), na counts as left out. A requested slice is an array of its own. | `xj`, `_j`; probes |
| T187 | **`str.match()` is JavaScript's `RegExp`** without flags: annex B (`{` and `]` alone, octal escapes, `\k` a letter), a group is undefined again on every turn, a turn that takes nothing ends the loop; units of UTF-16. An invalid pattern ends the script with V8's words (refused). | probes; 4,500 random patterns |
| T188 | **Which of `ta`'s variables are hoisted.** `ta.vwap` in an argument's expression is `ta.vwap()` in place, with the one state all such places share; as an argument itself it is hoisted out of every block and function with a state of its own (T113); inside a *nested* operand of an argument (`(ta.vwap - 1) * 2`, `close - (ta.vwap - 1)`, `a - b + ta.nvi` for its first two) it is walked twice and becomes a call like any other: hoisted ahead of its statement, in its block and function, with a state of its own there. A shared state that is only read behind a condition misses the bars between, one of its own does not: the values differ. `ta.nvi[k]` is a record of a hoisted one (`$.param(ta.nvi("_ta0"), undefined, 'p1', true)`), where an argument itself goes, also out of the header of a loop. | `order.rs`; 1,800 random scripts |
| T189 | **Gone (M7).** See T61. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T190 | **Three ways to call a method of a collection in a field.** `$.stockCollectionReceiver(o.v, "array", …)` where `o` is typed by name (T91) *or an annotated parameter in its function* (`f(I x) => x.v.size()`; not `this`): na is RE10052, `size` of a na map 0. `x.v.size()` plain where `x` is a JavaScript name, the variable of `for … in` or a local of an IIFE, and on what a method or a function gives (`a.get(0).v.size()`, `f().v.size()`): a field left out is `Cannot read properties of undefined (reading 'size')`, one set to na `x.v.size is not a function`. `o.v?.size?.()` everywhere else, for a field of a field (`o.p.v.size()`), for a history (`o[1].v.size()`), and where the way there has a `?.` already (`a.get(0).v.size()` of an array the transformer has no type of, `T.new(…).v`, `o.copy().v`): nothing at all on na. The same holds for `copy()` of a drawing in a field; its `delete()` always is `?.`. Until M4 the Rust engine used the last way for the first two: it went on where JavaScript stops, and gave na for 0. A method on a history of a name (`a[1].size()`) is checked in an expression and `?.` as a statement. | `stockCollectionMethod`; grid "field" |
| T191 | **`matrix.eigenvalues()` of a matrix that is not symmetric** may never end: `hqr2` has no limit (`[[c, -s, 0], [s, c, -s], [0, s, c]]`, and values whose squares overflow). The Rust engine gives up after 100,000 rounds. A symmetric one (within `5n²ε`) goes another way, which ends with `matrix eigenvalue decomposition did not converge.` | `pine-matrix.ts`; 4,100 random matrices |
| T192 | **An overloaded method loses its frame**: `x.m()` of a name with overloads is `$.call($M_m$overload1, "_fn0", …)`, no `["_fn0", frame]`, so an error in it names the place of the next call around, or none. The function form keeps it. | probes |
| T193 | **`plotcandle` and `plotbar`** take the four prices as they come: a high below the low stays one, na stays na, a price left out is 0 in the model (`s[0] ?? 0`); the bars before `show_last` are holes. | `cv`; grid "outputs" |
| T194 | **Points past the last bar** (T145) take the opens of the next sessions after the last bar, by the calendar of the years they fall in; a year that cannot be read is empty; where the calendar gives nothing the length of a candle is added on. | `placeFuturePlots`, `next_open`; probes |
| T195 | **`str.format_time()` in a zone of `Intl`**: the short and long names (`z`) are the bundle's own list (`RQ`), with daylight time by a rule that asks `Intl` for the long name; `EST`, `HST`, `MST` and `ROC` are no zones there; names count by their case. | `O_`, `bT`; probes |
| T196 | **`syminfo.prefix(t)`, `syminfo.ticker(t)`** are of the ticker without its settings and price chart, split at the first colon; without one both are `""`. `aggressor_side` is a series, `bid` and `ask` are numbers: na all. | `RE`; probes |
| T197 | **Gone (M7).** No variable holds `undefined` any more: a block that runs no branch gives na, `nz(x, y)` is the function everywhere. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T198 | **A field of a field of a call as an argument runs the call twice**: `plot(a.pop().p.v)` is `plot.param(a.pop().p)` and `plot.param(a.pop().p.v)`, two records, and takes two elements; `f().p.v` calls `f` twice with one key. In an operator (`a.pop().p.v + 1`), a declaration or a method's argument it runs once, and a field of the call itself does everywhere. Since M7 Rust runs it once (T262). | probes |

### 4.14 Requests of data (found in M4, second part)

Read in `web/src/pine-requests.ts` and probed; described as a whole in `DESIGN-M3.md` §M16. The
snippets are in `pine-host/tests/m4b-cases.txt`.

| # | Trap | Source |
|---|---|---|
| T199 | **A dataset nobody has read is na, and the script goes on.** What it asks for because of that na is read too; its errors, logs and drawings of that pass count for nothing; then it starts again from the first bar. A script whose data are converted into another currency runs three times. | `requestDataset`, `discover`; "asked for what was na", "three passes", "an error in the first pass alone" |
| T200 | **The limit knows no places for these.** `request.financial("X", "A", "FQ")` twice in one function on one call path, or twice in the script's body, is one request, whatever stands between them; the same in two functions is two. For the prices it is the other way round (`DESIGN-M3.md` §M5.4). | `series`, `context.peekId()`; "the limit", grid "order limit" |
| T201 | **On a bar still forming** (the last of a requested week or month) a dataset that no finished bar asked for ends the script, as R46; but the chart's bars and those of all requests count together, and in the order they run: the same script passes or not by which of two lines comes first. | `eventsSeen`; "forming bar meets …" |
| T202 | **Status 404 is looked at where a request ignores unknown symbols, wherever on its bars it was raised**: `request.security("TWSE:2317", "D", request.security("TWSE:9999", "D", close), ignore_invalid_symbol = true)` is na, and so is one of a dataset that does not exist. Until this part the Rust engine stopped the script. | `security` in the bundle, `ct?.status!==404`; "404 inside a request that ignores" |
| T203 | **R53 for the calendar too**: whatever makes the script start again (a year of the calendar for `time("W")` or a plot moved ahead, data, a wider window) starts it with the objects of kept requests as the pass before left them. `o = request.security(t, "60", T.new(close))`, `o.f += 1` beside `time("W")` is one more than without. Until this part the Rust engine gave the value of one pass. Now it refuses a script that has written into such an object by the end of a pass (`Captured::digest`), and no other: before, any object beside a second pass for a window was refused. | `pine-request-reuse.ts`; "objects over calendar passes" |
| T204 | **A rate that prices need is read at once**, and with it any `request.currency_rate()` of the same pair: `a = request.currency_rate("TWD", "USD")` ahead of the script's first `request.security(…, currency = "USD")` is na on the first bar and right from the second on, for good: nothing is left to read, so the script does not start again. With the two lines the other way round it is right everywhere. | `stockPriceSource`; "other currency and a rate" |
| T205 | **In a second pass the limit counts less**: what a kept request asked for on its bars is not counted again. Rust refuses a script that meets the limit in such a pass with requests in requests. | `keptRequest`; `count_once` |
| T206 | **`dividends.future_amount[1]` is no history but a member of a number**, `undefined` (na where an argument), like `syminfo.mintick[1]` (T147); the dataset is read all the same. | probe; grid "place" |
| T207 | **The field of a call is cut at its front once**: `dividends_`, `earnings_`, `splits_`, in whichever call; `request.dividends(s, "splits_net")` is `net`. An empty field or na is the default, for `request.financial()` `actual`. A symbol that is empty is the ticker of the bars with its settings (`={"adjustment":…}`), which the site knows none of. | `series` |
| T208 | **`toFixed(8)`** of a ratio on weeks and months: the exact binary value, a tie away from zero (`0.001953125` → `0.00195313`); Rust's `{:.8}` rounds a tie to even. | `to_eight_decimals` |
| T209 | **Two values of one time**: of the plain values the last in the answer's order counts (the sort is stable); of an event's line too, but by the time it was moved to, so an event may hide one of another day. | `eventTimeline` |
| T210 | **A rate is of the bar's opening**, that instant included; the other data are of the bar's close, that excluded. | `valueAt`: `openTime+1` against `closeTime` |
| T211 | **`request.*` in the condition of a `while`** is made at every test where it stands, its arguments too; in the bounds of a `for` it is hoisted, and the header is then written like any expression (T85). | dump |
| T212 | **`request.seed()` is gone before the parser runs**: columns behind it on its line are of the new text (the frames of errors, the ids by place), its own errors come before a syntax error, also as the answer of `prepare`. A comment and a text are left alone. The host is asked once for a series, for one that fails too. | `pine-seed.ts` |
| T213 | **The first bar of a chart with a `calc_bars_count`** gets a value of `FUND:` with gaps on, and the last dividend with gaps on on months; without one a dividend only of the month before. | `stockMergeGaps`, `valueAt` |
| T214 | **A time the calendar does not know yet is na for a pass too**: `if na(time("W"))` ahead of a request of data asks for them. The Rust engine reads the calendar where it needs it, except in a script that asks for data (`Program::data`): there it goes through the same passes. So `if na(time("W"))` ahead of a request of prices, in a script without data, still reads bars in JavaScript that Rust does not; no value differs. | `createPineClock`, `waiting`; grid "order … week" |

### 4.15 Strategies (found in M5)

Read in the server's bundle and probed (`tmp/rust-handover/m5` has the probes); described as a whole in §1.16. The
snippets are in `pine-host/tests/m5-cases.txt`.

| # | Trap | Source |
|---|---|---|
| T215 | **`strategy.equity[1]` is recorded by the script's body on every bar**, wherever it stands, as `ta.nvi[1]` is (T188): in a function or a block that does not run on a bar it still has that bar's value. An argument of `ta.*` that is the getter itself is a bare number: `ta.sma(strategy.equity, 3)` in a block has no earlier bars to begin with. `f() => strategy.equity` returns the getter, a function (T86), refused. | `strategy.param`, `Record`; "histories in blocks" |
| T216 | **`strategy.closedtrades` and `strategy.opentrades` are objects** with a `valueOf`: they add, compare, plot and count loops as numbers. But a `switch` over one never matches; `str.tostring(x, "0.0")` prints `12`, `str.format("{0,number,0.0}", x)` and `log.info("{0}", x)` too, without a separator of thousands; `array.push`, `map.put`, `int()`, `ta.sma(x, 3)` of a variable that holds one are errors or something else; as the size or a price of an order (`strategy.entry("L", strategy.long, strategy.closedtrades)`) it counts as left out, as the width of a line as 1, `ta.valuewhen(c, x, n)` with one for `n` gives `undefined`. A variable, a parameter, a history of a variable keep the object; an argument that is any other expression, a history of the member and what a function gives inside an argument are numbers (`tmp/rust-handover/m5/texts.mjs` has the table). Before the first bar of a history there is a na, a number: `NaN%`. In Rust the type of the expression knows (`Ty::Trades`), or that it may be either (`TradesOrInt`, `TradesOrFloat`), and what tells them apart is then refused. | `K0`, `$.param`; "counts of trades …" |
| T217 | **`strategy(max_labels_count = 3)` keeps 50 labels**, and the lines, boxes and polylines theirs: the drawings ask `context.indicator`, which a strategy does not have. The checks of the values do run (1 to 500, polylines 1 to 100). | `_enforceMaxCount`; "limits of drawings" |
| T218 | **`request.currency_rate("USD", strategy.account_currency)` asks for the declared currency**, `NONE` where `strategy()` names none (an unknown symbol then), for tickers of Taiwan; `x = strategy.account_currency` and then `x` for the account's own, the symbol's. | `stockRequestAccountCurrency`; "declared currency" |
| T219 | **`strategy.exit()` takes a number of the plots' ids**: a `plot()` behind it is `#1`, not `#0`. No other order does. | `NE` in the bundle; every case with an exit |
| T220 | **Every `strategy.*`, a read too, is an effect to the engine**: nothing removes a statement that has one, and a request's slice keeps `strategy()` and every order it meets on the way. The bars of a request have an account and orders of their own, filled at their prices. | `hasEffects`; "orders in a request" |
| T221 | **A calculation on a fill leaves more behind than it takes back** (§1.16.6): the state of `ta.cum()` in `if strategy.position_size > 0` has that bar though the last calculation of the bar did not reach it; a log is printed by each; `label.delete(old)` stays done; a `linefill.new()` of two lines that have one gives that one again and takes it away with the calculation. | `_restoreVarState`, `rollbackDrawings`; grids "again", "ta" |
| T222 | **The finer bars of `use_bar_magnifier` are not put on ticks**, the bar is: `wo(price, mintick)` gets a number where it looks for `mintick` in an object. One finer price off the symbol's ticks at the bar's high or low, and the bar goes its plain way. | `nV`; "finer bars off the ticks" |
| T223 | **`pyramiding` is 1 without a value, but the properties of the model say 0.** | `hK`, the list of `strategy()`; every model |
| T224 | **`strategy.close("L", true)` in version 6** passes the checks when the value's type is only known at run time (`na`, a number): 「Pine v6 的 strategy.close() 不接受位置 when 參數」 ends the script on the bar that gets there. | `dQ`; "close by its place" |
| T225 | **A na text is no missing one**: with `comment = na` the trade's comment prints `NaN`, though its mark on the chart has the id; with `comment = ""` both have the id. `strategy.exit("X", na, …)` and `from_entry = ""` are for every entry. An order may have the id na. | `Al`, `??`; "na texts" |
| T226 | **Gone (M7).** A built-in value itself as a request's operand is read. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T227 | **The money is rounded in places**: a fee of per cent to ten significant digits, twice (the contract's, then the order's); an average to ten, half away from zero on the decimal digits; parts of a fixed fee too. The balance is summed anew from the closed trades at every fill, not carried on. | `Gu`, `b0`, `tm`, `AS`; `price.rs` tests |
| T228 | **An exit without an entry to belong to is cancelled where it meets the bar**, not where it is placed: `strategy.exit("X", "L", …)` on the bar of `strategy.entry("L", …, limit = …)` waits as long as that entry waits. | `Em`; "exit ahead of its entry" |
| T229 | **`pyramiding` is no limit of what is open**: with 1, two entries of different ids placed on one bar (or two that wait with a limit) are both filled. Only the trades open when an entry is placed count, those that this bar's orders at the market will open do not, though they decide whether it adds or reverses. | `oQ`; "pyramiding counts what this bar has ordered" |
| T230 | **Gone (M7).** A built-in value itself as an offset is its number. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |

---

### 4.16 Libraries and the rest (found in M6)

| # | Trap | How found |
|---|---|---|
| T231 | **A call through an alias has no place**: the linker makes the callee anew, so a runtime error inside `alias.f(…)` names the function's own line but not the call's, where one of the script's functions names both. `Front::placeless`. Nor has a method of what such a call gives, `alias.f(…).m(…)`, `alias.T.new(…).m(…)`. | probe |
| T232 | **The settings are the script's alone**: `prepare` looks at the text without its libraries, so a `calc_bars_count`, a timeframe or an input that a library's name would decide is what the script says of itself; a library that does not compile leaves them as they are. The title is in the text. What a method belongs to is not asked then (M7): it may be a library's. | `prepare` of every tool |
| T233 | **Gone (M7).** See T143. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T234 | **A request in the condition of a `while` has its operand in the call**, not in a temporary: the pass that clears a slice looks for `const pN = …` and does not find it, so everything ahead of the loop runs on the requested bars, a second `request.footprint()` too; nor is a closed operand taken out (`projectPineRequestCapture` meets it twice, by `arguments` and by `args`). `<`, `<=`, `>`, `>=` in it are JavaScript's own there, which makes a comparison an operand that keeps no state. So of a loop that is a statement, of `v := while …`, of the branches of an `if` and of the `switch` a function returns. Since M7 `v = while …` and a loop within a value are such statements too (§1.10.1); before, the request of a value was made once ahead of its loop. That `var v = while …` sets the flag of the `if` around it does not make the request one its own slice needs. | gen-m6 seed 61001 script 289 |
| T235 | **A request in a function of a library is marked** (`/\$\d+\$/` in the function's name): it counts in the limit of 40 by its call path, whatever its operand; and with `calc_bars_count`, made on the chart's own bars within a request, it reads the chart's whole history, where a function of the script gets its own window. A method of a library is not marked. | `pine-unused.ts`, probe |
| T236 | **`t.r[1].up_price()`** of a field `r` that is a row (or a footprint) finds no method on the history of a field and gives `undefined`; with `x = t.r` first, `x[1].up_price()` works. Refused. | probe |
| T237 | **Gone (M7).** See T84; the slice of a request in a last `switch` is that of the statements it is written as. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T238 | **`barstate.*[k]` and `session.is*[k]` in a block of the script's body** are recorded by the body on every bar (as T188, T215), not when the block runs. Wrong in Rust before. | corpus |
| T239 | **Gone (M7).** See T84. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T240 | **Gone (M7).** See T62; an assignment to a field gives what it sets, in a block with a value as at a function's end. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T241 | **A candle without a price is left out of the scene**, and with `show_last` it still counts as one. | corpus |
| T242 | **Gone (M7).** See T147. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T243 | **The outputs in a function count though nothing calls it**: `f() => plot(open)` takes the id `#0`, and the script's first plot is `#1`; `plotshape#N` and its like alike. | grid-m6 `limits-itself-plotin` |
| T244 | **An enum named like a built-in namespace** (`enum order`, `enum position`, `enum display`) is read from that namespace: `k == order.a` is false, `ta.a` an error of its own. A type named `ta`, `math`, `plot` or `Type`, or like a price, stops the script. Refused; a type named `order` or `session` works. | grid-m6 `names`, all 103 names of the context |
| T245 | **A name alone in a tuple** (`[foo, 1]`, `[h, 1]` with a function `h`) is `$.let.foo`: `undefined`, no error, where anywhere else the sandbox stops the script. Refused. | grid-m6 `values-function-tuple` |
| T246 | **Gone (M7).** `(1).m()` calls the method. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T247 | **A method of another type than its receiver is declared with is not called**: `method m(int x)` on a `float v` (a variable, a parameter or a field with a written type) stays `$.get(v, 0)?.m?.()`, `undefined`. Without a written type (`v = close * 2`) it is called, and an `int` goes to a method of `float`. Refused; Rust called it before. | type-fuzz of gen-m6 seed 63201 script 1070 |
| T248 | **`close[i[0]]` of a loop's variable** (or any other JavaScript variable) as the whole offset is a record of its own (`$.param(i, 0, 'p1')`): `i`, where `i[0]` as a value is `undefined`; `close[i[1]]` is the one of the pass before. Refused; Rust read `close[0]` before. | type-fuzz of gen-m6 seed 63202 script 1183 |
| T249 | **Gone (M7).** See T84. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |
| T250 | **`str.tostring(x, format)` with an object for the format**, or of an array of the script's objects with one: JavaScript prints `undefined0` and the objects as JSON; refused. | type-fuzz of gen-phase5 seed 63301 script 1079 |
| T251 | **An array of ints takes a text** (`array.set(a, 0, "x")`, a colour): the check is `Number.isInteger(v) || isNaN(v)`, and `isNaN("x")` holds; an array of floats refuses it. Refused when it happens; Rust gave the error of the others before. | type-fuzz of gen-phase5 seed 63503 script 52 |
| T252 | **A positional argument behind a named one** in a `request.*`, an `input.*` or a rule of `strategy.risk` goes to the place it has without the named ones (`input.int(title = "x", 5)` is 5; `undefined` in Rust before). Refused; Pine does not allow it. | type-fuzz of gen-m5 seed 63502 script 1974 |
| T253 | **A name nobody declared, within the argument of a method in a declaration** (`q = a.get(foo + 1)`, `strategy.opentrades.profit(foo - 2)`), is `undefined`; the name alone, or the same call elsewhere, stops the script. Refused. | type-fuzz of gen-m5 seed 63306 |
| T254 | **`plot()` of a collection or an object** has no number, but with `color = na` the points are blue (`#2962ff`), not na. Refused. | type-fuzz of the corpus seed 63653 |
| T255 | **An undeclared name like `p10` or `temp_3`** is one the generated program has: no error, another value. Refused. | type-fuzz of gen-phase7 seed 63603 |
| T256 | **A function nobody calls is checked by the sandbox all the same**: `f(x) => x > 1 ? E.a : E.b[1]` of an enum ends the script (`Undeclared identifier "E"`). Refused where the history of such a member stands. | type-fuzz of the corpus seed 63653 |
| T257 | **`ta.valuewhen()`, `nz()` and `fixnan()` have the type of their source, or none**: of a source nobody can type (`a.get(0)`, `f(x) => x`) the checks know nothing and let `x and ta.valuewhen(c, a.get(0), 0)` or `not …` pass, where a table would say `series float`. Rust asked the table and ended such a script with a type error. | type-fuzz of gen-m5 seed 63902 script 72 |
| T258 | **`ta.median()` of a window with `0` and `-0`** gives the one its sorted list has kept: a value that leaves takes away the first equal one, so it depends on every window before. Refused when it happens; Rust sorted anew and could give the other sign. | gen-phase6 seed 63105 scripts 132 and 172 |
| T259 | **Which function a rule of the requests names**: those that ask are checked first, in the order written, then those that lead there as each pass over the functions finds them (`withRequests` is a `Set`), then the script's body. Of a script with two such errors Rust gave the one of the function written first. | gen-rules seed 64103 scripts 1522, 2058, 2473 |
| T260 | **Gone (M7).** See §1.10.1: no block is a tuple's value any more. | `testdata/pine-tv-taiwan-value-blocks-20261226.json`, `m7-cases.txt` |

### 4.17 Where the engines differ (M7)

Rare forms the JavaScript engine is left with. Rust follows Pine's rule unless it says so.

| # | Form | JavaScript | Rust |
|---|---|---|---|
| T261 | Two `for … in` loops that declare one name, or a loop and what follows it (T171) | They share the variable and its past; a `var` in a block and a later declaration of its name around it is `already declared` | Each has its own |
| T262 | A field of a field of a call as an argument, `plot(a.pop().p.v)` (T198) | The call is made twice | Once |
| T263 | `strategy.closedtrades` or `opentrades` itself: a variable or a function that holds it as the argument of `ta.*`; `a.push(strategy.closedtrades)`; either with a format of decimals in `str.tostring` | na; an error; the format is not looked at | The number; the format is applied |
| T264 | The past of an expression that holds `(o[1]).f`: `((o[1]).f + 1)[1]`; `o[1].f`, which is no Pine, there or set (`o[0].f += 2`); a field of what a call gives in the tuple of a request, `[f(x).v, close]` | `Undeclared identifier "o"` | The value, or refused |
| T265 | A request of a colour itself, `request.security(id, "W", color.red)` | na | The colour |
| T266 | Named arguments of `set_xloc` on what a call gives: `f().set_xloc(x = time, xloc = xloc.bar_time)`, of a label or a line | The drawing is lost | Moved |
| T267 | `a = if …` whose branches give `array.from(k, 1)` of integers behind statements, `a.join("\|")` | `4.0\|1.0` | `4\|1` |
| T268 | `chart.is_standard[1]` and its like in a function | false | The value from the second bar on |
| T269 | `label.new(…)[1].delete()` (an error of syntax on TradingView), `earnings.future_eps[1]` and the pasts of the other coming events, code no check of ours reads that TradingView would refuse | Runs | Refused (`not supported yet`), so the JavaScript engine takes the script |
| T270 | `var t = table.new(…)` that nothing reads (since `79a18c2e`) | No table | An empty one, as on TradingView: only `table.all` and the model tell, nothing is drawn |
| T271 | A request in the condition of a loop with a value, `v = while k < request.security(…)`, with an operand that the loop changes (T234) | Made anew at every test | Refused; so are the requests of a computed past in the conditions of an `else if` or a `switch` |
| T272 | A request asked for only on some bars, or once (`var x = request.security(…, f())`), of a function that ends in a call with a past, behind a statement that fails on the requested bars (`close[bar_index > 100 ? -1 : 0]`) | The function has a variable of its own at its end, the operand is no longer taken out of the script, what stands ahead runs, and the script stops | The operand alone runs |
| T273 | `c ? a : switch …`, `c ? a : if …` (CE10150 on TradingView) | A function called in place: no `var`, no past in it | As anywhere else |
| T274 | `request.splits(…) - (request.earnings(…) - 1)` as an argument: which data set is asked for first (since M4) | The one in parentheses | As written; the values are the same |
| T275 | `if strategy.closedtrades` (an int as a condition; not v6, TradingView refuses it) | Always holds | Holds above zero |
| T276 | An operation on `time[k]` with a computed `k`, as an argument: `nz(w[1], 5 - time[v % 6])`; `b -= (5 - time[math.abs(n) % 6])[1]` two `switch` deep, `b` from a tuple of a function that gives the global `n` | `Undeclared identifier "v"` (`time[v % 6]` alone and `5 - close[v % 6]` are right) | Right |
| T277 | `ta.cog(x, n)` with a length between 0 and 1 | -1 | na |

Rarities both engines take alike and not as Pine: of a parameter named `timenow`, `timenow[1]` is its value of now; what
stands ahead of a loop with a request in its condition runs on the requested bars, with its `runtime.error()`s (T234);
a `switch` finds a number equal within 1e-10, as `==` does.

The generators and the grid leave these forms out where they compare values (`gen-phase5`, `gen-phase6`, `gen-m5`,
`gen-scopes`; `getters` and `past` of `grid-m7`, `values` of `grid-m5`, `values` of `grid-m6`, `op_color`
and `mm_color` of `grid-m3`, `methods` of `grid-m4a`); each says so where it does.

## 5. Open questions

1. **Loop time-outs.** The JavaScript limit is 500 ms of wall clock per loop
   (T57). The Rust engine will be much faster, so a script that times out in
   JavaScript will finish in Rust, and an identical result is impossible for
   it. Proposal: keep a 500 ms deadline in Rust (as a safety net), and let the
   harness classify a JavaScript time-out as "not comparable". Needs the
   user's agreement, since the acceptance rule is "every stock identical".
   *Implemented that way in phase 3* (`LOOP_LIMIT` in `pine-vm/src/interp.rs`,
   `fuzz-phase23.mjs`). The speeds are not uniformly in Rust's favour: an
   endless loop appending to a string reaches the 40960 limit in JavaScript
   (ropes) long before 500 ms; the Rust `JsStr` copies on every `+` and keeps
   its UTF-16 length so that the same loop also reaches the limit first.
   Since M8 the clock is read when a loop begins, at every sixty-fourth turn and
   behind the loop (§2.12.2).
2. **The wall clock.** `timenow` and `pine-clock.ts`'s forecast read
   `Date.now()`. (`barstate.isconfirmed` does not in a static run: it is
   `!forming`, and the server removes forming bars, §1.2.) The host should
   pass `now` to both engines and captures should record it. *Implemented*:
   `request.now` of `execute`, else the time the message arrives.
3. **tzdata.** Which Node/ICU version runs in production (Docker image)?
   The Rust build must pin the same IANA data. *Implemented*: a table
   written from the `Intl` of a Node (`tools/zones.mjs`, rules 2024b);
   `--check` in the production image is still to be run.
4. **V8 `Math.pow/exp/log/hypot`** inside built-ins (not routed to Java): are
   they bit-identical to fdlibm, i.e. to a pure-Rust port? Needs a vector
   test like `tools/intel-libm-vectors.mjs`.
5. **Which built-ins first.** About 60 for MuPan V2.8; the full list of
   built-ins the user's rules call should be extracted (from the syntax trees,
   locally) to order phase 6 and the M3/M4 work.
6. **Recursion.** Pine forbids it; it is not known whether the site rejects
   it before run time or PineTS runs it (paths growing with depth). A probe
   decides what the Rust front end does.
7. **Fractional `ta` lengths** reach float-indexed arrays (`values[1.5]` →
   `undefined`) in several built-ins; the exact results need probing per
   built-in before deciding whether sema can reject them (it cannot if the
   JavaScript engine accepts them).
8. **`str.format` edge cases**: `{n,date}`/`{n,time}` without a pattern, the
   `choice` sub-format.
9. **Compile-error parity.** Must every compile-error text match (it is
   stored and mailed), or only accept/reject? The design assumes full parity.
10. **Libraries.** Settled in M6 (§1.17).
11. **Discovery passes and request rows** (§1.13): `requests[].rows` sums
    reads from discarded passes; the Rust host must reproduce the passes or
    the counting. To settle in M3.
12. **`str.tostring(x, format.price)` printing `"price3"`** is a PineTS bug
    that the Rust engine copies by default; if the user prefers TradingView's
    behaviour, both engines must change together (and the JavaScript one
    first).
13. **The protocol's cost for large models** (M2 phase 7). On 7,859 bars a
    script drawing several labels a bar runs in about 0.17 s in Rust, but
    its model (every marker label, every value series point) and the
    `context` plots travel as JSON lines that Node must parse, and the
    whole `execute` → `done` exchange then takes about as long as the
    JavaScript worker's (structured clone). The notification host reads
    only `ScreenResult` from all this; the Rust host could compute it
    itself (the plots, alerts and `lastBarLabels`), which phase 9 should
    decide.
