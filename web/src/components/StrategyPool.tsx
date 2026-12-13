import { fmt, type Row } from '../api'
import { Term } from './Glossary'
import { GroupChoices } from './WatchGroups'

/** How a strategy's stocks are chosen. */
export type PoolMode = 'market' | 'symbols' | 'watch'
export const poolMode = (d: Row): PoolMode => d.watch_only ? 'watch' : d.symbols?.length ? 'symbols' : 'market'

const marketText = (d: Row) => d.markets?.length === 2 ? '上市＋上櫃' : d.markets?.[0] === 'twse' ? '上市' : '上櫃'

/** The pool in a line, for the section's summary and the action bar. */
export function poolText(d: Row): string {
  const etf = d.include_etf ? '，含 ETF' : ''
  switch (poolMode(d)) {
    case 'watch': return `自選股${d.watch_group_ids ? `（${d.watch_group_ids.length} 個群組）` : ''}${d.symbols?.length ? `中的 ${fmt(d.symbols.length)} 檔` : ''}`
    case 'symbols': return `指定 ${fmt(d.symbols.length)} 檔（${marketText(d)}${etf}）`
    default: return `${marketText(d)}全部股票${etf}`
  }
}

const modes: [PoolMode, string, string][] = [
  ['market', '全市場', '上市、上櫃的全部股票，也可只選其中一個市場。'],
  ['symbols', '指定股票', '只在你輸入的股票代號裡挑選。'],
  ['watch', '自選股', '用你的自選股；發布版本時固定成當時的名單。'],
]

/** The pool of a strategy: the market, typed symbols or the member's watchlist. */
export function StrategyPool({ d, change, strategyKey, watchGroups, watchError }: { d: Row; change: (next: Row) => void; strategyKey: string; watchGroups: Row; watchError: string }) {
  const mode = poolMode(d)
  const choose = (next: PoolMode) => {
    if (next === mode) return
    if (next === 'watch') change({ ...d, watch_only: true, watch_group_ids: undefined, markets: ['twse', 'tpex'], symbols: [] })
    else change({ ...d, watch_only: false, watch_group_ids: undefined, symbols: next === 'symbols' ? d.symbols || [] : [] })
  }
  const symbols = (text: string) => change({ ...d, symbols: text.split(/[,，\s]+/).filter(Boolean) })
  return <div className="strategy-pool">
    <div className="strategy-pool-modes" role="radiogroup" aria-label="股票池來源">
      {modes.map(([key, label, note]) => <label key={key} className={mode === key ? 'selected' : ''}>
        <input type="radio" name="strategy-pool" checked={mode === key} onChange={() => choose(key)} />
        <b>{label}</b><small>{note}</small>
      </label>)}
    </div>
    <div className="strategy-fields">
      {mode !== 'watch' && <label>市場<select value={d.markets.length === 2 ? 'all' : d.markets[0]} onChange={e => { const v = e.target.value; change({ ...d, markets: v === 'all' ? ['twse', 'tpex'] : [v] }) }}>
        <option value="all">上市＋上櫃</option><option value="twse">上市</option><option value="tpex">上櫃</option>
      </select></label>}
      {mode === 'symbols' && <label className="strategy-pool-symbols">股票代號（以逗號或空白分隔）
        <input key={strategyKey + mode} defaultValue={(d.symbols || []).join(', ')} placeholder="例如 2330, 2317, 2454" onBlur={e => symbols(e.target.value)} />
      </label>}
      {mode === 'watch' && <label className="strategy-pool-symbols">再限定股票代號（選填，空白為全部自選股）
        <input key={strategyKey + mode} defaultValue={(d.symbols || []).join(', ')} onBlur={e => symbols(e.target.value)} />
      </label>}
      {mode !== 'watch' && <label className="checkbox"><input type="checkbox" checked={d.include_etf || false} onChange={e => change({ ...d, include_etf: e.target.checked })} />包含 <Term term="ETF" /></label>}
      {d.type === 'intraday' && <label>只看前一日成交金額最大的幾檔<input type="number" min="1" max="3000" value={d.pool_size} onChange={e => change({ ...d, pool_size: Number(e.target.value) })} /></label>}
    </div>
    {mode === 'symbols' && !d.symbols?.length && <p className="small-note">尚未輸入股票代號；沒有代號時等於全市場。</p>}
    {mode === 'watch' && <div className="screener-watch-scope strategy-watch-scope">
      <div className="condition-scope" role="radiogroup" aria-label="自選股範圍">
        <label><input type="radio" name="strategy-watch-scope" checked={!d.watch_group_ids} onChange={() => change({ ...d, watch_group_ids: undefined })} />全部自選股</label>
        <label><input type="radio" name="strategy-watch-scope" checked={!!d.watch_group_ids} onChange={() => change({ ...d, watch_group_ids: [] })} />指定群組</label>
      </div>
      {d.watch_group_ids && <GroupChoices items={watchGroups.data?.items || []} value={d.watch_group_ids} legend="選擇群組（可複選，重複股票只計一次）" onChange={ids => change({ ...d, watch_group_ids: ids })} />}
      {watchError && <p role="status" className="small-note">{watchError}</p>}
      <p className="small-note">股票池是自選股裡的上市、上櫃股票。草稿會跟著自選股變動；發布版本時，當時的自選股會固定成該版本的股票清單，之後自選股再變動不影響已發布的版本。</p>
    </div>}
  </div>
}
