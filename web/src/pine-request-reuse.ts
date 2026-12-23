// Secondary contexts of request.security() kept across the calculations of
// one script session in a worker. A calculation that ends at an earlier bar
// (bar replay) reads a kept context instead of replaying the script again on
// the requested timeframe: an expression that reads nothing about the last
// bar (see _stockRequestLastBar in pine-request-expressions.ts) has the same
// values on every requested bar up to that point, and without lookahead or
// calc_bars_count the lookups of the chart's bars never reach past it. Its
// first bar must be fixed by time, not counted back from its last one.

type Context = {
  isSecondaryContext?: boolean
  tickerId?: unknown
  timeframe?: unknown
  chartStyle?: unknown
  transpiledFn?: {_stockRequestLastBar?: Record<string, boolean>; _stockRequestNeeds?: Record<string, string[] | null>} | null
}
type Kept = {start: number | undefined; end: number; pineTS: unknown; context: unknown; nested: boolean}

const kept = new Map<string, Kept>()
// Reads of a calendar year or an event dataset that is not loaded yet. They
// give na, and the script starts over once the data is there: a context
// calculated meanwhile must not serve that next pass.
let unreadData = 0
const begunAt = new Map<string, number>()
export function noteUnreadData() { unreadData++ }
const requestSite = (id: string) => id.match(/p\d+$/)?.[0] ?? id

// A request without a fixed first bar loads a number of bars back from its
// last one: a shorter history would start later and warm up differently.
function reusable(ctx: Context, expression: string, start: number | undefined) {
  if (ctx.isSecondaryContext || start === undefined) return false
  return ctx.transpiledFn?._stockRequestLastBar?.[requestSite(expression)] === false
}

function keyOf(ctx: Context, key: string) {
  return JSON.stringify([ctx.tickerId, ctx.timeframe, ctx.chartStyle ?? null, key])
}

/** The kept context of this request when it covers the history the current
 *  calculation needs: the same start, and an end at or after this one. */
export function keptRequest(ctx: Context, key: string, expression: string, start: number | undefined, end: number) {
  if (!reusable(ctx, expression, start)) return undefined
  const name = keyOf(ctx, key), entry = kept.get(name)
  if (entry && entry.start === start && end <= entry.end) return entry
  begunAt.set(name, unreadData)
  return undefined
}

/** Keeps a newly calculated context, unless a longer one is already kept or
 *  it read data that is not loaded yet. */
export function keepRequest(ctx: Context, key: string, expression: string, start: number | undefined, end: number,
  pineTS: unknown, context: unknown) {
  if (!reusable(ctx, expression, start)) return
  const name = keyOf(ctx, key), entry = kept.get(name)
  if (begunAt.get(name) !== unreadData) return
  if (entry && entry.start === start && entry.end >= end) return
  kept.set(name, {start, end, pineTS, context, nested: ctx.transpiledFn?._stockRequestNeeds?.[requestSite(expression)]?.length !== 0})
}

/** The script starts over because a request wants a longer history of a
 *  dataset than an earlier one read: what a kept context requested itself may
 *  still have the shorter one. */
export function dropNestedRequests() {
  for (const [name, entry] of kept) if (entry.nested) kept.delete(name)
}

/** New inputs, properties or history make every kept context stale. */
export function clearKeptRequests() {
  kept.clear()
  begunAt.clear()
}
