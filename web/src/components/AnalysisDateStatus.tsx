import { dateText } from '../api'

/** The market's latest stored date is independent of a historical research cutoff. */
export function AnalysisDateStatus({ selected, latest, mode, onLatest }: { selected: string; latest?: string; mode?: "latest"|"fixed"; onLatest: () => void }) {
  const lastDate = latest?.slice(0, 10)
  if (!selected || !lastDate) return null
  const historical = selected < lastDate
  const differs = selected !== lastDate
  return <div className={'analysis-date-status' + (historical ? ' newer-data' : '')}>
    <span><b>{mode==='latest'?'跟隨最新':'固定歷史日期'}</b> · {differs && <>目前查看{historical ? '歷史日期' : '指定日期'} <b>{dateText(selected)}</b>；</>}市場最新行情已匯入至 <b>{dateText(lastDate)}</b></span>
    {mode!=='latest' && <button type="button" onClick={onLatest}>跟隨最新</button>}
  </div>
}
