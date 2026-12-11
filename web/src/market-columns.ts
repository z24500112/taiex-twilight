// The market list's columns after the stock column, which is always first:
// which of them show and in which order, as each member arranges them
// (市場篩選 and 自選股 share one arrangement). The chip columns and 外投本比
// are one table; the dashboard's short list keeps its own few columns.
export const marketColumnKeys = [
  'market', 'close', 'change', 'trust5', 'main5', 'foreign5', 'holder400', 'holder1000',
  'ft1', 'ft5', 'ft10', 'ft20', 'signal', 'direction', 'percent_direction',
] as const
export type MarketColumnKey = typeof marketColumnKeys[number]
export type MarketColumnSetting = {key: MarketColumnKey; visible: boolean}

export const marketColumnLabels: Record<MarketColumnKey, string> = {
  market: '市場', close: '收盤價', change: '漲跌',
  trust5: '投信 5 日／股本', main5: '主力 5 日／股本', foreign5: '外資 5 日買超／股本',
  holder400: '400 張大戶週增減', holder1000: '1000 張大戶週增減',
  ft1: '外投 1 日／股本', ft5: '外投 5 日／股本', ft10: '外投 10 日／股本', ft20: '外投 20 日／股本',
  signal: '籌碼訊號', direction: '短線方向', percent_direction: '%短線方向',
}

// Every column shows until the member hides it.
export const defaultMarketColumns: MarketColumnSetting[] = marketColumnKeys.map(key => ({key, visible: true}))

// The dashboard's 市場觀察 list.
export const compactMarketColumns: MarketColumnKey[] = ['market', 'close', 'change', 'trust5', 'main5', 'signal', 'direction', 'percent_direction']

const known = new Set<string>(marketColumnKeys)
export const isMarketColumnKey = (key: unknown): key is MarketColumnKey => typeof key === 'string' && known.has(key)

// A saved arrangement as the page can use it: keys the page no longer has and
// repeated keys are dropped, and a column the page added since is shown after
// the saved ones. Anything else gives the default.
export function normalizeMarketColumns(saved: unknown): MarketColumnSetting[] {
  if (!Array.isArray(saved)) return defaultMarketColumns.map(c => ({...c}))
  const seen = new Set<string>(), list: MarketColumnSetting[] = []
  for (const entry of saved) {
    const key = entry?.key, visible = entry?.visible
    if (!isMarketColumnKey(key) || typeof visible !== 'boolean' || seen.has(key)) continue
    seen.add(key)
    list.push({key, visible})
  }
  if (!list.length) return defaultMarketColumns.map(c => ({...c}))
  for (const key of marketColumnKeys) if (!seen.has(key)) list.push({key, visible: true})
  return list
}

// The list with the column at from moved to the place to (both in range).
export function moveMarketColumn(list: MarketColumnSetting[], from: number, to: number): MarketColumnSetting[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list
  const next = [...list]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

export function showMarketColumn(list: MarketColumnSetting[], key: MarketColumnKey, visible: boolean): MarketColumnSetting[] {
  return list.map(c => c.key === key ? {...c, visible} : c)
}

export const visibleMarketColumns = (list: MarketColumnSetting[]): MarketColumnKey[] => list.filter(c => c.visible).map(c => c.key)

export const sameMarketColumns = (a: MarketColumnSetting[], b: MarketColumnSetting[]) =>
  a.length === b.length && a.every((c, i) => c.key === b[i].key && c.visible === b[i].visible)

// The place a dragged row lands on, given the rows' top and bottom edges in
// order and the dragged row's place: after every other row whose middle is
// above the pointer.
export function dropIndex(rows: {top: number; bottom: number}[], dragged: number, y: number): number {
  return rows.filter((r, i) => i !== dragged && (r.top + r.bottom) / 2 < y).length
}
