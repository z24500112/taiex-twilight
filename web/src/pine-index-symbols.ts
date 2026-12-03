import type { SymbolInfo } from '@luxalgo/vela'

// Symbol information of the exchange price indices, which have no price
// grid, volume or extended session. The indices follow the regular session.
const indices: Record<string, {description: string}> = {
  'TWSE:TAIEX': {description: 'Taiwan Capitalization Weighted Stock Index'},
  'TPEX:IX0043': {description: 'TPEx Index'},
}

export function indexSymbolInfo(ticker: string): SymbolInfo | undefined {
  const tickerid = ticker.toUpperCase().replace(/^TWSE_DLY:/, 'TWSE:')
  const index = indices[tickerid]
  if (!index) return
  const [prefix, root] = tickerid.split(':')
  return {
    ticker: root, tickerid, prefix, root, description: index.description, type: 'index',
    currency: 'TWD', timezone: 'Asia/Taipei', country: 'TW', volumetype: 'n/a',
    pricescale: 100, minmove: 1, mintick: 0.01, mincontract: 1, pointvalue: 1,
    session: '0900-1330', session_extended: '0900-1330', timeframes: {finest: '1D', default: '1D'},
  } as SymbolInfo
}
