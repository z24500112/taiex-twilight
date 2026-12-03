import type { PineRead } from './pine-data.ts'

export interface PineEventPoint {
  time: number
  value: number | null
  openTime?: number
  closeTime?: number
  availableAt?: number
  historicalOpenTime?: number
  historicalIntradayTime?: number
}
export interface PineEventDataset { items: PineEventPoint[]; unit: string; forecast?: Record<string,number> }

// Precision of the reconstructed quarterly weighted-share series in shares.
// Native subtraction of whole shares confirms these are input decimals.
const quarterlyWeightedShareDecimals: Readonly<Record<string, number>> = { 'TWSE:2317': 4, 'TPEX:6488': 5 }

// The API's answer to an invalid financial ID or period. Its other 422
// answers to a financial request mean that the site has no usable value.
const pineInvalidFinancial = '無效的財報欄位或期間'
// The API's answers to a valid economic series or currency pair without site data.
const pineMissingEconomic = '本站尚無對應的總經資料集'
const pineMissingRates = '本站尚未匯入 '

/** Source timestamps use Unix milliseconds and retain the data provider's session. */
export async function loadPineEventDataset(
  kind: string, symbol: string, field: string, period: string | undefined,
  cutoff: string, read: PineRead, signal?: AbortSignal, asOf?:number,
): Promise<PineEventDataset> {
  let key = symbol
  if (kind !== 'currency_rate' && kind !== 'economic' && kind !== 'quandl') {
    key = symbol.toUpperCase()
    if (!/^[A-Z0-9_]{1,32}:[A-Z0-9_.!^-]{1,96}$/.test(key)) {
      throw Object.assign(new Error('Pine 資料請求需要交易所代碼，例如 TWSE:2330'), { status: 404 })
    }
  }
  const query = new URLSearchParams({ function: kind, field, end: cutoff })
  if (period !== undefined) query.set('period', period)
  if (kind === 'financial' && period === 'FH') query.set('source_bars', '1')
  if (kind==='forecast' && asOf!==undefined) query.set('as_of',String(asOf))
  let data: PineEventDataset
  try {
    data = await read<PineEventDataset>('/pine-data/' + encodeURIComponent(key) + '?' + query, { signal })
  } catch (error) {
    // A valid v6 financial ID and period without a usable site value plots
    // na, as TradingView does when a symbol has no value for it (a quarterly
    // reporter's FH fields), instead of stopping the script. The API still
    // reports why: no source, no matching filing, or conflicting lines.
    if (kind === 'financial' && (error as {status?: number}).status === 422 &&
        (error as Error).message !== pineInvalidFinancial) return { items: [], unit: '' }
    // The same holds for an economic series or a supported currency pair that
    // the site has not imported: na, not a stopped script.
    if ((error as {status?: number}).status === 422 && (kind === 'economic' && (error as Error).message === pineMissingEconomic ||
        kind === 'currency_rate' && (error as Error).message.startsWith(pineMissingRates))) return { items: [], unit: '' }
    throw error
  }
  if (kind !== 'financial' || period !== 'FQ' || data.unit !== 'shares' ||
      (field !== 'BASIC_SHARES_OUTSTANDING' && field !== 'DILUTED_SHARES_OUTSTANDING')) return data
  const decimals = quarterlyWeightedShareDecimals[key.replace(/^TWSE_DLY:/, 'TWSE:')]
  if (decimals === undefined) return data
  return { ...data, items: data.items.map(point => point.value === null || Number.isInteger(point.value)
    ? point : { ...point, value: Number(point.value.toFixed(decimals)) }) }
}

export async function loadPineEventSeries(...args: Parameters<typeof loadPineEventDataset>): Promise<PineEventPoint[]> {
  return (await loadPineEventDataset(...args)).items
}

export interface PineSeedBar {
  openTime: number; closeTime: number; availableAt: number
  open: number; high: number; low: number; close: number; volume: number
}

export async function loadPineSeedBars(source: string, symbol: string, cutoff: string, read: PineRead, signal?: AbortSignal): Promise<PineSeedBar[]> {
  const query = new URLSearchParams({ function: 'seed', field: symbol, end: cutoff })
  const result = await read<{ items: PineSeedBar[] }>('/pine-data/' + encodeURIComponent(source) + '?' + query, { signal })
  return result.items
}
