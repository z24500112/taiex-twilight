# Research API contract

All routes are under `/api/v1`, require the existing session cookie, and every
mutation requires `X-CSRF-Token`. Strategies, versions, runs and layout preferences
are isolated by the authenticated user. Foreign-owned identifiers return 404.

* `GET /rule-fields`: `{items: Field[], defaults: Definition, engine_version}`.
* `GET/POST /strategies`: list / create `{name, definition}` draft.
* `PUT /strategies/{id}`: update owned draft `{name, definition}`.
* `DELETE /strategies/{id}`: take an owned strategy out of the member's lists
  and out of sharing. Its versions stay, so the backtests run on them still
  open (`strategy_deleted: true` in the backtest list and result); it can no
  longer be edited, published or backtested.
* `GET/POST /strategies/{id}/versions`: list / publish current immutable draft.
* `POST /strategies/preview`: `{definition, symbol, date}`, returns entry/exit
  explanation trees with nullable boolean result, observed values and reasons.
* `POST /backtests/preflight`: `{version_id,start,end}`, returns readiness,
  missing inputs, estimated provider requests and explicit blocking reasons.
* `POST /backtests`: `{version_id,start,end,fill_missing}`, returns run/job IDs.
  No result is represented as complete while required inputs are missing.
* `GET /backtests`: owned runs, paginated. `GET /backtests/{id}`: summary.
* `GET /backtests/{id}/{trades,equity,diagnostics,export}`: immutable results;
  paginated JSON for rows and safe CSV for export. `trades?symbol=&key=`
  returns one trade, for a round trip's signal evidence.
* `GET /backtests/{id}/analysis`: what 回測結果 shows beyond the performance,
  computed from the saved steps and changing nothing:
  - `series`: each day's return since the start, its drawdown from the peak
    and its share in stocks, against the `TAIEX` and `TPEx` total return
    indices (dividends reinvested). An index counts from its close before
    the first day. Each benchmark's `return` and `excess` are null where the
    index has no data for the span (it starts on 2021-11-04).
  - `drawdown`: the deepest fall, with its peak (empty for the starting
    cash), trough and recovery dates.
  - `volatility`: the daily returns' annualised deviation.
  - `exposure`: the average share in stocks.
  - `round_trips`: every buy and the sale that closed it. Profit counts both
    sides' fees, the tax and any dividend, over the cost.
  - `trades`: their statistics. `payoff` is the average win over the average
    loss, in money. Streaks count in the order of the exits.
  - `months` (month-end equity over the previous one); `histogram` (2% bins
    from -20% to 20%, open beyond); `exit_reasons`; the ten stocks that
    earned and that lost most.
  - `open_positions`: at their last valid price, before a sale's costs.
  - `diagnostics`: counted by code, with the stocks they concern.
* `GET /backtests/{id}/trade-values`: what 欄位設定 can show beside the round
  trips and the open positions (`TradeValueFields`, trade-values-v1): 23
  fields of 快速選股, each at its standard period, as a screening of the day
  has them. The day is the signal's, whose close decided the trade; the
  trading day before for a signal within a day (`2026-01-05T10:30`: 盤中價
  conditions, 當沖). `state` is `ready` (with `values`: the `fields`, the
  backtest's `last` day, and `values` by `stock|signal`, or `stock|last` for
  a position still open, null where there is none), `working` (`done` of
  `total` stocks), `running` (the backtest has yet to end) or `failed` (told
  once; the next request starts over). The first request has them worked out,
  one backtest at a time, and `backtest_trade_values` keeps them until the
  backtest is continued or the version changes. Values with some missing are
  worked out again by a request a day later.
* `POST /backtests/{id}/trips-export` (`{columns,trips}`): an Excel file of the
  round trips at the places `trips` of the analysis' `round_trips`, in that
  order, with the page's `columns` in theirs, and of the open positions on a
  second sheet. A value has a column for the entry and one for the exit (the
  last day). 409 while a value asked for is not worked out.
* `GET /backtests/{id}/conditions`: 條件分析 (docs/strategy-modules.md), read from
  the evidence saved with each purchase. `terms` (each comparison of the entry
  conditions, once), `groups` (each set's whole entry, `root`, and the ANDs and
  ORs in it, with their `parent`), `operands` (the numbers they read) and
  `entries`: `trip` is the entry's place in the analysis' `round_trips`, or
  `open` in its `open_positions`; `terms` and `groups` hold a letter for each
  (`1` held, `0` did not, `?` data missing, `-` not judged); `values` the
  operands' values on the signal's day.
