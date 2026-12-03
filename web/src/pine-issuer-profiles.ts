// Names and classifications are Taiwan issuer reference data as of the observation day.
// ISIN, exchange, local name and listing date come from the TWSE security registry.
// Original Pine outputs are indexed in pine-tv-taiwan-symbols-20261124.json and
// pine-tv-taiwan-issuer-profiles-20261127.json.
interface IssuerProfile {
  isin: string
  market: string
  kind: string
  localName: string
  listedOn: string
  observed: string
  description: string
  sector: string
  industry: string
}

const profiles: Record<string, IssuerProfile[]> = {
  '2330': [{
    isin: 'TW0002330008', market: 'twse', kind: 'stock', localName: '台積電', listedOn: '1994-09-05', observed: '2026-11-24',
    description: 'Taiwan Semiconductor Manufacturing Co., Ltd.', sector: 'Electronic Technology', industry: 'Semiconductors',
  }],
  '6488': [{
    isin: 'TW0006488000', market: 'tpex', kind: 'stock', localName: '環球晶', listedOn: '2015-09-25', observed: '2026-11-24',
    description: 'GlobalWafers Co., Ltd.', sector: 'Producer Manufacturing', industry: 'Industrial Machinery',
  }],
  '0050': [{
    isin: 'TW0000050004', market: 'twse', kind: 'etf', localName: '元大台灣50', listedOn: '2003-06-30', observed: '2026-11-24',
    description: 'Yuanta/P-shares Taiwan Top 50 ETF', sector: 'Miscellaneous', industry: 'Investment Trusts/Mutual Funds',
  }],
  '00791B': [{
    isin: 'TW00000791B3', market: 'tpex', kind: 'etf', localName: '復華信用債1-5', listedOn: '2019-03-20', observed: '2026-11-24',
    description: 'Fuh Hwa 1-5 Year USD Credit Select Bond ETF', sector: 'Miscellaneous', industry: 'Investment Trusts/Mutual Funds',
  }],
  '00981A': [{
    isin: 'TW00000981A2', market: 'twse', kind: 'etf', localName: '主動統一台股增長', listedOn: '2025-05-27', observed: '2026-11-24',
    description: 'UPAMC Taiwan Stock Growth Active ETF Units', sector: 'Miscellaneous', industry: 'Investment Trusts/Mutual Funds',
  }],
  '2317': [{
    isin: 'TW0002317005', market: 'twse', kind: 'stock', localName: '鴻海', listedOn: '1991-06-18', observed: '2026-11-27',
    description: 'Hon Hai Precision Industry Co., Ltd.', sector: 'Electronic Technology', industry: 'Computer Peripherals',
  }],
  '2881': [{
    isin: 'TW0002881000', market: 'twse', kind: 'stock', localName: '富邦金', listedOn: '2001-12-19', observed: '2026-11-27',
    description: 'Fubon Financial Holding Co., Ltd.', sector: 'Finance', industry: 'Multi-Line Insurance',
  }],
  '2412': [{
    isin: 'TW0002412004', market: 'twse', kind: 'stock', localName: '中華電', listedOn: '2000-10-27', observed: '2026-11-27',
    description: 'Chunghwa Telecom Co., Ltd', sector: 'Communications', industry: 'Major Telecommunications',
  }],
}

interface Listing {
  symbol: string
  name: string
  kind: string
  isin?: string | null
  listed_on?: string | null
}

export function pineIssuerProfile(stock: Listing, market: string, cutoff: string) {
  // A database created before ISIN ingestion can still identify an issue by the
  // exchange's listing date and name. A conflicting supplied ISIN always wins.
  let latest: IssuerProfile | undefined
  for (const row of profiles[stock.symbol] ?? []) {
    if (row.market !== market || row.kind !== stock.kind || row.observed > cutoff) continue
    const sameIssue = stock.isin
      ? stock.isin === row.isin
      : stock.listed_on?.slice(0, 10) === row.listedOn && stock.name === row.localName
    if (!sameIssue) continue
    if (!latest || latest.observed < row.observed) latest = row
  }
  if (latest) {
    const {isin, description, sector, industry} = latest
    return {isin, description, sector, industry}
  }
}
