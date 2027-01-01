// 處置股: the stocks under the exchanges' disposition, those one counted
// attention announcement away from it, and what the next business day would
// need for that announcement, with the chips around it and how often each
// level was followed by a disposition. The server computes it every evening
// (internal/disposition).
import {useCallback, useEffect, useState} from 'react'
import { usePhone } from '../phone'
import { PhoneBehind } from './PhoneList'
import {api, dateText, labels, post, timeText, today, type Row} from '../api'
import {clauseName, clausesText, levelRecord, levelOf, liveCheck, liveText, measureText, nextDayText, nextKindText, optionText, periodText, rateText, routeNames, signed,
  type DispositionThresholds, type LiveCheck, type LiveQuote, type PriorDisposition} from '../disposition'
import {CreditBadges, DispositionHistory} from './DispositionHistory'

type Tab = 'active' | 'watch' | 'predict' | 'verify'
const tabs: [Tab, string][] = [['active', '處置中'], ['watch', '可能進入處置'], ['predict', '隔日推論'], ['verify', '推論驗證']]
// The version a member last chose; the server's default without one.
const versionKey = 'twstock:disposition-version'
const storedVersion = () => { try { return localStorage.getItem(versionKey) || '' } catch { return '' } }
const levelClass: Record<string, string> = {高: 'high', 中: 'mid', 低: 'low'}
// The quotes refresh every five seconds; the collector samples every ten.
const liveEvery = 5000
const clock = (v: string) => new Intl.DateTimeFormat('zh-TW', {timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false}).format(new Date(v))
const moveClass = (v?: number | null) => v == null || v === 0 ? '' : v > 0 ? 'up' : 'down'
type LiveQuotes = {date: string; at: string; items: Record<string, LiveQuote>}

function StockCell({row, openStock}: {row: Row; openStock: (s: string) => void}) {
  return <td className="stock-cell"><button type="button" className="link-button disposition-stock" onClick={() => openStock(row.symbol)}
    aria-label={`開啟 ${row.symbol} ${row.name}`}><span className="stock-name">{row.name}</span>
    <span className="stock-code">{row.symbol}{row.market && ` · ${labels[row.market] ?? row.market}`}</span></button>
    {row.watched && <span className="badge watched-mark">自選</span>}</td>
}

// The stock's disposition before the one in view (處置中) or its latest
// (the candidates), with its count in the year to the day.
function PriorCell({label, prior, year, candidate}: {label: string; prior?: PriorDisposition | null; year?: number; candidate?: boolean}) {
  if (!prior) return <td data-label={label}><span className="muted">{candidate ? '近期沒有處置' : '這次之前沒有紀錄'}</span>
    {candidate && <small className="block-note">若處置為第一次處置</small>}</td>
  const ended = prior.state === 'upcoming' ? '，下一個交易日開始' : prior.state === 'active' ? '，處置中' : prior.ended ? `，結束後 ${prior.ended} 個交易日` : ''
  return <td data-label={label}><span className="disposition-prior">{periodText(prior.start, prior.end)}</span>
    <small className="block-note">{candidate ? `${dateText(prior.announced_on)} 公告${ended}` : `距這次公告 ${prior.gap} 個營業日`}{year ? `；近一年 ${year} 次` : ''}</small>
    {candidate && <small className={'block-note' + (prior.repeat_next ? ' up' : '')}>{nextKindText(prior)}</small>}</td>
}

