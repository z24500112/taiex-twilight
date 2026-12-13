import { fmt, labels, type Row } from '../api'
import { describe, groupRoot } from '../conditions'
import { Term } from './Glossary'
import { GroupChoices } from './WatchGroups'

/** How a strategy's stocks are chosen. */
export type PoolMode = 'market' | 'symbols' | 'watch' | 'screen'
export const poolMode = (d: Row): PoolMode => d.screen ? 'screen' : d.watch_only ? 'watch' : d.symbols?.length ? 'symbols' : 'market'

const marketText = (d: Row) => d.markets?.length === 2 ? '上市＋上櫃' : d.markets?.[0] === 'twse' ? '上市' : '上櫃'

/** The pool in a line, for the section's summary and the action bar. */
export function poolText(d: Row): string {
  const etf = d.include_etf ? '，含 ETF' : ''
  switch (poolMode(d)) {
    case 'screen': return `快速選股「${d.screen.name || '範本'}」每天選出的股票`
    case 'watch': return `自選股${d.watch_group_ids ? `（${d.watch_group_ids.length} 個群組）` : ''}${d.symbols?.length ? `中的 ${fmt(d.symbols.length)} 檔` : ''}`
    case 'symbols': return `指定 ${fmt(d.symbols.length)} 檔（${marketText(d)}${etf}）`
    default: return `${marketText(d)}全部股票${etf}`
  }
}

const modes: [PoolMode, string, string][] = [
  ['market', '全市場', '上市、上櫃的全部股票，也可只選其中一個市場。'],
  ['symbols', '指定股票', '只在你輸入的股票代號裡挑選。'],
  ['watch', '自選股', '用你的自選股；發布版本時固定成當時的名單。'],
  ['screen', '快速選股範本', '每天先用你的選股範本選股，只在入選的股票裡判斷進場。'],
]

/** A template's scope in a line: its markets, capital tiers and stocks. */
function scopeText(t: Row): string {
  const x = t.definition || {}
  return [(x.markets || []).map((m: string) => labels[m] || m).join('、'), x.capital_tiers?.length ? `股本級距 ${x.capital_tiers.join('、')}` : '',
    x.watch_only ? '自選股（發布時固定名單）' : x.symbols?.length ? `指定 ${fmt(x.symbols.length)} 檔` : '', x.include_etf ? '含 ETF' : ''].filter(Boolean).join(' · ')
}

/** The pool of a strategy: the market, typed symbols or the member's watchlist. */
export function StrategyPool({ d, change, strategyKey, watchGroups, watchError, templates, fields }: {
  d: Row; change: (next: Row) => void; strategyKey: string; watchGroups: Row; watchError: string; templates: Row; fields: Row[]
}) {
  const mode = poolMode(d)
  const items: Row[] = templates.data?.items || []
  const linkable = items.filter(t => !t.definition?.pine)
  // A template: the pool follows it; the strategy's markets are those of its that trade.
  const follow = (t: Row) => {
    const markets = (t.definition?.markets || []).filter((m: string) => m === 'twse' || m === 'tpex')
    change({ ...d, screen: { screener_id: t.id, name: t.name }, watch_only: false, watch_group_ids: undefined, symbols: [],
      markets: markets.length ? markets : ['twse', 'tpex'], include_etf: !!t.definition?.include_etf })
  }
  const choose = (next: PoolMode) => {
    if (next === mode) return
    const { screen: _, ...rest } = d
    if (next === 'screen') { if (linkable[0]) follow(linkable[0]); else change({ ...rest, screen: { screener_id: 0, name: '' }, watch_only: false, symbols: [] }) }
    else if (next === 'watch') change({ ...rest, watch_only: true, watch_group_ids: undefined, markets: ['twse', 'tpex'], symbols: [] })
    else change({ ...rest, watch_only: false, watch_group_ids: undefined, symbols: next === 'symbols' ? d.symbols || [] : [] })
  }
  const template = items.find(t => t.id === d.screen?.screener_id)
  const unverified = !!template && fields.some(f => f.screen_only && JSON.stringify(template.definition?.condition || {}).includes(`"field":"${f.id}"`))
  const symbols = (text: string) => change({ ...d, symbols: text.split(/[,，\s]+/).filter(Boolean) })
  return <div className="strategy-pool">
    <div className="strategy-pool-modes" role="radiogroup" aria-label="股票池來源">
      {modes.map(([key, label, note]) => <label key={key} className={mode === key ? 'selected' : ''}>
        <input type="radio" name="strategy-pool" checked={mode === key} disabled={key === 'screen' && d.type === 'intraday'} onChange={() => choose(key)} />
        <b>{label}</b><small>{key === 'screen' && d.type === 'intraday' ? '只支援短線與波段策略。' : note}</small>
      </label>)}
    </div>
    {mode === 'screen' ? <div className="strategy-screen">
      {!linkable.length ? <p className="small-note">{templates.data ? '你還沒有可連動的快速選股範本，請先到「快速選股」把條件存成範本（Pine 腳本範本不能連動）。' : '正在載入你的選股範本…'}</p>
        : <label>連動的選股範本<select value={d.screen?.screener_id || ''} onChange={e => { const t = linkable.find(x => x.id === Number(e.target.value)); if (t) follow(t) }}>
          {!template && <option value="">請選擇範本</option>}
          {items.map(t => <option key={t.id} value={t.id} disabled={!!t.definition?.pine}>{t.name}{t.definition?.pine ? '（Pine 腳本範本不能連動）' : ''}</option>)}
        </select></label>}
      {template && <div className="strategy-screen-summary">
        <p><b>範圍：</b>{scopeText(template) || '—'}</p>
        <p><b>條件：</b>{template.definition?.condition ? describe(groupRoot(template.definition.condition), fields as any) : '—'}</p>
      </div>}
      {d.screen?.screener_id > 0 && !template && templates.data && <p className="small-note strategy-bar-problem">找不到這個範本，請重新選擇自己的範本。</p>}
      {unverified && <p className="small-note">這個範本用到集保大戶持股等公布時間未驗證的欄位：回測照快速選股頁的算法選股，結果僅供研究參考。</p>}
      <p className="small-note">每個交易日收盤後，先用範本選股（和快速選股頁的算法相同），只在當天入選的股票裡依序判斷各套進場條件；持有中的股票照常依各套條件出場。草稿會跟著範本變動；發布版本時，範本內容會固定在版本裡。</p>
    </div> : <div className="strategy-fields">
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
    </div>}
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