* 規則組合 (docs/strategy-modules.md): `GET/POST /strategy-rules`,
  `PUT/DELETE /strategy-rules/{id}` (`{kind,name,rule}`; a changed rule is a new
  version; 409 while a combination uses it). `GET/POST /strategies/{id}/combos`
  (`{combos:[{name,enabled,rules:{entry,exit,stop,hold,add}}]}`, each a rule
  version's id, 0 for none), `PUT/DELETE /strategy-combos/{id}`.
  `POST /strategies/{id}/combo-check` and `/combo-backtests` take
  `{combos,start,end,fill_missing}`; the second answers 202 `{id}` and 409 while
  the strategy's last comparison runs. `DELETE /backtest-batches/{id}` stops one.
* A comparison is one report: `GET /backtest-batches/{id}` answers its row
  (`batch`, `name`, `type`, `start`, `end`, `total`, `done` whole, `ended`,
  `completed`, `cancelled`, `best`, `shared_at`, `comments`, `unread`) with
  `owner`, `mine`, `strategy`, the common `definition`, `thread` (the backtest its
  comments are on), `shared_alone` and `items` (`place`, `name`, `combo`, `run`,
  `state`, `performance`). `GET /backtests` and `GET /shared/backtests` list that row
  in the place of its backtests, whose results carry the `batch` a reader may open.
  `PUT /backtest-batches/{id}/sharing` `{shared}` shares all of them or stops; 409
  before every combination has ended.
* 個股提醒: `GET /position-reminders` (`items`, the `hits` told about, `unseen`;
  `?count=1` for `unseen` alone), `POST` (`{symbol,entry_date,entry_price,note,
  rule:{days,op,condition}}`, or `run_id` with `symbol` for a stock that backtest
  still holds), `PUT/DELETE /position-reminders/{id}` (also `enabled`),
  `POST /position-reminders/seen` (`{ids}` or `{all:true}`).
* `GET/PUT /preferences/modules`: `{modules:{conditions,combos,reminders}}`, the optional modules
  the member has on. PUT changes the ones named.
* `GET/PUT /preferences/workbench`: user-specific validated layout JSON.
* `GET /jobs/schedules`: scheduler metadata, last matching execution and estimated next eligible time.

Condition grammar is a bounded JSON tree, never executable source. Leaves have
`op`, `left`, `right`, optional `upper`. Operands specify `field` or `value`,
optional `period`, `lag`, `window`, and `aggregate` (sum/mean/min/max).
Groups use `children`; consecutive/count use `window` and count threshold.
Unknown values propagate through NOT; cross uses <= then >, or >= then <.

Definitions include intraday/short/swing, market/symbol universe, entry/exit,
ranking operand, capital, allocation, holding periods, fees and intraday times.
Rates use decimals, prices TWD, canonical quantity shares; UI lots divide by 1000.
Run snapshots store the definition, values and source revisions used. Current
source revisions are not represented as vintage point-in-time database content.

Errors: 400 invalid definition/date/range, 401 session absent, 403 CSRF failure,
404 not found/not owned, 409 version or data not ready, 500 storage failure.
Long-running operations are durable jobs, not synchronous HTTP computations.

## Legacy Excel SOP compatibility

`GET/POST /rules`, original signal precedence, six thresholds, old `rules` rows and
historical `signals` remain separate from strategies/strategy_versions.
Publishing a research strategy cannot change the legacy rule table. The frontend
retains an independent Excel analysis page and source/version selectors.
File upload/import routes and UI are removed; previously imported evidence remains.

## Strict data gates

ETF runs require dated tax classification evidence. Financial/revenue criteria
require verified publication evidence; ingestion time is not substituted.
Corporate action coverage must be queried; unknown conversion ratios block runs.
Missing condition values produce incomplete results, not a successful zero-trade
backtest. The preflight estimates download gaps; per-bar validation runs again
against the captured inputs. A ready preflight is not a guarantee of completion.
Tax policy source: https://www.twse.com.tw/zh/about/company/guide.html (checked 2026-11-06).

## Daily screening

`GET/POST /screeners`, `GET/PUT/DELETE /screeners/{id}` save and delete owned named ScreenDefinition templates. Deleting one leaves the screening runs made with it, which keep their own copy of the definition.

`GET/PUT /screeners/{id}/auto` is the template's 自動選股通知: whether it runs by
itself on the newest day once everything its conditions read is in, and where
its member is told. PUT takes `{enabled, channels}` (`browser`, `telegram`,
`discord`); 400 for a template with 盤中價 conditions, 409 past five templates.
The answer adds `sources` (what it waits for, with the clock time each is
usually in by), `problem` (why it cannot run) and `last` (the latest day: `run`
with its run, `missing`, `error` or `before`). The list's items carry `auto`.
A run it started has `auto: true`. See docs/notify.md.
With `watch_only: true`, omitting `watch_group_ids` selects the full watchlist. Supply 1–50 owned group IDs to select their combined membership. The server counts each stock once and applies the remaining scope filters. An empty group has zero candidates. An empty ID list or an unavailable group returns 400. Templates retain group IDs, and queued runs keep their frozen candidate lists.
`POST /screening-universe` accepts the same body as run creation and returns `{date,symbols}` for copying the current scope into a strategy draft.

### Before a run: is the data in yet

`POST /screening-check` takes the body of a run, and `POST /backtests/check`
takes `{version_id,start,end}`. Neither starts anything. They say which data the
conditions read is not in yet for the run's last three trading days
(`internal/research/readiness.go`; user, 2026-12-22):

```json
{"start":"2026-12-22","end":"2026-12-22","wanted":"","complete":"2026-12-21",
 "items":[{"id":"broker","name":"主力買賣超（每日前 15 大分點）","fields":["主力近5日淨買賣超（張）"],
  "days":[{"date":"2026-12-22","have":965,"expected":2742,"state":"importing"}]}]}
```

* A day is behind when a source has fewer than 90% of the most stocks it had on
  the six trading days around it (借券成交 30%, as it varies a lot). 集保's weekly
  table is due on the Saturday after its week.
* `state` is the evening import's: `waiting` (starts at `due_at`), `importing`,
  `finished` (and still short) or `unknown`.
* `complete` is the last trading day everything read is in for. `wanted` is today
  when the newest day was asked for, the market has closed (13:30) and today's
  prices are not in, so the run would end on an earlier day.
* 盤中價 conditions and 當沖 strategies read the day before's daily values, so
  those are checked a day earlier. Fields that count from their announcement
  (月營收, 財報) are not checked, nor are ranges that ended over ten days ago.
* The page asks before the run, offers `complete` instead, and goes on when a
  check itself fails.
`POST /screening-runs` accepts a definition and either a single `date` or inclusive `start` and `end` dates. Omit dates for the latest official price day. Single-date requests retain the previous-session fallback. Ranges use sessions within the bounds through the latest price day and reject an empty interval (400). The 202 response includes `id`, `job_id`, the final effective `date`, and `total` stock/date evaluations. The universe preview uses the last effective date.
For refinement, supply `parent_run_id` and the displayed `date` (defaults to the parent's last day). The server intersects that day's saved matches with the new scope. A date outside the parent returns 400, an unfinished or matchless day returns 409, and an inaccessible parent returns 404.
GET the run for overall progress, requested range, frozen definition, and `days` in ascending order. Each day contains its date, total, done, matched/unmatched/unknown counts and completed_at. The legacy `counts` field describes the selected day.
`GET /screening-runs/{id}/results` accepts date (defaults to the final effective day), status=matched/unmatched/unknown, page,
page_size=25/50/100, sort=sort_value/symbol/close/change_rate/volume_lots/amount/paid_capital and direction=asc/desc.
`GET /screening-runs/{id}/export?format=xlsx|csv|json` exports all pages. Supply `date` for one completed day or `scope=range` for the completed run. Whole-range files use ascending dates and the selected sorting within each date. Omitted status defaults to matched, an empty status exports all. Only the owner's results can be exported (404 if inaccessible, 409 if unfinished).
Excel stores symbols as text and ratios as numeric percentages. CSV uses UTF-8 BOM. JSON returns `{columns,items}` with stable base keys, ordered operand descriptors for the `condition_N` columns, canonical decimal ratios, and null for missing values. Empty exports retain their column headers.
`GET /screening-runs/{id}/results/{symbol}?date=YYYY-MM-DD` returns the selected day's stored explanation, source evidence and revisions. Omitting date selects the final day.

`DELETE /screening-runs/{id}` removes one of the member's own 快速選股 records for good: 404 for another's, or one of the Pine Screener; 409 while it is queued or running, or while a refinement of it is. A finished refinement stays, with `parent_deleted`. The job stays in the task list without its result, and a 選股範本 that runs by itself does not run the day again.

`DELETE /pine-screening-runs/{id}` is the same of one of the member's Pine Screener scans (user, 2027-01-01): 404 for another's or a 快速選股 record, 409 while it is running. `GET /pine-screening-runs?all=1` lists up to 500 of them; without it the latest 20.
One job evaluates the frozen daily universes, using stored date/symbol results to resume partial days.
Members have read-only access to their own screening/backtest job progress. Only administrators may pause, resume or retry accessible jobs via /jobs/{id}/control; administrators cannot access another member’s research jobs. Completed runs cannot be reset.
No provider requests are made. Unknown branches retain their reasons even if OR is true.
Financial evidence requirements match strategy preview. ETF stock-only values are unknown.
A run preserves its universe and per-symbol revision provenance; a later data revision
marks results stale without rewriting them. The research engine represents stored revisions,
not a claim of recovering the original vintage of historical source data.
Canonical proportion values remain decimal; the shared editor displays percentage points.

### 盤中價 fields and live screening (intraday-fields-v1)

The 盤中價 group (`intraday_price`, `intraday_change`, `intraday_high`, `intraday_low`, `intraday_volume_lots`, `intraday_volume_ratio`, `intraday_vwap`) reads a stock's day from the open up to a time. Each operand of these fields carries `at`: `latest` or `HH:MM` from 09:01 to 13:30 (13:30 is the close, the closing auction included). Other fields take no `at`. A 盤中價 operand takes no lag, window, aggregate or period, and sits in no count, consecutive or cross condition.

- A past day reads the official 1-minute K, regular session to 13:30. A day whose quiet minutes the tape evidence has not certified (`minute_evidence_checks` not `verified`/`not_needed`, and some minute 09:00–13:24 absent) is unknown. `latest` is the whole session.
- `intraday_change` divides by the day's reference price (TaiwanStockPriceLimit `reference_price`). `intraday_volume_ratio` divides by the mean of the same time on the 5 trading days before, all of which must be complete. A past day's `intraday_vwap` weighs each minute's close by its volume: official minutes have no amount.
- A screening whose condition or sort reads a 盤中價 field judges each date at their time: every other field reads the trading day before. Results add `daily_from`, that day.

`POST /screening-runs` with `intraday: true` (no dates) screens today on the live quotes: a trading day from 09:00 until the day's official prices are in, with a quote under 90 s old during the session, and a condition reading a 盤中價 field. The worker reads `realtime_quotes` once and keeps their time as the run's `data_time`. `latest` is the quote (after the close, its volume is the 13:30 sample's); an earlier time reads the 10-second samples (`sampled_minutes`), whose high and low may miss a moment's extreme; a time not yet reached is unknown. A refinement of a live run is live too, on its day only. A 快速選股 template that reads them cannot be a strategy's pool.

A condition `{"op":"pine_text","text":{"script":<sha256>,"name":…,"match":"any|all|none|drawn","phrases":[…]}}` looks through what a Pine v6 indicator writes on the day's candle (快速選股 only, one day a run). `POST /screening-scripts` with `script_id` or `source` keeps the script and answers with its hash; `GET /screening-scripts/{hash}` has the phrases it can draw (`analysis`) and the lines it wrote on the latest day calculated (`seen`), never its source. A result's `texts` hold every line and the phrases found. See `docs/pine-notify-engine.md`.

Known unit gap: the official minutes of 00636K, 00657K, 00668K and 00687C report ten times the daily volume, so their `intraday_volume_lots` reads ten times too high; their ratio, prices and high/low agree.

## Daily chip conditions (research-v2-chip-capital)

The shared catalog exposes 24 fields: `foreign`, `trust`, `broker` combined with
`_net_lots1/5/10/20` and `_capital1/5/10/20`. Lot values already divide shares by
1,000; clients must not divide again. Ratios remain decimals (1% = 0.01). Existing
`*_capital5` IDs are reused, `*_net` stays in shares, and `m1/m5/m10/m20` retains
its volume denominator. Fields support the same groups, comparisons, ranking,
lag and aggregation as the existing shared condition editor.

Calculations use `daily-chip-capital-v1`, also used by the daily chart: N market
sessions including the cutoff, historical shares effective at the cutoff, no
skipping missing days, no inference of zero without evidence. Missing shares
block only capital ratios. ETF capital ratios are inapplicable. Intraday signals
inherit the previous market day's values and evidence, never same-day chips.

Preview adds `field_info`. Explanation leaves add `left_info` / `right_info`;
stored screening operands add `info`, containing cutoff, window, missing dates,
issued shares/date when applicable, source revisions and calculation version.
Unknown branches keep reasons even when another OR branch succeeds. Display
rounding (three decimals for lots, two for percentages) does not round comparisons.

New runs record `research-v2-chip-capital`. Incomplete `research-v1` runs retain
the original five-day calculation and version on resume. Saved results and Excel
SOP are unchanged. No new migration, upstream request or background recompute is
required. Deploy API, screening-worker and backtest-worker together.

## Whole-lot chip conditions (research-v6-whole-lot-chips)

Add 24 separate daily fields; existing exact field IDs and saved values are unchanged:

| Participant | Net lots | Capital ratio |
| --- | --- | --- |
| Foreign, including foreign dealers | `foreign_whole_lots{N}` | `foreign_whole_capital{N}` |
| Investment trust | `trust_whole_lots{N}` | `trust_whole_capital{N}` |
| Interval top-15 branches | `broker_interval_whole_lots{N}` | `broker_interval_whole_capital{N}` |

`N` is 1, 5, 10 or 20 market sessions including the cutoff. Daily buy and sell
shares are each floored to lots before subtraction and accumulation. Foreign
dealer buys/sells are merged with foreign institutional buys/sells first.
Broker price rows are merged by branch/day before flooring, and the interval
is ranked afterwards. These are the same functions as the chart's `daily_lots`
mode, not a rounding of the final exact result or a sum of daily top-15 rankings.
Ratios divide whole-lot net shares by exact effective issued shares at cutoff;
1% is stored as 0.01. Negative values and actual zeros remain valid.

All 24 support nested AND/OR/NOT, entry, exit, comparison, lag, aggregation and
sorting. A missing day stays unknown, missing shares block ratios only, and
ETF capital ratios are inapplicable. Intraday uses previous-session daily
chips. No request to these APIs triggers a new provider download.

`field_info`, explanation operand evidence and saved screening operands include
`rounding: daily_lots`, the window dates, algorithm, revisions and (for ratios)
`issued_shares`, `shares_date`, `shares_source`. Main-branch evidence includes the
same interval ranking as the chart. Catalog units, warmups and availability
are authoritative. UI percentages remain percentage points; values are never
rounded for comparison. Previous v1–v5 jobs continue using their recorded engines;
v5 inclusive-volume behavior remains intact. No database migration is needed.

## P2 Bollinger horns

Quick screening uses official daily bars for `boll_bull_horn` and
`boll_bear_horn`. The screen definition's `horn_lookback` is 60 by default
and also accepts 120. Both use 20 closes and two population standard deviations.
The previous bar's bandwidth ranks at or below 20% when at most one fifth of
the preceding widths are less than or equal to it. A bull signal then requires
a close at or above the rising upper band. A bear signal requires a close at
or below the falling lower band. Each qualifying bar signals independently.
The first result requires 81 or 141 valid bars. Unconfirmed gaps restart
the window. Confirmed no-trade bars are skipped, and so are days of odd lots
only (research-v22, below).

Templates and new runs store the lookback. Opening a P2 screen result uses
that run's lookback for the daily chart. A copied strategy carries the same
setting. Existing strategy definitions without this setting retain the
two-band opening rule. Runs saved as `research-v7-bollinger-horns` replay
their original rule. `research-v8-p2-horns` screens and tests the same way.

### Two Bollinger bandwidths (2026-12-18)

`bandwidth`, 布林帶寬（國際）, is the international form: the bands' width over
the middle band, (upper − lower) ÷ middle. `bandwidth_lower`, 布林帶寬（下軌）,
is the width over the lower band, (upper − lower) ÷ lower; it is unknown
while the lower band is at or below zero. Both use 20 closes and two
population standard deviations, read as 小數比例 (shown in percent) and need
20 valid bars. The squeeze and the horns keep ranking the international
width; a width over the lower band ranks the same while that band is above
zero.

The stock page's 所選交易日行情 and the 當沖 list show 布林帶寬（下軌） colored:
5% or less green with white text, 5.01–9.99% green, 10–19.99% red, 20% or
more red with white text and 「可做逆勢」. The value is judged at the two
decimals shown. The 當沖 list also carries the international width, hidden
until the member turns it on in 欄位設定 (`/api/v1/preferences/table-columns/daytrade`,
saved per member like the market list's columns). Both are new fields:
nothing saved before reads them, so no engine version changes.

### Trading suspensions in a backtest

`research-v9-suspension-windows` screens like `research-v8-p2-horns`.
The difference is in daily backtests.

A suspended day has no price row. An indicator restarts its warm-up after
it. On the days after a stock resumes, its conditions can still lack values.
Under `research-v8-p2-horns` such a value stops the backtest as incomplete.

Under v9 the backtest goes on when the bars a condition reads back hold a
suspended day. It reads back twice the condition's reach, at least 40 bars.

- An entry condition, or the sort value, without a value: the stock is not
  entered that day (`suspension_entry`).
- An exit condition without a value: a held stock is kept
  (`suspension_exit`). It leaves only by its stop loss, take profit or
  holding period.

Any other missing value still stops the backtest. A daily gap without
evidence of a suspension stops it too.

### Days without regular-session trades

New runs use `research-v10-untraded-days`. It screens like v9.

On some days a thinly traded stock has no regular-session trades, only odd
lots. The exchange's row for such a day has prices of 0 and a small volume,
so the day has no close.

- Under v9 such a day is a daily gap without a suspension, and it stops the
  backtest.
- Under v10 it counts as a suspended day:
  - The stock is not traded that day (`untraded_day`). A pending order waits.
  - A held stock keeps its last valid price.
  - The days whose conditions read back over it follow the suspension rules
    above (`suspension_entry`, `suspension_exit`).

The preflight lists the stocks with such days (`untraded`). It covers the
range and the 60 days before it.

### Corporate actions of a held stock

New runs use `research-v11-corporate-actions`. It screens like v10, and it
keeps v10's rules on suspended and untraded days.

Before v11, a stock dividend, split or capital reduction of a held stock
stops the backtest (`corporate_action`). Under v11 three kinds are applied
from their evidence. Each is checked first, and if the check fails the
backtest still stops (`corporate_action`, with the reason).

- **Stock dividend.**
  - Shares per share = (`StockEarningsDistribution` +
    `StockStatutorySurplus`) ÷ a par value of 10.
  - Check: the ex-date reference price is (the previous close − a cash
    dividend of the same day) ÷ (1 + that ratio). It must be within 1% of
    the midpoint of the exchange's limits that day. On the stocks of
    backtest 8 the check held 42 of 42 times, with at most 0.17%. A par of
    2.50 would miss by at least 2.8%.
  - The whole shares are added on the ex-date.
  - The remaining part of a share is paid at par, on the cash dividend's
    payment date if there is one.
  - The new shares count from the ex-date, although they are delivered
    about a month later.
- **Par-value change** (`TaiwanStockSplitPrice` of type 面額變更).
  - Factor = before ÷ after reference price.
  - It must be 2, 4 or 10, within 0.1%.
  - Shares are multiplied by it and prices divided by it.
- **Cash capital reduction** (reason `Cash refund` or 現金減資).
  - Par 10 is refunded for each share cancelled. So the cancelled share
    r = (after − before) ÷ (after − 10), where before is the last close
    before the reduction and after is the reference price after it.
  - Check: before must match the last close in the prices within 0.5%.
  - Check: the opening reference price must match after within a tick.
  - The whole shares remain; the refund and the remaining part of a share
    are paid at par on the resume date.

An ex-date can fall on a day the market was closed, such as the typhoon days
2023-08-03 and 2024-07-24/25. Before v11 a backtest never stepped that day,
so a held stock's cash and stock dividends of that date were skipped. Under
v11 every event dated after the last day stepped applies on the next trading
day, with the checks on that day's prices. The exchange applies it on that
day too: 1519 went ex-rights on the 25th, and its limits of the 26th are
ex-rights.

Each applied action is noted in the day's diagnostics
(`corporate_action_applied`). Other capital reductions, other splits and
stock dividends that fail the check still stop the backtest.

The preflight lists the stocks' suspensions in `suspensions`. These are the
suspensions in the range, and those that ended within 60 days before it.
Each one is listed once, even when two sources record it. A warning names
them and says what the run's engine version does on those days.

## Sharing

A member's 選股範本, 策略 and Pine 腳本 are their own until they share one.
`shared_at` (null when private) comes with each item of the owner's lists.

* `PUT /screeners/{id}/sharing`, `PUT /strategies/{id}/sharing`,
  `PUT /pine-scripts/{id}/sharing`: `{shared}` switches sharing of an owned
  item on or off and returns `{shared, shared_at}`. Sharing again keeps the
  first `shared_at`; sharing is not an edit (a script's revision stays).
* `GET /shared/screeners`, `GET /shared/strategies`, `GET /shared/pine-scripts`:
  what other active members share, newest first, each with `owner` (the
  sharer's username), `shared_at` and `updated_at`. Templates come with their
  `definition` and strategies with their `draft`, both without the sharer's
  `watch_group_ids` (`watch_groups: true` says there were some); scripts
  without their source.
* `GET /shared/pine-scripts/{id}`: one shared script with its `source`.
* `POST /shared/screeners/{id}/copy`, `POST /shared/strategies/{id}/copy`,
  `POST /shared/pine-scripts/{id}/copy`: copy a shared item into the member's
  own (201 `{id, name}`), private. A copy leaves out the sharer's watchlist
  groups, so a 僅自選股 pool becomes the member's whole watchlist, and a
  template's Pine Screener script. A copied library keeps its import path (409
  when the member already has that version).

Only the owner reads a private item, and only the owner edits, shares, deletes,
publishes or backtests an item, shared or not: anyone else gets 404. Stopping
sharing or deleting hides an item again; the copies made of it stay.

A strategy copied from someone else that follows a 快速選股 template brings a
copy of that template into the member's templates, named 「範本名（複製自
帳號）」, since a strategy links only its owner's templates.

### Shared backtests and their discussion

* `PUT /backtests/{id}/sharing` `{shared}`: the owner shares a backtest with
  every active member, or stops. `GET /backtests` lists the owner's with
  `shared_at`, `comments` and `unread`.
* `GET /shared/backtests`: the backtests other active members share, newest
  first, with `owner`, `shared_at`, the strategy `name` and `version`, the
  period, `performance`, `comments` and `unread`.
* `GET /backtests/{id}` and each of its sections (analysis, pool, trades,
  equity, diagnostics, export): the owner's, or a shared one of an active
  member. The result carries `owner`, `mine` and `shared_at`.
* `POST /backtests/{id}/copy-strategy`: saves the version the backtest ran as
  a new strategy draft of the member's (201 `{id, name}`), named 「策略名
  v版本（回測 #id）」, plus 「，複製自 帳號」 for someone else's backtest. The
  strategy the version belongs to and its draft are left alone.
  * A copy of someone else's leaves out their watchlist groups.
  * The stocks a 僅自選股 version fixed at publishing are left out, so
    publishing the draft fixes the member's own watchlist again.
  * A version follows the template as it was when published. The member's
    own template is linked again while it is unchanged; otherwise that
    definition is copied as a new template 「範本名（回測 #id）」 or
    「範本名（複製自 帳號）」.
* `GET /backtests/{id}/comments`: the thread, oldest first, each with `user`,
  `body`, `created_at`, `mine` and `can_delete`, and `open` (whether new
  comments are taken). Reading it marks it read for the member.
* `POST /backtests/{id}/comments` `{body}`: 1–2000 characters of plain text,
  trimmed. Only while the backtest is shared (409 otherwise).
* `DELETE /backtest-comments/{id}`: by its author or the backtest's owner.
* `GET /backtest-comments/unread`: `{total, items:[{backtest_id, unread}]}`.
  These are others' comments written after the member last read the thread,
  on the member's own backtests and on those they commented on.


### Stocks listed within the range

New runs use `research-v12-new-listings`. It screens like v11, and it keeps
v11's rules.

A stock listed within the range, with no prices before its listing, has
too few bars at first for its conditions. For example, 3715 was listed on
2022-08-25 when 6251 became a holding company. Its Bollinger and moving
average conditions have no value for its first 19 trading days. Before v12
this stops the backtest on its first day.

Under v12 the backtest goes on. A stock's bars begin at its listing when
the first bar is within a week of its listing date. While its bars are fewer
than the reach the suspension rules use, a condition without a value
follows those rules:

- An entry condition or sort value without a value: the stock is not
  entered (`listing_entry`).
- An exit condition without a value: a held stock is kept (`listing_exit`).

A stock listed before the range begins at its warm-up, so a gap in its
history still stops the backtest. A stock that traded on the emerging
market before its listing has that history and needs no wait.

The preflight lists the stocks listed within the range (`listings`).


### Condition sets

New runs use `research-v13-condition-sets`. It screens like v12, and it
keeps v12's rules.

A strategy may have up to five entry and exit pairs in `sets`. Each pair is
a `ConditionSet`: `name`, `entry`, `exit`, and optional `hold_days`,
`stop_loss` and `take_profit`. A blank one takes the strategy's value, and
0 turns a stop loss or take profit off. A strategy without `sets` has its
`entry` and `exit` as its one set. With `sets`, the site keeps `entry` and
`exit` equal to the first set's (`Definition.Normalize`), for the readers
of one pair: screening, the stock page and the released engines.

- **Entry.** Each day a stock not held is tried against set 1, set 2, and
  so on in order. The first set whose entry holds is the stock's, and its
  order carries the set (`set`).
- **A set without a value.** It decides as a single entry would. In a
  suspension's, untraded day's or listing's window the stock is skipped, and
  the later sets are not tried. Outside such a window the backtest stops,
  even though a later set would hold.
- **Exit.** A held stock leaves only by the set it entered with: that set's
  exit, hold days, stop loss and take profit.
- **Places.** When more stocks match than there are places, purchases go
  to earlier sets first, and within a set by the sort value.
- **Same results for one pair.** A strategy with one set trades exactly as
  under v12.

The snapshot computes the second and later sets' entry and exit on every
bar (`sets` of a bar). The suspension and listing windows reach as far back
as the longest of the sets' conditions.

Trades, round trips and open positions carry `set`. The analysis names a
round trip's set (`set_name`), and `sets` sums the round trips of each set:
count, wins, win rate, average return, average days held and profit.
`POST /strategies/preview` returns `sets`, every set's entry and exit on
the day with its resolved risk settings, next to the first set's `entry`
and `exit`.

### Take-profit and stop-loss conditions

New runs use `research-v14-exit-conditions`. It screens like v13, and it
keeps v13's rules.

A condition set may also have `take_profit_if` and `stop_loss_if`. Each is
a condition, written in the editor like the entry and exit. A held stock is
judged by them at each close, and one that holds sells it at the next open.
The trade's reason is 停利條件 or 停損條件. When the exit condition, a
condition and the percentage stop loss, take profit or hold days all hold
on the same day, the reason is the last of these in that order: exit
condition, condition, stop loss, take profit, hold days.

Besides the usual fields, the conditions can read the held position. These
are the fields of group 持有部位 (`position: true` in the catalog):

| Field | Value on the day it is judged |
|---|---|
| `position_return` 持有報酬率 | (shares × close + income − cost) ÷ cost, as the percentage stop loss reads it. |
| `position_days` 持有天數 | Trading days held, the purchase day being the first. |
| `position_drawdown` 進場後最高收盤回落 | (highest close since the purchase − close) ÷ that highest close. The purchase price is where the highest starts. Corporate actions adjust the highest as they adjust the last price. |

A position is known only on the day it is judged. So a position's field
takes no lag, window or aggregate, and sits in no count, consecutive or
cross condition. Entry and exit conditions, the sort and screening cannot
read these fields. The conditions are only for 短線 and 波段 strategies.

A condition without a value follows the exit rules. In a suspension's or
listing's window it does not sell. Outside such a window it stops the
backtest (`unknown_exit`).

The backtest worker's steps read one day's bars. For the conditions, the
snapshot keeps on every daily bar the values their operands read. A step
hands each held stock its last bars: as many as the conditions read back,
plus two. A run through the worker therefore trades as stepping the
stocks' whole series does; TestExitConditionsMatchTheWholeSeries checks
this trade for trade.

### A pool that follows a 快速選股 template

New runs use `research-v15-screened-pool`. It keeps v14's rules.

A strategy's `screen` links its pool to one of the member's rule templates
(`screener_id`, `name`); a Pine template cannot be linked. Only 短線 and
波段 strategies can link one. A draft follows the template as it is now. On
publishing, the template's definition is pinned in the version
(`screen.definition`):

- A watchlist scope is fixed into the stocks watched then.
- The strategy's markets become the template's listed and OTC markets.
- Later edits to the template leave the version as it is.

A linked backtest has its own stages:

1. **Screening.** The template is screened over the range, as the screening
   page screens it: `ScreenUniverse` gives each day's scope, and each stock
   is judged on each of its days, eight stocks at once. `poolJudge`
   (`internal/research/pool_range.go`) computes a stock's whole range once
   and answers from it the days whose own window holds only days of ordinary
   trading. The other days, and templates that read a field with a memory
   (KD, MACD, EMA, RSI, ATR, streaks, the horns), are loaded and judged one
   by one with `NewScreenLoader` and `ScreenEvaluate`. The answers are the
   same either way (`TestPoolJudgeAnswersAsEachDayAlone`).
   `backtest_screen_stocks` keeps, for each stock, the days it was selected
   (`matched`) and the days it could not be judged (`unknown`).
   `backtest_pools` keeps each day's scope. The screening resumes at the
   first stock without a row. A stock the template cannot judge is not
   selected, as on the screening page; it never stops the backtest.
2. **The data check and fills.** These run only for the stocks ever
   selected that trade on the strategy's markets.
3. **The snapshot.** It is captured eight stocks at a time. A bar carries
   `pool` on the days its stock was selected. Only those days keep the
   sets' entries and rank. No bar keeps field details, and the sources are
   summed up.
4. **The steps.** A stock not held is tried for entry only on a day its
   bar has `pool`. A held stock leaves by its set on any day.
5. **After the backtest.** The rows of stocks never bought, on days they
   were not selected, are deleted.

`POST /backtests/preflight` answers a linked version with `screened`,
`symbols` (the template's scope on the last day), `days` and
`estimated_minutes`. The estimate assumes 2,000 stock-days a second, a
little under the slowest template measured; most take a quarter of it.
`POST /strategies/preview` adds `pool`: `status` (`matched`, `unmatched`,
`unknown`, or `out` of the template's scope), with the explanation.

The analysis adds `pool`:

- the template's name and definition;
- the days screened;
- the selections a day (average, min, max), and the days without any;
- the stocks in scope a day, and the stocks unknown a day;
- the stocks ever selected and the stocks bought;
- `series`, each day's count;
- `unverified` when the template reads holder fields, whose publication time
  is not verified.

`GET /backtests/{id}/pool?date=` lists a day's selection, each stock
marked `bought` when it was bought the next open.
TestScreenedPoolBacktest checks that a backtest's daily selections are the
screening page's for the same template and days.

### Hold and add conditions

New runs use `research-v16-hold-and-add`. It keeps v15's rules.

A condition set may also have `hold_if`, `add_if`, `add_ratio` (default
0.5, up to 5) and `max_adds` (default 2, 1 to 10). Like the take-profit and
stop-loss conditions, both conditions may read the held position's fields
and are only for 短線 and 波段.

- **Hold.** On a held stock's hold days, its hold condition is judged at
  the close. While it holds, the stock is kept and judged again each close.
  On the first close it does not hold, the stock is sold at the next open
  as `持有期限`. The sale is marked `extended`. The exit condition and the
  stop and take-profit settings and conditions still sell it; a sale they
  decide keeps its reason. In a suspension's window, a hold condition
  without a value keeps nothing. Outside one, it stops the backtest.
- **Add.** On a close a held stock is not to be sold, its add condition
  is judged while its adds are fewer than `max_adds`. If it holds, the next
  open buys more (`add`):
  - Budget: equity × the strategy's allocation × `add_ratio`.
  - The purchase is in whole lots, within cash and the previous day's
    volume, and never at limit-up.
  - The shares and cost sum up, and the price becomes their average. The
    days held still count from the first purchase. 持有報酬率 and the stops
    read the whole cost.
  - An add takes no position slot. On a screened pool it needs no
    selection.
- **Order of purchases.** A day's orders go sales first, then new entries
  (by set, then sort value), then adds by sort value. New entries thus come
  first when cash is short.

The analysis builds a round trip from its first purchase, with its adds
summed in. These fields are new:

- On a round trip: `adds` and `extended`; its entry price is the average
  price.
- On an open position: `adds` and `extended`.
- `sets`: the trips added to and kept, per set.
- `hold_add`: the trips added to and the adds made; the average return of
  trips with and without adds; the trips kept and the average return of
  those and the rest.

TestHoldAndAddMatchTheWholeSeries checks the worker against stepping the
whole series: 71 trades, including 11 adds and 8 sales of kept stocks,
trade for trade.

### Delistings

New runs use `research-v17-delistings`. It keeps v16's rules.

A stock delisted within the range (`delisted_on`, the first day it is no
longer listed) has a row without a price on its delisting day and none after.

- **v16 and before.** That row is missing data on a trading day without a
  suspension's evidence, and the run stops (`daily_gap`). This includes a
  stock that was only a candidate: a screened pool's stock selected on some
  day, or one of a whole market.
- **v17.** The delisting day ends the stock's trading:
  - It can no longer be bought or sold.
  - A stock held then stays at its last close to the end of the run, and
    its slot stays taken.
  - The step notes it once as `delisted_held`.

TestDelistingMatchesTheWholeSeries checks this through the worker against
stepping the whole series.


### Market index fields

New runs use `research-v18-market-index`. It keeps v17's rules.

A condition may read the market: group 大盤, unit 點.

- **Fields.**
  - `taiex_close` and `tpex_close` are the TAIEX's and the TPEx index's
    official daily close (`market_bars`, `resolution='day'`,
    `source_kind='official'`; sampled bars are not read).
  - `taiex_sma{N}` and `tpex_sma{N}`, N 5, 10, 20, 60, 120 or 240, are the
    simple average of the index's last N closes, the day's included.
- **Values.**
  - A stock's day takes the values of its date, the same for every stock.
  - A minute strategy takes the day before's, as with any daily value.
  - An average has no value before N closes or over one that is not
    positive. A day without the index's close has none either.
  - The fields compare with one another (both are 點), not with a stock's
    prices.
- **Preflight.** A run whose conditions read the market reports these as
  missing, none downloadable:
  - each open day of the range without the index's official close;
  - an average whose N − 1 closes before the start are not all there (the
    data begin 2020-11-19);
  - a run on a version before v18.

TestMarketIndexMatchesTheWholeSeries checks this through the worker against
stepping the whole series: every purchase's signal day had the TAIEX above
its 20-day average.

### 盤中價 conditions in strategies (research-v19-intraday-conditions)

A short or swing strategy's entry, exit, take-profit, stop-loss, hold and add conditions may read 盤中價 fields at a time from 09:01 to 13:25 (not `latest`); the sort may not, and a 當沖 strategy may not use them. Such a condition is the day's: it is judged at the latest time it reads, on the trading days before (every other field reads the day before), and not at the close.

- An order it decides fills at the first official minute after its time with a trade, at that minute's open (10:00 judged, 10:01 filled; 13:25 judged, the 13:30 close). Ticks, limit-up/limit-down, slippage, fees and taxes follow the open's rules; the volume cap is the day before's volume × participation. No trade to the close: no order (`intraday_no_trade`).
- A day's orders by time: the open's fills, then each time's sales, new entries (by set, then the day before's sort value) and adds, then the close's signals. A stock bought today is not judged for a 盤中 sale today. 持有報酬率 and 進場後最高收盤回落 read the price at the time.
- A 盤中 hold condition is decided the day after the hold days end, at its time: kept, or sold the minute after. Percentage stops stay close-confirmed.
- A condition without a value because the stock had not traded by its time is not decided that day; any other missing value stops the backtest, as for daily conditions. The snapshot keeps each set's 盤中 entry and exit result per day (`timed`), the day's 盤中價 values, and the fill of each time (`fills`).
- The preflight lists the traded stock-days whose official minute K is absent (downloadable) or has quiet minutes not yet certified, and warns when the range starts before the stocks' first minute day. The minute K covers 2026; 2021-12..2025-12 is being backfilled after the chip history.

Versions before research-v19 judge every condition at the close; their results do not change.

### Announced figures count from their filing deadline (research-v20-filing-deadlines)

Monthly revenue (月營收 and its 月增率／年增率) and the statements' figures (每股盈餘, the three margins, ROE, ROA, 負債比率, 營業現金流) used to count only with evidence of their announcement in `research_publications`. That table never had a row, so a condition that read one of them was unknown for every stock (user, 2026-12-23: 「可以，改成依法定申報期限取值」).

- From research-v20 a figure counts from the day by which it must be filed: monthly revenue on the 10th of the month after; the first three quarters' reports on May 15, August 14 and November 14 (financial companies May 30, August 31 and November 29); annual reports on March 31.
- A figure the site had earlier counts from that day (revenue: FinMind's `create_time`; reports: when they were imported), as on the stock page's 估值. One with a row in `research_publications` counts from its `available_at`.
- The figures are the latest filed. A report restated later stands for the one it replaced, in earlier days too: the provider keeps no earlier version.
- The source has a company's monthly revenue from about its listing on, and none from its time on the emerging market, so its 月營收年增率 was unknown for a year and stopped a backtest (231 stocks since November 2021). `revenue-check` reads MOPS's tables of each month from the 16th of the next one, the emerging market's too, and saves the months the site lacks, the month a year before included (`revenue_months`). A company without revenue in that month still has no growth to compare.
- 月營收年增率 compares the same month a year before, the statements' figures are the latest quarter's; an intraday or live condition reads the trading day before, as for every daily field.
- The preflight reports a field as missing only when none of the stocks has any of its data.

Backtests and screenings of earlier versions keep their results: those versions still count evidence alone.

### A held stock's conditions read the bars before its purchase (research-v21-recent-bars)

The steps of a backtest read one day of the snapshot at a time and are handed the recent bars of a held stock when its set has a take-profit, stop-loss, hold or add condition (research-v14, v16). Two things were wrong with those bars until 2026-12-25:

- The day after a purchase they were read from the snapshot and came back empty. The day before then had no volume, so an order for that day was turned down for the lack of it (`liquidity`, `cash_or_volume`): a sale the day of the purchase had decided went out a day late, an add was dropped. Of the eighteen combinations of the example strategy (five years) up to 86 sales a run were put off, and the total return was off by up to 12.9 points, either way.
- On the day of the purchase itself, and in the first days of the range, the bars before were not there: a condition that reads back (`close < the lowest low of the last 10 days`) stopped the backtest as unknown.

From research-v21 the bars are those of the snapshot, a stock the day may buy gets them too, and the snapshot keeps the bars the conditions read back from before the first day (`backtest_bars`, kind `before`). Finished backtests keep their results; one without such conditions trades the same as before. The first eighteen backtests replayed with the correction trade as an independent calculation over the whole series does (`TestTheDayAfterAPurchaseMatchesTheWholeSeries` keeps it so).

### A screening passes over days of odd lots only (research-v22-odd-lot-days)

On a day a stock trades only odd lots or a block, the exchange's row has prices of 0 and a small volume. Until 2026-12-27 a screening took it for a gap: the averages, EMA, RSI, ATR, KD, MACD, Bollinger bands and the horns started anew on the next day, so 150 of 2,743 stocks had no 20-day average on 2026-12-24. The stock page did the same.

- From research-v22 a screening passes over such a day as it does over a day without any trade: the indicators of the other days are those of the series without it. TradingView has no candle on the day either.
- The day itself has no price: a condition that reads the price of that day is unknown, as before.
- Its volume still counts in the 5- and 20-day volume averages, and its institutional and broker figures in theirs.
- A day whose price is missing (no price in the row, or no row without a suspension) is still a gap.
- The live notification rules, the day-trading list and a strategy's 快速選股 pool are judged as a screening is, so they follow.
- A backtest keeps treating the day as a suspended one (research-v10); its own conditions, trades and results are those of research-v21. Finished screenings and backtests keep their results.

The stock page's chart (`untradedDay` in `web/src/chart.ts`) follows the same rule. Compared on 2026-12-24 with the production data, 605 stocks have such days in their last 2,000 days: 439 have other values, none lost one, and the stock page and the screening agree on all of them but stocks with a suspension, which the page passes over and a screening does not.

### A company's action on the terms of its day (research-v23-corporate-terms)

From research-v11 a backtest applies a held stock's stock dividend, change of par value and cash capital reduction once the exchange's prices bear out the ratio, and stops when they do not. Until 2026-12-30 it took every par value for 10, so backtest #89 stopped on 8932's stock dividend of 2025-09-08 (par 5 since 2024-09-09).

- **Par value.** 10, divided at every change of par value before the action (`parValues`). A stock dividend's shares are the amount over the par of its day; a fraction of a share is paid at it. On 2024-10-28 the par of 10 had passed the 1 % check and given 8932 half its shares.
- **New shares for cash the same day.** They lower the reference price and the limit down, but the exchange counts the limit up without them, so the limit up over 1.1 is the price that checks the stock dividend. The holder does not subscribe.
- **Splits.** Any ratio the prices before and after tell alone (`shareaction.SplitRatio`), for a stock (2 for 5, 1 for 20) or a fund, a reverse split too. The price before must be the last close. What does not make a whole share is paid at the price after.
- **Reductions that cover losses.** The shares left are the close before over the reference price after; nothing is paid but the fraction, at par.
- **Cash reductions.** The cash dividends that went ex while the stock was suspended for the reduction are not in the reference price (`suspendedDividends`): 3356's of 2024-11-11 cancelled 11 % of the shares, not 5.75 %. A stock that trades below its par is told by the same formula.
- **An ex-day on which a typhoon closed the market.** The provider's TPEx limits of the next trading day are those of the close before, as if nothing had gone ex (12 stocks on 2024-07-26 and 2024-10-04). The day takes the limits of the exchange's own result of the ex-day (`closedDayLimits`), which also decide whether an order fills.
- **Still a stop:** a day without price limits, a reduction with new shares the same day, and prices that contradict the action. Of the 1,052 actions from 2021-12-14 to 2026-12-29 research-v22 stopped on 164; the 20 left are on days without price limits, when the stock was still on the emerging market and a backtest cannot have bought it.

The record of suspensions (`instrument_events`) begins later than the prices, so a condition that read back over a day without a price in 2021 stopped a backtest (`unknown_exit`): 11 of the 990 stocks of one template had such days until 2022-02-08. `markPauses` tells the days that are no gap in the data: those before a stock's first price, those before a reduction or a split, for which its trading stops, and those whose row says that nothing traded. A condition that reads back over one is not judged, as after a suspension (`suspension_entry`, `suspension_exit`). A day within the range whose row says that nothing traded is an `untraded_day`; a day without a row is still a `daily_gap`.

### Days that are not missing data (2026-12-30)

A strategy's figures are never passed over: a day without one stops the run at the preflight until it is filled (user, 2026-12-30: 「不能放寬 有缺就補資料 因為那是條件」). Three kinds of days had no figure because there is none.

- **Before a stock's listing.** 29,979 days of 121 stocks still on the emerging market were marked as the TWSE's or the TPEx's (migration 094). The preflight asks for no figures of an emerging day, on which no strategy trades, and a stock is not entered while its conditions count such days.
- **No institutional trading.** A listed stock in neither exchange's daily report had none that day, and gets a row of zeros (`institutionBlanks`). A change of the foreign holding says nothing against it: the holding also changed on 1.5 % of the days the reports give a stock's foreign buying and selling as 0. The price limits of the day tell that a stock delisted since was listed. On the day its trading resumes a stock has none: it is listed if it has them on the next, and had them, or institutions trading it, before.
- **No margin trading.** The exchanges list every security that has it. The job `margin-check` reads the two lists of each day; `margin_days` keeps the days on which they hold every stock the site has a balance of, and the listed ones it still lacks (`gaps`). On such a day a stock in neither list has margin and short balances and changes of 0, in a screening too (`applyNoMargin`).

- **No securities lending.** 借券成交股數 is read from the TWSE's own record of the lending trades (`lending-check`, `lending_days`, `lending_lots`), checked against its totals; a stock without a trade on such a day has 0. FinMind drops trades that are alike (2106 on 2024-06-18: 112 lots, it has 14) and counts lots, so the figure was 1,000 times too small for its unit.
- **No state-owned bank.** 八大行庫淨買賣超 is FinMind's sum over the branches of the eight banks. A stock none of them traded has no row; `syncBankDays` adds one from the stock's whole branch report, which gives FinMind's figures to the share where both are there, with zeros where no such branch is in it. A stock-day without its branch report stays missing until the report comes (`bank_days.missing`), but for a day of odd lots alone: the source has no report for most of them, and a backtest does not read them. Versions before research-v23 add the eight's own rows to their total, which doubles the figure; no template or strategy had used either field.

- **No published 本益比, 股價淨值比 and 殖利率.** `valuation-check` asks the TPEx's daily list for the days without one of 3718 and 4442, the two stocks the user agreed to: a figure the list has is saved, and a day it leaves the stock out is kept in `valuation_unpublished`. On such a day a condition on one of the three does not hold: the stock is not entered, and a held one leaves only by its stop loss, take profit or holding period. The preflight warns of them. Every other stock stays strict.
- **A pause among the last days.** A figure of the last 5 to 30 days' foreign, trust or broker trading has no value while a day the stock was suspended, traded odd lots alone or had left the exchange is among them, or its listing. The backtest does not enter the stock then (`suspensionWindow`), and the preflight goes by the same marks (`pauseWindows`): a window lacking only such days is not missing, one lacking any other day is.
- **No 主力.** The source has no branch report, and so no 主力, of 875 stock-days in five years. Once it has been asked for the very day and had none (`brokerlessDay`), a 主力 condition whose days include it does not hold: the stock is not entered, and a held one leaves only by its stop loss, take profit or holding period (user, 2026-12-30). A day whose branch report has come from elsewhere gets its 主力 from it (`fillBankDay`), and one not asked for yet is missing.
- **No 八大行庫.** They are added up from the same branch reports, so they are missing on the same 875 stock-days, and 八大行庫淨買賣超 follows the same rule (user, 2026-12-31).
- **No growth of revenue.** 月營收年增率 and 月增率 cannot be worked out from a month whose revenue was 0 or less, nor from one neither the site nor MOPS's tables have, of a company new to the market. A condition reading one does not hold: the stock is not entered, and a held one leaves only by its stop loss, take profit or holding period. The tables of the month, or of the one it is compared with, must have been read (`revenue_months`); until then the figure is missing. Only that figure is passed over (`Explanation.NoBase`): a condition that lacks another one as well, and does not fail without it, still stops the run. The preflight warns of the months.
- **No market value.** The source left out nine days in five years: 市值 is then the close times the shares issued that day.

What no source has and none of these cover stays empty and stops a run that reads it. The ranking other brokers show of a past day's branches is not used to fill 主力 and 八大行庫: it leaves out branches closed since, and is wrong on about one day in twenty.

Earlier versions keep their results: the event's par value and the flag `corporate_terms` are only there from research-v23.