export default function DispositionPage({openStock, notify}: {openStock: (s: string) => void; notify?: (s: string) => void}) {
  const [date, setDate] = useState('')
  const [tab, setTab] = useState<Tab>('active')
  const [data, setData] = useState<Row | null>(null)
  const [error, setError] = useState(''), [loading, setLoading] = useState(true)
  const [open, setOpen] = useState<string>('')
  const [mail, setMail] = useState<boolean | null>(null)
  const [version, setVersion] = useState(storedVersion)
  const [verification, setVerification] = useState<Row | null>(null)
  // The stock whose record is open beside the page, and the lookup's text.
  const [history, setHistory] = useState(''), [lookup, setLookup] = useState('')
  const closeHistory = useCallback(() => setHistory(''), [])
  const record = (symbol: string, name: string) => <button type="button" className="text-button" onClick={() => setHistory(symbol)}
    aria-label={`${symbol} ${name}的處置紀錄`}>處置紀錄</button>
  useEffect(() => {
    let live = true
    setLoading(true)
    const q = new URLSearchParams()
    if (date) q.set('date', date)
    if (version) q.set('version', version)
    const query = q.toString()
    api('/disposition' + (query ? '?' + query : '')).then(r => { if (live) { setData(r); setError(''); setMail(r.mail?.enabled ?? null) } })
      .catch(e => { if (!live) return; if (version) { chooseVersion(''); return } setError(e.message) }).finally(() => live && setLoading(false))
    return () => { live = false }
  }, [date, version])
  useEffect(() => {
    let live = true
    api('/disposition/verification' + (version ? '?version=' + version : '')).then(r => live && setVerification(r)).catch(() => live && setVerification(null))
    return () => { live = false }
  }, [version])
  function chooseVersion(id: string) {
    try { if (id) localStorage.setItem(versionKey, id); else localStorage.removeItem(versionKey) } catch { /* private mode: this page only */ }
    setVersion(id)
  }
  async function toggleMail(enabled: boolean) {
    try {
      const r = await post('/preferences/disposition-mail', {enabled}, 'PUT')
      setMail(r.enabled)
      notify?.(r.enabled ? '自選股有處置消息時會寄信給你' : '已停止寄送自選股處置提醒')
    } catch (e) { notify?.((e as Error).message) }
  }
  const active: Row[] = data?.active ?? [], watch: Row[] = data?.watch ?? []
  const verified: Row[] = verification?.days ?? []
  const counts: Record<Tab, number> = {active: active.length, watch: watch.length, predict: watch.length, verify: verified.length}
  const levels: Row[] = data?.levels ?? []
  const versions: Row[] = data?.versions ?? []
  const current = versions.find(v => v.id === data?.version)
  const records: Row[] = verification?.records ?? []
  // 隔日推論 on the day its next business day is today: the candidates'
  // quotes every five seconds, each against what its close would need.
  const liveDay = data?.next && data.next === today() ? data.next : ''
  const symbols = watch.map(w => w.symbol).join(',')
  const [quotes, setQuotes] = useState<LiveQuotes | null>(null)
  useEffect(() => {
    setQuotes(null)
    if (tab !== 'predict' || !liveDay || !symbols) return
    let live = true
    const read = () => {
      if (document.hidden) return
      api('/realtime/quotes?symbols=' + symbols).then(r => {
        if (!live) return
        const items: Record<string, LiveQuote> = {}
        let at = ''
        for (const q of r.items ?? []) { items[q.symbol] = q; if (q.source_time > at) at = q.source_time }
        setQuotes({date: r.date, at, items})
      }).catch(() => { /* the next read tries again */ })
    }
    read()
    const timer = setInterval(read, liveEvery)
    return () => { live = false; clearInterval(timer) }
  }, [tab, liveDay, symbols])
  const checks: Record<string, LiveCheck | null> | null = quotes && quotes.date === liveDay
    ? Object.fromEntries(watch.map(w => [w.symbol, liveCheck(w.thresholds, quotes.items[w.symbol])])) : null
  const matched = checks ? watch.filter(w => checks[w.symbol]?.met.length) : []
  const closed = !!quotes?.at && clock(quotes.at) >= '13:30'
  const phone = usePhone()
  return <div className="disposition-page">
    <section className="panel disposition-toolbar">
      <label>判定日期 <input type="date" aria-label="處置股日期" value={date || data?.date || ''} onChange={e => setDate(e.target.value)}/></label>
      {date && <button type="button" onClick={() => setDate('')}>回到最新</button>}
      {phone ? <>{data?.date && <div className="disposition-facts"><span>{dateText(data.date)} 收盤後</span><span>下一個交易日 {data.next ? dateText(data.next) : '尚未排定'}</span>
        {data.computed_at && <span>計算於 {timeText(data.computed_at)}</span>}</div>}<PhoneBehind title="查紀錄與版本">{close => <><form className="disposition-lookup" role="search" onSubmit={e => { e.preventDefault(); if (lookup.trim()) { close(); setHistory(lookup.trim()) } }}>
        <input type="search" aria-label="查個股處置紀錄" placeholder="代號或名稱" value={lookup} onChange={e => setLookup(e.target.value)}/>
        <button type="submit" disabled={!lookup.trim()}>查處置紀錄</button>
      </form>{versions.length > 0 && <label>推論版本 <select aria-label="推論版本" value={data?.version ?? ''} onChange={e => chooseVersion(e.target.value === data?.default_version ? '' : e.target.value)}>
        {versions.map(v => <option key={v.id} value={v.id}>{v.id} {v.name}{v.id === data?.default_version ? '（預設）' : ''}</option>)}
      </select></label>}</>}</PhoneBehind></> : <>{versions.length > 0 && <label>推論版本 <select aria-label="推論版本" value={data?.version ?? ''} onChange={e => chooseVersion(e.target.value === data?.default_version ? '' : e.target.value)}>
        {versions.map(v => <option key={v.id} value={v.id}>{v.id} {v.name}{v.id === data?.default_version ? '（預設）' : ''}</option>)}
      </select></label>}
      {data?.date && <div className="disposition-facts"><span>{dateText(data.date)} 收盤後</span><span>下一個交易日 {data.next ? dateText(data.next) : '尚未排定'}</span>
        {data.computed_at && <span>計算於 {timeText(data.computed_at)}</span>}</div>}
      <form className="disposition-lookup" role="search" onSubmit={e => { e.preventDefault(); if (lookup.trim()) setHistory(lookup.trim()) }}>
        <input type="search" aria-label="查個股處置紀錄" placeholder="代號或名稱" value={lookup} onChange={e => setLookup(e.target.value)}/>
        <button type="submit" disabled={!lookup.trim()}>查處置紀錄</button>
      </form></>}
    </section>
    {history && <DispositionHistory query={history} date={data?.date} onClose={closeHistory} onPick={setHistory} openStock={openStock}/>}
    {error && <p className="notice error">{error}</p>}
    {data?.message && <p className="notice">{data.message}</p>}
    <div className="research-tabs disposition-tabs" role="tablist" aria-label="處置股分類">
      {tabs.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}<span className="tab-count">{counts[id]}</span></button>)}
    </div>
    {loading && !data ? <div className="loading-row" role="status"><span className="spinner"/>載入處置股</div> : <>
      {tab === 'active' && <section className="panel" role="tabpanel" aria-label="處置中">
        <div className="panel-header"><div><h2>處置中</h2><p>處置期間包含這一天，或今天公告、下一個交易日開始的股票</p></div></div>
        {active.length === 0 ? <p className="empty-line">這一天沒有處置中的股票</p> :
          <div className="table-scroll"><table className="stock-table disposition-table disposition-cards"><thead><tr>
            <th className="stock-col">股票</th><th>次別</th><th>處置條件</th><th>處置期間</th><th className="num">剩餘交易日</th><th>撮合與預收</th><th>融資融券</th><th>上一次處置</th><th/>
          </tr></thead><tbody>{active.map(a => <tr key={a.symbol + a.start}>
            <StockCell row={a} openStock={openStock}/>
            <td data-label="次別"><span className={'badge ' + (a.repeat ? 'failed' : 'waiting')}>{a.repeat ? '再次處置' : '第一次處置'}</span>{a.starts_next && <span className="badge running">明日開始</span>}</td>
            <td data-label="處置條件">{a.condition}{a.day_trade && <small className="block-note">含當沖標準，處置 7 個交易日</small>}</td>
            <td data-label="處置期間">{periodText(a.start, a.end)}<small className="block-note">{dateText(a.announced_on)} 公告</small></td>
            <td data-label="剩餘交易日" className="num">{a.remaining}</td>
            <td data-label="撮合與預收"><small>{measureText(a.match_minutes, a.prepay)}</small></td>
            <td data-label="融資融券"><CreditBadges credit={a.credit} next={data?.next}/></td>
            <PriorCell label="上一次處置" prior={a.previous} year={a.year_count}/>
            <td className="disposition-actions-cell">{record(a.symbol, a.name)}</td>
          </tr>)}</tbody></table></div>}
      </section>}
      {tab === 'watch' && <section className="panel" role="tabpanel" aria-label="可能進入處置">
        <div className="panel-header"><div><h2>可能進入處置</h2><p>再被列一次計入的注意（第一～八款），下一個交易日就會公告處置</p></div></div>
        {watch.length === 0 ? <p className="empty-line">這一天沒有只差一次就處置的股票</p> :
          <div className="table-scroll"><table className="stock-table disposition-table disposition-cards"><thead><tr>
            <th className="stock-col">股票</th><th>目前累計</th><th>還差</th><th>交易所名單</th><th>最近一次注意</th><th>融資融券</th><th>上次處置</th><th/>
          </tr></thead><tbody>{watch.map(w => <tr key={w.symbol}>
            <StockCell row={w} openStock={openStock}/>
            <td data-label="目前累計">{w.situation || '—'}{w.routes?.length > 0 && <small className="block-note">{w.routes.map((r: string) => routeNames[r] ?? r).join('、')}</small>}</td>
            <td data-label="還差">{w.needs_first ? '再一次第一款' : w.routes?.length ? '再一次第一～八款任一款' : '—'}</td>
            <td data-label="交易所名單">{w.official ? <span className="badge waiting">已列入</span> : <span className="muted">未列入</span>}</td>
            <td data-label="最近一次注意">{w.last_attention ? <>{dateText(w.last_attention)}<small className="block-note">{w.last_description}</small></> : '—'}</td>
            <td data-label="融資融券"><CreditBadges credit={w.credit} next={data?.next}/></td>
            <PriorCell label="上次處置" prior={w.last_disposition} year={w.year_count} candidate/>
            <td className="disposition-actions-cell">{record(w.symbol, w.name)}</td>
          </tr>)}</tbody></table></div>}
      </section>}
      {tab === 'predict' && <section className="panel" role="tabpanel" aria-label="隔日推論">
        <div className="panel-header"><div><h2>隔日推論</h2><p>依今天收盤後的資料，推算下一個交易日要怎樣才會再被列入計入的注意；等級依所需漲跌幅與籌碼方向判斷</p></div></div>
        {liveDay && <div className={'disposition-live' + (matched.length ? ' has-match' : '')} role="region" aria-label="盤中即時核對">
          <div className="disposition-live-head"><b>盤中即時核對</b>
            <span>{quotes?.at ? `${dateText(liveDay)} 報價時間 ${clock(quotes.at)}${closed ? '（已收盤）' : ''}` : `${dateText(liveDay)} 開盤後顯示即時價格`}</span>
            <small>每 5 秒更新；即時報價約每 10 秒取樣一次</small></div>
          {checks && quotes?.at && (matched.length ? <ul className="disposition-live-list">{matched.map(w => { const q = quotes.items[w.symbol], c = checks[w.symbol]!
            return <li key={w.symbol}><button type="button" className="link-button" onClick={() => openStock(w.symbol)}>{w.name} {w.symbol}</button>
              <span className={'level-badge ' + levelClass[w.level]}>{w.level}</span>
              <span className={moveClass(q.change_rate)}>{c.price.toFixed(2)}（{signed(q.change_rate, '%')}）</span>
              <span>已達{clausesText(c.met)}</span></li> })}</ul>
            : <p className="disposition-live-none">目前沒有候選股以現價收盤會觸發處置</p>)}
          {checks && quotes?.at && <small className="disposition-live-note">以目前成交價當作今天收盤、目前累計量當作今天成交量判斷；第一款與大盤、同類股的差幅仍用前五日估計，實際以交易所公告為準。</small>}
        </div>}
        <div className="disposition-levels">{['高', '中', '低'].map(l => { const r = levels.find(x => x.level === l); return <div key={l} className={'disposition-level ' + levelClass[l]}>
          <b>{l}</b><span>{levelRecord(r?.cases ?? 0, r?.hits ?? 0)}</span></div> })}
          {data?.history_from && <small className="small-note">回測期間 {dateText(data.history_from)}～{dateText(data.history_to)}：當天被推論為該等級的股票，下一個交易日真的被公告處置的比例</small>}
        </div>
        {current && <details className="disposition-rules"><summary>{current.id}「{current.name}」的規則（{dateText(current.released)} 發布）</summary>
          <ul>{current.rules.map((r: string) => <li key={r}>{r}</li>)}</ul></details>}
        {watch.length === 0 ? <p className="empty-line">這一天沒有只差一次就處置的股票</p> :
          <div className="table-scroll"><table className="stock-table disposition-table disposition-cards"><thead><tr>
            <th className="stock-col">股票</th><th>等級</th><th>明天怎樣會觸發</th><th>當沖</th><th>籌碼佐證</th><th/>
          </tr></thead><tbody>{watch.map(w => { const th: DispositionThresholds = w.thresholds ?? {}, ev: Row = w.evidence ?? {}; const expanded = open === w.symbol
            const live = checks?.[w.symbol], quote = quotes?.items[w.symbol]
            return [<tr key={w.symbol} className={live?.met.length ? 'live-met' : undefined}>
              <StockCell row={w} openStock={openStock}/>
              <td data-label="等級"><span className={'level-badge ' + levelClass[w.level]}>{w.level}</span>{w.disposed_next && <small className="block-note up">隔天已公告處置</small>}
                {w.last_disposition?.repeat_next && <small className="block-note up">若處置為再次處置，全部預收</small>}</td>
              <td data-label="明天怎樣會觸發">{th.reference ? nextDayText(th.easiest) : '這一天沒有收盤價'}{th.reference && <small className="block-note">今日收盤 {th.reference.toFixed(2)}，漲停 {th.limit_up?.toFixed(2)}／跌停 {th.limit_down?.toFixed(2)}；近五日累計 {signed(th.five, '%')}</small>}
                {live && <small className={'block-note live-line' + (live.met.length ? ' met' : '')}>盤中 <span className={moveClass(quote?.change_rate)}>{live.price.toFixed(2)}（{signed(quote?.change_rate, '%')}）</span>，{live.lots.toLocaleString('zh-TW')} 張：{liveText(live)}</small>}
                {checks && quotes?.at && !live && <small className="block-note">盤中：今天尚無成交</small>}</td>
              <td data-label="當沖">{ev.clause13 ? <span className="badge failed">達第十三款</span> : <span className="muted">未達</span>}<small className="block-note">當日 {ev.day_trade == null ? '—' : ev.day_trade.toFixed(1) + '%'}，六日 {ev.day_trade_six == null ? '—' : ev.day_trade_six.toFixed(1) + '%'}</small>{ev.clause13 && <small className="block-note">若處置，期間為 7 個交易日</small>}</td>
              <td data-label="籌碼佐證"><ul className="chip-list">
                <li>今日 {signed(ev.percent, '%')}，三日 {signed(ev.three, '%')}{ev.limit_close === 'up' ? '，收漲停' : ev.limit_close === 'down' ? '，收跌停' : ''}</li>
                <li>主力 {signed(ev.main_net, ' 張')}，外資投信 {signed(ev.inst_net, ' 張')}</li>
                <li className="credit-line">明日 <CreditBadges credit={w.credit} next={data?.next}/></li>
                <li>融資 {signed(ev.margin_change, ' 張')}{ev.margin_use != null && `，使用率 ${ev.margin_use.toFixed(1)}%`}{ev.short_margin != null && `，券資比 ${ev.short_margin.toFixed(1)}%`}</li>
                {th.easiest && <li className={ev.aligned ? 'up' : 'muted'}>{ev.aligned ? '籌碼與所需方向一致' : '籌碼未明顯同向'}</li>}
              </ul></td>
              <td className="disposition-actions-cell"><div className="disposition-row-actions"><button type="button" className="text-button" aria-expanded={expanded} onClick={() => setOpen(expanded ? '' : w.symbol)}>{expanded ? '收合' : '各款門檻'}</button>
                {record(w.symbol, w.name)}</div></td>
            </tr>, expanded && <tr key={w.symbol + '-options'} className="disposition-options"><td colSpan={6}><ul>
              {(th.options ?? []).map((o, i) => <li key={i} className={o.counts && o.reachable && o.met !== false ? '' : 'muted'}>{optionText(o)}</li>)}
              {(!th.options || th.options.length === 0) && <li className="muted">資料不足，無法推算</li>}
              <li className="muted">第五、六、八款需要的券商集中度、本益比與存託憑證溢價等條件無法事先完整判斷，未列入；{clauseName(2)}未計與大盤的差幅。</li>
            </ul></td></tr>] })}</tbody></table></div>}
      </section>}
      {tab === 'verify' && <section className="panel" role="tabpanel" aria-label="推論驗證">
        <div className="panel-header"><div><h2>推論驗證</h2><p>從 {dateText(verification?.live_from)} 的推論起，每天收盤後對照下一個交易日的處置公告，追蹤 {verification?.target ?? 20} 個交易日，目前已驗證 {verified.length}／{verification?.target ?? 20}。演算法每次調整都另存一個版本，可在上方切換比較。</p></div></div>
        {verified.length === 0 ? <p className="empty-line">還沒有可以驗證的交易日：每天的推論要等下一個交易日收盤後、公告匯入完成，才會出現在這裡。</p> : <>
          <h3 className="disposition-subhead">各版本的命中率</h3>
          <div className="table-scroll"><table className="stock-table disposition-table"><thead><tr>
            <th>版本</th><th>上線後 高</th><th>上線後 中</th><th>上線後 低</th><th>歷史 高</th><th>歷史 中</th><th>歷史 低</th>
          </tr></thead><tbody>{records.map(r => { const v = versions.find(x => x.id === r.id); return <tr key={r.id} className={r.id === data?.version ? 'selected-row' : ''}>
            <td><b>{r.id}</b><small className="block-note">{v?.name}{v ? ` · ${dateText(v.released)} 發布` : ''}</small></td>
            {(['高', '中', '低'] as const).map(l => <td key={'live' + l}>{rateText(levelOf(r.live, l))}</td>)}
            {(['高', '中', '低'] as const).map(l => <td key={'history' + l}>{rateText(levelOf(r.history, l))}</td>)}
          </tr> })}</tbody></table></div>
          <h3 className="disposition-subhead">每日對照（{data?.version}）</h3>
          <div className="table-scroll"><table className="stock-table disposition-table"><thead><tr>
            <th>推論日</th><th>驗證日</th><th>高</th><th>中</th><th>低</th><th>隔天處置（有推論）</th><th>漏掉的處置</th><th>高但沒處置</th>
          </tr></thead><tbody>{[...verified].reverse().map(d => <tr key={d.date}>
            <td>{dateText(d.date)}</td><td>{dateText(d.next)}</td>
            {(['高', '中', '低'] as const).map(l => <td key={l}>{rateText(levelOf(d.levels, l))}</td>)}
            <td><small>{d.disposed.length ? d.disposed.map((x: Row) => `${x.symbol} ${x.name}（${x.level}）`).join('、') : '—'}</small></td>
            <td><small>{d.missed.length ? d.missed.map((x: Row) => `${x.symbol} ${x.name}（${x.condition}）`).join('、') : '—'}</small></td>
            <td><small>{d.wrong_high.length ? d.wrong_high.map((x: Row) => `${x.symbol} ${x.name}`).join('、') : '—'}</small></td>
          </tr>)}</tbody></table></div>
          <p className="small-note">「漏掉的處置」是隔天被公告處置、但前一天不在候選名單上的股票，例如由不列入推論的款別觸發；「高但沒處置」是推論為高、隔天卻沒有公告處置的股票。這兩欄是調整演算法的主要依據。</p>
        </>}
      </section>}
    </>}
    <section className="panel disposition-notes">
      <h3>規則與資料</h3>
      <ul>
        <li>依證交所與櫃買中心「公布或通知注意交易資訊暨處置作業要點」（115/12/17 修正、12/18 施行）：第一款連續三個營業日，或第一～八款連續五日、十日內六日、三十日內十二日，就會公告處置；第九～十三款不計入。</li>
        <li>115/12/18 起，第一款改為六日累積漲跌超過 35%，且和大盤、同類股的差幅都在 30% 以上；上櫃的第二、三、四款比照上市。推論版本 v3 用新規定計算，v1、v2 仍用發布時的舊規定。</li>
        <li>處置期間 5 個交易日；計數期間內有第十三款（當沖）且是連續三日或連續五日的情形，延長為 7 個交易日。30 個營業日內再次處置，全部預收款券。</li>
        <li>資料來源：兩個交易所每天公布的注意股、處置股與「可能達處置標準」名單，收盤後每半小時更新到 23 點。</li>
        <li>融資融券狀態取自交易所每天的融資融券餘額表註記（代表下一個交易日的狀況：停止融資、停止融券、融資券分配、停止買賣；上櫃另有調降融資比率與原因），以及停券預告表的停止融券期間；當天沒有融資融券紀錄的股票不是融資融券標的。</li>
        <li>推論是依規則與當天資料的估算，與大盤、同類股的差幅用前五日平均估計；實際以交易所公告為準，僅供參考。</li>
      </ul>
      {mail !== null && <label className="disposition-mail"><input type="checkbox" checked={mail} onChange={e => toggleMail(e.target.checked)}/>自選股有變化時寄信給我（每天晚上 22:30 後一封）</label>}
    </section>
  </div>
}
