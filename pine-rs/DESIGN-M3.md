# pine-rs: design of the cross-timeframe requests (milestone M3)

Companion of `pine-rs/DESIGN.md`: it details §1.13 and extends §1.14, §2.2, §3,
§4 and §5. The traps found here are numbered R1–R72. **Implemented**: phases A and B (§M12,
§M13), then what the user's rules needed of C, E, F and G: requests in requests,
objects and collections as values, `calc_bars_count`, the clock, tables (§M14), then D and the
rest of C, E and F: tickers, gaps, `request.security_lower_tf()`, `dynamic_requests = false`
(§M15), and the requests of data (§M16). Left: H, I, `request.footprint()`. **The
JavaScript engine changed on 2026-12-23** (`931fda97`, `e4b67b79`, `0615fcae`; runtime
`96085b01`): a
request's expression is calculated on every requested bar whatever surrounds it. §M1.4 and
§M1.5 describe the engine since then; what §M12 and §M13 say of the older one is marked. Scope: `request.security()` and
`request.security_lower_tf()`. The other `request.*` calls, currency
conversion, tick and second timeframes and imported libraries are listed in
§M10 as refused at first.

Status words used on every behaviour:

- **probed**: run on the current JavaScript engine on 2026-12-22, with the
  probe file named (`probes/NN`, all under `scratchpad/m3/probes/`, the
  scripts under `scratchpad/m3/pine/`, not in the repository);
- **read**: only read in the source;
- **unverified**: neither, or read but doubtful.

The probes ran `web/dist/pine-runtime.js` (the build of 2026-12-20; what
depends on R1 again on `7dd613ec` of 2026-12-22, which corrects it) through a
copy of `tools/engine-oracle.cjs`, with a synthetic Taiwan market answering the
`read` messages (`market.cjs`: one-minute base bars, the site's aggregation
rules, holidays 2026-01-19/20, suspensions on 01-14, 01-23 and 01-26). No real
stock was run. All 15 scripts of `pine/` were also run on the server variant
(`pine-server-runtime.ts` applied) with the same plots, model, logs, reads and
errors (`probes/07`). Timings are single runs or the best of three on a machine
that was not idle: orders of magnitude only.

Source abbreviations: **PR** `web/src/pine-requests.ts`, **PX**
`pine-request-expressions.ts`, **PU** `pine-unused.ts`, **PC**
`pine-request-calendar.ts`, **PH** `pine-request-history.ts`, **PK**
`pine-request-reuse.ts`, **PW** `pine-worker.ts`, **SH**
`pine-screen-host.ts`, **WB** `web/pine-worker-build.ts`, **TB**
`web/pine-tick-build.ts`, **EB** `web/pine-execution-build.ts`; **SEC**, **LTF**,
**SLI** are PineTS's `namespaces/request/methods/security.ts`,
`security_lower_tf.ts` and `transpiler/slicing/buildLtfSlices.ts` (from the
source map; the bundle's patched text decides).

---

## M0. The short version

1. A request is not "evaluate an expression on another timeframe". It is
   "run a **cut copy of the script** on the other timeframe's bars, record one
   value per bar, and let the chart pick one of the recorded values". What is in
   the cut copy is observable: how often a counter advances, which errors stop
   the run, how many requests are counted.
2. There are four kinds of secondary run (§M1.4): columns only, slice, projected
   slice, time tuple. The compiler decides; the choice changes
   results, so sema must reproduce the decision and not just an equivalent
   dependency analysis.
3. Alignment is a pure function of two arrays of times and four flags, plus
   four Taiwan-specific overrides (§M3).
4. The expensive part is repetition: every request site reads, copies and runs
   its bars separately, and every slice repeats every user-function call that
   stands above the request. Rust can share the first and drop most of the
   second without changing a value (§M8). It has to: on user functions today's
   Rust interpreter is only about **2.5 times** as fast as the JavaScript engine
   (§M8.6), so a plain port of the request machinery would not be enough.
5. One behaviour of the engine of 2026-12-20 was a defect rather than a rule:
   `request.security(sym, "60", time("1W"))` was NaN on every bar (R1). The
   JavaScript engine is corrected since `7dd613ec`; Rust has nothing to copy.

---

## M1. One `request.security` call, from source to value

### M1.1 Lowering

`request.security(sym, tf, expr, …)` becomes three hoisted steps in the
statement that contains it (never lazy: `LazyOperandPass.ts:75-89`):

```js
const p1 = request.param(sym, undefined, 'p1');
const p2 = request.param(tf, undefined, 'p2');
const p3 = $.stockRequestEvaluation('p3', false)            // deferred operand
  ? request.param(<expr>, undefined, 'p3') : [NaN, 'p3'];
const temp_1 = await request.security(p1, p2, p3, …, );
```

- `pN` is numbered over the whole script; inside a user function the name is
  `$$.id + 'pN'` (`_fn0|…p4`), the call path followed by the site. The site is
  always recovered with `/p\d+$/` (PR:51). read, probed (`probes/18`: keys
  `_fn0p14`, `_fn1p14`).
- `request.param` returns `[value, name]`; that pair is how the runtime knows
  which record the expression is.
- Statements that the transformer moved out of the expression (the arguments
  of calls inside it, `ta.param` records) belong to the operand and are guarded
  by the same condition (PX:71-97, 291-326).
- **The chart does not evaluate the operand.** `projectChartRequestExpressions`
  (PX:333-348) removes the guarded parts from the chart program altogether.
  Exceptions, evaluated on the chart too: a stateless operand (built-in columns
  and literals), and an operand that reaches a collection write (`array.push`
  …), even when the result is unused. probed (`probes/06`).

Compile pipeline (WB:513-612): original AST → `removeUnusedPineCode` →
expression plans (PU:160-232) → `deferPineRequestExpressions` (PX:99-329) →
chart program = projected copy, pruned again; slices and the *replay* program are
built from the deferred AST.

### M1.2 Identity and cache

| Thing | Key | Source |
|---|---|---|
| Dataset + expression (the secondary run) | `` `${ticker}_${timeframe}_${name}` `` in `context.cache` of the *calling* context | SEC:224 |
| Gap state | the same key + `_prevIdx` | SEC:226 |
| Fixed-start reuse between passes | `[tickerId, timeframe, chartStyle, cache key]` + start | PK:29-49 |
| Quota | §M5.4 | PR:695-708 |
| History window | `[symbol, normalised timeframe]` | PH:33-34 |

- Ticker and timeframe are used **as written**: `"W"` and `"1W"` are two runs
  and two quota entries (but one history window). `""` is replaced by the calling
  context's ticker or timeframe. probed (`probes/03`, `probes/14`).
- `name` contains the call path, so the same function called three times gives
  three runs even with equal arguments. probed (`probes/19`, "fn twice").
- A loop that asks for the same dataset with the same site reuses the run; a loop
  over three timeframes makes three. probed (`pine/loop2.pine`, `probes/19`).

### M1.3 Order of one call

The body is `security` in the bundle (SEC:100-377 with the patches WB:296-312,
356-366, 841-893, 928-1047, 1070-1099; TB:1-140). On **every** chart bar:

1. Bind the 8 parameters. A wrong `gaps`/`lookahead` constant:
   `request.security() 的 gaps 必須使用 barmerge.gaps_on 或 barmerge.gaps_off`.
   probed (`probes/04`).
2. Depth `N` (§M2.2): registers the history window.
3. If this is a secondary context that may not nest this site
   (`canNestRequest`, §M5.1): return the operand's own value and stop.
4. Parse the timeframes: `Pine 週期語法無效：7X`. probed.
5. Count the quota (`stockCountPriceRequest`). Then `N === 0` → NaN, without a
   read. probed (`probes/12`: declared window 10, `"1M"`).
6. **Same dataset** `X`: normalised timeframes equal, and the same symbol and
   modifier (`""`, or equal after parsing the ticker). If `X`, no `N` and the
   operand is stateless on the chart: return the operand's chart value.
7. Look in the cache. `failed` → NaN. Present → choose the index and return.
8. First call: choose the range (§M2.1), create the secondary, run it to its last
   bar *now*, store it, choose the index and return.

So the secondary runs at the chart bar where the site is first reached, normally
bar 0. That decides the order of reads and which of two errors is reported. probed
(`probes/14`, "two errors order": the error of a secondary bar 2 wins over a
chart `runtime.error` on bar 0 that stands below the request).

"Same dataset" compares *strings after parsing*, not instruments: `"2330"` or
`syminfo.ticker` on a `TWSE:2330` chart is another dataset, with its own reads
(`bars 2330 1D` without `from`, then `symbol 2330`). probed (`probes/01`, `09`).

Consequence for DESIGN.md §1.13: "a same-symbol same-timeframe request returns the
expression directly" is only true for a stateless operand without
`calc_bars_count`. Otherwise the script is run again over the chart's own bars
(`chartRequestSource`, PR:97-119; no read), and the chart index is
`idx - (chartLength - secondaryLength)`. probed (`probes/02`, `13`): `bar_index`
restarts at 0, `var` state is separate.

### M1.4 What runs on the secondary

Decided in this order (SEC:327-336 + PR:83-95, WB:860-893):

| Plan | When | What runs | JS name |
|---|---|---|---|
| **Columns** | every operand is a candle column, `time`, `time_close`, with a literal offset; or, v6 `security` only, a `syminfo.*` field; one value or a literal tuple | no script: `ctx.get(data[key], offset)` per bar | `price`/`security` plan, `runDirectSecurity` PR:83-95 |
| **Time tuple** | v6, the site is in a function, the operand is a tuple bound by a closed function that is not modified | the closed function only | slice `"time:"+pN`, PU:400-538 |
| **Projected slice** | the slice is more than the beginning of the script's body (the request stands in a function, a block, a loop, an IIFE or a tuple declaration), the parameter appears once, and its arguments use only their own locals, closed functions, built-ins and candles (no `$.let/$.var`, no `request.*`, no method call); what counts as "only" is R42 | those functions and the one capture statement | `projectPineRequestCapture` PU:318-395 |
| **Slice** | everything else | the statements that lead to the request (§M1.5), one program for each chain of calls that leads there | `_ltfSlices[pN]`, `_ltfSlices["_fn3\|pN"]` |

`?:`, `and`, `or`, an `if` **expression**, the arguments of a call that is evaluated lazily
and the bounds of a `for` do not stand in the way: the request is hoisted ahead of the
statement and made on every bar. In the condition of a `while` the call stays where it is
and is made at every test, its operand is captured on every requested bar.

### M1.5 The slice

**TradingView's rule** (read there on 2026-12-23, 1303, daily, 1,693 bars, some thirty forms;
`pine-host/tests/m3-tv-cases.txt` has them): the expression of a request is calculated on
every bar of the requested context. The conditions around the request, and those around the
calls that lead to it, decide only whether the chart takes the value.

`web/src/pine-request-slices.ts` (`e4b67b79`), on the deferred AST, for each chain of written
calls (`way`) from the script's body to the site, at most 400:

- the script's body is cut behind the statement that holds **that way's** call; every
  function on the way gets a copy (`f$request1`) that is cut in the same way at the next
  call; other calls of the function run the original, whole;
- a block around the request is entered whatever its condition: of an `if`, a `switch`, an
  `else if` only the arm with the request is left, no test is evaluated, no other arm runs;
- the body of a loop around it runs once, its counter with the first value, without the
  `break` and `continue` that belong to the loop; the variables of a loop over a collection
  have its first element (`let x = [...$.iter(a)][0]`, `let [i, x] = [...$.entries(a)][0] ??
  []`; `undefined` when it is empty or na), so what the loop goes over is evaluated even
  where nothing needs `x`: `hasEffects` knows no spread (since `0615fcae`; before, no value);
- of a statement that evaluates the request lazily (`c ? f() : x` with the request in `f`), of
  a `return` and of a test only the call is left; of a value that is an `if`, a `switch` or a
  loop (an IIFE) its statements ahead of the request, except those that return;
- everything ahead of the request in each of those blocks stays as written, with its own
  conditions; nothing behind it runs;
- then `removeUnusedPineCode(slice, site)` removes what the parameter does not
  need, except *effects* (§M1.6), and `projectPineRequestCapture` tries the
  projected form.

```pine
n += 1
a = request.security(syminfo.tickerid, "60", n)   // one step per requested bar
n += 1
```
gives 5, 10, 15 at the end of each day (5 bars per day): the second `n += 1` is
not in the slice. In the same way `x = close; a = security(x[1]); x := high;
b = security(x[1])`: `a` reads `close[1]`, `b` reads `high[1]`.

```pine
if up
    c := 2
else
    c += 5
    v := request.security(syminfo.tickerid, "60", c + ta.cum(1))
```
On the requested bars `c` is always 1 + 5: the `else` is entered, the other branch never.

*Before `e4b67b79`* the conditions stayed in the slice (a counter in the block counted only
where the condition held on the requested bars), a request in an IIFE ran the whole script,
functions lost everything behind the request for all their calls, and a `while` whose counter
stood below the request never ended.

### M1.6 What pruning keeps in a slice

`hasEffects` (PU:260-292) with `evaluation = 'requestRoot'` at the top level and
`'request'` inside functions. In a slice:

| Statement | Kept | Error visible | Status |
|---|---|---|---|
| `runtime.error` at the top level | no | no | probed (`probes/04`, `20`) |
| `runtime.error` inside a kept function | yes | yes | probed |
| any user-function call `$.call(...)`, even when its result is not needed | **yes** | **yes** | probed (`probes/20`: "earlier fn call error, unrelated") |
| `array.set/push…`, other collection writes | yes | yes | probed |
| `aa.get(i)` assigned to an unused variable | no | no | probed ("earlier array error, unrelated": ok) |
| `x[n]` with a **non-constant** `n`, unused | yes | yes (RE10007) | probed (`probes/20`, `24`) |
| `x[1]`, `ta.*` in an unused variable | no | – | probed (`probes/24`) |
| `label.new`, `alert`, `log.*` | yes | – (§M2.6) | read, probed (no chart output) |
| `plot*`, `bgcolor`, `fill`, `hline` | no | – | read |
| `ta.*`, `math.*` (not `random`), `str.*`, `color.*` | no | no | read |
| a finished loop above | only if needed | – | probed |

The third row is the largest cost of the current engine on real scripts: with
60,155 one-minute bars, 8 unrelated calls of a small function add about one
second **per request site** (`probes/21`: 4 sites, 1,905 ms → 5,858 ms).

### M1.7 Merge of identical requests

`inspectSecurityCalls` (PU:545-736) replaces a second `request.security(...)` of
the same **block and scope** by the first result, before the split into slices,
when all arguments have the same fingerprint: literals, candle columns, constants
(`syminfo.*`, `timeframe.*`, `barmerge.*`, `currency.*`), operators, and 23
scalar `ta.*` functions. A branch, loop, `break` or `return` between the two ends
the merge. For `security_lower_tf` the calls stay and only share the site.

`close * 2` is **not** merged, because `*` was already rewritten to
`$.stockPineMultiply(…)`, which has no fingerprint. probed (`probes/02`: one read
for two `ta.sma(close,3)`, two reads for two `close*2`). The rule decides quota,
reads and the number of runs, never a value. (Not quite: R41.)

### M1.8 Capture and carry

In a secondary the record that is the scope's own expression is written at the bar
index: `params[n].length = idx+1; params[n][idx] = snapshot(value)`
(`stockCapturesRequest`, WB:852-862). Collections, maps and objects are
**deep-copied**. A bar where the statement did not run gets the last captured
value from the end-of-bar carry; bars before the first capture are holes and read
NaN. The array ends one longer than the bars (the carry of the last bar): harmless.
probed (`probes/18`: 115 bars, length 116, `first` 0, 1 or 2).

The chart receives the **stored** object, not another copy: see R9.

### M1.9 Merging into the chart's types (v6)

`pine-booleans.ts:791-802` + EB:240-262. The value a request returns is wrapped by
its static type: bool → `bool(...)` (NaN → false), string → `math.__requestString`
(na → `""`), a tuple by a mask with one letter per slot (`1`, `s`, `0`). Numbers,
colours and objects stay as they are. probed (`probes/08`). The masks are per call,
from the type inferred by sema.

---

## M2. The secondary context

### M2.1 Bars

Range of the first call (SEC:290-327 with WB:1008; `Le`, `Te` in the bundle):

