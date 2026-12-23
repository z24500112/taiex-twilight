import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {api,dateText,fmt,post,timeText,type Row} from '../api'
import {barChoices,draftError,draftOf,draftProblem,kindNames,mailState,newDraft,phraseRows,runActive,runKind,runState,sameDraft,toggleMarker,universeError,
  type NotifyDraft,type NotifyRule,type NotifyRun,type SeenPhrase} from '../pine-notify'
import {useResource} from './DataHooks'
import PineCodeEditor from './PineCodeEditor'
import {useConfirm} from './ConfirmDialog'
import {UniversePicker} from './UniversePicker'
// The Pine editor's styles live with the workspace that first used it.
import './PineWorkspace.css'
import {FieldProblem,SaveProblem,showField} from './SaveProblem'
import './PineNotify.css'

type Detail = {run:NotifyRun&Row;listed:Row[];careful:Row[];phrases:SeenPhrase[];summary:Record<string,number>}
type Counted = {total:number;date:string;unknown:string[]}

/** Pine script notifications: a v6 indicator runs on a stock scope after each
 *  day's import, and the stocks whose latest daily bar shows a ticked phrase
 *  are mailed as a workbook. The server reads the script's texts, calculates
 *  and mails; this page keeps the member's choices and shows the runs. Opened
 *  from the task list with openRun, it shows that run of that notification. */
