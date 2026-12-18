// The 當沖 table's columns after 排名 and 股票, which stay first: which of
// them show and in which order, as each member arranges them (2026-12-18,
// like 市場篩選's). 布林帶寬（國際） is there to turn on; every other column
// shows until hidden.
import { normalizeColumns, type ColumnSetting } from './market-columns.ts'

export const daytradeColumnKeys = [
  'close', 'volume_lots', 'turnover3', 'turnover', 'ma20_slope', 'macd_signal', 'osc', 'boll_position', 'bandwidth_lower', 'bandwidth', 'next',
] as const
export type DaytradeColumnKey = typeof daytradeColumnKeys[number]
export type DaytradeColumnSetting = ColumnSetting<DaytradeColumnKey>

export const daytradeColumnLabels: Record<DaytradeColumnKey, string> = {
  close: '收盤價', volume_lots: '成交張數', turnover3: '近 3 日平均週轉率', turnover: '當日週轉率', ma20_slope: '月線斜率',
  macd_signal: 'MACD 訊號線', osc: 'OSC', boll_position: '布林位階', bandwidth_lower: '布林帶寬（下軌）', bandwidth: '布林帶寬（國際）',
  next: '下一個交易日',
}

export const daytradeFixedColumns = ['排名', '股票']

export const defaultDaytradeColumns: DaytradeColumnSetting[] = daytradeColumnKeys.map(key => ({key, visible: key !== 'bandwidth'}))

export const normalizeDaytradeColumns = (saved: unknown): DaytradeColumnSetting[] => normalizeColumns(saved, defaultDaytradeColumns)

// Every column but the next day's notes sorts the list.
export const daytradeSortable = (key: DaytradeColumnKey) => key !== 'next'