| Request | Read | Status |
|---|---|---|
| intraday | `from` = first chart bar − max(30 days, 2 × the requested period); `to` = the last chart bar's `closeTime` | probed (`probes/12`) |
| D/W/M, prices as traded or `adjustment.none`, also Heikin Ashi of them | `to` only: the full history | probed |
| D/W/M adjusted for dividends or splits; `"1440"` | as intraday | probed |
| with depth `N` | `{to, limit: N}` | probed |
| from inside another secondary | the same rules relative to *that* context: its own `from` (or first bar) minus another 30 days; `to` = its last bar's `closeTime` | probed: `"15"` inside `"60"` starts 2025-11-02 against 2025-12-02 |
| same dataset (§M1.3) | none: the chart's bars, the last `N` if given | probed |

`from` is compared with `openTime`, inclusive, and so is `to` (`windowBars`,
`pine-feed.ts:84-91`).

The forming last weekly bar has a `closeTime` in the future; a request nested in it
asks with that `to`. probed (`probes/12`: `to` 2026-02-13).

### M2.2 `calc_bars_count` and the shared window

`requestHistoryDepth` (PH:8-19), limit 100,000 (`mu`/`$u`):

1. explicit: `<= 0` is an error (`Invalid value of the 'calc_bars_count' argument
   (0) in the 'request.security' function. It must be > 0.`; the same text, with
   ` (RE10001)`, for v6 `security_lower_tf`); else `min(value, 100000)`;
2. else, when the declaration has `calc_bars_count = B`:
   `floor(B × chartSeconds / requestedSeconds)` with D = 86,400 s, W = 7 days,
   **M = 31 days**. B = 10 on a daily chart: `"60"` → 240, `"W"` → 1, `"M"` → 0
   (NaN without a read). probed;
3. else unbounded.

`history.depth` then keeps, per `[symbol, normalised timeframe]`, the widest
window any site asked for. If a later site needs more, the whole script is run
again and *every* site on that dataset uses the wider window. probed
(`probes/14`):

| Script | First pass reads | Second pass reads |
|---|---|---|
| `"60"` with 20, then `"60"` without | limit 20; full | full (the unbounded site is reused) |
| `"60"` without, then with 20 | full; full | – |
| 20, then 40; `"W"` 2 and `"1W"` 3 | 20; 40; 2; 3 | 40; 40; 3; 3 |

Logs of the discarded pass are dropped (`pineLogs.length=0`, PW:304). probed.

On the chart's own dataset the window is not shared: v6 extends the *chart's*
calculated bars instead (`includeChartBars`, PR:660-683). On the bars of a request, asking for
those bars again has a window of its own. Both probed (`m3c-cases.txt` a09, a13–a16).

A constant count below zero is a compile error (`The "request.security()" function cannot
have a negative "calc_bars_count" value. … (CE10039)`), a computed one RE10001's text when it
is met. A window of 0 bars, from the declaration only, is na without a read.

### M2.3 Built-in variables

probed on `pine/states.pine`, `probes/10`, `13`, `22`:

| Variable | In the secondary |
|---|---|
| `bar_index`, `last_bar_index`, `last_bar_time` | of the secondary's own bars, from 0 |
| `barstate.isfirst/islast` | own first and last bar |
| `barstate` on closed bars | `isnew`, `ishistory`, `isconfirmed` true, `isrealtime` false |
| on a **forming** last bar | `islast`, `isrealtime`, `isnew` true; `ishistory`, `isconfirmed` false; `islastconfirmedhistory` moves to `length − 2` |
| `timeframe.*` | the requested timeframe; `timeframe.main_period` the chart's |
| `syminfo.*` | the requested symbol; `syminfo.main_tickerid` the chart's |
| `time`, `time_close`, `hour` … | of the requested bar, exchange time zone |
| `time("1D")` in `"60"` | the session's 09:00; `time_close("1D")` 13:25 |
| `chart.is_*` | the main chart's (PR:632-636). read |
| `input.*` | the same values |
| `math.random` | own state: a request does not disturb the chart's sequence |
| `varip` | as `var` |

`barstate` with a forming bar needs the `forming` flag in the bars. The Rust
`Bar`/`bar_state` assume that there is none (`pine-vm/src/bars.rs`): true for the
chart (the host drops it, SH:108), false for a requested W or M.

### M2.4 Stores, `ta`, history, functions

The secondary is a complete new context: new `$.let/$.var/$.params`, new `ta`
state, new frames and call paths, new drawing stores. Nothing flows from the chart
except inputs, the quota set, the history windows, the datasets of events and the
clock. History rules are the same as on the chart, including RE10007/RE10008 with
the *secondary's* bar number. probed (`probes/04`, `20`).

Call paths inside the slice are assigned again from the slice's own order; the
capture works because the record is looked up by the *scope's* full name. In the
projected form the capture key is `$.stockRequestCaptureKey()` for the same
reason (PU:388-393).

### M2.5 Errors

- The error is thrown out of the first call, therefore on the chart's first bar,
  even if the chart never samples the failing secondary bar. The bar number in the
  text is the secondary's. `RE10142 · Error on bar 3: boom 60（第 5 行） at f():5
  at #main():7`. probed (`probes/04`).
- Some errors have no code and no bar: `Index 7 is out of bounds, array size is
  3.` (`array.get`) against `RE10045 · Error on bar 30: In 'array.set()' function.
  …`. Same as on the chart, probed on both sides (`probes/20`).
- Only a failed read with **status 404** and `ignore_invalid_symbol = true` gives
  NaN; the entry stays `failed` for the rest of the run. Any other failure, for
  example a 422 for an unsupported timeframe, stops the script. probed.
- Messages: `Invalid symbol: TWSE:9999`, nested `Symbol resolve error: …`
  (PW:177).

### M2.6 Side effects

Plots, labels, boxes, alerts and logs created in a secondary never reach the
chart's outputs, and do not move the chart's drawing ids or limits. probed
(`probes/06`): a script whose requested function draws, alerts and logs has the
same model, ids, screener view and logs as without them. The Rust secondary needs no
drawing store: only the arguments' evaluation and their errors.

---

## M3. Alignment

Input: the chart bar `[open, close]`, the previous chart bar, the arrays of
requested opens and closes, `lookahead`, `gaps`. Output: an index or "na".
`realtime` branches are ignored below: the batch run is static.

### M3.1 Which rule

```
X (same dataset)                 → idx − (chartLen − secLen)
requested < chart (seconds)      → lower(…)                       §M3.3
otherwise                        → priceSpan(…)                    §M3.4 a–c
                                   ?? (lookahead ? calendar(…))    §M3.4 d
                                   ?? higher(…)                    §M3.2
index < 0                        → na
higher and gaps_on               → na if the index equals that of the previous call
value                            → captured[index] ?? NaN
```

"Lower" compares seconds with W = 7 days and a month from the timeframe parser;
equal length but another symbol goes through *higher*.

### M3.2 Higher or equal (`findSecContextIdx`, bundle `q6`)

```
lookahead off:  i = last with closes[i] <= close
lookahead on:   i = last with opens[i]  <  close
gaps on:        lookahead off: keep i only if open <  closes[i] <= close
                lookahead on:  keep i only if open <= opens[i]  <  close
```