export default function PineNotify({notify,openStock,openRun}:{notify:(text:string)=>void;openStock:(symbol:string,date:string)=>void;openRun?:{rule:number;run:number}|null}) {
  const list=useResource<Row>('/pine-notify/rules',20000)
  // The notification being edited: null before the list arrives, 0 for a new one.
  const [selected,setSelected]=useState<number|null>(null)
  const [rule,setRule]=useState<NotifyRule|null>(null)
  const [draft,setDraft]=useState<NotifyDraft>(newDraft)
  const [runs,setRuns]=useState<NotifyRun[]>([])
  const [detail,setDetail]=useState<Detail|null>(null)
  // A run opened from the data center whose notification is not in the list:
  // another member's, read by an administrator, or one whose notification was deleted.
  const [foreign,setForeign]=useState<Detail|null>(null)
  const [seen,setSeen]=useState<SeenPhrase[]>([])
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const [counted,setCounted]=useState<Counted|null>(null)
  const [ask,confirmDialog]=useConfirm()
  const [filter,setFilter]=useState(''),[keyword,setKeyword]=useState('')
  const [scripts,setScripts]=useState<Row[]|null>(null),[scriptID,setScriptID]=useState(0)
  const current=useRef<number|null>(null)
  current.current=selected

  const limits=list.data?.limits??{rules:20,enabled:3,markers:200,trial:20,max_trial:50}
  const service=list.data?.service, email=list.data?.email
  const saved=rule?draftOf(rule):null
  const dirty=!saved||!sameDraft(saved,draft)
  const problem=draftProblem(draft), toggled=draftProblem({...draft,enabled:!draft.enabled})
  const wrong=(field:string)=>problem?.field===field&&(dirty||!!selected)&&<FieldProblem message={problem.message}/>
  // The texts read from the script belong to the script as it was saved.
  const analysisCurrent=!!rule&&rule.source===draft.source
  const reading=analysisCurrent&&rule!.analysis_state==='pending'
  const active=reading||runs.some(runActive)
  // A finished run is followed a little longer, until its mail has gone out.
  const watching=active||runs.some(run=>run.mail_state==='pending'&&(run.state==='completed'||run.state==='failed'))

  const refresh=useCallback(async (id:number) => {
    const [next,history]=await Promise.all([api<NotifyRule>('/pine-notify/rules/'+id),api<{items:NotifyRun[]}>('/pine-notify/rules/'+id+'/runs')])
    if (current.current!==id) return
    setRule(next);setRuns(history.items)
    setDetail(old=>{
      if (old&&runActive(old.run)) void api<Detail>('/pine-notify/runs/'+old.run.id).then(d=>{if(current.current===id)setDetail(d)}).catch(()=>{})
      return old
    })
  },[])
  const open=useCallback(async (id:number) => {
    setSelected(id);setError('');setDetail(null);setSeen([]);setRuns([]);setFilter('');setKeyword('');setCounted(null)
    if (!id) {setRule(null);setDraft(newDraft());return}
    try {
      const next=await api<NotifyRule>('/pine-notify/rules/'+id)
      if (current.current!==id) return
      setRule(next);setDraft(draftOf(next))
      const history=await api<{items:NotifyRun[]}>('/pine-notify/rules/'+id+'/runs')
      if (current.current===id) setRuns(history.items)
    } catch (e) {setError((e as Error).message)}
  },[])
  const target=useRef(openRun),reveal=useRef(false)
  useEffect(()=>{
    if (detail&&reveal.current) {reveal.current=false;document.querySelector('.notify-detail')?.scrollIntoView({block:'start'})}
  },[detail])
  useEffect(()=>{
    if (selected!==null||!list.data) return
    const wanted=target.current&&list.data.items.some((r:Row)=>r.id===target.current!.rule)?target.current:null
    if (target.current&&!wanted) {
      const run=target.current.run
      void api<Detail>('/pine-notify/runs/'+run).then(setForeign).catch(e=>setError((e as Error).message))
    }
    target.current=null
    void open(wanted?.rule??list.data.items[0]?.id??0).then(()=>{
      if (wanted&&current.current===wanted.rule) void act(async()=>{
        const shown=await api<Detail>('/pine-notify/runs/'+wanted.run)
        reveal.current=true;setDetail(shown)
      })
    })
  },[selected,list.data,open])
  // A script being read and a run being calculated are followed until they end.
  useEffect(()=>{
    if (!selected||!watching) return
    const timer=window.setInterval(()=>{void refresh(selected).catch(()=>{})},2500)
    return ()=>clearInterval(timer)
  },[selected,watching,refresh])
  // What the last finished run found on the candles, to tick from.
  const lastDone=runs.find(run=>run.state==='completed')?.id
  useEffect(()=>{
    if (!lastDone) {setSeen([]);return}
    let stale=false
    api<Detail>('/pine-notify/runs/'+lastDone).then(d=>{if(!stale)setSeen(d.phrases)}).catch(()=>{})
    return ()=>{stale=true}
  },[lastDone])
  // How many stocks the scope holds on the latest trading day.
  const scopeKey=JSON.stringify(draft.universe)
  useEffect(()=>{
    if (universeError(draft.universe)) {setCounted(null);return}
    let stale=false
    const timer=window.setTimeout(()=>{post('/pine-notify/universe',{universe:draft.universe}).then(c=>{if(!stale)setCounted(c)}).catch(()=>{if(!stale)setCounted(null)})},500)
    return ()=>{stale=true;clearTimeout(timer)}
  },[scopeKey])
  useEffect(()=>{api<{items:Row[]}>('/pine-scripts').then(found=>setScripts(found.items)).catch(()=>setScripts([]))},[])

  const rows=useMemo(()=>phraseRows(analysisCurrent?rule!.analysis:null,seen,draft.markers),[analysisCurrent,rule,seen,draft.markers])
  const shownRows=filter.trim()?rows.filter(row=>row.text.includes(filter.trim())):rows
  // Lines the last run drew that no ticked phrase covers: worth a look.
  const unlisted=seen.filter(phrase=>!draft.markers.some(marker=>phrase.text.includes(marker))).slice(0,60)

  async function act(work:()=>Promise<void>) {
    setBusy(true);setError('')
    try {await work()} catch (e) {setError((e as Error).message)} finally {setBusy(false)}
  }
  const save=(change:Partial<NotifyDraft>={}) => act(async () => {
    const body={...draft,...change}
    const problem=draftError(body)
    if (problem) throw Error(problem)
    const next:NotifyRule=selected ? await post('/pine-notify/rules/'+selected,body,'PUT') : await post('/pine-notify/rules',body)
    current.current=next.id
    setSelected(next.id);setRule(next);setDraft(draftOf(next));list.reload()
    notify(next.analysis_state==='pending'?'已儲存，正在剖析腳本的標記文字':'已儲存')
  })
  const remove=async () => {
    if (!selected||!await ask({title:`刪除「${rule?.name}」？`,message:'它的執行紀錄也會一併刪除，刪除後無法復原。',confirm:'刪除',danger:true})) return
    // The list is read again before another notification is opened from it.
    void act(async () => {await api('/pine-notify/rules/'+selected,{method:'DELETE'});await list.reload();setSelected(null)})
  }
  const start=async (sample:number,mail:boolean) => {
    if (!selected) return
    if (!sample&&!await ask({title:mail?'執行整個範圍並寄信？':'執行整個範圍？',
      message:<>對整個股票範圍{counted?`（${counted.total} 檔）`:''}計算 <strong>{dateText(list.data?.date)}</strong> 的日 K。{mail?'完成後會寄信。':'這次不寄信。'}{'\n'}檔數多、腳本複雜時需要較長時間，可以離開這個頁面。</>,
      confirm:mail?'執行並寄信':'執行'})) return
    void act(async () => {
      const queued=await post('/pine-notify/rules/'+selected+'/runs',{mail,sample})
      await refresh(selected)
      setDetail(await api<Detail>('/pine-notify/runs/'+queued.id))
    })
  }
  const show=(id:number) => act(async () => {setDetail(await api<Detail>('/pine-notify/runs/'+id))})
  const loadScript=() => act(async () => {
    const script=await api<Row>('/pine-scripts/'+scriptID)
    setDraft(old=>({...old,source:script.source,script_id:script.id,name:old.name==='新的通知'?script.name:old.name}))
  })
  const mark=(text:string,on:boolean) => setDraft(old=>({...old,markers:toggleMarker(old.markers,text,on)}))
  const addKeyword=() => {if(keyword.trim()){mark(keyword,true);setKeyword('')}}

  if (!list.data) return <p className={list.error?'notice error':'loading-row'} role="status">{list.error||'載入 Pine 腳本通知…'}</p>
  if (foreign) {
    const run=foreign.run
    return <>
      <div className="notice notify-intro" role="status"><p>{run.mine
        ? <>這次執行所屬的通知「{run.name}」已刪除，只能檢視結果與下載 Excel。</>
        : <>這是 <b>{run.owner}</b> 的腳本通知「{run.name}」的執行結果。系統管理員可以檢視與下載 Excel，不能修改、執行或寄信。</>}</p></div>
      <section className="screener-editor panel notify-editor" aria-label="執行結果檢視">
        <div className="form-actions">
          <button onClick={()=>setForeign(null)}>回到我的腳本通知</button>
          {run.state==='completed'&&<a className="button-link" href={'/api/v1/pine-notify/runs/'+run.id+'/export'} download>下載 Excel</a>}
        </div>
        <RunDetail detail={foreign} openStock={openStock} markers={Array.isArray(run.markers)?run.markers:[]}/>
      </section>
    </>
  }
  const enabledCount=list.data.items.filter((item:Row)=>item.enabled).length
  return <>
    {confirmDialog}
    <div className="notice notify-intro"><div>
      <p>把 TradingView Pine Script v6 指標放進來，選好股票範圍與要通知的標記文字。每天盤後資料匯入後，本站用日 K 逐檔執行腳本，把最新一根 K 棒上出現這些文字的股票整理成 Excel 寄給你。</p>
      <p>台股 Pine v6 相容性仍在驗收，結果以本站引擎計算為準，僅供參考。分鐘 K 多數股票只有 2026 年 11 月起的盤中取樣資料，與 TradingView 的分鐘 K 可能不同；113 檔另有 3 月起的官方分鐘 K。腳本請求的分鐘 K 沒有資料時，該股以缺值計算，依賴分鐘 K 的文字不會出現，Excel 會另外列出這些股票。</p>
    </div></div>
    {service&&!service.alive&&<p className="notice error" role="status">通知服務目前沒有回應：腳本不會被剖析，排程與立即執行都會停在排隊中。請確認伺服器的 Pine 腳本通知服務已啟動。</p>}
    {service?.alive&&!service.engine&&<p className="notice error" role="status">通知服務沒有安裝 Pine 引擎，無法剖析與執行腳本。</p>}
    <div className="strategy-layout">
      <aside className="strategy-list panel">
        <button disabled={list.data.items.length>=limits.rules} onClick={()=>void open(0)}>＋新增通知</button>
        {list.data.items.map((item:Row)=><button key={item.id} className={selected===item.id?'selected':''} onClick={()=>void open(item.id)}>
          {item.name}<small className="notify-list-state">{item.enabled?'已啟用':'未啟用'}{item.last_run?' · '+dateText(item.last_run.trading_date)+' '+runState(item.last_run):''}</small>
        </button>)}
        <p className="small-note">已啟用 {enabledCount}／{limits.enabled} 個</p>
      </aside>
      <section className="screener-editor panel notify-editor" aria-label="Pine 腳本通知設定">
        {error&&<p className="notice error" role="alert">{error}</p>}
        <div className="strategy-fields">
          <label data-field="name" className={problem?.field==='name'?'field-wrong':undefined}>通知名稱<input aria-invalid={problem?.field==='name'} value={draft.name} maxLength={60} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
          <label>寄送時機<select value={draft.trigger_mode} onChange={e=>setDraft({...draft,trigger_mode:e.target.value as NotifyDraft['trigger_mode']})}>
            <option value="prices">股價匯入完成就執行（約 17:45）</option>
            <option value="postclose">全部盤後資料完成才執行（約 23:45）</option>
          </select></label>
          <label>每檔計算根數<select value={draft.bars} onChange={e=>setDraft({...draft,bars:Number(e.target.value)})}>
            {barChoices.map(bars=><option key={bars} value={bars}>{bars} 根日 K{bars===500?'（預設）':''}</option>)}
          </select></label>
          <label className="checkbox"><input type="checkbox" checked={draft.send_empty} onChange={e=>setDraft({...draft,send_empty:e.target.checked})}/>沒有符合的股票時也寄信</label>
        </div>
        <p className="small-note">只用價量的腳本選「股價匯入完成」可以早點收到；用到法人籌碼等較晚匯入的資料時，選「全部盤後資料完成」。計算根數越多越接近個股頁的完整歷史，也越慢。</p>
        <p className="small-note" role="status">收件信箱：{email?.address
          ? <>{email.address}{email.verified?'（已驗證）':<b className="notify-warn">（尚未驗證，請到左下角「我的帳號」完成驗證後才能啟用與寄信）</b>}</>
          : <b className="notify-warn">帳號還沒有 Email，請到左下角「我的帳號」新增並驗證後才能啟用與寄信</b>}</p>

        <h3>Pine 腳本</h3>
        <div className="form-actions notify-script-tools">
          <select aria-label="我的腳本庫" value={scriptID} onChange={e=>setScriptID(Number(e.target.value))}>
            <option value={0}>{scripts===null?'載入腳本庫…':scripts.length?'從我的腳本庫選擇…':'腳本庫還沒有腳本'}</option>
            {scripts?.map(script=><option key={script.id} value={script.id}>{script.name}</option>)}
          </select>
          <button disabled={!scriptID||busy} onClick={()=>void loadScript()}>載入這份腳本</button>
          <span className="small-note">也可以直接貼上原始碼。通知保存的是當下這份內容，之後修改腳本庫不會影響它。</span>
        </div>
        <div data-field="source"><PineCodeEditor label="通知的 Pine Script 原始碼" value={draft.source} placeholder="貼上 TradingView Pine Script v6 指標原始碼"
          onChange={source=>setDraft(old=>({...old,source,script_id:source===rule?.source?rule.script_id:null}))}/></div>
        {wrong('source')}

        <h3>要通知的標記文字</h3>
        {!draft.source.trim() ? <p className="small-note">貼上腳本並儲存後，會列出它可能畫在 K 線上的文字。</p>
        : !analysisCurrent ? <p className="small-note" role="status">{rule?'腳本已修改，':''}儲存後會剖析腳本，列出它可能畫在 K 線上的文字。</p>
        : reading ? <p className="loading-row notify-reading" role="status"><span className="spinner"/>正在剖析腳本的標記文字…</p>
        : rule!.analysis_state==='failed' ? <p className="notice error" role="alert">這份腳本無法剖析：{rule!.analysis?.error||'原因不明'}
            <button disabled={busy} onClick={()=>void act(async()=>{setRule(await post('/pine-notify/rules/'+selected+'/analyze'))})}>重新剖析</button></p>
        : <p className="small-note" role="status">從腳本找到 {rule!.analysis?.sinks??0} 個會在 K 線上顯示文字的位置、{rule!.analysis?.candidates.length??0} 個片語。
            {rule!.analysis?.dynamic&&'部分文字由數值或商品資訊組成，無法事先列出；可以用下方「自訂關鍵字」補上，或參考上次執行實際出現的文字。'}</p>}
        {wrong('markers')}
        <label data-field="markers" className="checkbox"><input type="checkbox" checked={draft.notify_all} onChange={e=>setDraft({...draft,notify_all:e.target.checked})}/>不篩選：最新一根 K 棒上有任何文字就通知</label>
        {!draft.notify_all&&<>
          <p className="small-note">比對方式：K 線上的文字有一行「包含」勾選的片語，該股票就列入通知。已勾選 {draft.markers.length}／{limits.markers} 個。</p>
          {rows.length>12&&<div className="form-actions"><input aria-label="篩選片語" placeholder="篩選片語" value={filter} onChange={e=>setFilter(e.target.value)}/>
            <button onClick={()=>setDraft({...draft,markers:[...new Set([...draft.markers,...shownRows.map(row=>row.text)])].slice(0,limits.markers)})}>全選{filter.trim()?'篩選結果':''}</button>
            <button onClick={()=>setDraft({...draft,markers:draft.markers.filter(marker=>!shownRows.some(row=>row.text===marker))})}>全不選{filter.trim()?'篩選結果':''}</button></div>}
          <div className="notify-phrases" role="group" aria-label="要通知的標記文字">
            {shownRows.map(row=><label key={row.text} className={'notify-phrase'+(row.checked?' checked':'')}>
              <input type="checkbox" checked={row.checked} onChange={e=>mark(row.text,e.target.checked)}/>
              <span className="notify-phrase-text">{row.text}</span>
              <small>{row.from==='custom'?'自訂':row.kinds.map(kind=>kindNames[kind]??kind).join('／')+(row.lines.length?' · 第 '+row.lines.slice(0,3).join('、')+(row.lines.length>3?'…':'')+' 行':'')}
                {row.dynamic&&' · 旁邊有數值'}{row.stocks!==undefined&&` · 上次 ${row.stocks} 檔`}</small>
            </label>)}
            {!shownRows.length&&<p className="small-note">{rows.length?'沒有符合篩選的片語':'還沒有可勾選的片語'}</p>}
          </div>
          <div className="form-actions"><input aria-label="自訂關鍵字" placeholder="自訂關鍵字" maxLength={100} value={keyword} onChange={e=>setKeyword(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();addKeyword()}}}/>
            <button disabled={!keyword.trim()} onClick={addKeyword}>加入關鍵字</button></div>
          {unlisted.length>0&&<details className="notify-seen"><summary>上次執行實際出現、但不含任何已勾選片語的文字（{unlisted.length}）</summary>
            <ul>{unlisted.map(phrase=><li key={phrase.text}><button title="把這一行加入要通知的文字" onClick={()=>mark(phrase.text,true)}>＋</button>{phrase.text}<small> · {phrase.stocks} 檔</small></li>)}</ul></details>}
        </>}

        <h3>股票範圍</h3>
        <div data-field="scope"><UniversePicker key={selected??-1} value={draft.universe} onChange={universe=>setDraft(old=>({...old,universe}))}/></div>
        {wrong('scope')}
        <p className="small-note" role="status">{universeError(draft.universe)||(counted?`${dateText(counted.date)} 這個範圍共 ${counted.total} 檔`+(counted.unknown.length?`；查無代號：${counted.unknown.join('、')}`:''):'計算檔數中…')}</p>

        {problem&&(dirty||!!selected)?<SaveProblem message={problem.message} field={problem.field}/>
          :!!selected&&!draft.enabled&&toggled&&<p className="small-note" role="status">{toggled.message}。</p>}
        <div className="screener-actions notify-actions">
          <button className="primary" disabled={busy||(!problem&&!dirty&&!!selected)} onClick={()=>problem?showField(problem.field):void save()}>{selected?'儲存':'建立通知'}</button>
          {!!selected&&<button disabled={busy} onClick={()=>toggled?showField(toggled.field):void save({enabled:!draft.enabled})}>{draft.enabled?'停用通知':(dirty?'儲存並啟用':'啟用通知')}</button>}
          {!!selected&&<button className="notify-danger" disabled={busy} onClick={remove}>刪除</button>}
          <span className="small-note" role="status">{(draft.enabled
            ? (rule?.armed_at?`已啟用（${timeText(rule.armed_at)}），從下一次盤後匯入完成開始寄送。`:'已啟用。')
            : '尚未啟用。啟用後從下一次盤後匯入完成開始寄送；想馬上看結果請用下方的立即執行。')}</span>
        </div>

        {!!selected&&<>
          <h3>立即執行</h3>
          <div className="screener-actions">
            <button disabled={busy||dirty||active} onClick={()=>start(limits.trial,false)}>抽樣試跑（前 {limits.trial} 檔）</button>
            <button disabled={busy||dirty||active} onClick={()=>start(0,false)}>執行整個範圍（不寄信）</button>
            <button disabled={busy||dirty||active||!email?.verified} onClick={()=>start(0,true)}>執行整個範圍並寄信</button>
            <span className="small-note">{dirty?'請先儲存修改。':active?'有計算正在進行。':`計算 ${dateText(list.data.date)} 的日 K。`}</span>
          </div>
          <h3>執行紀錄</h3>
          {runs.length ? <div className="table-scroll"><table className="notify-runs"><thead><tr><th>交易日</th><th>方式</th><th>結果</th><th>寄信</th><th>時間</th><th/></tr></thead><tbody>
            {runs.map(run=><tr key={run.id} className={detail?.run.id===run.id?'selected':''}>
              <td>{dateText(run.trading_date)}</td><td>{runKind(run)}</td>
              <td>{runActive(run)&&<span className="spinner tiny"/>} {runState(run)}{run.state==='failed'&&run.error&&<small className="notify-warn"> {run.error}</small>}</td>
              <td>{mailState(run)}</td><td>{timeText(run.completed_at??run.started_at??run.created_at)}</td>
              <td className="notify-run-tools"><button disabled={busy} onClick={()=>void show(run.id)}>查看</button>
                {run.state==='completed'&&<a href={'/api/v1/pine-notify/runs/'+run.id+'/export'} download>下載 Excel</a>}
                {run.state==='completed'&&!run.sample&&run.mail_state!=='pending'&&<button disabled={busy||!email?.verified} onClick={()=>void act(async()=>{await post('/pine-notify/runs/'+run.id+'/mail');await refresh(selected)})}>{run.mail_state==='sent'?'重寄':'寄信'}</button>}
                {runActive(run)&&<button disabled={busy} onClick={()=>void act(async()=>{await post('/pine-notify/runs/'+run.id+'/cancel');await refresh(selected)})}>取消</button>}</td>
            </tr>)}</tbody></table></div> : <p className="small-note">還沒有執行紀錄。</p>}
          {detail&&<RunDetail detail={detail} openStock={openStock} onMark={mark} markers={draft.markers}/>}
        </>}
        <footer className="notify-footer"><a href="/pine-source.tgz" download>本站對應原始碼</a><a href="/pine-licenses/pinets.txt" target="_blank" rel="noreferrer">引擎授權</a></footer>
      </section>
    </div>
  </>
}

