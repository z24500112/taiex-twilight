// The administrators' margin ratio settings: for each capital tier, the
// margin ratio (融資占股本比) that is dangerous and extremely so, and the floor
// below which swing highs stay out of the average high.
import {useEffect, useState} from 'react'
import {api, post, timeText, type Row} from '../api'

type Key = 'danger' | 'extreme' | 'floor'
type Tier = {id: string; name: string; range: string} & Record<Key, number>
const fields: [Key, string][] = [['danger', '危險'], ['extreme', '極度危險'], ['floor', '平均高點排除門檻']]

export function MarginRatioSettings({notify}: {notify?: (s: string) => void}) {
  const [data, setData] = useState<Row | null>(null)
  const [tiers, setTiers] = useState<Tier[]>([])
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const apply = (r: Row) => { setData(r); setTiers(r.tiers) }
  useEffect(() => { api('/admin/margin-ratio-levels').then(apply).catch(e => setError(e.message)) }, [])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      apply(await post('/admin/margin-ratio-levels', {tiers: Object.fromEntries(tiers.map(t => [t.id, {danger: t.danger, extreme: t.extreme, floor: t.floor}]))}, 'PUT'))
      notify?.('融資比例設定已儲存')
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  const set = (id: string, key: Key, value: number) => setTiers(tiers.map(t => t.id === id ? {...t, [key]: value} : t))
  return <section className="panel margin-settings">
    <div className="panel-header"><div><h2>各股本級距的門檻</h2><p>股本級距與個股頁顯示的相同：大型股 50 億元以上、小型股 10 億元以下</p></div></div>
    <form className="panel-body" onSubmit={save}>
      {error && <p className="notice error">{error}</p>}
      {/* On a phone each tier is a card: its three levels one under another, each named, without scrolling sideways. */}
      <div className="table-scroll"><table className="margin-settings-table">
        <thead><tr><th scope="col">股本級距</th>{fields.map(([k, label]) => <th scope="col" key={k}>{label}</th>)}</tr></thead>
        <tbody>{tiers.map(t => <tr key={t.id}>
          <th scope="row">{t.name}<small>{t.range}</small></th>
          {fields.map(([k, label]) => <td key={k} data-label={label}><div className="input-unit"><input type="number" aria-label={`${t.name}${label}`} min={k === 'floor' ? 0 : 0.01} max="100" step="0.01" required
            value={Number.isFinite(t[k]) ? t[k] : ''} onChange={e => set(t.id, k, e.target.value === '' ? NaN : Number(e.target.value))}/><span>%</span></div></td>)}
        </tr>)}</tbody>
      </table></div>
      <p className="small-note">融資占股本比＝融資餘額 ÷ 交易所公告發行股數。到達「危險」顯示危險、到達「極度危險」顯示極度危險，危險需低於極度危險。平均高點取左右各 {data?.span ?? 5} 根日 K 的確定高點中，融資比例到達排除門檻的最近 {data?.count ?? 12} 次平均；排除門檻設 0 表示每個高點都算。</p>
      <div className="form-actions">
        <button className="primary" disabled={busy || !tiers.length}>{busy ? '儲存中…' : '儲存設定'}</button>
        <button type="button" disabled={busy || !data} onClick={() => setTiers(tiers.map(t => ({...t, ...data!.defaults})))}>全部恢復預設</button>
      </div>
      {data?.updated_at && <p className="small-note">上次儲存 {timeText(data.updated_at)}</p>}
    </form>
  </section>
}
