import {useState} from 'react'
import {labels,type Row} from '../api'
import {parseSymbols,type NotifyUniverse} from '../pine-notify'
import {CapitalFilter} from './Capital'
import {useResource} from './DataHooks'
import {GroupChoices} from './WatchGroups'

/** The stock scope of a Pine script notification, chosen as a screening's:
 *  named symbols, markets, ETF, the watch list or some of its groups, and
 *  capital tiers. Mount it anew (a key) when another scope is loaded. */
export function UniversePicker({value,onChange}:{value:NotifyUniverse;onChange:(next:NotifyUniverse)=>void}) {
  const [symbolText,setSymbolText]=useState(value.symbols.join(' '))
  const groups=useResource(value.watch_only?'/watchlist-groups':null)
  const groupItems:Row[]=groups.data?.items||[], groupIds=value.watch_group_ids
  const missing=groupIds&&groups.data ? groupIds.filter(id=>!groupItems.some(g=>g.id===id)) : []
  return <div className="notify-universe">
    <label>指定代號（逗號或空格分隔；留空表示不限定）
      <input value={symbolText} onChange={e=>{setSymbolText(e.target.value);onChange({...value,symbols:parseSymbols(e.target.value)})}}/>
    </label>
    <div className="condition-scope">
      {['twse','tpex','emerging'].map(market=><label key={market}><input type="checkbox" checked={value.markets.includes(market)}
        onChange={e=>onChange({...value,markets:e.target.checked?[...value.markets,market]:value.markets.filter(m=>m!==market)})}/>{labels[market]}</label>)}
      <label><input type="checkbox" checked={value.include_etf} onChange={e=>onChange({...value,include_etf:e.target.checked})}/>包含 ETF</label>
      <label><input type="checkbox" checked={value.watch_only} onChange={e=>onChange({...value,watch_only:e.target.checked,watch_group_ids:undefined})}/>僅自選股</label>
    </div>
    {value.watch_only&&<div className="screener-watch-scope">
      <div className="condition-scope" role="radiogroup" aria-label="自選股範圍">
        <label><input type="radio" name="notify-watch-scope" checked={!groupIds} onChange={()=>onChange({...value,watch_group_ids:undefined})}/>全部自選股</label>
        <label><input type="radio" name="notify-watch-scope" checked={!!groupIds} onChange={()=>onChange({...value,watch_group_ids:[]})}/>指定群組</label>
      </div>
      {groupIds&&<>
        <GroupChoices items={groupItems} value={groupIds} legend="選擇群組（可複選，重複股票只計一次）" onChange={ids=>onChange({...value,watch_group_ids:ids})}/>
        {groups.error&&<button type="button" onClick={groups.reload}>重新載入群組</button>}
        {missing.length>0&&<button type="button" onClick={()=>onChange({...value,watch_group_ids:groupIds.filter(id=>!missing.includes(id))})}>移除失效群組</button>}
      </>}
    </div>}
    <CapitalFilter value={value.capital_tiers||[]} onChange={capital_tiers=>onChange({...value,capital_tiers})}/>
  </div>
}
