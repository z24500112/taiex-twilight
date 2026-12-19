import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import {api,fmt,post,timeText,type Row} from '../api'
import {clean,conditionError,groupRoot,operandText,formatConditionValue,type Condition} from '../conditions'
import {browserLabel,deviceState,draftError,draftOf,fromTemplate,intervals,keyBytes,newDraft,placeholders,presets,pushSupport,
  receiveSeconds,render,sameDraft,sampleMessage,scanTimes,sortChoices,testSteps,universeOf,wire,withUniverse,
  type NotifyDelivery,type NotifyDevice,type NotifyDraft,type NotifyRule,type TestFacts} from '../notifications'
import {universeError} from '../pine-notify'
import {ConditionEditor} from './ConditionEditor'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {UniversePicker} from './UniversePicker'
import './PineNotify.css'
import './Notifications.css'

type Tab = 'rules'|'devices'|'test'|'history'
type Counted = {total:number;date:string}

/** 通知設定: rules scanned on the live quotes during the session, the
 *  browsers that take their pushes and what was pushed. The notify worker
 *  scans and pushes; this page keeps the member's choices. */
export default function Notifications({notify,openStock,delivery}:{notify:(text:string)=>void;openStock:(symbol:string,date:string)=>void;delivery:number}) {
  const [tab,setTab]=useState<Tab>(delivery?'history':'rules')
  const [opened,setOpened]=useState(delivery)
  useEffect(()=>{if(delivery){setTab('history');setOpened(delivery)}},[delivery])
  const tabs:[Tab,string][]=[['rules','通知規則'],['devices','這個瀏覽器與裝置'],['test','通知測試'],['history','通知紀錄']]
  return <>
    <div className="notice notify-intro"><div>
      <p>設定條件與市場範圍，盤中依你選的頻率掃描。股票從不符合變成符合時，把當次新符合的股票合併成一則通知，推播到你啟用的瀏覽器；Windows 上的 Chrome、Edge 會顯示成 Windows 通知。同一條規則、同一檔股票，一天只通知一次。</p>
      <p>盤中把今天到目前為止的價量當作今天的日 K（收盤價＝目前成交價），即時重算均線、布林、KD、MACD 等價量指標；法人、主力、融資融券、財報與事件類欄位取前一交易日。成交量為盤中累計，不含盤後鉅額與零股。</p>
    </div></div>
    <div className="research-tabs notify-tabs" role="tablist" aria-label="通知設定">
      {tabs.map(([id,label])=><button key={id} role="tab" aria-selected={tab===id} className={tab===id?'active':''} onClick={()=>setTab(id)}>{label}</button>)}
    </div>
    {tab==='rules'&&<Rules notify={notify}/>}
    {tab==='devices'&&<Devices notify={notify} onTest={()=>setTab('test')}/>}
    {tab==='test'&&<NotifyTest onDevices={()=>setTab('devices')}/>}
    {tab==='history'&&<History opened={opened} onOpen={setOpened} openStock={openStock}/>}
  </>
}

