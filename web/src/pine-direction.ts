// Pine's comparison of two floats: closer than this, they are equal. Differences
// of prices need it: 59.2 - 58.9 and 58.4 - 58.1 are not the same double.
const more = (a: number, b: number) => a - b > 1e-10

type WilderState = { count: number; sum: number; compensation: number; value: number }

function wilder(previous: WilderState | undefined, sample: number, length: number): WilderState {
  const state = previous ?? { count: 0, sum: 0, compensation: 0, value: NaN }
  if (Number.isNaN(sample)) return state
  const count = state.count + 1
  if (count <= length) {
    // The first average is a compensated (Kahan) sum over length: ADX's first
    // value on fractional samples matches it, and a plain sum is 1 ulp off on
    // 10, 15 and 30 minute captures. Price-step samples sum exactly either way.
    const corrected = sample - state.compensation
    const sum = state.sum + corrected
    return { count, sum, compensation: (sum - state.sum) - corrected, value: count === length ? sum / length : NaN }
  }
  // TradingView's v6 RMA: (previous * (length - 1) + sample) / length.
  return { ...state, count, value: (state.value * (length - 1) + sample) / length }
}

function trueRange(high: number, low: number, previousClose: number): number {
  return Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose))
}

type DmiState = {
  high: number; low: number; range: WilderState; rising: WilderState; falling: WilderState; average: WilderState;
  plus: number; minus: number; adx: number;
}

export function pineDmi(previous: DmiState | undefined, high: number, low: number, previousClose: number,
  length: number, smoothing: number): DmiState {
  // Directional movement uses the last evaluation. True range reads the
  // preceding bar of the current symbol and timeframe, even in a local block.
  const up = high - (previous?.high ?? NaN)
  const down = (previous?.low ?? NaN) - low
  const missing = Number.isNaN(up) || Number.isNaN(down)
  const range = wilder(previous?.range, trueRange(high, low, previousClose), length)
  const rising = wilder(previous?.rising, missing ? NaN : more(up, down) && more(up, 0) ? up : 0, length)
  const falling = wilder(previous?.falling, missing ? NaN : more(down, up) && more(down, 0) ? down : 0, length)
  const plus = range.value === 0 ? previous?.plus ?? NaN : 100 * rising.value / range.value
  const minus = range.value === 0 ? previous?.minus ?? NaN : 100 * falling.value / range.value
  const total = plus + minus
  // As in the Pine reference: adx = 100 * rma(abs(plus - minus) / (sum == 0 ? 1 : sum), smoothing).
  const average = wilder(previous?.average, Math.abs(plus - minus) / (total === 0 ? 1 : total), smoothing)
  return { high, low, range, rising, falling, average, plus, minus, adx: 100 * average.value }
}

type SupertrendState = {
  factor: number; average: WilderState; lower: number; upper: number; line: number; direction: number;
}

export function pineSupertrend(previous: SupertrendState | undefined, high: number, low: number, close: number,
  previousClose: number, factor: number, length: number, index: number): SupertrendState {
  if (!previous) {
    const invalid = factor <= 0 ? ['factor', factor] : length <= 0 ? ['atrLen', length] : undefined
    if (invalid) throw Error(`Error on bar ${index}: Invalid value of the '${invalid[0]}' argument (${invalid[1]}) in the ''supertrend'' function. It must be > 0.`)
  }
  const multiplier = previous?.factor ?? factor
  const range = Number.isNaN(previousClose) ? high - low : trueRange(high, low, previousClose)
  const average = wilder(previous?.average, range, length)
  if (index === 0) return { factor: multiplier, average, lower: 0, upper: 0, line: 0, direction: 1 }

  const midpoint = (high + low) / 2
  const previousLower = previous?.lower || 0
  const previousUpper = previous?.upper || 0
  let lower = midpoint - multiplier * average.value
  let upper = midpoint + multiplier * average.value
  if (!(lower > previousLower || previousClose < previousLower)) lower = previousLower
  if (!(upper < previousUpper || previousClose > previousUpper)) upper = previousUpper
  let direction = 1
  if (index >= length) {
    direction = (previous?.line ?? 0) === previousUpper ? (close > upper ? -1 : 1) : (close < lower ? 1 : -1)
  }
  return { factor: multiplier, average, lower, upper, line: direction === -1 ? lower : upper, direction }
}
