import type {Row} from '../api'

const tiers = [
  ['large', '大型股', '50 億元以上'],
  ['medium', '中型股', '超過 20 億、未滿 50 億元'],
  ['mid_small', '中小型股', '超過 10 億至 20 億元'],
  ['small', '小型股', '10 億元以下'],
]
export const capitalTierNames: Record<string, string> = Object.fromEntries(tiers.map(([id, name]) => [id, name]))

export function CapitalFilter({value, onChange}: {value: string[]; onChange: (tiers: string[]) => void}) {
  return <fieldset className="capital-filter"><legend>股本級距</legend>
    <label><input type="checkbox" checked={!value.length} onChange={() => onChange([])}/>全部</label>
    {tiers.map(([id,name,range]) => <label key={id} title={range}>
      <input type="checkbox" checked={value.includes(id)}
        onChange={e => onChange(e.target.checked ? [...value,id] : value.filter(t => t !== id))}/>{name}
    </label>)}
  </fieldset>
}

export function CapitalValue({row, showDate=true}: {row:Row; showDate?:boolean}) {
  if (row.kind !== 'stock') return <small>不適用</small>
  const tier=tiers.find(([id])=>id===row.capital_tier)
  if (!tier || row.paid_capital == null) return <small>股本待補</small>
  const amount=(row.paid_capital / 1e8).toLocaleString('zh-TW',{maximumFractionDigits:2})
  return <small title={row.paid_capital.toLocaleString('zh-TW')+' 元 · '+row.capital_date}>
    {tier[1]} · {amount} 億元{showDate && ' · '+row.capital_date}
  </small>
}