function Rules({notify}:{notify:(text:string)=>void}) {
  const list=useResource<Row>('/notify/rules',30000)
  const catalog=useResource<Row>('/rule-fields'), templates=useResource<Row>('/screeners')
  const [selected,setSelected]=useState<number|null>(null)
  const [rule,setRule]=useState<NotifyRule|null>(null)
  const [draft,setDraft]=useState<NotifyDraft>(newDraft)
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const [counted,setCounted]=useState<Counted|null>(null)
  const [template,setTemplate]=useState(0)
  const [ask,confirmDialog]=useConfirm()
  const current=useRef<number|null>(null)
  current.current=selected
  const fields:Row[]=useMemo(()=>(catalog.data?.items||[]).map((f:Row)=>f.position?{...f,disabled:true}:f),[catalog.data])
  const limits=list.data?.limits??{rules:20,enabled:5}
  const open=useCallback((item:NotifyRule|null)=>{
    setError('');setCounted(null)
    if (!item) {setSelected(0);setRule(null);setDraft({...newDraft(),definition:{...newDraft().definition,condition:groupRoot(newDraft().definition.condition)}});return}
    setSelected(item.id);setRule(item)
    const next=draftOf(item)
    setDraft({...next,definition:{...next.definition,condition:groupRoot(next.definition.condition)}})
  },[])
  useEffect(()=>{if(selected===null&&list.data)open(list.data.items[0]??null)},[selected,list.data,open])
  // The saved rule's scan state is followed as the list refreshes.
  useEffect(()=>{if(selected&&list.data){const fresh=list.data.items.find((item:NotifyRule)=>item.id===selected);if(fresh)setRule(fresh)}},[list.data,selected])
  const scopeKey=JSON.stringify(universeOf(draft.definition))
  useEffect(()=>{
    if (universeError(universeOf(draft.definition))) {setCounted(null);return}
    let stale=false
    const timer=window.setTimeout(()=>{post('/notify/universe',{definition:{...universeOf(draft.definition),condition:{op:'gt',left:{field:'close'},right:{value:0}},sort:{field:'amount'},descending:true}})
      .then(c=>{if(!stale)setCounted(c)}).catch(()=>{if(!stale)setCounted(null)})},500)
    return ()=>{stale=true;clearTimeout(timer)}
  },[scopeKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const saved=rule?draftOf(rule):null
  const dirty=!saved||!sameDraft(saved,draft,clean)
  const invalid=draftError(draft)||(fields.length?conditionError(draft.definition.condition,fields as never):'')
  async function act(work:()=>Promise<void>) {
    setBusy(true);setError('')
    try {await work()} catch (e) {setError((e as Error).message)} finally {setBusy(false)}
  }
  const save=(change:Partial<NotifyDraft>={}) => act(async () => {
    const body=wire({...draft,...change},clean)
    const problem=draftError(body)
    if (problem) throw Error(problem)
    const next:NotifyRule=selected ? await post('/notify/rules/'+selected,body,'PUT') : await post('/notify/rules',body)
    current.current=next.id
    await list.reload()
    open(next)
    notify(next.enabled?'已儲存並啟用，盤中會依頻率掃描':'已儲存')
  })
  const remove=async () => {
    if (!selected||!await ask({title:`刪除「${rule?.name}」？`,message:'這條規則的通知紀錄會保留，但不再掃描。刪除後無法復原。',confirm:'刪除',danger:true})) return
    void act(async () => {await api('/notify/rules/'+selected,{method:'DELETE'});await list.reload();setSelected(null)})
  }
  const setDefinition=(change:Partial<NotifyDraft['definition']>) => setDraft(old=>({...old,definition:{...old.definition,...change}}))
  const usePreset=(id:string) => {
    const preset=presets.find(p=>p.id===id)
    if (!preset) return
    setDraft(old=>({...old,name:old.name==='新的通知規則'?preset.label:old.name,definition:{...old.definition,condition:groupRoot({op:'and',children:[structuredClone(preset.condition)]})}}))
  }
  const importTemplate=() => {
    const found=(templates.data?.items||[]).find((t:Row)=>t.id===template)
    if (!found) return
    const definition=fromTemplate(found.definition)
    setDraft(old=>({...old,name:old.name==='新的通知規則'?found.name:old.name,definition:{...definition,condition:groupRoot(definition.condition)}}))
    notify(`已匯入「${found.name}」的條件、範圍與排序`)
  }
  const insert=(key:'title_template'|'body_template',name:string) => setDraft(old=>({...old,[key]:old[key]+'{'+name+'}'}))

  if (!list.data||!catalog.data) return <p className={list.error||catalog.error?'notice error':'loading-row'} role="status">{list.error||catalog.error||'載入通知規則…'}</p>
  const enabledCount=list.data.items.filter((item:Row)=>item.enabled).length
  const sample=sampleMessage(draft.name)
  const times=scanTimes(draft)
  return <>
    {confirmDialog}
    {!list.data.service?.alive&&<p className="notice error" role="status">通知掃描服務目前沒有回應：規則不會在盤中掃描。請確認伺服器的通知服務已啟動。</p>}
    <div className="strategy-layout">
      <aside className="strategy-list panel">
        <button disabled={list.data.items.length>=limits.rules} onClick={()=>open(null)}>＋新增規則</button>
        {list.data.items.map((item:NotifyRule)=><button key={item.id} className={selected===item.id?'selected':''} onClick={()=>open(item)}>
          {item.name}<small className="notify-list-state">{item.enabled?'已啟用':'未啟用'} · 每 {item.interval_minutes} 分{item.today_hits?` · 今天 ${item.today_hits} 檔`:''}</small>
        </button>)}
        <p className="small-note">已啟用 {enabledCount}／{limits.enabled} 條</p>
      </aside>
      <section className="screener-editor panel notify-editor" aria-label="通知規則設定">
        {error&&<p className="notice error" role="alert">{error}</p>}
        <div className="strategy-fields">
          <label>規則名稱<input value={draft.name} maxLength={64} onChange={e=>setDraft({...draft,name:e.target.value})}/></label>
          <label>掃描頻率<select value={draft.interval_minutes} onChange={e=>setDraft({...draft,interval_minutes:Number(e.target.value)})}>
            {intervals.map(n=><option key={n} value={n}>每 {n} 分鐘</option>)}
          </select></label>
          <label>開始<input type="time" min="09:00" max="13:30" step={60} value={draft.start_time} onChange={e=>setDraft({...draft,start_time:e.target.value})}/></label>
          <label>結束<input type="time" min="09:00" max="13:30" step={60} value={draft.end_time} onChange={e=>setDraft({...draft,end_time:e.target.value})}/></label>
        </div>
        <p className="small-note">{times.length?`每個交易日掃描 ${times.length} 次：${times.slice(0,4).join('、')}${times.length>4?'…'+times.at(-1):''}`:'請確認時段'}。即時報價暫停時不掃描。</p>

        <h3>條件</h3>
        <div className="form-actions notify-sources">
          <select aria-label="範例條件" value="" onChange={e=>usePreset(e.target.value)}>
            <option value="">從範例帶入…</option>
            {presets.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <select aria-label="快速選股範本" value={template} onChange={e=>setTemplate(Number(e.target.value))}>
            <option value={0}>{templates.data?.items?.length?'從快速選股範本匯入…':'還沒有快速選股範本'}</option>
            {(templates.data?.items||[]).map((t:Row)=><option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <button disabled={!template} onClick={importTemplate}>匯入範本</button>
        </div>
        <ConditionEditor value={draft.definition.condition} onChange={(condition:Condition)=>setDefinition({condition})} fields={fields}/>
        <p className="small-note">「收盤價」「布林上軌」等日資料欄位的今天，是到掃描當下為止的暫定日 K；向上穿越是指昨天在下、今天在上。盤中價欄位照快速選股的規則使用。</p>

        <h3>市場範圍與排序</h3>
        <UniversePicker key={selected??-1} value={universeOf(draft.definition)} onChange={u=>setDraft(old=>({...old,definition:withUniverse(old.definition,u)}))}/>
        <p className="small-note" role="status">{universeError(universeOf(draft.definition))||(counted?`這個範圍目前共 ${counted.total} 檔`:'計算檔數中…')}</p>
        <div className="notify-sort">
          <label className="notify-inline">名單排序<select value={draft.definition.sort.field} onChange={e=>setDefinition({sort:{field:e.target.value}})}>
            {sortChoices.map(c=><option key={c.field} value={c.field}>{c.label}</option>)}
            {!sortChoices.some(c=>c.field===draft.definition.sort.field)&&<option value={draft.definition.sort.field}>{operandText(draft.definition.sort,fields as never)}</option>}
          </select></label>
          <label className="notify-inline">方向<select value={draft.definition.descending?'desc':'asc'} onChange={e=>setDefinition({descending:e.target.value==='desc'})}><option value="desc">由大到小</option><option value="asc">由小到大</option></select></label>
        </div>

        <h3>推播訊息</h3>
        <label className="notify-field">通知標題<input value={draft.title_template} maxLength={80} onChange={e=>setDraft({...draft,title_template:e.target.value})}/></label>
        <div className="notify-chips" aria-label="插入到標題">{placeholders.map(p=><button key={p} type="button" onClick={()=>insert('title_template',p)}>{'{'+p+'}'}</button>)}</div>
        <label className="notify-field">通知內容<textarea rows={2} value={draft.body_template} maxLength={300} onChange={e=>setDraft({...draft,body_template:e.target.value})}/></label>
        <div className="notify-chips" aria-label="插入到內容">{placeholders.map(p=><button key={p} type="button" onClick={()=>insert('body_template',p)}>{'{'+p+'}'}</button>)}</div>
        <div className="notify-preview" aria-label="通知預覽"><b>{render(draft.title_template,sample)}</b><span>{render(draft.body_template,sample)}</span><small>預覽（示範資料）</small></div>

        <div className="screener-actions notify-actions">
          <button className="primary" disabled={busy||!!invalid||(!dirty&&!!selected)} title={invalid} onClick={()=>void save()}>{selected?'儲存':'建立規則'}</button>
          {!!selected&&<button disabled={busy||!!invalid} onClick={()=>void save({enabled:!draft.enabled})}>{draft.enabled?'停用規則':(dirty?'儲存並啟用':'啟用規則')}</button>}
          {!selected&&<button disabled={busy||!!invalid} onClick={()=>void save({enabled:true})}>建立並啟用</button>}
          {!!selected&&<button className="notify-danger" disabled={busy} onClick={remove}>刪除</button>}
          <span className="small-note" role="status">{invalid||(draft.enabled?'已啟用：盤中依頻率掃描。':'尚未啟用。')}</span>
        </div>
        {rule?.last_scan_at&&<p className="small-note notify-last" role="status">最近一次掃描 {timeText(rule.last_scan_at)}
          {rule.last_scan_total!=null&&`：範圍 ${rule.last_scan_total} 檔，符合 ${rule.last_scan_matched??0} 檔`}
          {rule.last_scan_ms!=null&&`，耗時 ${fmt(rule.last_scan_ms/1000,1)} 秒`}
          {rule.last_data_at&&`，報價時間 ${timeText(rule.last_data_at)}`}。今天已通知 {rule.today_hits} 檔。
          {rule.last_scan_note&&<b className="notify-warn"> {rule.last_scan_note}</b>}</p>}
      </section>
    </div>
  </>
}

// This browser as the notify pages see it: whether it can take pushes, the
// site's permission, its subscription and the server's devices with it.
function useThisBrowser() {
  const devices=useResource<{items:NotifyDevice[]}>('/notify/subscriptions',30000)
  const [endpoint,setEndpoint]=useState<string|null>(null)
  const [permission,setPermission]=useState<string>(typeof Notification==='undefined'?'unsupported':Notification.permission)
  const unsupported=pushSupport({isSecureContext:window.isSecureContext,navigator,PushManager:(window as Row).PushManager,Notification:(window as Row).Notification})
  const readSubscription=useCallback(async ()=>{
    if (unsupported) return
    const registration=await navigator.serviceWorker.getRegistration('/')
    const subscription=await registration?.pushManager.getSubscription()
    setEndpoint(subscription?.endpoint??'')
  },[unsupported])
  useEffect(()=>{void readSubscription().catch(()=>setEndpoint(''))},[readSubscription])
  const items=devices.data?.items||[]
  const mine=endpoint?items.find(d=>d.endpoint===endpoint):undefined
  // undefined until both the subscription and the devices are read.
  const device:NotifyDevice|null|undefined=unsupported?null:endpoint===null||!devices.data?undefined:mine??null
  return {devices,items,endpoint,setEndpoint,permission,setPermission,unsupported,mine,device}
}

function Devices({notify,onTest}:{notify:(text:string)=>void;onTest:()=>void}) {
  const {devices,items,endpoint,setEndpoint,permission,setPermission,unsupported,mine}=useThisBrowser()
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const [ask,confirmDialog]=useConfirm()
  async function act(work:()=>Promise<void>) {
    setBusy(true);setError('')
    try {await work()} catch (e) {setError((e as Error).message)} finally {setBusy(false)}
  }
  const enable=() => act(async () => {
    const answer=await Notification.requestPermission()
    setPermission(answer)
    if (answer!=='granted') throw Error(answer==='denied'?'瀏覽器封鎖了這個網站的通知：請在網址列左側的網站設定把「通知」改為允許，再按一次。':'沒有取得通知權限')
    const registration=await navigator.serviceWorker.register('/notify-sw.js',{scope:'/'})
    await navigator.serviceWorker.ready
    const {public_key}=await api<{public_key:string}>('/notify/key')
    let subscription=await registration.pushManager.getSubscription()
    // A subscription made with another key cannot take this site's pushes.
    if (subscription&&subscription.options.applicationServerKey) {
      const own=new Uint8Array(subscription.options.applicationServerKey)
      const want=keyBytes(public_key)
      if (own.length!==want.length||own.some((b,i)=>b!==want[i])) {await subscription.unsubscribe();subscription=null}
    }
    subscription??=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:keyBytes(public_key) as BufferSource})
    const json=subscription.toJSON()
    await post('/notify/subscriptions',{endpoint:subscription.endpoint,p256dh:json.keys?.p256dh,auth:json.keys?.auth,label:browserLabel(navigator.userAgent)})
    setEndpoint(subscription.endpoint)
    await devices.reload()
    notify('這個瀏覽器已啟用通知，可以到「通知測試」確認收不收得到')
  })
  const remove=async (device:NotifyDevice) => {
    if (!await ask({title:`移除「${device.label||'這個裝置'}」？`,message:'移除後這個瀏覽器不會再收到通知；之後可以在那個瀏覽器重新啟用。',confirm:'移除',danger:true})) return
    void act(async () => {
      if (device.endpoint===endpoint) {
        const registration=await navigator.serviceWorker.getRegistration('/')
        await (await registration?.pushManager.getSubscription())?.unsubscribe()
        setEndpoint('')
      }
      await api('/notify/subscriptions/'+device.id,{method:'DELETE'})
      await devices.reload()
    })
  }
  const state=unsupported?unsupported
    : permission==='denied'?'這個瀏覽器封鎖了本站的通知：請在網址列左側的網站設定把「通知」改為允許。'
    : mine&&!mine.disabled_at?'這個瀏覽器已啟用通知。'
    : mine?'這個瀏覽器的推播已停用：'+deviceState(mine)+'。按下方按鈕重新啟用。'
    : '這個瀏覽器還沒有啟用通知。'
  return <section className="panel notify-devices" aria-label="這個瀏覽器與裝置">
    {confirmDialog}
    {error&&<p className="notice error" role="alert">{error}</p>}
    <p className={unsupported||permission==='denied'?'notice error':'notice'} role="status">{state}</p>
    <div className="screener-actions">
      <button className="primary" disabled={busy||!!unsupported||permission==='denied'} onClick={()=>void enable()}>{mine&&!mine.disabled_at?'重新登記這個瀏覽器':'在這個瀏覽器啟用通知'}</button>
      <button disabled={busy} onClick={onTest}>通知測試</button>
    </div>
    <ul className="notify-tips">
      <li>每台電腦、每個瀏覽器都要各自啟用一次；最多登記 20 個。</li>
      <li>瀏覽器要在執行中才收得到，分頁可以關掉。Chrome 與 Edge 關閉視窗後仍可在背景執行（設定「關閉後繼續執行背景應用程式」）。</li>
      <li>Windows 的「專注」或「勿擾」會把通知收進通知中心，不會跳出。</li>
      <li>點通知會打開那一則的完整名單。</li>
    </ul>
    <h3>已登記的裝置</h3>
    {items.length?<div className="table-scroll"><table className="notify-runs"><thead><tr><th>裝置</th><th>登記時間</th><th>最近送達</th><th>狀態</th><th/></tr></thead><tbody>
      {items.map(d=><tr key={d.id} className={d.endpoint===endpoint?'selected':''}>
        <td>{d.label||'瀏覽器'}{d.endpoint===endpoint&&<small className="notify-this"> （這個瀏覽器）</small>}</td>
        <td>{timeText(d.created_at)}</td><td>{d.last_success_at?timeText(d.last_success_at):'—'}</td>
        <td className={d.disabled_at||d.failures?'notify-warn':''}>{deviceState(d)}</td>
        <td><button disabled={busy} onClick={()=>void remove(d)}>移除</button></td>
      </tr>)}</tbody></table></div>:<p className="small-note">還沒有登記的裝置。</p>}
  </section>
}

/** 通知測試: sends a test push and follows it to this browser step by step,
 *  so a member sees where it stops: the browser, the site's permission, the
 *  registration, the push service, the arrival (the service worker says so)
 *  and Windows showing it, which only the member can tell. */
function NotifyTest({onDevices}:{onDevices:()=>void}) {
  const browser=useThisBrowser()
  const [sent,setSent]=useState<TestFacts['sent']>(null)
  const [received,setReceived]=useState<TestFacts['received']>(null)
  const [shown,setShown]=useState<TestFacts['shown']>(null)
  const [others,setOthers]=useState<{sent:number;failed:number}|null>(null)
  const steps=testSteps({unsupported:browser.unsupported,permission:browser.permission,device:browser.device,sent,received,shown})
  const ready=steps.slice(0,3).every(step=>step.state==='ok')
  const running=sent==='sending'||received==='waiting'
  const start=async () => {
    const mine=browser.mine
    if (!mine) return
    setSent('sending');setReceived(null);setShown(null);setOthers(null)
    const arrived=new Set<number>()
    let wanted=0,settle:(ok:boolean)=>void=()=>{}
    const arrival=new Promise<boolean>(resolve=>{settle=resolve})
    const listen=(event:MessageEvent)=>{
      if (event.data?.type!=='notify-received') return
      const id=Number(event.data.delivery)||0
      arrived.add(id)
      if (wanted&&id===wanted) settle(true)
    }
    navigator.serviceWorker.addEventListener('message',listen)
    try {
      // The latest service worker, the one that says what it receives.
      const registration=await navigator.serviceWorker.getRegistration('/')
      await registration?.update().catch(()=>{})
      const next=registration?.installing??registration?.waiting
      if (next) await new Promise(resolve=>{
        next.addEventListener('statechange',()=>{if(next.state==='activated'||next.state==='redundant')resolve(null)})
        window.setTimeout(resolve,5000)
      })
      let result:NotifyDelivery
      try {result=await post('/notify/test')} catch (e) {setSent({ok:false,error:(e as Error).message});return}
      const own=result.results?.find(r=>r.subscription===mine.id)
      setOthers({sent:result.sent-(own?.ok?1:0),failed:result.failed-(own&&!own.ok?1:0)})
      setSent(own?{ok:own.ok,error:own.error||(own.status?`回應 ${own.status}`:'')}:{ok:false,error:'這個瀏覽器不在這次的送出名單'})
      void browser.devices.reload()
      if (!own?.ok) return
      wanted=result.id
      if (arrived.has(wanted)) settle(true)
      setReceived('waiting')
      const timer=window.setTimeout(()=>settle(false),receiveSeconds*1000)
      const ok=await arrival
      clearTimeout(timer)
      setReceived(ok?'yes':'timeout')
    } finally {navigator.serviceWorker.removeEventListener('message',listen)}
  }
  // Seen on the screen, it arrived, whatever the service worker said.
  const answer=(seen:'yes'|'no')=>{setShown(seen);if(seen==='yes')setReceived('yes')}
  const asking=(received==='yes'||received==='timeout')&&shown===null
  const passed=steps.every(step=>step.state==='ok')
  const mark={ok:'✓',fail:'✕',wait:'…',todo:'·'}, said={ok:'通過',fail:'未通過',wait:'進行中',todo:'尚未檢查'}
  return <section className="panel notify-test" aria-label="通知測試">
    <p className="notice">送一則「測試通知」到你啟用的瀏覽器，一步一步確認；哪一步沒通過，照那一步的說明處理後再測一次。測試通知會記在「通知紀錄」，不算進今天的通知則數。</p>
    <ol className="notify-test-steps">
      {steps.map(step=><li key={step.label} className={'notify-test-step '+step.state} data-state={step.state}>
        <span className="notify-test-mark" aria-hidden>{mark[step.state]}</span>
        <div><b>{step.label}</b>{step.note&&<p>{step.note}</p>}</div>
        <span className="notify-test-state">{said[step.state]}</span>
      </li>)}
    </ol>
    {asking&&<div className="notify-test-ask" role="group" aria-label="Windows 是否顯示通知">
      <p>畫面右下角有跳出「測試通知」嗎？</p>
      <button onClick={()=>answer('yes')}>有看到</button>
      <button onClick={()=>answer('no')}>沒看到</button>
    </div>}
    {passed&&<p className="notice success" role="status">通知正常：盤中有股票符合條件時，這個瀏覽器會收到推播並顯示成 Windows 通知。</p>}
    {others&&(others.sent>0||others.failed>0)&&<p className="small-note">同時送到你的其他裝置：成功 {others.sent} 個{others.failed>0&&`，失敗 ${others.failed} 個（到「這個瀏覽器與裝置」查看）`}。</p>}
    <div className="screener-actions">
      <button className="primary" disabled={running||!ready} onClick={()=>void start()}>{sent===null?'開始測試':'重新測試'}</button>
      {!ready&&browser.device!==undefined&&<button onClick={onDevices}>到「這個瀏覽器與裝置」</button>}
    </div>
  </section>
}

function History({opened,onOpen,openStock}:{opened:number;onOpen:(id:number)=>void;openStock:(symbol:string,date:string)=>void}) {
  const list=useResource<{items:NotifyDelivery[];today:number}>('/notify/deliveries',30000)
  const catalog=useResource<Row>('/rule-fields')
  const [detail,setDetail]=useState<NotifyDelivery|null>(null),[error,setError]=useState('')
  const fields=(catalog.data?.items||[]) as never
  useEffect(()=>{
    if (!opened) {setDetail(null);return}
    let stale=false
    api<NotifyDelivery>('/notify/deliveries/'+opened).then(d=>{if(!stale){setDetail(d);setError('')}}).catch(e=>{if(!stale)setError((e as Error).message)})
    return ()=>{stale=true}
  },[opened])
  if (!list.data) return <p className={list.error?'notice error':'loading-row'} role="status">{list.error||'載入通知紀錄…'}</p>
  return <section className="panel notify-history" aria-label="通知紀錄">
    <p className="small-note">今天已推播 {list.data.today} 則。紀錄保留 30 天。</p>
    {list.data.items.length?<div className="table-scroll"><table className="notify-runs"><thead><tr><th>時間</th><th>規則</th><th>通知</th><th>檔數</th><th>送達</th><th/></tr></thead><tbody>
      {list.data.items.map(d=><tr key={d.id} className={opened===d.id?'selected':''}>
        <td>{timeText(d.created_at)}</td><td>{d.rule_name}</td><td><b>{d.title}</b><small className="notify-body">{d.body}</small></td>
        <td className="num">{d.count}</td><td>{d.sent+d.failed?`${d.sent}／${d.sent+d.failed}`:'沒有啟用的裝置'}</td>
        <td><button onClick={()=>onOpen(d.id)}>查看</button></td>
      </tr>)}</tbody></table></div>:<p className="small-note">還沒有通知紀錄。</p>}
    {error&&<p className="notice error" role="alert">{error}</p>}
    {detail&&<div className="notify-detail" aria-label="通知內容">
      <h3>{detail.title}</h3>
      <p>{detail.body}</p>
      <p className="small-note">{detail.rule_id?`規則「${detail.rule_name}」`:'測試通知'} · 送出 {timeText(detail.created_at)}{detail.data_at&&` · 報價時間 ${timeText(detail.data_at)}`}</p>
      {!!detail.symbols?.length&&<div className="table-scroll"><table className="notify-listed"><thead><tr><th>代號</th><th>名稱</th><th>價格</th><th>漲跌幅</th><th>觸發時的數值</th></tr></thead><tbody>
        {detail.symbols.map(hit=><tr key={hit.symbol}>
          <td><button className="link" onClick={()=>openStock(hit.symbol,detail.date)}>{hit.symbol}</button></td><td>{hit.name}</td>
          <td className="num">{fmt(hit.close,2)}</td>
          <td className={'num '+((hit.change_rate??0)>0?'up':(hit.change_rate??0)<0?'down':'')}>{hit.change_rate==null?'—':fmt(hit.change_rate*100,2)+'%'}</td>
          <td className="notify-values">{(hit.operands||[]).map((o,i)=><span key={i}>{operandText(o.operand,fields)}：{formatConditionValue(o.value,o.unit)}</span>)}</td>
        </tr>)}</tbody></table></div>}
      {!!detail.results?.length&&<details><summary>各裝置送出結果（{detail.results.length}）</summary><ul className="notify-tips">
        {detail.results.map(r=><li key={r.subscription}>{r.label||'瀏覽器'}：{r.ok?'已送達推播服務':r.error||'失敗'}</li>)}</ul></details>}
    </div>}
  </section>
}
