import { pct, type Row } from '../api'
import { formatNetLots } from '../chart'
import { Term } from './Glossary'
import { MainMetricLabel } from './Quality'

export const intervalLots = 'broker-interval-daily-lots-v1'

// percent: the market list's %短線方向, which always reads 主1～主20 as percentages.
export function conditionName(key: string, evidence?: Row, percent = false) {
  const lots = !percent && evidence?.direction_basis === intervalLots
  const names: Record<string,string> = {
    hold: '續抱條件', launch: '閃電發動條件', improve: '主力改善條件', bearish: '籌碼轉空條件',
    A: lots ? '主力區間淨張數（1 日 > 5 日 > 10 日 > 20 日）' : '主1 > 主5 > 主10 > 主20',
    B: '主買天或投買天為正', C: '投信比例達門檻，或等於零',
    D: lots ? '主力區間淨張數（1 日 < 5 日 < 10 日 < 20 日）' : '主1 < 主5 < 主10 < 主20',
  }
  return names[key] || '資料定義待確認'
}

export function DirectionMetrics({signal, percent = false}: {signal?: Row; percent?: boolean}) {
  const lots = !percent && signal?.evidence?.direction_basis === intervalLots
  return <>{[1, 5, 10, 20].map(n => {
    const label = '主' + n
    const value = signal?.metrics?.[lots ? 'broker_lots_' + n : 'm' + n]
    return <div key={n}><span>{lots
      ? <Term term={label + '區間淨張數'} description="與主力副圖預設相同。各分點每日買賣分別取整張，按區間淨額重新排名，合計買超及賣超各前 15 名的淨張數。">{label} ⓘ</Term>
      : <MainMetricLabel label={label} period={n}/>}</span>
      <strong>{lots ? (value == null ? '—' : formatNetLots(value * 1000) + ' 張') : pct(value)}</strong></div>
  })}</>
}