// Without onMark the run is only read: no phrase is added to a notification.
function RunDetail({detail,openStock,onMark,markers}:{detail:Detail;openStock:(symbol:string,date:string)=>void;onMark?:(text:string,on:boolean)=>void;markers:string[]}) {
  const {run,listed,careful,phrases,summary}=detail
  const percent=(row:Row) => row.close==null||row.change==null||row.close-row.change<=0 ? '—' : fmt(row.change/(row.close-row.change)*100,2)+'%'
  const careWord=(row:Row) => row.status==='error'?'執行失敗':row.status==='stale'?'無當日 K 棒':'缺分鐘 K'
  const careText=(row:Row) => row.status==='error'?row.error:row.status==='stale'?'最後一根 K 棒不是這個交易日，可能停牌或沒有成交，未比對':`腳本請求的 ${(row.missing_minutes??[]).join('、')} 分 K 沒有資料，依賴分鐘 K 的文字不會出現`
  return <div className="notify-detail" aria-label="執行結果">
    <h3>{dateText(run.trading_date)} {runKind(run)}：{runState(run)}</h3>
    {run.state==='failed'&&<p className="notice error" role="alert">{run.error||'執行失敗'}</p>}
    <p className="small-note">範圍 {run.total} 檔，已計算 {run.done} 檔；K 線上有文字 {summary.drawn} 檔，列入通知 {summary.listed} 檔
      {summary.failed>0&&`，執行失敗 ${summary.failed} 檔`}{summary.stale>0&&`，無當日 K 棒 ${summary.stale} 檔`}{summary.missing_minutes>0&&`，缺分鐘 K ${summary.missing_minutes} 檔`}。
      {run.runtime&&` 引擎版本 ${String(run.runtime).slice(0,12)}。`}</p>
    {listed.length>0&&<div className="table-scroll"><table className="notify-listed"><thead><tr><th>代號</th><th>名稱</th><th>收盤</th><th>漲跌幅</th><th>符合的標記文字</th><th>K 線上的文字</th></tr></thead><tbody>
      {listed.map(row=><tr key={row.symbol}>
        <td><button className="link" onClick={()=>openStock(row.symbol,run.trading_date)}>{row.symbol}</button></td><td>{row.name}</td>
        <td className="num">{fmt(row.close,2)}</td><td className={'num '+(row.change>0?'up':row.change<0?'down':'')}>{percent(row)}</td>
        <td>{row.matched.join('、')}</td><td className="notify-texts">{row.texts.map((text:Row,i:number)=><span key={i} title={text.tooltip}>{text.text}</span>)}</td>
      </tr>)}</tbody></table></div>}
    {!listed.length&&run.state==='completed'&&<p className="small-note">這次沒有股票符合勾選的標記文字。</p>}
    {phrases.length>0&&<details><summary>這次 K 線上出現的所有文字（{phrases.length} 種）</summary>
      <ul className="notify-seen-list">{phrases.map(phrase=>{
        const covered=markers.some(marker=>phrase.text.includes(marker))
        return <li key={phrase.text}>{covered?<span className="notify-covered">✓</span>:onMark&&<button title="把這一行加入要通知的文字" onClick={()=>onMark(phrase.text,true)}>＋</button>}{phrase.text}<small> · {phrase.stocks} 檔</small></li>
      })}</ul></details>}
    {careful.length>0&&<details><summary>未完成與備註（{careful.length} 檔）</summary>
      <div className="table-scroll"><table><thead><tr><th>代號</th><th>名稱</th><th>狀況</th><th>說明</th></tr></thead><tbody>
        {careful.slice(0,300).map(row=><tr key={row.symbol}><td>{row.symbol}</td><td>{row.name}</td><td>{careWord(row)}</td><td>{careText(row)}</td></tr>)}
      </tbody></table></div>{careful.length>300&&<p className="small-note">只列出前 300 檔，完整清單在 Excel 的「未完成與備註」。</p>}</details>}
  </div>
}