probed table, daily chart, `"W"` (closes on the exchange calendar's last session):

| | lookahead off | lookahead on |
|---|---|---|
| gaps off | NaN until the first week has closed, then the last closed week; new value on the first chart bar with `close >=` the week's close | the running week from its first chart bar, with its **final** values |
| gaps on | the value only on that bar | the value only on the week's first chart bar |

The extra `_prevIdx` test applies to `gaps_on` for higher timeframes only: a second
call with the same key on the same bar (a loop) is NaN. probed
(`pine/gapsloop.pine`). For a site that is not reached on every bar the value
arrives only if the stamp falls in a bar on which it is called. probed.

### M3.3 Lower (`findLTFContextIdx` replaced by TB:60-82, bundle `U6`)

`from` = first i with `closes[i] > open`; `to` = first i with `closes[i] > close`;
`last = to − 1`.

- not empty: lookahead off → `last`; on → `from`, except `from − 1` when the W/M
  chart reads daily bars, `from > 0` and `opens[from] > open` (the calendar child);
- empty, gaps off: `last` (the value before; −1 if none);
- empty, gaps on: −1, with two exceptions for lookahead on: the calendar child, and
  `previous.closeTime == open` with a requested close exactly there.

probed: `"60"` on a daily chart: lookahead off = the last hour, on = the first hour
of the day; on a suspended day of the *requested* symbol gaps off carries, gaps on
is NaN (`probes/09`); a weekly chart with daily, lookahead on, whose first session
is suspended for the stock returns the previous week's last day (index 10, not 11).

**`N` with lookahead on.** When the first intrabar of the window would be chosen
(`index == 0`, lower, `N` given), the engine reads one more bar
(`{to: first open − 1, limit: 1}`); if that bar's close falls in the chart bar, the
result is NaN: the true first intrabar is outside the window
(`stockFirstIntrabarOutsideWindow`, PR:684-694). probed (`probes/12`).

### M3.4 Overrides for higher timeframes

`stockPriceSpanIndex` (PR:739-762), then `stockCalendarLookahead`
(PR:177-207, PC:47-79):

a. **Kagi, Renko, line break, point & figure**, and `ECONOMICS:` daily without
   lookahead: `mergePriceSpan` (PC:29-42): like `higher`, but the gap test starts
   at the *previous* chart bar's close. read.

b. **First chart bar of a bounded script** (declaration `calc_bars_count`, v6, gaps
   on): the latest closed value is delivered although its stamp is older. read.

c. **After a hole in the chart** (`previous.closeTime < open`, gaps on), when the
   request is another Taiwan stock, or the same stock as intraday → D, or
   intraday/D → W without lookahead: the gap test starts at the previous chart bar's
   close, so a week that ended during a suspension is delivered on the next traded
   bar. probed: Friday 01-23 and Monday 01-26 suspended → the weekly value arrives
   on 01-27, also with gaps on.

d. **Calendar lookahead** (`createDailyLookahead`): lookahead on, chart D (or W → M):
   the index is chosen by *calendar key* (the exchange date of `close − 1 ms`; for
   W/M the end of its week or month, by `periodEnd`), not by open times. Without
   gaps: the last requested bar with key ≤ the chart's. With gaps: only if the keys
   are equal and the previous chart bar has another key; on the first chart bar in
   the middle of a period it falls back to `higher`. read; the daily/weekly cases
   probed in `probes/01` and `09`.

   `bars.map(closeTime)` of the forming last week is its *planned* close, so the
   week's key is right even when only Monday has traded.

### M3.5 The bars themselves (what Taiwan adds)

The engine receives finished bars; all of this happens in the host
(`pine-periods.ts`, `pine-data.ts`, `pine-tickers.ts`) and is unchanged if the Node
host keeps the feed:

- daily close stamp 13:25 (15:00 for emerging and for the extended session), not
  13:30; the closing auction is in the last minute-based bar, whose end is clipped to
  13:25 or to the auction's own time (`aggregateMinuteBars` 86-110); `"60"` has
  five bars, the last 13:00–13:25;
- W/M bars open at the period's first *traded* row and close at its last *exchange*
  session (`aggregateDaily` 112-132): a stock suspended on Friday still closes its week
  on Friday 13:25; a future session makes the bar `forming`;
- a suspended day has no bar in any timeframe;
- adjusted prices and Heikin Ashi are other *tickers*
  (`={"adjustment":"dividends","symbol":…}`,
  `={"inputs":{},"symbol":…,"type":"BarSetHeikenAshi@tv-basicstudies-60!"}`), i.e.
  other datasets, computed by the feed. The engine only compares and copies the
  ticker strings and derives `syminfo` from them. probed (`probes/12`).

### M3.6 Discovery passes

A pass ends normally, by an error, or with a model; before anything is published
`discover()` (PW:300-308) checks whether something is *pending*: a calendar year the
clock lacked, an event dataset, or a wider window. If so, logs are dropped, the
missing data loaded, and the script starts again from bar 0. An error of a pass with
pending data is dropped too (`publish`, PW:245-259). read; the reruns probed in
`probes/14` and `15`.

Which data is read when: `bars` and `symbol` are awaited in place and never cause a
pass. Only the calendar (`time("1W")`, `time("1M")`, `time_close(...)`: on the
first use of a year), events and windows do.

---

## M4. `request.security_lower_tf`

LTF + TB:1-140 (bundle `wW`, fast path `$6`). 7 parameters: `symbol, timeframe,
expression, ignore_invalid_symbol, currency, ignore_invalid_timeframe,
calc_bars_count`.

| Point | Behaviour | Status |
|---|---|---|
| Range | no `from`: `{to, limit: N ?? 100000}` | probed (`probes/12`) |
| Content for a chart bar | every captured value with `chartOpen < closeTime <= chartClose`, in time order | probed (`probes/05`) |
| No bar in the interval (requested symbol suspended) | empty array | probed |
| First day of a week suspended (W chart ← D) | simply not in the array | probed |
| Same timeframe | one element, computed as in §M1.3 step 6 | probed |
| Higher timeframe | `Timeframe 1W is not lower than or equal to chart timeframe 1D` | probed |
| `ignore_invalid_timeframe` / `ignore_invalid_symbol` | the *array id* is na: a later `array.size` fails with `RE10052 · Error on bar 0: Cannot call array methods when id of array is na.` | probed |
| na elements | kept as NaN | probed |
| Tuples | one array per slot | probed |
| UDT elements | allowed (`wrapper` type) | probed |
| Element type | `int` only for the plan's `intColumns` (`bar_index`, `hour`, `dayofmonth`, `volume`-like columns per `_stockIntIntrabars`), otherwise float or the type of the first value; a `var int` from a function prints `1.0` | probed |
| Conditional call | the capture is carried: duplicates 2, 2, 3, 3, 3 | probed |
| `calc_bars_count = 7` | only the last 7 intrabars exist; earlier chart bars get empty arrays | probed |
| Every chart bar | a **new** array (the script may modify it) | read |
| In a slice, compile time | may not name a mutable variable directly or return a bare collection | read (`pine-request-rules.ts`) |

With several sites on one dataset the content range is the same: `[from, to)` of
§M3.3 with the same two bounds.

---

## M5. Nesting, tuples, local scopes, quota

### M5.1 Nested requests

Three static facts per site, computed by PX:142-267:

- `needs[site]`: the set of sites the operand reaches through variables (with the
  conditions under which they are assigned) and functions; **null** ("cannot tell")
  when the operand contains a *direct* `request.*` call whose arguments are plain
  names, or a method call;
- `lastBar[site]` (§M7.4);
- the guard's second argument "contains a nested dataset".

At run time in a secondary whose scope is `S` with ancestors `A`:

- the operand of site `p` is evaluated if `p ∈ A` and (`p == S`, or `p` reaches `S`,
  or `S` reaches `p`), or if requests are static and `p` contains a nested dataset
  (PR:722-725);
- the request call of site `p` really runs (`canNestRequest`) if `p ∉ A` and
  `S` needs `p` or `needs[S]` is null; otherwise the call returns its operand's value,
  which is NaN when the operand was not evaluated.

probed (`probes/11`, `pine/nested.pine`, `nested2.pine`):

- `a = request.security(t, "1W", ta.cum(1))`, `request.security(t, "60", a)`: the
  weekly run inside the hourly one. One read per site: with needs known, n sites cost n
  reads;
- the reach goes **by names** (R51): a variable called like one the operand meets anywhere,
  in whatever function, counts;
- **null needs run too much.** `e = f("1W")` followed by
  `request.security("TWSE:2317", "1D", request.security(tid, "60", …))`: the
  secondary for 2317 also runs `f("1W")`: extra read `bars TWSE:2317 1W`, one more
  quota entry, and its errors count (`probes/19`). A Rust engine that nests only
  what is needed would be faster, but would accept scripts the current one stops
  at the 41st request;
- **the conditions around a site count as its operand does** (R45), although they are no
  part of its slice any more: `if a > 1` with `a` from another request, around
  `request.security(…, n)`, makes `needs` null, and every other request left in that slice is
  made again there;
- function parameters are not followed to the arguments of the call:
  `g(f(close))` has `needs[g's site] = []`, so the inner request is NaN there.
  probed (`pine/fnchain.pine`).

`syminfo.tickerid` inside a request for 2317 is 2317; `""` too. probed.

### M5.2 Tuples

`request.security(t, tf, [a, b])` captures one array per bar and returns `[[a, b]]`,
a 2-D tuple for the destructuring. A NaN (no value yet) returns the scalar NaN, which
the destructuring reads as na in every slot. With gaps on all slots are na together.
probed (`probes/02`, `08`). A function returning a tuple works the same way and may be
taken by the time-tuple plan, whose values were equal in `pine/timetuple.pine`; its
exact precondition is read only.

### M5.3 `dynamic_requests`

v6 defaults to true (WB:848). probed (`probes/22`), `pine-request-rules.ts`:

| | true (default) | false |
|---|---|---|
| In `if`/`for`/`while`/`switch` | allowed | compile error `request.security() 的局部呼叫需要 dynamic_requests=true` |
| In a function called from the top level | allowed | allowed |
| series symbol/timeframe | allowed | compile error `… 的 timeframe 在 dynamic_requests=false 時必須是 simple 或更弱的型別` |
| expression using the loop's own variable | compile error | – |
| nested `syminfo.tickerid` | the *requested* symbol | bound **on the chart**: the inner request is read first, for the chart's symbol; here the operand is evaluated on the chart too |

The last row: `request.security("TWSE:2317", "60", request.security(syminfo.tickerid,
"1W", close))` is 104.77 (2330) with false and 204.77 (2317) with true, and the reads
are `[2330 1W, 2317 60, symbol 2317, 2330 1W]` against `[2317 60, symbol 2317, 2317
1W]`. probed.

### M5.4 The quota

`countUniqueRequests` (PR:121-129): a set of JSON keys, error on adding the 41st
(or 65th: `requestLimit` 40 or 64, SH:39,161; only v6 may have 64, PW:160):
`The script executes too many unique request.*() function calls. Limit: 40.` probed.

Key: `[kind, id, symbol, timeframe, gaps, lookahead, ignore, currency, calc]`
(security), `[kind, id, symbol, timeframe, ignoreSymbol, ignoreTimeframe, currency,
calc]` (lower_tf). Real keys from `probes/19`:

```
["security","[\"prices\",\"series\",[\"close\"],[0]]","TWSE:2330","60",false,false,false,"",null]
["security","p13","TWSE:2330","60",false,false,false,"",null]
["security","_fn0p5","TWSE:2330","60",false,false,false,"",null]
["security","[\"p6\",null,null]","TWSE:2330","1W",false,false,false,"",null]        // nested
["security","[\"p6\",\"TWSE:2317\",\"60\"]","","",…]                                 // nested, "" arguments
```

- `id` is the *shape* of the operand if it is stable: candle columns, literals,
  unary and binary operators, `?:`, tuples (PU:188-210); `close * 2` is
  `["number",["series","close",0],["literal",2]]` (`probes/24`). Otherwise it is
  the full call-path name. So 41 calls of one function with `close` are one entry and
  with `ta.sma` 41. probed (`probes/03`).
- The set is one per run, shared with all secondaries; nested scopes add the inherited
  ticker and timeframe for empty arguments.
- Counted *when executed*: a request on bar 5 counts on bar 5; a request removed as
  dead code never; the same-timeframe shortcut (§M1.3 step 6) counts. probed.
- `request.dividends` and the others share the set (not in M3's first phases).

---

## M6. The history-free optimisation (DESIGN.md §1.14)

It only affects slices (the only code it processes) and only drops history that no
read can reach. Evidence that it does not change a result: the classification rules
(read), and all 15 `pine/*.pine` scripts with the same raw plots, model, logs, reads
and errors on both variants (`probes/07`). These are small scripts; a run over the
`testdata` scripts with requests would settle it. It changes memory only. Rust needs no counterpart: its stores are already sized by static
history (§2.6), and must be sized **per slice**, not per script (§M8.3).

The one thing to compare against is the *server* variant, because that is what the
service runs; the harness must apply `serverRuntime()` (as `probes/22` and
`mkserver.mjs` do) in the acceptance runs.

---

## M7. Host and engine

### M7.1 Messages

Engine → host `{kind:'read', id, resource, args}`; host → engine
`{kind:'data', id, value}` or `{kind:'data', id, error, status}` (PW:69-76, SH:137-156).
Documented in `pine-rs/tools/README.md`, with the Rust wire format for numbers.

| Resource | Arguments | Value | When |
|---|---|---|---|
| `bars` | ticker, timeframe as written, `{from?, to, limit?}` | rows `{time, closeTime, open, high, low, close, volume, forming?, auctionCloseTime?}` | once per secondary run that is not reused; one more for §M3.3 |
| `symbol` | ticker | `SymbolInfo` | once per ticker in the worker's life (PW:167), after the first `bars` of that ticker |
| `calendar` | year | `[{date, open, multi_day_open?…}]` | after a pass that needed the year, all missing years together |
| `events`, `footprints`, `seed`, `library` | – | – | not in M3's first phases |

Order: strictly the order of execution; for a foreign ticker `bars` and then `symbol`.
probed (`probes/01`, `09`, `19`).

### M7.2 Caching today

The worker has **no** bar cache: every site and every pass reads again and gets its
own structured clone (probed: N sites on `"60"` → N identical reads). The feed caches
the finished dataset per ticker, timeframe, session and (intraday) window
(`pine-feed.ts:120-170`), and the pages below it per stock (SH:92-101), but both
are cloned per reader. For one site on 60,155 bars this is about 85 ms for one
structured clone alone, and there are three on the way (`probes/17` measures one).

### M7.3 What the Rust side needs

```rust
/// Implemented by pine-host over the line protocol, by the harness over a
/// recorded or synthetic market.
pub trait RequestProvider {
    fn bars(&self, ticker: &str, timeframe: &str, range: Range) -> Result<Rc<BarSet>, ProviderError>;
    fn symbol(&self, ticker: &str) -> Result<Rc<SymbolInfo>, ProviderError>;
    fn calendar(&self, year: i32) -> Result<Rc<CalendarYear>, ProviderError>;
}
pub struct ProviderError { pub message: String, pub status: Option<u16> }
```

- `pine-host` can simply *block*: write the `read` line, then process input lines until
  the matching `data` arrives (single-threaded, one script at a time). No asynchronous
  machinery is needed in the VM.
- A cache keyed by `(ticker, timeframe, range)` in front of it: one read per dataset.
  This changes `requests[].rows` in the ScreenResult: that number is the sum over all
  reads (DESIGN.md §1.12.6), and only its being zero is used (`match.go:67`), so a sum
  over distinct datasets is enough. If L1 compares the number itself, the comparison
  must be reduced to zero/non-zero.
- Wire format of bars: columns instead of objects (3.7 MB and 44 ms against 10.2 MB and
  94 ms for 60,155 rows on the Node side, `probes/17`); base64 of `f64` 4.5 MB, 35 ms,
  and no decimal parsing in Rust. Proposal: columns of base64 `f64`, a `Uint8` column
  for `forming`, optional `auctionCloseTime`.
- `status` must be passed through (404 against others, §M2.5).

### M7.4 Discovery passes and kept contexts in Rust

With blocking reads there is no need for a second pass for the calendar: the clock asks
for the year on first use. The result equals that of the JavaScript *final* pass if a
pass has no memory apart from the loaded data. It has one:

**`keepRequest` (PK)** keeps a secondary when (a) it is a direct child of the chart,
(b) its start is fixed (`from` given: intraday or adjusted), (c) no lookahead and no
`N`, (d) the operand reads nothing about the last bar (`lastBar[site] === false`), and,
since `7dd613ec`, (e) nothing it read was missing when it ran (`noteUnreadData`:
a calendar year or an event dataset that a later pass loads). Without (e) a secondary
that ran while its calendar year was missing held NaN and was reused; `discover()`
does not clear the kept ones (only `execute`, `update`, backfill do: PW:359-370). What
the engine of 2026-12-20 gave:

| Script on a daily chart | Value (2026-12-20) | Reads |
|---|---|---|
| `request.security(t, "60", time("1W"))` | **NaN on every bar** | bars, calendar 2025, calendar 2026 |
| the same, `lookahead_on` | right | bars again after the calendar |
| `barstate.islast ? time("1W") : time("1W")` | right | bars again |
| `request.security(t, "1W", time("1W"))` | right (no fixed start) | – |
| `request.security(t, "60", time_close("1W"))`, `time("1M")` | **NaN** | as the first |
| `request.security_lower_tf(t, "60", time("1W"))` | right | bars again |

probed (`probes/15`; the first also on the server variant, `probes/22`).

**Corrected in `7dd613ec`** (decision D1, §M10): on that engine every row is right, and
the first two read `bars` again after the calendar, like the third (probed again on
2026-12-22, `probes/15` and `22`, plain and server variant). A pass therefore has no
memory but the data it loaded, and Rust needs none of passes: with blocking reads the
clock asks for the year on first use.

The window rerun (§M2.2) stays, but Rust can restart at the moment the wider window is
seen, because nothing of the pass is published. Condition: an error raised *earlier* in
the abandoned pass would also be raised in the next; one raised *later* in the
abandoned pass must not be reported. Both hold when the restart is immediate.

---

## M8. The Rust design

### M8.1 Compile time: a table of request sites

`pine-sema` produces, next to the program:

```rust
pub struct RequestSite {
    pub record: RecordId,               // pN
    pub kind: RequestKind,              // Security | LowerTf
    pub plan: Plan,
    pub stateless_on_chart: bool,       // §M1.3 step 6
    pub quota_shape: Option<Rc<str>>,   // the JSON shape, §M5.4
    pub needs: Option<Box<[SiteId]>>,   // None: cannot tell (runs everything)
    pub reads_last_bar: bool,
    pub width: Option<u8>,              // tuple slots
    pub merge: Box<[Merge]>,            // Bool | Str | Keep per slot
    pub int_columns: u32,               // bit per slot, lower_tf only
}
pub enum Plan {
    Columns(Box<[(Column, u32)]>),      // column and offset
    Run(Box<Program>),                  // slice, projected slice, time tuple
    WholeScript,                        // the shared replay program
}
```

- **A slice is an ordinary `Program`.** It is made by cloning the IR of the *deferred*
  script, applying the cut of §M1.5, the pruning of §M1.6 (`dead.rs` generalised with
  the `chart`/`requestRoot`/`request` modes and a capture root), and the projection.
  Then slots that no longer exist are removed and **history is analysed again** on the
  slice. The VM runs it without knowing that it is a slice. Copies are cheap: a script
  has a few thousand IR nodes, at most 40 sites count, and compilation is once per
  script, not per stock (the 60,155-bar probes compile in 0.3–0.5 ms, `probes/16`).
- The rules must follow PineTS's *generated* structure where it is visible: which
  positions are IIFEs (§M1.4), which statements a hoisted step belongs to, what
  "`needs` is null" means. A mathematically better analysis gives other results. The L3
  comparison (IR dump against the slices of `dump-transpiled.mjs`) is the main tool.
- The while-loop cut (§M1.5) needs no special code: the slice's loop never ends and
  the 500 ms guard reports the same text. It costs half a second per such script; a
  static check "the loop's condition reads only slots without a write in the cut body"
  can raise the error at once. It must raise it when the loop is *reached*, not at
  compile time.

### M8.2 Run time

```rust
pub struct RequestEnv<'a> {             // one per run, shared by all contexts
    provider: &'a dyn RequestProvider,
    datasets: RefCell<HashMap<DatasetKey, Rc<BarSet>>>,
    windows: RefCell<Windows>,          // PH: widest window per symbol/timeframe
    quota: RefCell<Quota>,
    clock: Clock,
}
struct Entry {                          // one per (site, call path, ticker, timeframe)
    bars: Rc<BarSet>,                   // shared columns
    values: Captured,                   // or Direct(columns, offsets)
    cursor: Cursor,                     // §M8.4
    prev_index: Option<i32>,            // gaps_on
}
```

- `Vm` gets a `&RequestEnv` and a `Scope { expression, ancestors, dynamic }`; the
  secondary is a second `Vm` on the stack of the first (nesting depth = nesting of
  requests). `pine-request` implements the `Requests` trait defined in `pine-vm`, so
  the crate order of §2.2 stays.
- Finding the entry on every bar: a per-site, per-frame slot holding the last
  `(ticker, timeframe, entry)`, compared first by pointer and then by text. The
  hash map is used only when a loop or a series argument changes them.

### M8.3 Capture without allocation

`Captured` is chosen from the static type of the operand:

| Operand | Store | Per bar |
|---|---|---|
| int, float | `Vec<f64>` of the bar count | 8 bytes |
| bool, colour, string | `Vec<Value>` | one `Value`, strings shared |
| tuple of k | k columns | – |
| object, array, map, matrix | `Vec<Value>` with a deep copy | an allocation per bar, as today |

plus `first` (bars before it are na) and the carry of the last value. Vectors are
allocated once with the bar count. The record itself is not a store: it is only read
through the capture. The objects returned to the chart are the stored ones, not copies
(R9).

### M8.4 Alignment by cursor

Chart bars only move forward, and the arrays are sorted, so every bound of §M3 is a
pointer that advances: amortised O(1) instead of a binary search per call. A second
call on the same bar (a loop) reuses the result; a first call on a late bar advances
from where it is. The debug build checks sortedness and compares with the binary
search. The calendar keys of §M3.4 d are computed once per dataset.

### M8.5 One run for several sites

The current engine runs each site separately. Three savings:

1. **Safe always:** datasets (one read, one set of columns, derived `hl2`…).
2. **Same bars, one run:** several slices over the same dataset and window are
   executed as one program with several captures. Allowed only when it cannot be seen:
   - the slices are prefixes of the same statement list (top-level sites, or the same
     truncated function), so every slot a capture reads has the same writers at the
     moment of the capture. Prefix slices satisfy this: site B's slice contains
     everything site A reads up to A's position. The captures of A and B are taken at
     their own positions in the longer one;
   - statements that B's slice has and A's has not may add **errors**; harmless,
     because B would raise them anyway. The *order* changes only if A alone fails and B
     fails earlier: when a merged run fails, run the slices separately again to get the
     exact error;
   - no loop is truncated differently, no function truncated at two places, and no
     whole-script plan is mixed with prefixes (its counters advance twice per bar);
   - no nested request with its own quota effect in only one of them.

   What does not merge stays separate; it is a pure optimisation, switched off by an
   option for comparison.

3. **Dropping calls that cannot fail.** The kept `$.call`s of §M1.6 are needed only for
   their errors. A function whose body (transitively) has no history read with a
   non-constant or out-of-range offset, no collection operation that can fail, no loop,
   no `runtime.error`, no `request.*`, no string growth, no `math.random` (it would move
   the slice's random sequence) and no write to a collection of the caller can neither
   raise an error nor be seen: the call is removed from the slice, unless it leads to the
   captured site or its result is needed. (Derived from the rules of §M1.6; to be proved by
   phase A's generator, with the option on and off.) This is the
   biggest gain on scripts with many helper functions, and it is static.
   Milestone M8 proves more `ta.*` (DESIGN.md §2.12.4) and adds a fourth saving within one
   slice: a call that does on every bar what an earlier one did takes its value (§2.12.3).

### M8.6 Where the time goes, and what is expected

Requests, JavaScript server variant, 60,155 one-minute bars (`probes/21` and the
timing runs before it):

| Script | Time | Over the row above it |
|---|---|---|
| start + short chart, no request | 385 ms | |
| one site `close` (columns plan, no script) | about 700 ms | +320 ms: reading, copying, building the arrays |
| one site `ta.sma(close, 3)` | 798 ms | +100 ms |
| four such sites | 1,905 ms | about 370 ms per further site |
| one site, 8 unrelated helper calls above it | 1,860 ms | 133 ms per call and site |
| four sites, 8 unrelated helper calls | 5,858 ms | 123 ms per call and site |

Moving the bars: at least 85 ms per structured clone, per site; as columns 35–45 ms
once (`probes/17`).

The interpreter alone: the same helper (one `var`, two history reads, one `ta.ema`, one
`ta.sma`) called on the *chart* over the same bars, best of three (`probes/23`; Rust:
the release `pine-host` built on 2026-12-22 06:37):

| Helper calls | JavaScript, over 0 calls | Rust `run`, over 0 calls | Ratio |
|---|---|---|---|
| 1 | 145 ms | 53 ms | 2.7 |
| 8 | 911 ms | 357 ms | 2.6 |

That is about 0.75 µs per helper call and bar in Rust, for some twenty operations:
there is room (typed slots, no `Value` clone per read, frames without a path lookup),
but **today's factor is about 2.5, not 10**. If the interpreter were the only gain, a
stock of 100 s would take about 40 s. That is an extrapolation, not a measurement.

Expected sources of the saving, in the order of their likely size on scripts with many
helpers and sites: helper calls that need not run in a slice (§M8.5.3); one read and
one set of columns per dataset; one run for several sites (§M8.5.2); the interpreter.
The effect on 2330 with the user's rules is **unverified**: nothing here was measured on
a real rule. Two numbers per rule would predict it and can be counted locally without
publishing the script: the number of sites per dataset, and the number of helper calls
standing above each site that cannot be dropped. Phase A is built to answer the rest.

Memory for 2330, 61,698 one-minute bars: 7 columns 3.5 MB, derived columns 2 MB,
shared; 0.5 MB per captured number, so 40 sites × 1 slot is 20 MB; stores are rings of
`history + 1`. (Computed from the layout, not measured.)
A deep-copied object per bar is the exception: 61,698 copies per site.

### M8.7 Order and determinism

- Secondary runs start at the first call, never ahead of time, until phase H; a
  *prefetch of bars* is allowed (no observable effect except the `rows` count).
- One quota set per run; restart (§M7.4) clears quota, captures, random state and logs
  and keeps windows and datasets.
- Running secondaries in parallel threads is possible later (they share nothing
  mutable but the quota) but not needed: the service already runs stocks in parallel.

---

## M9. Phases

Common to all: a generator per phase used by `fuzz-phase23.mjs --generator`, the
hand-written cases from `probes/` and `pine/` as fixed regressions, and the server
variant of the JavaScript engine as the reference. Bars: (a) the synthetic market
(`market.cjs`, to be moved to `pine-rs/tools/`), which gives both engines the same
answers to `read`; (b) real bars: the one-minute rows inside
`testdata/pine-site-taiwan-lower-timeframes-20261124.json.gz` (2330, 3,203 rows); (c)
captured stocks (`capture-engine.cjs` transcripts replayed), local only.

L1 = raw plots, model, screener view, error text. L2 = the trace, extended with the
captured column of every secondary (`probes/18` shows how the oracle can post them:
per run the ticker, timeframe, key, bar count, first index and values) and the list of
quota keys (`probes/19`). L3 = the slices, statement by statement.

Reads are compared as a *set* of `(ticker, timeframe, range)`, since Rust reads less
often.

| Phase | Content | Size |
|---|---|---|
| **A. First speed** | `RequestEnv`, blocking reads, columnar bars, forming flag; `request.security` at the **top level**, same or other symbol, any timeframe of the site, gaps off, both lookaheads; plans *columns* and *slice* (top-level cut, pruning, effects); numbers and tuples of numbers; alignment §M3.2, §M3.3, calendar lookahead; **dropping helper calls that cannot fail** (§M8.5.3), since it decides the result of the first measurement. | large |
| **B. Positions** (done, §M13; the cut as in §M14 since `e4b67b79`) | sites in functions (cut, last caller), `if`, loops, `?:`; projected slice; time tuple; whole-script replay for IIFEs; the while-loop time-out; the chart-side removal of operands, with the collection-write exception. | large |
| **C. Values** (done, §M14, §M15) | bool/string merge masks, colours (done with B); objects and collections (copy at capture, shared on return), `lower_tf` element types; `request.security_lower_tf` complete. | medium |
| **D. Alignment complete** (done, §M15, with the price charts) | gaps on, hole after a suspension, W/M charts, daily child of W/M, first-intrabar read, bounded first bar; adjusted, Heikin Ashi tickers. | medium |
| **E. Windows, quota, errors** (done, §M14, §M15) | `calc_bars_count`, shared windows and restart, quota keys and limits 40/64, identical-request merge, 404 against other errors, compile-time rules of `pine-request-rules.ts` with their texts. | medium |
| **F. Nesting** (done, §M14, §M15) | `needs` (with its null and parameter rules), nested scopes, `dynamic_requests = false` binding, wasted nested runs. | medium |
| **G. Clock** (done, §M14) | `time(tf)`, `time_close(tf)`, sessions and `timeframe.change` in secondaries; calendar on demand. Depends on decision D1. | small, if M4 has the clock already |
| **H. Sharing and speed** | merged runs (§M8.5.2); the interpreter's hot path, guided by a profile of the slices that remain (below); comparison with each option on and off. | medium to large |
| **I. Market** | all ~1,994 stocks, the user's rules, both engines, results identical; memory and time per stock. | medium |

*Profile for H*, taken by the coordinator on 2026-12-23 with phase B's executable: the user's
rule 8 with its nested requests written out as direct ones and without what is not supported
yet, 2330, 500 daily bars, 61,698 one-minute bars, on the performance cores: 21.7 s against
102.5 s (4.7 times as fast), plots, labels and screener view equal. No single hot spot:
`Vm::eval` about 44 %, allocation and release about 18 % (a `Vec::with_capacity` for every
`Expr::Call`/`CallUser`, the clones and drops of `Value`), `Store::get_with`/`carry`/`init`
about 10 %; 343 µs for one one-minute bar. What rule 8 as written still needs, in the order
of the coordinator's list: nested requests (F), objects as values (C), `calc_bars_count` (E),
`time(…)` and `timenow` (G), tables as parameters and `var` (the server's variant shows none
and prunes them).

Completion criteria:

- A: the generator (one to four sites, expressions of the M2 grammar, five timeframes,
  two lookaheads, up to 30 statements with `var` counters around the sites, so that a
  wrong cut is seen at once) with no difference over 2,000 scripts; the time of a
  synthetic script with 1/5/15-minute sites on 60,000 bars in both engines, and, run
  locally by the coordinator, the time of the user's rule on 2330 with the unsupported
  sites counted. If the rule needs B to run at all, move the needed positions forward.
- B: the generator places a site in every position of §M1.4 and every statement kind
  around it; L3 equal for all slices of the `testdata` scripts with requests.
- C–F: generator options per item; the 339 v6 scripts of `testdata/*.pine` that call
  `request.security*` (`security-20261203`, `security-lower-20261203`, `barmerge-20261204`,
  `adjustments-20261204`, `data-errors-20261206`, `request-options-20261204`,
  `semantics-20261206`, `wrapping-20261204`, `lower-*`, …) equal to the JavaScript
  engine in L1, as far as the phase supports them. They carry TradingView's values,
  not the site's, so compare the engines, not the fixtures.
- H: every generated script twice, with and without sharing, identical including error
  text.
- I: every stock identical, or listed with its reason.

A script outside the phase's range is *refused* with a message, as in M2; the service
can then use the JavaScript engine for it.

---

## M10. Decisions needed and open questions

**Decisions (2026-12-22, coordinator).** They answer D1-D6 below.

- D1: the JavaScript engine is corrected (`7dd613ec`, the engine of the site since
  2026-12-22). Contexts that read unloaded data are recalculated; Rust need not
  reproduce R1. None of the stored notification rules uses the pattern.
- D2: the Node host keeps the feed (the approved plan's first stage).
- D3: one read per dataset; compare `rows` as zero against non-zero.
- D4, D5: copied bit for bit (the approved criterion is "identical").
- D6: counted on the six stored rules: none uses currency, events, financials, ticks or
  seconds, exotic tickers, imports, gaps, lookahead or lower_tf. Each of the enabled
  rule's 8 sites has 0-26 helper calls above it; 3 sites are in functions and 3 in
  blocks, so **the rule runs only after phase B**: A and B are one milestone for the
  first measurement on 2330.

**D1. `time("1W")` inside a request with a fixed start is NaN** (R1). Fix the
JavaScript engine first (recommended: a wrong value today, and it removes the need for
passes in Rust), or copy the defect?

**D2. Who aggregates?** The design assumes the Node host keeps the feed (reads pages,
builds bars, adjusts prices) and Rust only replaces the worker. Moving the feed to Rust
would save the clones on the Node side as well, but is a second project with its own
comparison.

**D3. `requests[].rows`**: may Rust read once per dataset (the number changes, zero
stays zero)?

**D4. Wasted nested runs** (§M5.1): copy them (recommended: they can reach the limit of
40 and raise errors), or run only what is needed?

**D5. The quirks that give NaN or a time-out** (`f(f(close))`, the while loop, `switch`
replaying the whole script) probably differ from TradingView (not checked: unverified) but
are what the site shows today.
Assumed: copy them bit for bit. If the site's behaviour is to be corrected, the
JavaScript engine first.

**D6. Refused at first** (stay on the JavaScript engine): `currency` other than the
symbol's own, `request.dividends/earnings/splits/financial/economic/seed/quandl/
footprint/currency_rate`, tick and second timeframes, Kagi/Renko/line break/point &
figure tickers, imported libraries. Do the user's rules use any of them?

Open, not blocking:

1. The month length used by "requested < chart" for unusual pairs (`"30D"` against
   `"1M"`), and 3M/5D bars: the synthetic market has none. unverified.
2. `ECONOMICS:`, `FUND:` and the price-span charts: read only.
3. Events inside a requested expression: the correction of R1 covers them
   (`noteUnreadData`), not probed.
4. Array columns with unsorted times: assumed impossible; the debug check will tell.
5. A site evaluated by the time-tuple plan against the ordinary slice: equal in one
   probe; the conditions under which they differ (tick charts) are read only.
6. Which rules contain whole-script sites, and how many sites per dataset the user's
   rules have: needed to order H against B. To be counted locally by the coordinator; the
   private scripts were not opened for this document.
7. The production Node version against the one of the probes (time zone data):
   DESIGN.md §5.3.

---

## M11. Traps

Numbered apart from the T traps of DESIGN.md §4. R29, R31, R34, R36 and R39 are of the language
core (M2), found by phase A's generator; phase B's found DESIGN.md T171–T173, §M14's T174.
**Gone** marks what the JavaScript engine no longer does (`931fda97`, `e4b67b79`).

| # | Trap | Evidence |
|---|---|---|
| R1 | **Corrected in `7dd613ec`; nothing to copy.** A kept secondary survived a discovery pass: `request.security(t,"60",time("1W"))` was NaN on every bar; the same with `lookahead_on`, or with any read of `barstate.islast` in the operand, was right. | PK:24-49, PW:300-308; `probes/15`, server variant `probes/22`: `NaN NaN NaN NaN` on the old engine, `1768179600000 1768784400000 …` on the new one |
| R2 | **The script is cut at the request.** Statements below it do not run on the secondary; `n += 1; a = security("60", n); n += 1` counts 1 per bar. | SLI, WB:556-612; `pine/iife.pine` "?:": 5, 20, 35 on chart bars 0, 3, 6; `cut.pine`: 1 above, 11 below `acc += 10` |
| R3 | **Gone (`e4b67b79`).** **Inside a `switch` arm or a loop used as a value there is no cut**: the whole script runs, with everything below. | `pine/iife.pine`, chart bars 0, 3, 6: 7, 37, 67 (`switch`) and 9, 39, 69 (`for`) against 5, 20, 35 |
| R4 | **Gone (`e4b67b79`)**: a loop's body runs once. **`while` with the counter after the request never ends** in the slice: `Loop is too long (> 500 ms)`. | `pine/loop.pine`, `loop1.pine` |
| R5 | **Gone (`e4b67b79`)**: only the copy on the way is cut. **A cut function has no return value**: `f(f(close))` and `g(f(close))` are NaN for good. | `pine/fnchain.pine`, `probes/18`: `_fn1p3` and `_fn3p8` all na |
| R6 | **Unrelated user-function calls stay in every slice**, with their errors: `Index 7 is out of bounds, array size is 3.` from a function the request does not use stops the run. An unused `aa.get(i)` outside a function does not; an unused `close[n]` with a non-constant bad `n` does (RE10007). | PU:260-292; `probes/20`, `24` |
| R7 | **`runtime.error` in a slice**: removed at the top level, kept in functions, and in whole-script replays (gone with `e4b67b79`) kept everywhere. | PU:277-280; `probes/20`: "if stmt" ok, "switch" RE10142 |
| R8 | **Gone (`e4b67b79`)**: every operand is captured on every requested bar. **A conditional request captures conditionally, or not**: operands closed over built-ins are lifted out of the `if`; a local variable or `ta.*` is not, and its state advances only on the secondary's own true bars. | PU:318-395; `pine/cond2.pine`: 9, 24 against 7, 22 and 5.5, 20.5 |
| R9 | **Captured objects are copied once and then shared**: `p = request.security(…, obj)`, `p.n += 100` accumulates over the chart bars that map to one requested bar. | WB:860; `probes/08`: 100, 200, …, 500, 101 |
| R10 | **`needs` is null for a directly nested call**: every other request above is run in that secondary as well (reads, quota, errors); function parameters are not followed. | PX:45-50, 211-222; `probes/11`, `19`: extra `bars TWSE:2317 1W` |
| R11 | **Quota keys**: shape for stable operands, call path for the others; `*` keeps the shape but blocks the merge of identical requests; `"W"` and `"1W"` are two entries, one window. | PU:188-210, 545-735, PR:695-708; `probes/03`, `02`, `19` |
| R12 | **The widest window wins, for all sites of a dataset**, found only at run time and followed by a complete rerun; logs of the first pass vanish. A month counts 31 days: a declared window of 10 daily bars gives `"M"` zero bars, NaN without a read. | PH:6-49; `probes/14`, `12` |
| R13 | **D/W/M as traded read the full history, adjusted ones from 30 days before the chart.** `ta.ema`, `ta.cum`, `bar_index` differ between `"D"` and `"1440"` and between adjustments. | WB:1008, PR:730-733; `probes/12` |
| R14 | **Same symbol, same timeframe is a new run** over the chart's bars unless the operand is stateless: own `bar_index`, own `var`. `"2330"` on a `TWSE:2330` chart is another dataset. | SEC:204-209 + WB:1024; `probes/02`, `13` |
| R15 | **A forming requested W/M bar**: not visible with lookahead off; with lookahead on `barstate.isrealtime` is true and `isconfirmed` false on it, `islastconfirmedhistory` one earlier; its close is in the future and becomes the `to` of a nested request. | PR:339-373; `pine/states.pine`, `probes/12` |
| R16 | **Lookahead on, D chart: the period is found by calendar key**, not by open time: the bar of a requested stock whose first sessions of the week had no trade opens late, but already belongs to the chart's first bar of that week. | PR:177-207, PC:47-79; `probes/01`, `09` |
| R17 | **gaps on**: a second call with the same key on the same bar is NaN (higher timeframes only); after a hole in the chart the gap test starts at the previous chart bar for Taiwan pairs. | SEC:226 `_prevIdx`, PR:753-762; `pine/gapsloop.pine`, `probes/09` |
| R18 | **`calc_bars_count` + lookahead on reads one more bar** to decide whether index 0 is the true first intrabar. | PR:684-694; `probes/12`: `{to: first−1, limit: 1}` |
| R19 | **W chart ← D, lookahead on, first session suspended**: the previous week's last day. | TB:70; `probes/09`: 10 instead of 11 |
| R20 | **Errors of a secondary** carry its own bar number and are raised at the chart's first call, before chart errors below; only status 404 can be ignored. | SEC:340-342 + WB:849; `probes/04`, `14` |
| R21 | **The chart does not evaluate the operand** (no logs, no errors, no `ta` state on the chart), except stateless operands and those that write a collection, even when the result is unused. | PX:272-290, 333-348; `probes/06` |
| R22 | **`dynamic_requests = false` binds nested arguments on the chart**: another symbol than with true, and another read order. | PR:236-297; `probes/22`: 104.77 against 204.77 |
| R23 | **`lower_tf` na is an na array**, not an empty one (`ignore_invalid_*`); no traded bar is an empty one. Element type int only by static knowledge: a `var int` from a function prints `1.0`. | `probes/05` |
| R24 | **na merges by type**: bool → false, string → `""`, colour and numbers stay na; per slot in tuples. Before the first capture, too. | EB:240-262; `probes/08` |
| R25 | **Every site reads its bars separately** today; `rows` counts them all, passes included. | SH:111-116; `probes/14`, `19` |
| R26 | **The history-free pass is applied to slices only**; compare against the server variant. | DESIGN.md §1.14; `probes/07` |
| R27 | **A Rust port is not fast by itself**: about 2.5× on helper functions; keeping the unrelated calls of every slice would keep most of the time. | `probes/21`, `23`; measured in §M12.4 |
| R28 | **A constant or a built-in variable as the operand itself** (`request.security(t, "60", math.pi)`, `… ta.tr)`) is hoisted without `request.param`, and the call does not find the name of its operand: `Cannot read properties of undefined (reading 'match')` on the first bar. `ta.tr * 1` works. Refused. | dump of `const temp_16 = math.pi(); … request.security(p29, p30, temp_16)` |
| R29 | **A function's twice-walked `return`** (DESIGN.md T84), two more cases: below the root of a lazy call's argument `x[k]` is the current value too (`return c ? ta.barssince(high > high[3]) : 5` compares `high` with itself: `$.get($.get(high, 0), 3)`), and nothing inside a *hoisted* record is walked twice (`return math.max(c ? ta.wma(high, 5) : x, 1)` keeps `high`'s real history). | dumps; `gen-m3a.mjs` seeds 1 (script 13) and 6 (script 286) |
| R30 | **`request.param(x, n)` reads `n` back only from a series**: `(1.5)[1]` or `syminfo.mintick[1]` as the operand is the value itself, where `plot((1.5)[1])` is na. | `mW` in the bundle; `gen-m3a.mjs` seed 2 script 238 |
| R31 | **Functions nothing calls** may still stop the script: the transformer leaves a name bare in `(x[1])[2]`, `(c ? x : y)[1]`, and `T.new()` of no type stays; the sandbox refuses them (`Undeclared identifier "x"`). Rust refuses such a script. | `gen-m3a.mjs` seed 2 scripts 5, 236, 500 |
| R32 | **Candles and literals on the chart's own dataset run no script** (§M1.3 step 6): `request.security(syminfo.tickerid, timeframe.period, 100)` does not raise the errors of the helper calls above it, although the same operand on another dataset does. A site whose timeframe changes from bar to bar may do both. | SEC:204-209 + WB:1024; `gen-m3a.mjs` seed 2 script 284 |
| R33 | **An argument left of a request runs in its slice**: `math.max(f(close), request.security(…))` has `const p4 = math.param($.call(f, …))` ahead of the request, so `f` runs on the requested bars; `f(close) + request.security(…)` does not (the sum is evaluated in the statement, after it). | `m3a-cases.txt` "the cut goes through the statement of the request" |
| R34 | **A `var` in a block and a plain variable of the same name around it** (`if c ⏎ var v = 1`, later `v = 2`) do not compile: the generated `var v` belongs to the whole function and meets `let v` (`Identifier 'v' has already been declared (7:4)`, a position in the generated text). Refused. | `gen-m3a.mjs` seed 5 script 474 |
| R35 | **A missing price or volume is NaN by the time the engine has it** (`pine-feed.ts:14`), for the chart and for every `bars` answer. A `null` would act as 0 (`null * 2`), so a harness that answers with `null` finds differences that do not exist. | `pine-feed.ts`; first run of `gen-m3a.mjs` |
| R36 | **Every argument keeps its place ahead of the calls a later argument hoists** (`const p1 = math.param($.call(f, …)); const temp_1 = ta.sma(p2, …)`), whatever its `param`: `math.max(f(close), ta.sma(array.size(a), 3))` reads the array after `f` wrote it; the same for `nz`, `ta.*` and the outputs. M2 had this for the plain `param`s only; the values of such a script were wrong. | `slices-m3.mjs` seed 3 scripts 0 and 278; `m3a-cases.txt` "R36" |
| R37 | **What is written into a collection or an object counts as a write of the variable** for CE10057 (`q.push(f(x))` with a label in `f`, then a request of `q.size()`), with the conditions around it. These rules run before the sandbox's validation: a script with an undeclared name as well gets CE10057. Refused, both. | `slices-m3.mjs` seed 3 script 648; `gen-m3a.mjs` seed 102 script 140 |
| R38 | **An operand `x[<computed>]` itself keeps its offset in the other slices, not `x`**: the offset is a hoisted `$.stockHistoryOffset(…)`, an effect, while `request.param(x, temp)` behind a false guard is none. What `x` alone needs does not run there, and cannot fail there. In `x[<computed>] + 1` the check is inside the value and `x` stays. | `slices-m3.mjs` seed 3 scripts 503, 758, 790; `m3a-cases.txt` "R38" |
| R39 | **A built-in variable of `ta` with a state, written as an argument, is hoisted ahead of the whole statement of the script's body** (`const temp_4 = ta.pvt("_ta3"); if (…) … else if (…) …`, DESIGN.md T113), also from an `else if`, its test, and an IIFE's statements: it runs on every bar. M2 stopped at the inner `if`; the values were wrong wherever another branch had run. | hand probe `j1`; `m3a-cases.txt` "R39"; `gen-order.mjs` |
| R40 | **Whether an operand runs in every context is decided by names** (`reachesCall(writesCollection)` over `definitions`, `pine-request-expressions.ts:112-155, 276-284`). `for (const x of a)` gives `x` no definition, so the way does not lead from `x` to `a`; an IIFE that assigns a variable mentions it, so it leads to everything the variable is assigned. And unrelated things share names: `$stock_history_0` is the first value *each* function captures for its history, `__result` the value of every loop, a local called `sum` answers to `math.sum`. What controls a name (`controlled`, for the requests an operand needs, R51) does lead from the `x` of `for x in a` to `a`, but not from the names of `for [i, x] in a`: a pattern has none; until M4 the Rust compiler took both alike, and a slice made requests it did not need (`gen-m3d.mjs` seed 888015 script 68). A method that is called on an expression without a check (`x.v.push(1)`, `a.copy().push(1)`) writes no collection for this rule. The Rust compiler asks twice, once following the names that surely stand in the text (R51) and once every name it may have; when the answers differ the script is refused (`of an expression whose locals share their names`). | `slices-m3.mjs` seed 23 scripts 562, 642; `m3a-cases.txt` "R40"; `slices-m3.mjs` compares the answer of every site |
| R41 | **Identical requests are merged before anything is sliced** (§M1.7), so the second one's slice never runs, nor do the errors of the calls between the two. Same block and scope; an `if`, a loop, `break`, `continue` or `return` between them ends it. Named arguments, of the request and of the `ta.*` in it, are put in their places first (`expression = …` is the third), and a place left empty is not the default written out: `…, barmerge.gaps_off` and nothing are two requests. Never merged: a tuple declaration (a JavaScript block of its own), an operand with `*` (rewritten before), with `time`, `bar_index`, `barstate.*`, `%`, a call other than those `ta.*`; `ta.change`, `ta.mom`, `ta.roc`, whose last argument is a source frame; and in a function any `ta.*`, whose state has the call path in its name. | `m3b-cases.txt` "review: h02", "merge"; L3 seed 9003 scripts 50, 114; `grid-m3.mjs merge named inner` |
| R42 | **What makes an operand closed is read off a tree with leftovers.** `projectPineRequestCapture` walks the tree the transformer changed in place; nodes it rewrote still hold their old parts, names no scope knows. So a *called* built-in variable (`math.pi`, `color.red`, `ta.tr`, `ta.obv`), and any function that declares or assigns a variable of its own, make the operand not closed, and it is cut out of the script instead of lifted. `x[<computed>]` as the whole operand is not closed (its offset is hoisted, R38), inside an expression it is. A call with arguments is closed only where it is evaluated lazily and outside functions (elsewhere its arguments are records). Members of enums, `T.new` and variables are not. The time tuple's program is written out and parsed again: no leftovers there, but it takes only numbers, `math.*` (not `random`), `ta.*`, `syminfo.*`, `timeframe.*`, `na`, `nz`; `time`, `time_close`, `dayofweek`, … where they are a whole element of the tuple a function returns (`$.get(time, 0)`), not in an expression or an IIFE (`time.__value`, a member of something else); no constant of another namespace (`dayofweek.monday`). | `pine-sema/tests/m3b.rs`; `m3b-cases.txt` "position: proj …"; `grid-m3.mjs plan` |
| R43 | **Gone (`931fda97`)**, but for the `while`: its request is still made at every test and stays refused. **Where the engine itself fails.** In a `for` bound the request is not awaited: `Cannot call "int" with argument "x"="[object Promise]"`. A bool's or a text's request (one that gets a merge mask) in any operand evaluated lazily, `c and request.security(…, close > open)`, `c ? request.security(…, syminfo.ticker) : ""`, an `if` value, overflows the transformer's stack (`Maximum call stack size exceeded`). **An ordinary way to write Pine that the site refuses today.** In a `while` condition the request is made and its operand captured in place, at every step. All refused in Rust, with another message. | `m3b-cases.txt` "lazy: …" (those that run), the refused ones in `pine-host/tests/m3a.rs` |
| R44 | **Gone (`931fda97`)**: it is hoisted. **A request in the arguments of a call that is evaluated lazily** (`c ? nz(request.security(…)) : 1`) is not hoisted: it is made, and its operand captured, where the condition holds on the *requested* bars. Refused. | same |
| R45 | **`needs` is null as soon as the operand, or a condition or a loop around the site, leads to any request** (every hoisted call has plain names as arguments, §M5.1): then the secondary makes every other request it still has, with reads of its own. A function's captured globals count (`e_9[1]` in a function). The conditions are those under which the operand's statements stand (`controlled`): of an `if` its test for both branches, of a `switch` over a value every arm's test for each arm, of a loop its header. They are no part of the slice any more (§M1.5), so all this decides is whether what is left there of other requests is made. | `m3b-cases.txt` "r45"; `gen-m3b.mjs` seed 9013 script 142 |
| R46 | **On a last requested bar that is still forming, a request met there for the first time stops the script**: `Pine 即時資料請求只能使用歷史 K 棒已存取的資料集與運算式`, by the site, the call path, symbol and timeframe, also for a request the slice does not need. So a slice with such a request keeps every call when its last bar is forming (`Program::forming`). | `pine-requests.ts` `recordRequest`; `gen-m3b.mjs` on W and M |
| R47 | **Gone (`931fda97`)**: the call stays on the path until its promise ends. **Behind an `await` a function's call path starts at the script again.** `$.call` takes the path off the engine's stack when the function returns, and an `async` function returns at its first `await`: what it calls behind a request, `_fn3\|_fn7`, has the path `_fn7`. Two callers then share the variables, `ta` states and requests of everything called behind a request: with `h(x) => a = request.security(…)`, `count() + a`, two calls of `h` advance one counter twice a bar. The first call decides for the shared request (its captures, its secondary). A function is `async` when its text has a request, a call of such a function, or an IIFE with one, whether or not that runs; it gives `undefined` where another function gives na (`str.tostring` prints it). The operand itself stands ahead of its own `await`. | `m3b-cases.txt` "await: …"; `gen-m3b.mjs` seed 9004 script 224 |
| R48 | **A request for the chart's own ticker and timeframe, written as the host writes them, gets the chart's bars wherever it is made** (`isChartSeries`): inside `request.security(t, "60", …)` on a `1D` chart, `request.security(t, "1D", ta.cum(1))` counts from the chart's first bar, not from the first listed; no read, and neither its range nor its `calc_bars_count` counts. `"D"` on the same chart is another dataset and is read. The same goes for a request that runs on its caller's own bars (§M1.3 step 6, `chartRequestSource`): whatever is asked for below it with that ticker and that timeframe gets the caller's bars, however deep, here cut to the range and the window asked for. | `gen-m3b.mjs` seed 9102 script 21; `gen-m3c.mjs` seed 9501 script 866; `m3c-cases.txt` e03, e18; 125 chains of three timeframes |
| R49 | **An object as the operand's value is taken for the named arguments** (`remaining_options` in the bundle's `sr`: any object but a series, an array literal or a point). Where the operand is evaluated on the chart (it writes a collection, R40), a request that gives an array, a map, a matrix or an object loses every argument behind it: `lookahead_on` is off, `ignore_invalid_symbol` false, `calc_bars_count` none, in the quota key too. Where the request is not made it gives `undefined`, not its operand. Its fields are spread over the arguments: an object with a field `gaps`, `symbol`, … is refused. | `gen-m3c.mjs` seed 9302 script 175; `m3c-cases.txt` e04, e05 |
| R50 | **A tuple declaration is a block of its own** (`{ const p3 = …; const temp_4 = await …; … }`), so its slice is always "more than the beginning of the body": an operand that needs nothing around it is lifted, and the statements ahead of it do not run there, with their errors. Where the value is a block (`[a, b] = for …`) it is not lifted (DESIGN.md §4 T260). `x = request.security(…, hlc3 * 2)` at the top level is not lifted. | `gen-m3a.mjs` seed 9101 scripts 47, 140, 212, 472; `m3c-cases.txt` e01, e02 |
| R51 | **What an operand needs, and whether it writes a collection (R40), is decided by Pine names.** The transformer leaves every declaration as it was written in the tree (R42), so a name stands for each variable declared so, in any function or block, with its value and its conditions; a `:=` gives a name nothing. And any identifier is such a name: a parameter (read or not; until M4 the Rust compiler forgot the parameter that the operand itself reads, `f(x) => request.security(t, tf, x)` beside a global `x` from another request: the other requests of the slice were not made, `gen-m4a.mjs` seed 777009 script 233), a variable that a function on the way declares, all names of a tuple declaration, the fields of a type that is made, the `sma` of `ta.sma`, the `first` of `a.first()`. Two functions with a local `a`, one of them from a request, are enough to make `needs` null for the other's: the slice then makes every request left in it, which costs reads and can end the script at the 41st. Read global variables count by their storage, not by name. What stands in a loop also depends on its counter, so `for i = 0 to 2` around an assignment leads to the bounds of every other loop over an `i`. The values functions capture for their history (`w[1]` in a function) are called `$stock_history_0`, `_1`, … in each; `bar_index` has its own (`$stock_bar_index`). A write into an object or a collection gives a name nothing (for the rule against drawings it does, R37). Rust follows the same names; where the answer hangs on a word that only the generated text may have (`value`, `title`, the arguments of built-ins, constants of namespaces) the script is refused. | matrices of 170 scripts (`m3c-cases.txt` "one name", e19, e21–e25); `gen-m3c.mjs` seed 9302 scripts 65, 185, seed 9501 script 1378; `gen-m3c-dense.mjs` |
| R52 | **The function a copy is made of may stay, and with it what it reads.** Copy and function have the same storage names. A declaration that stays in the copy reads its own name (`$.init($$.let.fn1_x, …)`), so the dead-code pass keeps the function's declaration too, with it the whole function though nothing calls it, and with that every global statement it reads: these run on the requested bars and may fail there. A copy none of whose variables is read leaves nothing behind. | `gen-m3b.mjs` seed 9202 script 669; L3 seeds 9401, 9402; `m3c-cases.txt` e10 |
| R53 | **When a script runs again (§M2.2), what kept requests gave comes along** (`pine-request-reuse.ts`), and an object with what the chart wrote into it: `o = request.security(t, "60", T.new(close))`, `o.f += 1` adds one more for every pass. An error of the engine, not of Pine; to be corrected with the next batch. Rust refuses a script that runs again after a request without a window gave an object or a collection. The same reuse gave requests made inside others their old, narrower window: corrected in `e4b67b79` (`dropNestedRequests`). Since §M16 Rust refuses only where the script did write into one, and for every reason to run again (DESIGN.md T203). | `gen-m3c.mjs` seed 9303 scripts 48, 128 |
| R54 | **The bar ahead of a window is looked up with the window as it is now.** With lookahead on, a bar ahead of the window's first is read (`stockFirstIntrabarOutsideWindow`) only while the dataset still has one: once another request has asked for all its bars, no more. In the pass that is thrown away this decides a read, never a value. | `gen-m3c.mjs` seed 9302 script 56; `m3c-cases.txt` e06, e07 |
| R55 | **A function is one function whatever types it is called with.** Rust compiles one version for each; the storage names are one set, so for what R52 keeps the versions count together: with `f(hl2)` left in a slice, the copy of `f(bar_index)` on the way keeps the requests above its own. | `gen-m3c-dense.mjs` seed 9601 script 765; `m3c-cases.txt` e26 |
| R56 | **A tuple declaration whose value nobody reads leaves itself behind.** The dead-code pass empties `[a, b] = request.security(…)` in a function, but its tickers are effects (R63), so its block stays, and in the tree the declaration as it was written (R42), the request in it too. With that the function still "reaches a request": an operand that calls it has `needs` null (R45) and is evaluated in every context (R68). `x = request.security(…)` leaves nothing. | `gen-m3d.mjs` seed 10103 script 81; `m3d-cases.txt` f05 |
| R57 | **The last bars of a price chart have no close time.** Renko, Kagi, line break and point & figure bars carry `syntheticIndex`, and one that is not finished `pendingClose`: `closeTime` is na for these (`time_close`, `barstate.isconfirmed`), several at the end of a dataset may be. `observedCloseTime` keeps the real one. A request made on such bars asks for data up to `last.closeTime`, or where that is none the end its own caller asked for, or now. A bar that is forming finds the bars within it by their opening, not by their close. | `m3d-cases.txt` b08–b17; `grid-m3d.mjs` families ticker, around |
| R58 | **With gaps a value is given once** (`_prevIdx`), by written call, call path, ticker and timeframe, for datasets that are not lower: not by the arguments, so two calls of one site that differ only in `lookahead` share it; and a call in a loop gives it in the first turn alone. | c10–c12; `grid-m3d.mjs arguments` "loop" |
| R59 | **`…;standard` is the plain dataset**, on the chart's symbol the chart's own bars: no read. `ticker.standard()` of a symbol with settings is the plain symbol; without an argument it is of the running symbol. | b01, b14, a02 |
| R60 | **A ticker is a text, and two spellings are two datasets.** The functions write the keys in an order of their own (`inputs`, `symbol`, `type`; `adjustment` … `symbol` as given), `syminfo.tickerid` on such bars gives them in ascending order; a setting that is left out is not written. The quota, the cache and the reads go by the text. | a01–a14 |
| R61 | **Adjusted days, weeks and months are read from 30 days before the chart**, `adjustment.none` and plain ones from the first (`stockFullSecurityHistory`): `bar_index` and `ta.cum()` of a request differ between the two for that reason alone. | b02–b04 |
| R62 | **Heikin Ashi of a symbol with settings is refused by TradingView's rule**: `Invalid indicator properties. …`, before the first bar if the compiler can tell the ticker (`_stockInvalidFixedHeikinAshi`: literals, constants, `ticker.*` of these, an `input.symbol()`'s default, in a scope no known test rules out), whether or not the request is ever made; else when it is made. | a17, a18; `testdata` ticker-stock-options |
| R63 | **`ticker.*` calls are effects**: never pruned, so `x = ticker.renko(…, -1)` that nobody reads stops the script, and a slice runs those above its request. Named arguments are put in their places with `undefined` in the holes, which `ticker.renko()` and `ticker.new()` read as the default. | a14–a16 |
| R64 | **`timeframe.change()` remembers the last finished bar it ran on**: on several forming bars (R57) each is compared with that one. | `grid-m3d.mjs` 6 cases of the family around, "clock"; b17 |
| R65 | **What `request.security_lower_tf()` gives is typed by the compiler or by its first value.** An int array only where every slot is known to be an int (`intColumns`: static types, or candles that are times); else the first value decides, and an empty array is one of floats: `a.push("x")` fails on a day without bars and works on the next. Where the request is not made (another request's slice) it gives the operand's value in an array of one. | d02, d03, d23, d32, d38–d40 |
| R66 | **Candles of the caller's own last bars run the script.** `request.security_lower_tf(syminfo.tickerid, timeframe.period, close, calc_bars_count = 3)`, or in a script with a `calc_bars_count`, has a plan of candles, but the path for the caller's own bars does not know it: the slice runs on these bars, with its counters and its errors. | d29, d30; `grid-m3d.mjs arguments` "own" |
| R67 | **Two calls of `request.security_lower_tf()` alike are one site and two arrays** (§M1.7's merge): one entry in the limit, one read, but what the script writes into one array the other does not have. | d15 |
| R68 | **`dynamic_requests = false` finds a nested request's symbol on the chart.** An operand that reaches another request is evaluated in every context; on the chart that makes the inner request, by written call and call path, with the chart's symbol and timeframe for `""` and `syminfo.tickerid`; the slice then takes the values of that ticker and timeframe, whatever its own arguments are. The quota counts the chart's key, so the inner one counts once. The rule on forming bars (R46) is not applied. | `grid-m3d.mjs fixed`; e17–e20, e33 |
| R69 | **The static rules look at names.** `request.security() 的局部呼叫需要 dynamic_requests=true`: a request in an `if`, a loop, a `switch`, `?:`, `and`, `or`, or in a function that has such a place around it, or is called from one. A function called at the top level is none. A series argument is found through variables, parameters and calls (a `var`, a reassigned name, a parameter declared `series`), not by the type checker. The same rule book has the ones for `request.security_lower_tf()` whatever the setting: no variable that changes as the operand itself, no collection, no counter of the loop around it. | e01–e39, d11–d13 |
| R70 | **A computed `gaps` or `lookahead` is checked when the request is made, after symbol and timeframe.** An ordinary text passes the compiler (`input.string("on")`, and `barmerge.lookahead_on` in the place of `gaps`) and stops the script there: `request.security() 的 gaps 必須使用 barmerge.gaps_on 或 barmerge.gaps_off`. | c19–c24 |
| R71 | **A zone's name is tried as it is written**: `" America/New_York"` with a space is none, and `hour()` then gives UTC, `timestamp()` its error; `GMT0` is one, `GMT-00` none; the case does not count. | `m3d-cases.txt` g01–g12; every name of `zones.txt` at 1,500 instants |
| R72 | **The arguments behind the expression run behind it**, on the requested bars too: `const p3 = …the operand…; const p5 = request.param($.call(f, …))` belong to one statement, and the slice ends behind them. `request.security(t, "D", a.size(), gaps = f(close))` with a push into `a` in `f` counts one less than with `f` ahead. Until 2026-12-24 the Rust compiler ran them ahead of the operand (`calc_bars_count`, `gaps`, `lookahead`, `ignore_invalid_*`): another value where they write what the operand reads. Named arguments go in the places of the parameters first. | `m4b-cases.txt` "a second argument behind that pushes"; `grid-m4b.mjs effects` |

---

## M12. Phase A as implemented (2026-12-22)

### M12.1 Where it is

| File | Content |
|---|---|
| `pine-sema/src/request.rs` | the call: arguments, the operand with what it hoists (`Step::Operand`), the columns plan, the shape for the limit; what is refused |
| `pine-sema/src/slices.rs` | what each site runs: the cut, the pruning (`dead::Mode::Slice`), the other requests' values, the numbering and the history of the slice; the chart without the operands; which operands run everywhere (`Reach`) |
| `pine-sema/src/dead.rs` | the pruning of §M1.6 as a mode of the chart's, and once more for the calls that cannot fail |
| `pine-sema/src/fallible.rs` | which expressions cannot fail (§M8.5.3) |
| `pine-sema/src/irwalk.rs` | walks over the IR, its renumbering |
| `pine-vm/src/ir.rs`, `request.rs`, `interp.rs` | `RequestSite`, `Plan`, `Expr::Request`, `Step::Capture`; the trait `Requests`; the captured column (`Captured`); `Vm::capture` |
| `pine-vm/src/bars.rs` | bars shared by runs (`Rc<BarData>`), the forming last bar in `barstate.*` |
| `pine-request/src/lib.rs` | `RequestEnv`: datasets read once, symbols, the limit, the entries of a site, the run of a slice, the choice of the bar |
| `pine-request/src/align.rs`, `periods.rs`, `market.rs` | the cursors of §M8.4; week and month ends, exchange days; `RequestProvider` |
| `pine-host/src/main.rs`, `wire.rs`, `memory.rs` | blocking `read`s, bars as columns or rows, the memory limit |

### M12.2 What it takes

`request.security()` in a statement of the script body, not in a lazy operand:

- symbol and timeframe: any string, also one that changes from bar to bar; `""`; the chart's
  own dataset (a run of its own, or the chart's candles for a stateless operand, R32);
  minutes, days, weeks and months, with any multiplier the site takes; a chart of any of
  them;
- `lookahead` on and off as written constants, `gaps_off`, `ignore_invalid_symbol` as a
  literal; positional or named arguments;
- an operand that is a number or a tuple of numbers: written out, returned by a function or
  by a `ta.*`; everything the language core takes inside it and above it;
- the value anywhere in the statement: an argument, an operator's operand, with a history.

Refused, each with its place (`not supported yet: …`): a site in a function, a block or a
lazy operand (phase B); bool, string, colour, object and collection operands,
`security_lower_tf` (C); `gaps_on`, adjusted and synthetic tickers, `ECONOMICS:`, `FUND:`,
seeds (D); `calc_bars_count` of the call or the declaration, more than 40 requests (E);
an operand that needs another request, `dynamic_requests = false` (F); `time(tf)` (G);
`currency`, the other `request.*`; an operand that calls a drawing function (the
JavaScript engine's CE10057); a constant or a `ta` variable as the operand itself (R28);
seconds and ticks; an argument that may fail and is not in a record of its own yet, left
of a request in a `ta.*` call (`ta.sma(close[i], int(request…))`); a chart on the extended
session. The rest is what the language core refuses.

### M12.3 Decisions made on the way

- **The slice is cut from the IR**, not from the syntax tree: the hoisted steps of a
  statement are in the order of the generated JavaScript already, so "up to and including the
  statement that evaluates the operand" is a prefix of statements and of the last one's
  steps. An argument left of the request that may fail is hoisted ahead of it (R33).
- **Another site's operand stays in the analysis** of a slice (`Step::Operand`), because the
  guarded text keeps what it reads alive, errors included; it is dropped afterwards. A
  request that stays in a slice (a kept call reads its value) is na there, or the
  operand's value when that runs everywhere: decided at compile time, so no slice of
  phase A makes a request.
- **An operand that reaches a write to a collection runs in every context**
  (`everywhere`), the chart included. The JavaScript engine follows names, so a script whose
  answer depends on two things sharing one name is refused (R40).
- **`Captured` keeps numbers in columns**, one per tuple slot, and turns a column into
  values when something else comes by (`undefined` in a tuple).
- **Dropping calls** (§M8.5.3): an abstract run of the slice finds which kinds of values, and
  which few constants, every variable, parameter and result may be; a call goes when its
  whole body cannot raise an error or be seen. The lengths of `ta.*` must be known whole
  numbers (literals, inputs, arithmetic of them); a function is judged by all its calls.
  `pine-host --keep-calls` turns it off; every generated script ran both ways.
  Two sharings of §M8.5 are left for later: one run for several sites, identical requests.
- **Bars as columns** (`tools/columns.cjs`): `{count, columns: {time, closeTime, open, high,
  low, close, volume}, forming?}`, 64-bit little-endian floats in base64. The array of
  objects is still read. Dates and prices are the bits Node has.
- **Memory**: the process counts what it allocates (`memory.rs`) and stops at 2 GB
  (`--memory-limit`): it answers the run with `not supported yet: a script that needs this
  much memory` and ends with code 3; its host starts another. A read of more than 4 million
  bars is refused before it is converted. The engine runs on a thread with 256 MB of stack.

### M12.4 Checked

All with one executable (sha256 `93c16dac9a5e56e1`…, the build of these sources), against the server's
runtime 7dd613ec; the tables are in `tools/README.md` ("M3 的 A 期").

- `fuzz-m3.mjs`: 2,100 scripts on two charts, 0 different, none different with every call kept; two new
  seeds of 100 scripts on four charts, 0 different. About a tenth are refused.
- `slices-m3.mjs`: 3,616 slices equal statement by statement, 0 different; the answer of
  `everywhere` (R40) equal at every site.
- `corpus-m3.mjs`: of 265 scripts of `testdata/` with a request 16 are taken, all equal.
  `corpus-phase1.mjs`: 515 of 1,237 version 6 scripts taken, all equal.
- M2 phases 1–8, 300 scripts each with traces: 0 different.
- Speed, a daily chart on 60,000 one-minute bars: 1,195 → 109 ms with four requests and nothing
  to drop, 12,325 → 150 ms with 26 calls the requests do not need. With every call kept Rust is
  1.7–8.5 times as fast: the rest is the dropping (§M8.5.3). No script of a user was measured.

**What the first round missed.** 2,100 generated scripts were equal while R36–R40 were still
wrong; the comparison of the slices' text (L3) and hand-written cases found them. The generators
hardly ever wrote such statements (counts in DESIGN.md §3, phases 4 and 6); they do now.

---

## M13. Phase B as implemented (2026-12-23)

*This is the state against the engine 65b48543. Since `931fda97` and `e4b67b79` R43 (but for
`while`), R44, R47, T172 and T173 are gone, and the slices go straight to their request: `awaits.rs`,
`Plan::Asked`, `Expr::Await`, `starts_anew`, `endless` and the whole-script replays went with them,
`cut` moved to `cut.rs` (§M14).*

### M13.1 Where it is

| File | Content |
|---|---|
| `pine-sema/src/request.rs` | the positions and what is refused in them; identical requests (`fingerprint`, R41); whether an operand is closed (R42); the merge masks (`request.merge`); bool, text, colour and enum operands |
| `pine-sema/src/slices.rs` | `operands` (where each site stands, what is around it), `Compiler::compile` (which plan), `cut` (at every level, functions and the last caller), `projected`, `time_tuple`, `paths` and `along` (a program for each call path), `starts_anew`, `Settle`/`Own` (the other operands, the own one), `endless` (R4 at once) |
| `pine-sema/src/awaits.rs` | R47: which functions wait, where that can be seen, which calls may share a frame, one number for the calls of a function compiled twice |
| `pine-sema/src/front/rules.rs`, `booleans.rs` | the rule against a loop's variable in an operand with its text; the types behind the masks (`Notes.merges`) |
| `pine-sema/src/front/names.rs` | T148: a namespace beside a variable of its name |
| `pine-vm/src/ir.rs`, `interp.rs` | `Plan::{Run, Paths, Asked}`, `SliceKind`, `Expr::{Skipped, Await, Named}`; `Vm::path` beside `Vm::frame` |
| `pine-vm/src/request.rs`, `pine-std/src/core.rs` | captured columns of bools and of any value; `merge_request` |
| `pine-request/src/lib.rs` | one entry for each site, or for each call path of it |

### M13.2 What it takes

`request.security()` anywhere a call can stand: functions (called from several places, from
each other, in loops, as methods), `if`/`else if`/`else` blocks and tests, `for`, `for … in`
and `while` bodies, switches (subject, arms, statement and value), `?:`,
`and`/`or`, values that are an `if`, a switch or a loop, arguments of any call, `array.from`,
`T.new`, field assignments, `var` and `once`, plots and their colours, logs. It gives numbers,
bools, texts, colours, members of enums, or a tuple of them, with a history of any of these.

Refused, each with its place:

- where the JavaScript engine fails itself: a loop's bounds, bools and texts evaluated lazily
  (R43); and a `while` condition, where the operand is captured in place;
- where the operand would be captured in place: arguments evaluated lazily (R44), an `else if`
  test whose operand has a history record (hoisted ahead of the whole chain behind the guard);
- nesting (phase F): an operand with a request in it, one that needs another request, or a
  condition around the site that does while another request is left in the slice (R45);
- objects and collections as values (C); what phase A leaves to D–G;
- a function called ahead of a request in one of two versions compiled for different types, when
  no version takes both (an int and a float are fine: the float's); more than 400 call paths of
  one site; the tuple of a time plan called with constants;
- `ta.sma(close[i], int(request…))`: an argument of a `ta.*` that may fail left of a request (as
  in phase A; none of 7,000 generated scripts had one);
- a site in a function nothing calls, beside drawings; a function that makes a request in the
  bounds of a loop, and what else DESIGN.md T172 and T173 refuse.

The refusal a script met most was the condition: `if x > 1` with `x` from one request and
another request in the block, a usual way to write a dashboard (taken since §M14).

### M13.3 Decisions made on the way

- **One program for each call path** (`Plan::Paths`). The operand runs on the path asked for
  only. The functions along the path are copied with variables of their own, the other calls of
  the same functions keep the originals; so the analysis of what may fail knows the arguments
  of that path, and calls on other paths can go (§M8.5.3). At most 400 paths of a site; the
  limit of 40 requests comes first.
- **One program that looks at the path** (`Plan::Asked`) where a call on the way may stand
  behind an `await` (R47): the path then depends on what ran.
- **`Expr::Await` stays only where it can be seen**: in a function with a call behind it that
  keeps something between its bars (a `var`, a history, a `ta` state, a request). There the
  calls that may share their frame, and what decides where a path starts, are never dropped.
- **A whole-script replay is the program itself** with the operand captured where it runs; the
  other requests give their operand's value or na as in a slice.
- **An endless `while` in a slice** (the statement that ends it stands below the request) raises
  `Loop is too long (> 500 ms)` at once when nothing in it can fail first; otherwise it runs its
  half second as in JavaScript.
- **`keep_slices`** (`__ir`): the slices as the JavaScript engine compiles them are kept beside
  what runs, for L3.
- **Not done**: merging runs of several sites, or identical requests across blocks (§M8.5.2):
  phase H, with the measurement above.
- `time`, `dayofweek` and the like returned from functions, branches, tuples and switches
  (DESIGN.md T149), and variables named like namespaces (T148): both stopped the user's rules
  before any request did.

### M13.4 Checked

All with one executable (sha256 `b535ea05c04d829b…`: these sources; the linker writes its time and
an id into 24 bytes, so another build of them has another hash), against the
server's runtime 65b48543; the tables are in `tools/README.md` ("M3 的 B 期").

- `fuzz-m3.mjs --generator gen-m3b.mjs`: 2,000 scripts on two charts, 0 different, none different
  with every call kept; two new seeds of 100 scripts on four charts, 0 different. 11 % are refused.
- `slices-m3.mjs`: 4,587 slices of generated scripts and 3,484 of the grids equal statement by
  statement, 0 different, which plan each request gets included.
- `grid-m3.mjs`: 3,275 scripts on two charts, 0 different, none of them an error.
- `corpus-m3.mjs`: of 265 scripts of `testdata/` with a request 23 are taken (16 before), all
  equal, their slices too.
- Phase A's generator, 500 scripts on two charts; M2 phases 1–8, 300 scripts each with traces; the
  whole corpus: 0 different.

- Speed, a script shaped like a rule (eight requests: two at the top, three in functions, three in
  `if` blocks; one-minute bars, 204 days): 27.9 s → 0.62 s, with ten helper calls the requests do
  not need 87.6 → 0.59 s; with every call kept 20 and 17 times. **A real rule gains less**: the
  user's rule 8, 4.7 times (§M9, H): its operands are heavy themselves. Memory: 93 MB at most.

**What random scripts missed.** Rules that decide by *what stands where* were wrong while
thousands of generated scripts were equal: R47 needed two calls of one function behind a
request; a time tuple with `time` in it, a merge by named arguments and a function in two loops'
bounds had never been written. L3 found some once the generator wrote them; the rest came from
taking one rule and crossing it with everything it can meet, one difference a script
(`grid-m3.mjs`): a few minutes to write, seconds to run. Do that first for the next phase.

One order is known to be another: the engine hoists the built-ins of an argument that also holds
the history of an expression, `f(ta.cum(1) * (ta.change(x) > (c + 1)[1] ? a : b))`, nested ones
first; `pine-sema/src/order.rs` keeps them as written there. The values are the same, and which of
two errors comes first could differ. `slices-m3.mjs` counts such slices apart (`reordered`).

---

## M14. What the rules need: nesting, objects, windows, the clock, tables (2026-12-23)

Taken out of the order of §M9 because the measurement on rule 8 said so: its rewritten form ran
4.7 times as fast, and what was missing for the rule as written lay in four phases.

### M14.1 Where it is

| File | Content |
|---|---|
| `pine-sema/src/cut.rs` | §M1.5: `straighten` (one way to a request: the branch, the loop's body once, the IIFE's statements, the call alone), copies of the functions on the way; `separate` (their variables, once the dead-code pass has taken them for one, R52) |
| `pine-sema/src/slices.rs` | `Compiler`: for each request `ways`, `cut` (by way), `plan` and `program` (by way and by the requests around it that the slice can see), `nests` (`needs`, R45, R51), `meets`; `Settle`, `Own` (which operands are evaluated, which requests made); `Reach` (names, R51); `words`; `unseen` (T174); `place`, `kept` (for L3) |
| `pine-sema/src/request.rs` | requests in operands, objects and collections as values (`request.unmade`, R49), `calc_bars_count` |
| `pine-sema/src/dead.rs`, `func.rs` | copies, versions and marked functions in the dead-code pass (R52, R55, T174) |
| `pine-sema/src/tables.rs`, `outputs.rs`, `pine-draw/src/table.rs`, `model.rs` | the type `table`: functions, methods, setters, bounds, the model |
| `pine-std/src/projection.rs`, `environment.rs` | `time()`, `time_close()` (`pine-clock.ts`, `pine-session-clock.ts`), `timenow` |
| `pine-vm/src/ir.rs`, `interp.rs`, `object.rs`, `request.rs` | `Plan::Paths` of shared programs, `RequestSite::{id, object, objects}`, `Expr::First`; the calendar read when a year is first needed (`Clock`); `object::snapshot` (a value is copied once when it is captured, then shared) |
| `pine-request/src/lib.rs`, `place.rs`, `windows.rs` | `RequestEnv` (what all runs share), `Caller` (one run; makes the requests of its bars), `Source` (R48); windows, restarts; the time by depth |

### M14.2 What it takes

- **Requests in requests**, to any depth: written in an operand, in functions, blocks, tuples and
  conditions, through variables and parameters, one function asked for from several depths; which
  of them run where, their reads, their entries in the limit of 40, their errors.
- **Values**: objects of the script's types (with numbers, bools, texts, colours, members of enums,
  objects, collections), arrays, maps, matrices, alone or in a tuple; na, history, changes after the
  fact. A field's default may be a member of an enum.
- **`calc_bars_count`**, of a request and of `indicator()`: the shared window, the second pass, the
  chart's own bars.
- **The clock**: `time(…)`, `time_close(…)` with a timeframe, a session, a zone, `bars_back`,
  `timeframe_bars_back`; `timenow` (`request.now` of `execute`, else when the message came);
  `timeframe.in_seconds`, `timeframe.change`; on the chart and on requested bars.
- **Tables**: every function and method of `table`, as a variable, a `var`, a parameter.
- Since the engine changed: a request in a `for`'s bounds, in the arguments of a call evaluated
  lazily, a bool's or a text's anywhere; conditions around a request that lead to another one.

Refused, each with a message:

- `security_lower_tf`, gaps on, `dynamic_requests = false`, tickers other than plain ones (all taken
  since, §M15), `currency`, the other `request.*`;
- a request in the condition of a `while`: made at every test, where it stands;
- an object with a field named like an argument of `request.security()` where the operand is
  evaluated on the caller's bars (R49); objects or
  collections of a request without a window in a script that runs again (R53: until the engine is
  corrected); a `calc_bars_count` that is not whole; one place asked with and without it on one
  dataset; more than 40 passes;
- what an operand needs where that hangs on a name only the text may have (R51);
- a drawing in an operand (CE10057 in JavaScript); a negative count beside drawings;
- `time()` of weeks or of several days with a session;
  `session.islastbar` of minutes (T145);
- more than 400 ways to one request, more than 4,000 programs in all.

### M14.3 Decisions made on the way

- **A program for each way and each set of requests around it.** What a slice makes depends on the
  request it is for and on those around it (`RequestScope.ancestors`): `f` asked for by the chart and
  inside another request are two programs only where the slice can tell (`meets`). JavaScript decides
  at run time with one text; here each program has only the requests it really makes.
- **The exact answer or none** (R51): `needs` decides values where a statement kept for its errors
  reads another request. So it follows names as the engine does, and refuses where it cannot know.
- **Rust reads each dataset once.** The engine reads for every site and pass. The sets are compared.
- **A request nobody reads runs what can fail.** `x = f()` ahead of a request stays in its slice (a
  call is an effect), and since the engine changed a request in `f` is then made there, with all
  that its own slice holds. JavaScript runs it. The Rust program (not with `--keep-calls`) lets
  a function whose results nothing reads return none, and marks the requests whose value is then
  read by nothing (`RequestSite::unread`): their data are read, they count in the limit and their
  time projection is checked, but on the bars only what the proof of §M8.5.3 cannot rule out
  runs, usually nothing. `bench-m3.mjs --rule 1` (eight requests, 60 days, 21,730 bars): the
  requested bars take 273 ms, not 763. A request the chart makes always runs whole.
- **Nothing else is made up for speed.** Runs of several sites on one dataset are not merged (H).

### M14.4 Tables in the server's variant

`pine-server-runtime.ts` touches tables nowhere: the model of the server's engine has them
(`model.tables`: position, size, colours, frame and border, every cell with its merges) as the
website's has. Only what the notification keeps of a run (`ScreenResult`) leaves them out. So the
Rust engine writes them too, equal cell by cell. On requested bars every table and label function
gives `null` and does nothing, errors of bounds included; there a slice drops them (`draws`).

### M14.5 What the corpus still lacks

(After M4: 285 of the 339 are taken; what refuses the others is in the table of `DESIGN.md` §3, "M4, first part".)

`corpus-m3.mjs` on the v6 scripts of `testdata/` with a `request.security()` or a
`request.security_lower_tf()`, 339: 275 are taken since §M15, all equal, 53 of them the same error
(most the 41st request, a count of 0 or less, Heikin Ashi of a ticker with settings). Of the 265
with a `request.security()` §M14 took 102 and phase B 23. What refuses the other 64, the first
reason met in each:

| Reason | Scripts | Phase |
|---|---|---|
| libraries (`TradingView/ta`, `TradingView/ZigZag`) | 10 | later |
| `request.splits()` | 8 | later |
| `ECONOMICS:` and `FUND:` tickers | 6 | later |
| `request.financial()` 5, `request.currency_rate()` 5, `request.earnings()` 2, `request.footprint()` 1 | 13 | later |
| `currency =` of a request | 3 | later |
| names of the core: `strategy.commission` 3, `bid` 2, `aggressor_side` 2, `label.all`, `polyline.all` | 9 | – |
| lines, boxes: `line.new()` 2, the types `line` and `box` | 4 | – |
| a loop as the value of an `if` or a `switch` | 4 | – |
| `indicator(timeframe=)` of another timeframe | 2 | later |
| a request in the condition of a `while`; on ticks or seconds; of `runtime.calculation.mode` in a tuple; `session.islastbar` of minutes; `ta.nvi[1]` | 5 | – |

The data requests come next: 30 of the 64 stop at one of them.

### M14.6 Checked

Against the server variant of `96085b01`, with the executable `ff501522cd2c34b2` (sha256, first 16
characters), which is what the sources build; the table with every number and seed is the last
section of `tools/README.md`. In short: 21,041 runs of a script on a chart by the generators, the matrix and
the hand-written sets, 24,724 slices, the corpus: **0 different**. Not finished: the large chart of phases 2 and 3
(200 of 300 scripts); pinning the last 35 cases of `m3c-cases.txt` (compared, not yet replayed by
`cargo test`).

What was compared: every plotted value and colour, the model (drawings, tables, declaration), the
logs, the error text, the set of data read (with `--recycle 1` symbols and calendar years too);
each script by default and with `--keep-calls`; and L3, statement by statement, for every request
of a script (§M1.5's slice along its first way, nested ones included).

What each kind of check found that the others had not:

- **The rules' own shape** (synthetic, then the rules themselves, run by the coordinator): nothing
  new after the first comparisons. They raise no errors, so they show little.
- **The generators of phases A and B with new seeds**: R48, R50 and R52.
- **`gen-m3c.mjs`**: R49, R53, R54 and part of R51.
- **`gen-m3c-dense.mjs` and matrices of small scripts**: most of R51, R55, T174. What an operand
  needs is decided by names, and the names `gen-m3c.mjs` writes are all different: a round of a
  thousand scripts was equal while the rule was still wrong. The functions of the dense one all
  use `a`, `b`, `c`, `d`.
- **L3** alone found that `for [i, x] in w` keeps `w` where nothing needs `i` or `x`: 240 scripts
  about loops over collections gave the same values on three charts while 33 of their slices
  differed. A script that shows it in its result needs `w` to fail on the requested bars only
  (`m3c-cases.txt` f16).
- **The M2 generators with new seeds** found two gaps of M2 that have nothing to do with requests
  (T83, T92; both `gen-phase6.mjs` seed 9745). A matrix of the forms around each then showed how
  far it went (88 and 612 scripts).
- **By hand**: what a request that nobody reads may leave out (22 scripts: errors before and after
  the request's own, which of two comes first, `runtime.error`, bounds, na arrays, division by
  zero, an endless loop, the 40th and 41st request, a value first read on a late bar, in a
  history, on the last bar, out of an array).

Known and left as it is: the refusals of §M14.2; a `var` in a `switch` or a loop used as a value
starts anew on every bar in the JavaScript engine (kept: the correction is planned together with
R53's); a script the JavaScript engine's clock ends (500 ms a loop) cannot be compared.

### M14.7 Speed

Milliseconds, medians of five, 2026-12-23, the database using about two cores; `bench-m3.mjs
--nested --bars 150000 --minutes 60000`, the shape of rules 8 and 10; executable `31da8afc1d15e423`:

| Daily bars | One-minute bars | JavaScript | Rust | Ratio | wait / read / requested bars / chart / compile / model | of the requested bars, requests in requests |
|---|---|---|---|---|---|---|
| 60 | 21,730 | 1,084 | 145 | 7.5 | 6.7 / 4.2 / 123 / 0.9 / 7.6 / 0.3 | 20 |
| 240 | 60,000 | 2,659 | 398 | 6.7 | 25 / 13 / 339 / 3.0 / 7.9 / 1.0 | 53 |
| 500 | 60,000 | 2,933 | 525 | 5.6 | 30 / 15 / 437 / 4.6 / 7.9 / 2.0 | 117 |

At most 36 MB for `pine-host`. With a request nobody reads running only what can fail (§M14.3, after
that measurement; Rust alone, three runs, not pinned): 188 to 175 on the first row, 786 to 297 on
`--rule 1` with 60 days. **Not measured yet** with the final executable: these tables again, and the
shape of rule 2 (`--window 6000`). The time is in the interpreter on the requested bars: phase H.

---

## M15. Other bars: tickers, gaps, the bars within a bar, static requests (2026-12-24)

§M9's phase D, and what was left of C (`request.security_lower_tf()`), E (the limit of 64, the rules'
own texts) and F (`dynamic_requests = false`); of the language core the time zones and arrays of
numbers where a type is written. In this order because §M14.5 counted them.

### M15.1 Where it is

| File | Content |
|---|---|
| `pine-std/src/ticker.rs`, `json.rs` | `ticker.*` and `pine-tickers.ts`: a ticker's settings, its price chart, TradingView's text of it and the engine's own; JSON with its keys in the order written |
| `pine-request/src/place.rs`, `align.rs` | rewritten: `Place::{Same, Of, Within}`; §M3.2–§M3.4 with gaps, the hole, the bounded first bar, price charts, the calendar; the bars within a bar |
| `pine-request/src/lib.rs` | `Ticker`; `Entry` (one site on one dataset: its values, and how they line up, apart, since one site may ask with and without gaps); `Binding` (static requests); `intrabars` |
| `pine-vm/src/bars.rs` | `Spans` (a price chart's bars: when the candle closed, which of its bars each is), several forming bars |
| `pine-vm/src/ir.rs` | `RequestSite::{intrabars, limited, named_field}`, `RequestOption` (computed arguments), `Program::{fixed_requests, nested_heikin_ashi}`, `Expr::Leftover` (R56) |
| `pine-sema/src/request.rs`, `func.rs` | both requests bound by name, computed arguments, tuples that a function returns from a request, `intColumns` |
| `pine-sema/src/front/rules.rs` | `pine-request-rules.ts`: the static rules and their texts, `fixedValue` |
| `pine-vm/src/calendar.rs`, `zones.txt` | the zones of `Intl` from 1890 to 2040 (`tools/zones.mjs`) |

### M15.2 What it takes

- **Tickers**: all nine functions of `ticker`, named arguments, tickers written out (`={…}`,
  `…;heikinashi`, `…;standard`); adjusted, extended, Heikin Ashi, Renko, Kagi, line break and
  point & figure bars, what they are to a script (`syminfo.*`, `barstate.*`, `time_close`), requests
  made on them. What the site refuses is refused with its text.
- **`barmerge.gaps_on`** in every place and for every kind of value; `gaps`, `lookahead`,
  `ignore_invalid_*` computed on each bar.
- **`request.security_lower_tf()`**: all of §M4, on tickers of every kind, in requests, with requests in
  it, windows, objects, tuples of functions and of built-ins, the caller's own bars.
- **`dynamic_requests = false`** (§M5.3), its errors, and `requestLimit: 64`.
- Tuples that a function gets from a request and returns.
- `hour(…, zone)` and the other fields, `timestamp(zone, …)`, sessions of `time()` in any zone of
  `Intl`, from 1890 to 2040.
- An int array where `array<float>` is written, and the other way round: the array keeps its own kind
  (DESIGN.md T92).

Refused, each with a message:

- `currency =`, the other `request.*`, `ECONOMICS:` and `FUND:` tickers, ticks and seconds;
- a ticker that begins with `=` and is no JSON (V8's own text); a price chart of a chart that is one
  itself; the calendar where a stock's zone is not known;
- `request.security_lower_tf()` of a tuple whose size only its values could tell, on a dataset without bars;
- `str.format_time()` in a zone other than UTC, fixed offsets and Taipei (it has names of its own);
- as before: §M14.2, but for what is listed above.

### M15.3 Decisions made on the way

- **The feed makes the bars.** Renko, Kagi, adjusted prices are datasets of the host
  (`pine-tickers.ts`), for Rust as for JavaScript; the engine reads the ticker's text only for what the
  rules of alignment and the script see. `market.cjs` answers with the site's own files.
- **A site's values and their place are two things.** One site with gaps on one bar and without on the
  next has one run on the requested bars (one read, as the JavaScript engine's cache) and two ways to
  line it up.
- **`limited`**: candles need no slice, but on the caller's own last bars the JavaScript engine runs the
  script for them (R66), so such a site gets a second plan, compiled only where a declaration or an
  argument can limit it.
- **The static rules follow the engine's reading, not Pine's**: which call is "local", what is a series,
  is decided as `pine-request-rules.ts` does, names and all (R69).
- **Computed arguments are checked after the ticker and the timeframe**, as they come in the bundle.
- **`Intl`'s offsets, not the zone database's.** The table is read off the Node that runs the tools
  (rules 2024b). The server's Node is newer (2026e: Morocco, Paraguay, Bogotá, `CST6CDT` and its like,
  Coyhaique), so the image is built with a table of its own (`Dockerfile`, `pine-zones`);
  `zones.mjs --check` says whether a Node agrees with a table.

### M15.4 A fault of phase C, corrected

`r = f(close)`, read with a history (`r[3]`) only in a function that makes a request: the slice
gave na for it. A function takes such a global along when it is entered (`capture`), and no
expression names it, so `discard_results` (§M14.3, "a request nobody reads") took `f`'s
result for one that nothing reads. **The engine in production has it** (the sources of `decc4a23`): with
`f(x) => x * 2`, `r = f(close)`, `g(tf) => request.security(syminfo.tickerid, tf, r[3] + ta.cum(1))`,
`plot(g("60"))` is na instead of a number. Found by `gen-m3d.mjs` seed 10103 script 208; `m3d-cases.txt`
f06, f07. The scripts that were moved to Rust had been compared stock by stock first; one written since
may meet it.

### M15.5 Checked

Against the server variant of `96085b01`, with the executable `64025dc72146e907`; the table with every
number and seed is the last section of `tools/README.md`. In short: 3,380 scripts of `gen-m3d.mjs` on
two or four charts, 4,883 of `grid-m3d.mjs` on five, 3,275 of `grid-m3.mjs`, 500 of each generator of
phases A to C, 1,400 and (on 7,859 bars) 700 of the M2 ones, the corpus of 339 and all of `testdata/`
(799 of its 1,237 v6 scripts are taken, 621 before), 131 scripts about the limit, 583 zones; L3 on
19,321 slices: **0 different** in what a run gives or reads. One slice differs in the number of an
internal variable, as it does with the engine in production.

What each kind of check found that the others had not:

- **`gen-m3d.mjs`** (its first 500 scripts with a second seed): R56 and §M15.4. Its odd scripts are those of
  the earlier generators with other tickers, gaps and arrays put in: both faults came from these, not
  from the ones written for this phase.
- **Matrices**: R64 (6 of 2,268), the hole and the first bar with every pair of timeframes.
- **The corpus**: the default of a computed argument, R62's reach, `timenow` in the tool itself.
- **Hand probes** decided R57–R61 and R65–R70 before the code was written.

Not compared: what the site's feed makes of real prices for a price chart (the synthetic market is
answered with the site's own files); TradingView itself.

### M15.6 Speed

No slower: the executables from before (`1b52a98c48b46634`) and after by turns, `bench-m3.mjs --nested`,
60, 240 and 500 days: 242 and 258 before, 220 and 228 after; 684 and 681, 736 and 650; 731 and 751, 717
and 793 ms; `--rule 1`: 510 and 496. The one thing that takes time of its own is the list of zones, read
when a script first names one that is not UTC or Taipei.

---

## M16. The requests of data (2026-12-24)

`request.financial()`, `dividends()`, `earnings()`, `splits()`, `economic()`, `currency_rate()`,
`quandl()`, `seed()`; `dividends.future_*` and `earnings.future_*`; `currency =` of
`request.security()` and `request.security_lower_tf()`; the tickers `FUND:` and `ECONOMICS:`.
Everything here was read in `web/src/pine-requests.ts` (**PR**), `pine-worker.ts`, `pine-seed.ts`,
`pine-tickers.ts`, `pine-events.ts` and `pine-unused.ts`, and then compared (§M16.8).

### M16.1 What is asked of the host, and when

| Read | Arguments | Answer | When |
|---|---|---|---|
| `events` | `financial`, symbol, field, period | `{items, unit}` (or the array of items alone) | after the pass that met it |
| `events` | `dividends`, `earnings`, `splits`, symbol, field | the same | the same |
| `events` | `economic`, country, series, both in capitals | the same | the same |
| `events` | `quandl`, name, index as a text | the same | the same |
| `events` | `currency_rate`, from, to, in capitals | the same | after the pass; **at once** where prices are converted (§M16.5) |
| `events` | `forecast`, symbol, `dividends` or `earnings` | `{items: [], unit, forecast: {amount, ex_date, pay_date}` or `{time, period_end_time, revenue, eps}}` | after the pass |
| `seed` | source, symbol | days: `{openTime, closeTime, availableAt, open, high, low, close, volume}` | where the request is met |

- An item is `{time, value, openTime?, closeTime?, availableAt?, historicalOpenTime?,
  historicalIntradayTime?}`, milliseconds; `value` may be `null`. Fields are left out, never `null`
  (`omitempty` in `pine_events.go`). An answer that is an error has its text and status.
- The arguments are the text as the script gives it (`"twse:2330"` and `"TWSE:2330"` are two
  datasets); only economic series and currencies go in capitals. The fourth argument is left out
  where there is no period: a `null` there would become `period=null` on the way to the site.
- **A dataset is read once in the life of a script**, whatever its options are. Its key is the read's
  arguments; gaps, lookahead, ignore, currency are the call's.
- **A dataset nobody has read is na, and the run goes on** (`requestDataset`, `pending`). At the end of
  the pass, whether it ended well or with an error, all it met are read in the order they were met
  (`hydrate`), then the missing years of the calendar, and the script starts again (`discover`). What
  the pass gave, its error and logs too, counts for nothing. So: what is asked for because something
  was na (`na(a) ? request.financial(…) : 0`) is read; what is asked for because of a value is met in
  the second pass; a sum of money is converted by a rate that the second pass meets (three passes).

Rust does the same passes (`RequestEnv::again`, `data.rs`): it is the only way to ask for the same
data in the same order. The calendar is still read where it is needed (§M7.4).

Not the same as for bars: `bars` and `symbol` are read once by Rust and at every site and pass by the
JavaScript engine (D3); the `events` and `seed` reads are the same, one by one.

### M16.2 One call

The generated code hoists the call ahead of its statement, out of lazy operands too, with a
`request.param(…)` for each argument in the order of the parameters, `undefined` for one left out
(`const temp_1 = request.dividends(p9, undefined, undefined, undefined, undefined, p10)`). It is no
`await`. In the condition of a `while` it stays where it is and is made at every test. For the dead-code
pass it is pure: unread, it goes, with the error it would give. Two alike are never merged (§M1.7 knows
`security` alone).

`series` (PR:536-579), in this order:

1. `currency_rate`: `from` and `to` in capitals, the symbol's currency for an empty text or na. The same
   twice: 1, nothing else happens. `NONE` on bars of a Taiwan stock: na if the call ignores, else
   `Symbol resolve error: ={"base-currency-id":"NONE","currency-id":"USD"}`; on other bars it is a pair
   like any.
2. An empty symbol or na is the bars' ticker, settings and price chart included. An empty field is
   `gross`, `numerator`, `actual` (of `financial()` too); one prefix `dividends_`, `earnings_` or
   `splits_` is cut off, whichever call it is.
3. The limit of 40: kind, call path, symbol, field, period, gaps, ignore, lookahead, currency. **Not the
   place in the text**: two calls alike in the script's body, or in one function on one call path, are
   one. The set is that of the prices (§M5.4).
4. On a bar still forming: the error of R46, if no finished bar asked for this dataset, on the chart or
   in any request before (one set for all contexts, unlike that of the prices).
5. The value (§M16.3); a dataset that failed gives its error, na only with status 404 and
   `ignore_invalid_symbol = true` (`true` itself: `na` or 1 are not).
6. `financialMerge` (§M16.4), then the currency: nothing for `NONE`, splits, or a value that is na. A
   unit `XXX` or `XXX/share` is converted by the rate of the bar; `percent`, `ratio`, `shares`, `count`, …
   stay; any other is `相容性缺口：無法從來源單位「…」判定 … 的換算幣別`, on the first bar with a value.

### M16.3 Which value a bar gets (`valueAt`, PR:479-535)

`Loaded::at` is that function on the bar's times: opening, close, those of the bar before, the opening
of the next. The values are in the order of their times; of equal times the last in that order.

| | samples | up to | from |
|---|---|---|---|
| `financial` | as given | the bar's close | its opening; the close of the bar before for a value whose `openTime` is its `time` |
| `economic` | as given; on a forming bar by when each was known, revisions of older ones left out | the bar's close | the close of the bar before |
| `currency_rate` | as given | its opening, that included | – |
| `quandl` | as given | the bar's close | its opening |
| `dividends`, `earnings`, `splits`, lookahead on | by their openings (`eventTimeline`) | the bar's close | the close of the bar before |
| the same, lookahead off | by when each was sure | the bar's close | the close of the bar before |
| the same, off, on weeks and months for ex-dates, on days and longer for reports with a `historicalOpenTime` each | by their openings | the bar's **opening** | the opening of the bar before |

With gaps a bar gets a value only where the last one lies in that window; `financial` and `economic`
give the first bar the value there is. With lookahead on it is the **first** value in the window, without
the last. Bars without an earlier one start at their own opening. On minutes, corporate data have two
lines of their own (an ex-date counts from the opening of the session); with a
`historicalIntradayTime` and lookahead on a minute's bar reaches to its nominal end or the next opening.
A chart of months whose first bar follows a dividend's month gets it there with gaps on.

### M16.4 Weeks, months, small windows

`request.financial()` of a Taiwan stock on bars of weeks or months, of the chart or a request: ratios, and
the six margins and growth rates in percent, are rounded to eight decimals (`toFixed(8)`: ties away from
zero). On minutes with a window (`calc_bars_count` of the chart's declaration or of the request the bars
belong to) of less than a day (`floor(count × minutes / 1440) = 0`): na, after the dataset was read and
its error given.

### M16.5 Prices in another currency (`stockPriceSource`)

`currency = "USD"` makes another ticker, `={"currency-id":"USD","symbol":"TWSE:2330"}`: another
dataset, never the chart's own bars, `syminfo.tickerid` of it, inherited by requests on it. The text is
`setPineTickerCurrency`'s: the settings in alphabetical order, a price chart as TradingView writes it.
Any text but `NONE` counts, in capitals; na, `""` are none. The host is asked for the ticker as traded:

1. `bars` of it, with the request's range; the caller's own bars where these are its ticker and timeframe
   (`"D"` on a chart of `1D` too, unlike R48);
2. no bars: nothing more. Else `symbol` of it; without a currency
   `Pine 的商品來源缺少計價幣別：…` (`ECONOMICS:`);
3. the same currency: the bars as they are. Else `events currency_rate` **at once**, not after the pass;
4. weeks, months and several days: `bars` `1D` from the first bar's opening to the last one's close.

Each price times the last rate at or before the bar's opening (na before the first); longer bars are
put together again from the converted days: the first opening, the extremes of the days that are
numbers, the last close. The volume, the times and `forming` stay. `syminfo.mintick` is a unit of the
last decimal the currency has in `Intl` (`JPY` 1, `KWD` 0.001, two for a text it does not know),
`minmove` 1. A pair without data (`{items: []}`) gives na prices, on all bars.

### M16.6 `FUND:`, `ECONOMICS:`, `request.seed()`

- `FUND:TWSE;2317;TOTAL_EQUITY_FQ` and `ECONOMICS:USINTR` are datasets of the feed like any other; the
  engine knows the time zone (New York, UTC), and two rules: days of `ECONOMICS:` without lookahead are
  lined up as price charts are (§M3.4 a), but give nothing before the caller's second bar with gaps on
  what closed before its first; `FUND:` with gaps on the first bar of a chart with a
  `calc_bars_count` gives the value there is (`stockMergeGaps`).
- `request.seed(source, symbol, expression, ignore, count)` is rewritten in the text, before the parser,
  into `request.security("__PINE_SEED__~" + (source) + "~" + (symbol) + …, "1D", expression,
  gaps_on, lookahead_off)`: `pine-syntax/src/seed.rs`. Its errors (`request.seed() 缺少 symbol`) come
  before any other. The host is asked once for each ticker, in any pass, for an error too; the answer is
  all its days whatever the window. `installSeedMerge` lines them up by when each day *and all before it*
  were known, between the close of the bar before and this one's.

### M16.7 In Rust

| File | Content |
|---|---|
| `pine-request/src/data.rs` | datasets, their preparation (`Loaded::of`), `valueAt` (`Loaded::at`), `series` (`Caller::question`: once for each call and its arguments), forecasts, the pending ones |
| `pine-request/src/convert.rs`, `Caller::quoted` | prices in another currency |
| `pine-request/src/lib.rs`, `place.rs` | passes, the limit, `RequestEnv::seed`, `Place::Known`, the two rules of §M16.6 |
| `pine-vm/src/ir.rs` | `Expr::Data` (a call, `DataKind`), `RequestOption::Currency`, `Held` |
| `pine-vm/src/interp.rs`, `pine-std/src/environment.rs` | `EnvValue::Forecast`: `dividends.future_*` is a value like `syminfo.mintick`, histories included (T147), but its read may fail |
| `pine-sema/src/request.rs` | `data_call`; `front/rules.rs`: the rules of `dynamic_requests = false` for them |
| `pine-syntax/src/seed.rs` | §M16.6 |

`Expr::Data` in the compiler's passes: pure for the dead-code pass (`dead.rs`), something that may fail
for §M8.5.3 (`fallible.rs`), not closed and not numeric for the plans of §M1.4 (`slices.rs`), a call by
its name for the names of R51; it has no state, no record and no number of its own.

### M16.8 Checked

Against the server variant of `96085b01`, with the executable `a272ae0062fb5065`; every number and seed is
in the last section of `tools/README.md`. `gen-m4b.mjs`: 2,800 scripts on two or three charts, 0 different;
`grid-m4b.mjs`: 11,044 scripts on two charts, 1 different, in a read of bars and not in a value (DESIGN.md
T214; the engine before did the same); the corpus of 455 scripts with a request: 420 taken, all equal;
the earlier generators, matrices and L3: 0 different.

Not compared: real data of the site (the answers are made up, `tools/events.cjs`); TradingView.
Found on the way and older than this part, so in the engine in production: DESIGN.md T202, T203 and R72.
