// The stock page's 籌碼 tab, after the member's broker app
// (internal/httpapi/broker_chips.go): over the last N sessions to the
// K-line's date, the top 15 net buying and selling branches (or brokers)
// with their average prices, and the main force's direction.
import {useEffect, useId, useRef, useState} from 'react'
import {dateText, timeText, type Row} from '../api'
import {useResource} from './DataHooks'
import {HoldersView} from './OwnershipViews'
import {TabList, useStoredChoice} from './TabList'
import {type HolderBasis} from '../workbench-chips'
import {truncatedPercent} from '../broker-chips'

const groups = [['branch', '分點'], ['firm', '券商']] as const
type Group = typeof groups[number][0]
const periods = [['1', '近1日'], ['5', '近5日'], ['10', '近10日'], ['20', '近20日'], ['30', '近30日']] as const
type Period = typeof periods[number][0]
const sides = [['buyers', '買方 Top15'], ['sellers', '賣方 Top15']] as const
type Side = typeof sides[number][0]
const bases = [['app', '籌碼K線'], ['site', '本站']] as const
// The 籌碼分布 tab's choice of share count, shared.
const basisKey = 'twstock:workbench-holder-basis'

const lotsText = (v: unknown) => v == null ? '—' : Math.abs(Number(v)).toLocaleString('zh-TW', {maximumFractionDigits: 0}) + '張'
const priceText = (v: unknown) => v == null ? '—' : Number(v).toLocaleString('zh-TW', {minimumFractionDigits: 2, maximumFractionDigits: 2})
const directionClass: Record<string, string> = {大買: 'up', 大賣: 'down', 中立: 'neutral'}

export function BrokerChips({symbol, date, onHolders}: {symbol: string; date: string; onHolders: () => void}) {
  const [group, setGroup] = useStoredChoice<Group>('twstock:broker-chips-group', groups, 'branch')
  const [period, setPeriod] = useStoredChoice<Period>('twstock:broker-chips-period', periods, '1')
  const [side, setSide] = useState<Side>('buyers')
  const [basis, setBasis] = useStoredChoice<HolderBasis>(basisKey, bases, 'site')
  const [depository, setDepository] = useState(false)
  const data = useResource(date ? `/indicators/${symbol}/broker-chips?${new URLSearchParams({end: date, period, group})}` : null, 30000)
  const d: Row | undefined = data.data
  if (!date) return <p className="side-chips-note">等待 K 線判定日期</p>
  const issued = basis === 'app' ? d?.app_issued : d?.issued
  const ratio = (v: unknown) => v == null || !issued ? null : Number(v) * 1000 / Number(issued)
  const rows: Row[] = d?.[side] ?? []
  const most = Math.max(1, ...rows.map(r => Math.abs(Number(r.lots))))
  const status = d?.status
  const reason = status === 'missing_data' ? `缺少 ${(d?.missing_dates ?? []).map(dateText).join('、') || dateText(date)} 的分點資料`
    : status === 'insufficient_history' ? '上市以來的交易日不足所選期間' : status === 'new_listing' ? '新上市，所選期間不完整'
    : status === 'not_applicable' ? 'ETF 等非普通股不計算主力' : status === 'missing_shares' ? '缺少股本資料，無法計算占股本比重' : ''
  return <div className="broker-chips">
    <div className="broker-chips-controls">
      <TabList label="分點或券商" className="basis-tabs broker-group-tabs" tabs={groups} value={group} onChange={setGroup} idPrefix="broker-group-" panelId={() => 'broker-chips-panel'}/>
      <select aria-label="籌碼期間" value={period} onChange={e => setPeriod(e.target.value as Period)}>
        {periods.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>
    <div id="broker-chips-panel" role="tabpanel" aria-labelledby={'broker-group-' + group}>
      <p className="broker-chips-updated">{d?.from ? <>{d.from === d.to ? dateText(d.to) : `${dateText(d.from)}～${dateText(d.to)}`}</> : dateText(date)}
        {d?.updated_at && <span>更新時間：{timeText(d.updated_at)}</span>}</p>
      {data.error && <p className="notice error">{data.error}</p>}
      {!d ? <p className="side-chips-note">{data.loading ? '載入中…' : '這一天沒有資料'}</p> : <>
        <section className="broker-chips-summary" aria-label="主力動向">
          <div className="broker-direction">
            <span>主力動向</span>
            <strong className={directionClass[d.direction] ?? ''}>{d.direction || '—'}</strong>
          </div>
          <dl>
            <dt>籌碼集中</dt><dd className={d.net_lots > 0 ? 'up' : d.net_lots < 0 ? 'down' : ''}>{d.net_lots == null ? '—' : (d.net_lots < 0 ? '−' : '') + lotsText(d.net_lots)}</dd>
            <dt>籌碼集中（%）</dt><dd className={d.concentration > 0 ? 'up' : d.concentration < 0 ? 'down' : ''}>{truncatedPercent(d.concentration)}</dd>
            <dt>成交量</dt><dd>{lotsText(d.volume_lots)}</dd>
            <dt>佔股本比重</dt><dd>{truncatedPercent(ratio(d.net_lots))}</dd>
            <dt>區間週轉率</dt><dd>{truncatedPercent(ratio(d.volume_lots))}</dd>
          </dl>
        </section>
        <div className="broker-chips-links">
          <button type="button" onClick={onHolders}>籌碼分佈</button>
          <button type="button" onClick={() => setDepository(true)}>集保庫存</button>
        </div>
        {reason && <p className="notice">{reason}</p>}
        <TabList label="買賣方排行" className="basis-tabs broker-side-tabs" tabs={sides} value={side} onChange={setSide} idPrefix="broker-side-" panelId={() => 'broker-side-panel'}/>
        <div id="broker-side-panel" role="tabpanel" aria-labelledby={'broker-side-' + side}>
          {rows.length === 0 ? <p className="side-chips-note">{reason ? '—' : '沒有' + (side === 'buyers' ? '買超' : '賣超') + '的' + (group === 'firm' ? '券商' : '分點')}</p> :
            <table className="side-chips-table broker-chips-table">
              <thead><tr><th scope="col">{group === 'firm' ? '券商' : '分點'}</th><th scope="col">{side === 'buyers' ? '買超' : '賣超'}</th><th scope="col">均價</th></tr></thead>
              <tbody>{rows.map(r => <tr key={r.id}>
                <th scope="row">{r.name}</th>
                <td className="broker-lots"><span className={'broker-bar ' + (side === 'buyers' ? 'buy' : 'sell')} style={{width: `${Math.abs(Number(r.lots)) / most * 100}%`}}/><span className="broker-lots-text">{lotsText(r.lots)}</span></td>
                <td>{priceText(r.avg_price)}</td>
              </tr>)}</tbody>
            </table>}
        </div>
        <label className="broker-basis">股本依據<select value={basis} onChange={e => setBasis(e.target.value as HolderBasis)}>
          {bases.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <ul className="side-chips-notes">
          <li>主力：期間內買超、賣超各前 15 名{group === 'firm' ? '（排行以券商合計）' : '分點'}。每個分點每天的買進、賣出各自捨去零股成整張，再合計整個期間排名，與「籌碼整張累計」相同。</li>
          <li>籌碼集中＝前 15 名買超合計 − 前 15 名賣超合計；籌碼集中（%）＝籌碼集中 ÷ 期間成交量；百分比捨去到小數 2 位。</li>
          <li>主力動向：籌碼集中（%）達 5% 以上為大買、−5% 以下為大賣，其餘中立。上方數字一律以分點計算。</li>
          <li>佔股本比重＝籌碼集中 ÷ 股本；區間週轉率＝期間成交量 ÷ 股本。股本{basis === 'app' ? `用集保戶股權分散表${d.app_shares_date ? ` ${dateText(d.app_shares_date)} 那一週` : ''}的合計股數，四捨五入到百張（籌碼K線的算法）` : `為${d.shares_date ? ` ${dateText(d.shares_date)} 生效的` : ''}有效股數`}。</li>
          <li>均價：買方為期間內買進均價、賣方為賣出均價，依每個價位的成交股數加權（含零股）；多日均價可能和看盤軟體略有差異。</li>
          {group === 'firm' && <li>券商：依交易所券商名單，把「凱基-台北」等分點合計到「凱基」；少數券商的分點歸屬可能與看盤軟體不同。</li>}
        </ul>
      </>}
    </div>
    {depository && <DepositoryDialog symbol={symbol} date={date} onClose={() => setDepository(false)}/>}
  </div>
}

// 集保庫存: the depository's weekly holder table over half a year.
function DepositoryDialog({symbol, date, onClose}: {symbol: string; date: string; onClose: () => void}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!, trigger = document.activeElement as HTMLElement | null
    dialog.showModal()
    return () => {
      dialog.close()
      if (trigger?.isConnected) trigger.focus({preventScroll: true})
    }
  }, [])
  const start = new Date(date + 'T12:00:00')
  start.setDate(start.getDate() - 182)
  return <dialog ref={ref} className="depository-dialog" aria-labelledby={id + '-title'}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); onClose() }}
    onClick={e => { if (e.target === ref.current) onClose() }}>
    <div className="depository-dialog-head"><h2 id={id + '-title'}>{symbol} 集保庫存</h2><button type="button" onClick={onClose}>關閉</button></div>
    <HoldersView symbol={symbol} start={start.toISOString().slice(0, 10)} end={date}/>
  </dialog>
}
