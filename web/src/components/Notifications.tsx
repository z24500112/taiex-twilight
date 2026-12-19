import {useCallback,useEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import {api,fmt,post,timeText,type Row} from '../api'
import {clean,conditionError,groupRoot,operandText,formatConditionValue,type Condition} from '../conditions'
import {botTokenError,browserLabel,deviceState,draftError,draftOf,fromTemplate,intervals,keyBytes,kindLabels,kinds,missingKinds,newDraft,placeholders,presets,pushSupport,
  receiveSeconds,render,resultLabel,sameDraft,sampleMessage,scanTimes,sortChoices,testSteps,universeOf,webhookError,wire,withUniverse,
  type ChannelList,type NotifyChannel,type NotifyDelivery,type NotifyDevice,type NotifyDraft,type NotifyRule,type TestFacts} from '../notifications'
import {useAuth} from './AuthContext'
import {universeError} from '../pine-notify'
import {ConditionEditor} from './ConditionEditor'
import {useConfirm} from './ConfirmDialog'
import {useResource} from './DataHooks'
import {UniversePicker} from './UniversePicker'
import './PineNotify.css'
import './Notifications.css'

type Tab = 'rules'|'methods'|'test'|'history'
// 通知方式 (user, 2026-12-19: one place for the browsers, Telegram and Discord).
type Method = 'browser'|'telegram'|'discord'
type Counted = {total:number;date:string}

/** 通知設定: rules scanned on the live quotes during the session, the
 *  browsers that take their pushes and what was pushed. The notify worker
 *  scans and pushes; this page keeps the member's choices. */
export default function Notifications({notify,openStock,delivery}:{notify:(text:string)=>void;openStock:(symbol:string,date:string)=>void;delivery:number}) {
  const [tab,setTab]=useState<Tab>(delivery?'history':'rules')
  const [opened,setOpened]=useState(delivery)
  const [method,setMethod]=useState<Method>('browser')
  useEffect(()=>{if(delivery){setTab('history');setOpened(delivery)}},[delivery])
  const tabs:[Tab,string][]=[['rules','通知規則'],['methods','通知方式'],['test','通知測試'],['history','通知紀錄']]
  const openMethod=(m:Method)=>{setMethod(m);setTab('methods')}
  return <>
    <div className="notice notify-intro"><div>
      <p>設定條件與市場範圍，盤中依你選的頻率掃描。股票從不符合變成符合時，把當次新符合的股票合併成一則通知，推播到你啟用的瀏覽器；Windows 上的 Chrome、Edge 會顯示成 Windows 通知。同一條規則、同一檔股票，一天只通知一次。</p>
      <p>盤中把今天到目前為止的價量當作今天的日 K（收盤價＝目前成交價），即時重算均線、布林、KD、MACD 等價量指標；法人、主力、融資融券、財報與事件類欄位取前一交易日。成交量為盤中累計，不含盤後鉅額與零股。</p>
    </div></div>
    <div className="research-tabs notify-tabs" role="tablist" aria-label="通知設定">
      {tabs.map(([id,label])=><button key={id} role="tab" aria-selected={tab===id} className={tab===id?'active':''} onClick={()=>setTab(id)}>{label}</button>)}
    </div>
    {tab==='rules'&&<Rules notify={notify}/>}
    {tab==='methods'&&<Methods method={method} onMethod={setMethod} notify={notify} onTest={()=>setTab('test')}/>}
    {tab==='test'&&<NotifyTest onDevices={()=>openMethod('browser')} onChannels={()=>openMethod('telegram')}/>}
    {tab==='history'&&<History opened={opened} onOpen={setOpened} openStock={openStock}/>}
  </>
}

function Rules({notify}:{notify:(text:string)=>void}) {
  const list=useResource<Row>('/notify/rules',30000)
  // Where the member can be reached, to say which picked channel has nowhere to go.
  const reach=useResource<{items:NotifyDevice[]}>('/notify/subscriptions',60000), channelList=useResource<ChannelList>('/notify/channels',60000)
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

        <h3>送到哪裡</h3>
        <div className="notify-kinds" role="group" aria-label="通知管道">
          {kinds.map(k=><label key={k} className="notify-inline"><input type="checkbox" checked={draft.channels.includes(k)}
            onChange={e=>setDraft({...draft,channels:kinds.filter(x=>x===k?e.target.checked:draft.channels.includes(x))})}/>{kindLabels[k]}</label>)}
        </div>
        {(()=>{
          if (!reach.data||!channelList.data) return null
          const missing=missingKinds(draft.channels,reach.data.items.filter(d=>!d.disabled_at).length,channelList.data.items)
          return missing.length>0&&<p className="small-note notify-warn" role="status">{missing.map(k=>kindLabels[k]).join('、')} 還沒有可用的{missing.length>1?'管道':missing[0]==='browser'?'瀏覽器':'聊天室'}：
            到「通知方式」加入，否則收不到。</p>
        })()}
        <p className="small-note">Telegram 與 Discord 的訊息除了標題與內容，另外附上當次新符合的完整名單（依排序，最多 {channelList.data?.list_max??30} 檔，含價格與漲跌幅）。</p>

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

function Devices({notify,onTest,onChange}:{notify:(text:string)=>void;onTest:()=>void;onChange:()=>void}) {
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
    await devices.reload();onChange()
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
      await devices.reload();onChange()
    })
  }
  const state=unsupported?unsupported
    : permission==='denied'?'這個瀏覽器封鎖了本站的通知：請在網址列左側的網站設定把「通知」改為允許。'
    : mine&&!mine.disabled_at?'這個瀏覽器已啟用通知。'
    : mine?'這個瀏覽器的推播已停用：'+deviceState(mine)+'。按下方按鈕重新啟用。'
    : '這個瀏覽器還沒有啟用通知。'
  const tone=unsupported||permission==='denied'||mine?.disabled_at?'off':mine?'ok':''
  return <section className="panel notify-devices" aria-label="瀏覽器推播">
    {confirmDialog}
    {error&&<p className="notice error" role="alert">{error}</p>}
    <div className={'notify-hero '+tone}>
      <span className="notify-method-icon" aria-hidden>{methodIcons.browser}</span>
      <div><b role="status">{state}</b><p>Windows 上的 Chrome、Edge 會把通知顯示成 Windows 通知；每台電腦、每個瀏覽器各啟用一次，最多 20 個。</p></div>
      <div className="screener-actions">
        <button className="primary" disabled={busy||!!unsupported||permission==='denied'} onClick={()=>void enable()}>{mine&&!mine.disabled_at?'重新登記這個瀏覽器':'在這個瀏覽器啟用通知'}</button>
        <button disabled={busy} onClick={onTest}>通知測試</button>
      </div>
    </div>
    <details className="notify-more">
      <summary>收不到通知時</summary>
      <ul className="notify-tips">
        <li>瀏覽器要在執行中才收得到，分頁可以關掉。Chrome 與 Edge 關閉視窗後仍可在背景執行（設定「關閉後繼續執行背景應用程式」）。</li>
        <li>Windows 的「專注」或「勿擾」會把通知收進通知中心，不會跳出。</li>
        <li>到「通知測試」可以一步一步找出卡在哪裡。</li>
      </ul>
    </details>
    <h3>已登記的裝置</h3>
    {items.length?<ul className="notify-method-list">
      {items.map(d=>{
        const [text,badge]=d.disabled_at?['已停用','failed']:d.failures?[`最近 ${d.failures} 次失敗`,'waiting']:d.last_success_at?['正常','completed']:['尚未送過','']
        return <li key={d.id} data-device={d.id} className={d.endpoint===endpoint?'this':''}>
          <div className="notify-method-main"><b>{d.label||'瀏覽器'}{d.endpoint===endpoint&&<small className="notify-this">（這個瀏覽器）</small>}</b>
            <small>登記於 {timeText(d.created_at)} · 最近送達 {d.last_success_at?timeText(d.last_success_at):'—'}{(d.disabled_at||d.failures)&&d.last_error?` · ${d.last_error}`:''}</small></div>
          <span className={'badge '+badge} title={deviceState(d)}>{text}</span>
          <div className="notify-row-actions"><button disabled={busy} onClick={()=>void remove(d)}>移除</button></div>
        </li>})}</ul>:<p className="small-note">還沒有登記的裝置。</p>}
  </section>
}

/** 通知方式 (user, 2026-12-19): the browsers, Telegram and Discord in one
 *  place. A card for each says at a glance whether it is set up. */
const methodIcons:Record<Method,ReactNode>={
  browser:<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="15" rx="2"/><path d="M3 9h18M8 13h8"/></svg>,
  telegram:<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M21 4 3 11.5l6.5 2.2L12 20l3.4-4.3L20 19z"/><path d="m9.5 13.7 8-6.2"/></svg>,
  discord:<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M4 5h16v11H10l-5 4v-4H4z"/><path d="M8 9.5h8M8 12.5h5"/></svg>,
}
type Reach = {count:number;off:number}
function reachText({count,off}:Reach,unit:string):[string,string] {
  if (!count&&!off) return ['尚未設定','']
  if (!count) return [`${off} 個已停用`,'failed']
  return [off?`${count} 個${unit}，${off} 個停用`:`已啟用 ${count} 個${unit}`,off?'waiting':'completed']
}
function Methods({method,onMethod,notify,onTest}:{method:Method;onMethod:(m:Method)=>void;notify:(text:string)=>void;onTest:()=>void}) {
  const devices=useResource<{items:NotifyDevice[]}>('/notify/subscriptions',30000)
  const channels=useResource<ChannelList>('/notify/channels',30000)
  const reloadDevices=devices.reload, reloadChannels=channels.reload
  const refresh=useCallback(()=>{void reloadDevices();void reloadChannels()},[reloadDevices,reloadChannels])
  const reach=(m:Method):Reach=>{
    const all:{disabled_at:string|null}[]=m==='browser'?devices.data?.items||[]:(channels.data?.items||[]).filter(c=>c.kind===m)
    return {count:all.filter(x=>!x.disabled_at).length,off:all.filter(x=>x.disabled_at).length}
  }
  const methods:[Method,string,string,string][]=[['browser','瀏覽器推播','顯示成 Windows 通知，免安裝','裝置'],
    ['telegram','Telegram','手機即時收到，附完整名單','聊天室'],['discord','Discord','傳到你的頻道，附完整名單','頻道']]
  return <div className="notify-methods">
    <div className="notify-method-cards" role="tablist" aria-label="通知方式">
      {methods.map(([id,label,hint,unit])=>{
        const loaded=id==='browser'?!!devices.data:!!channels.data
        const [text,tone]=loaded?reachText(reach(id),unit):['讀取中…','']
        return <button key={id} type="button" role="tab" id={'notify-method-'+id} aria-label={label} aria-describedby={'notify-method-'+id+'-state'}
          aria-selected={method===id} aria-controls="notify-method-panel" className={'notify-method-card'+(method===id?' active':'')} onClick={()=>onMethod(id)}>
          <span className="notify-method-icon" aria-hidden>{methodIcons[id]}</span>
          <span className="notify-method-text"><b>{label}</b><small>{hint}</small></span>
          <span id={'notify-method-'+id+'-state'} className={'badge '+tone}>{text}</span>
        </button>})}
    </div>
    <div id="notify-method-panel" role="tabpanel" aria-labelledby={'notify-method-'+method}>
      {method==='browser'?<Devices notify={notify} onTest={onTest} onChange={refresh}/>:<Channels key={method} kind={method} notify={notify} onChange={refresh}/>}
    </div>
  </div>
}

/** Telegram or Discord: the member's chats or webhooks. A Telegram chat is
 *  linked through the site's bot (open it, press 開始) or added with the
 *  member's own bot; a Discord webhook is pasted. Tokens and webhook
 *  addresses go to the server once and never come back. */
function Channels({notify,kind,onChange}:{notify:(text:string)=>void;kind:'telegram'|'discord';onChange:()=>void}) {
  const auth=useAuth()
  const admin=auth?.role==='admin'
  const list=useResource<ChannelList>('/notify/channels',30000)
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const [ask,confirmDialog]=useConfirm()
  const [link,setLink]=useState<{code:string;url:string;bot:string}|null>(null)
  const [waiting,setWaiting]=useState('')
  const [botToken,setBotToken]=useState('')
  const [own,setOwn]=useState({token:'',chat:'',label:''})
  const [chats,setChats]=useState<{id:string;title:string;type:string}[]|null>(null)
  const [hook,setHook]=useState({url:'',label:''})
  const [tested,setTested]=useState<Record<number,string>>({})
  const [adminOpen,setAdminOpen]=useState<boolean|null>(null)
  const listReload=list.reload
  const reload=useCallback(async()=>{await listReload();onChange()},[listReload,onChange])
  async function act(work:()=>Promise<void>) {
    setBusy(true);setError('')
    try {await work()} catch (e) {setError((e as Error).message)} finally {setBusy(false)}
  }
  // Waits for the member to press 開始 in Telegram.
  useEffect(()=>{
    if (!link) return
    let stop=false
    const timer=window.setInterval(()=>{void (async()=>{
      try {
        const state=await api<Row>('/notify/channels/telegram/link/'+link.code)
        if (stop) return
        if (state.state==='linked') {setLink(null);setWaiting('');void reload();notify(`已連結「${state.channel.label}」`)}
        else if (state.state==='expired') {setLink(null);setWaiting('連結碼已過期，請重新按「連結 Telegram」。')}
        else setWaiting(state.problem?`等待中…（${state.problem}）`:'等待你在 Telegram 按「開始」…')
      } catch (e) {if(!stop)setWaiting((e as Error).message)}
    })()},2500)
    return ()=>{stop=true;clearInterval(timer)}
  },[link,reload,notify])
  const site=list.data?.site_bot
  const all=list.data?.items||[]
  const items=all.filter(c=>c.kind===kind)
  const full=all.length>=(list.data?.limit??10)
  const startLink=() => act(async () => {
    const made=await post('/notify/channels/telegram/link')
    setLink(made);setWaiting('等待你在 Telegram 按「開始」…')
    window.open(made.url,'_blank','noopener')
  })
  const setBot=() => act(async () => {
    const problem=botTokenError(botToken)
    if (problem) throw Error(problem)
    const bot=await post('/notify/telegram-bot',{token:botToken.trim()},'PUT')
    setBotToken('');await reload();notify(`網站機器人已設定為 @${bot.username}`)
  })
  const removeBot=async () => {
    if (!await ask({title:'移除網站的 Telegram 機器人？',message:'透過網站機器人連結的聊天室會收不到通知，直到重新設定機器人。',confirm:'移除',danger:true})) return
    void act(async()=>{await api('/notify/telegram-bot',{method:'DELETE'});await reload()})
  }
  const readChats=() => act(async () => {
    const problem=botTokenError(own.token)
    if (problem) throw Error(problem)
    const found=await post('/notify/channels/telegram/chats',{token:own.token.trim()})
    setChats(found.chats)
    if (found.chats.length===1) setOwn(o=>({...o,chat:found.chats[0].id}))
    if (!found.chats.length) throw Error(`@${found.bot.username} 還沒收到任何訊息：請先在 Telegram 打開這個機器人並傳一則訊息（群組或頻道請先把機器人加入並發一則訊息），再按一次。`)
  })
  const addOwn=() => act(async () => {
    const problem=botTokenError(own.token)
    if (problem) throw Error(problem)
    if (!own.chat.trim()) throw Error('請選擇或填寫聊天室編號')
    const added=await post('/notify/channels/telegram',{token:own.token.trim(),chat_id:own.chat.trim(),label:own.label.trim()})
    setOwn({token:'',chat:'',label:''});setChats(null);await reload();notify(`已加入「${added.label}」`)
  })
  const addHook=() => act(async () => {
    const problem=webhookError(hook.url)
    if (problem) throw Error(problem)
    const added=await post('/notify/channels/discord',{url:hook.url.trim(),label:hook.label.trim()})
    setHook({url:'',label:''});await reload();notify(`已加入「${added.label}」`)
  })
  const test=(c:NotifyChannel) => act(async () => {
    const d:NotifyDelivery=await post('/notify/channels/'+c.id+'/test')
    const r=d.results?.[0]
    setTested(old=>({...old,[c.id]:r?.ok?'測試訊息已送出':(r?.error||'沒有送出')}))
    await reload()
  })
  const remove=async (c:NotifyChannel) => {
    if (!await ask({title:`移除「${c.label||kindLabels[c.kind]}」？`,message:'移除後這裡不會再收到通知；之後可以重新加入。',confirm:'移除',danger:true})) return
    void act(async()=>{await api('/notify/channels/'+c.id,{method:'DELETE'});await reload()})
  }
  const state=(c:NotifyChannel):[string,string]=>c.disabled_at?['已停用','failed']:c.failures?[`最近 ${c.failures} 次失敗`,'waiting']:c.last_success_at?['正常','completed']:['尚未送過','']
  // The administrator's box starts open until the site has a bot.
  const showAdmin=adminOpen??(!!list.data&&!site?.available)
  const listMax=list.data?.list_max??30
  return <section className="panel notify-devices notify-channels" aria-label={kindLabels[kind]}>
    {confirmDialog}
    {error&&<p className="notice error" role="alert">{error}</p>}
    <p className="small-note notify-lead">{kind==='telegram'
      ?`規則勾選 Telegram 時，新符合的股票會傳到這裡的聊天室，附上完整名單（最多 ${listMax} 檔）。`
      :`規則勾選 Discord 時，新符合的股票會傳到這裡的頻道，附上完整名單（最多 ${listMax} 檔）。`}
      {kind==='telegram'?'機器人權杖':'Webhook 網址'}只保存在伺服器並加密，不會再顯示。</p>
    <h3>{kind==='telegram'?'已加入的聊天室':'已加入的頻道'}</h3>
    {list.data&&!items.length&&<p className="small-note">還沒有加入，請用下方的方式加入。Telegram 與 Discord 合計最多 {list.data.limit} 個。</p>}
    {items.length>0&&<ul className="notify-method-list">{items.map(c=>{
      const [text,badge]=state(c)
      return <li key={c.id} data-channel={c.id}>
        <div className="notify-method-main"><b>{c.label||kindLabels[c.kind]}</b>
          <small>{c.hint} · 最近送達 {c.last_success_at?timeText(c.last_success_at):'—'}{(c.disabled_at||c.failures)&&c.last_error?` · ${c.last_error}`:''}</small></div>
        <span className={'badge '+(tested[c.id]?(tested[c.id]==='測試訊息已送出'?'completed':'failed'):badge)}>{tested[c.id]||text}</span>
        <div className="notify-row-actions"><button disabled={busy} onClick={()=>void test(c)}>送測試訊息</button><button disabled={busy} onClick={()=>void remove(c)}>移除</button></div>
      </li>})}</ul>}

    {kind==='telegram'&&<>
    <h3>加入 Telegram</h3>
    <div className="notify-options">
      <div className="notify-option recommended">
        <span className="notify-option-tag">建議</span>
        <b>用網站的機器人</b>
        {site?.available?<>
          <p>打開 Telegram 的 @{site.username}，按「開始」就完成，不用填任何資料。連結碼 {list.data?.link_minutes??10} 分鐘內有效。</p>
          <div className="screener-actions">
            <button className="primary" disabled={busy||full||!!link} onClick={()=>void startLink()}>連結 Telegram</button>
            {link&&<a className="button" href={link.url} target="_blank" rel="noopener noreferrer">再次打開 @{link.bot}</a>}
            {link&&<button onClick={()=>{setLink(null);setWaiting('')}}>取消</button>}
          </div>
          {waiting&&<p className="small-note notify-waiting" role="status">{link&&<span className="spinner tiny" aria-hidden/>}{waiting}</p>}
        </>:<p>網站的 Telegram 機器人尚未設定{admin?'，請在下方設定':'：請管理員設定，或改用右邊「自己的機器人」'}。</p>}
      </div>
      <div className="notify-option">
        <b>用自己的機器人</b>
        <p>適合送到自己的群組或頻道，或不想用網站的機器人。</p>
        <details className="notify-more">
          <summary>設定自己的機器人</summary>
          <ol className="notify-tips">
            <li>在 Telegram 搜尋 @BotFather，傳「/newbot」建立機器人，複製它給的權杖。</li>
            <li>打開你的機器人傳一則訊息；要送到群組或頻道，先把機器人加入並在那裡發一則訊息。</li>
            <li>貼上權杖按「讀取聊天室」，選擇要接收通知的聊天室。</li>
          </ol>
          <div className="notify-channel-form">
            <label className="notify-field">機器人權杖<input type="password" autoComplete="off" spellCheck={false} value={own.token} placeholder="123456789:AA…" onChange={e=>{setOwn({...own,token:e.target.value});setChats(null)}}/></label>
            <div className="screener-actions"><button disabled={busy||!own.token.trim()} onClick={()=>void readChats()}>讀取聊天室</button></div>
            {chats&&chats.length>0&&<label className="notify-field">聊天室<select value={own.chat} onChange={e=>setOwn({...own,chat:e.target.value})}>
              <option value="">請選擇</option>{chats.map(c=><option key={c.id} value={c.id}>{(c.title||c.id)+'（'+({private:'私人對話',group:'群組',supergroup:'群組',channel:'頻道'} as Row)[c.type]+'）'}</option>)}</select></label>}
            <label className="notify-field">聊天室編號<input value={own.chat} spellCheck={false} placeholder="讀取後自動帶入，也可以自己填" onChange={e=>setOwn({...own,chat:e.target.value})}/></label>
            <label className="notify-field">名稱（選填）<input value={own.label} maxLength={120} onChange={e=>setOwn({...own,label:e.target.value})}/></label>
            <div className="screener-actions"><button className="primary" disabled={busy||full||!own.token.trim()||!own.chat.trim()} onClick={()=>void addOwn()}>加入 Telegram 聊天室</button></div>
          </div>
        </details>
      </div>
    </div>
    {admin&&<details className="notify-admin-bot" aria-label="網站機器人設定" open={showAdmin} onToggle={e=>setAdminOpen(e.currentTarget.open)}>
      <summary>網站機器人設定（只有管理員看得到）{site?.available&&<span className="badge completed">@{site.username}</span>}</summary>
      {site?.available?<p className="small-note">目前是 @{site.username}。要更換時貼上新的權杖。</p>
        :<p className="small-note">在 Telegram 搜尋 @BotFather，傳「/newbot」並依指示命名，把它給的權杖貼在這裡。這個機器人請只給本站使用（不要設定 Webhook，也不要讓其他程式讀取它的訊息）。</p>}
      <div className="notify-channel-form">
        <label className="notify-field">機器人權杖<input type="password" autoComplete="off" spellCheck={false} value={botToken} placeholder="123456789:AA…" onChange={e=>setBotToken(e.target.value)}/></label>
        <div className="screener-actions"><button className="primary" disabled={busy||!botToken.trim()} onClick={()=>void setBot()}>{site?.available?'更換機器人':'設定機器人'}</button>
          {site?.available&&<button className="notify-danger" disabled={busy} onClick={()=>void removeBot()}>移除機器人</button>}</div>
      </div>
    </details>}
    </>}

    {kind==='discord'&&<>
    <h3>加入 Discord 頻道</h3>
    <div className="notify-add-grid">
      <ol className="notify-tips notify-steps">
        <li>在 Discord 對要接收通知的頻道按「編輯頻道」。</li>
        <li>選「整合 › Webhook › 新 Webhook」，可以順便改名字和頭像。</li>
        <li>按「複製 Webhook 網址」，貼到右邊。</li>
      </ol>
      <div className="notify-channel-form">
        <label className="notify-field">Webhook 網址<input type="password" autoComplete="off" spellCheck={false} value={hook.url} placeholder="https://discord.com/api/webhooks/…" onChange={e=>setHook({...hook,url:e.target.value})}/></label>
        <label className="notify-field">名稱（選填）<input value={hook.label} maxLength={120} onChange={e=>setHook({...hook,label:e.target.value})}/></label>
        <div className="screener-actions"><button className="primary" disabled={busy||full||!hook.url.trim()} onClick={()=>void addHook()}>加入 Discord 頻道</button></div>
      </div>
    </div>
    </>}
    {full&&<p className="small-note notify-warn">Telegram 與 Discord 已達 {list.data?.limit} 個上限，請先移除不用的。</p>}
  </section>
}

/** 通知測試: sends a test push and follows it to this browser step by step,
 *  so a member sees where it stops: the browser, the site's permission, the
 *  registration, the push service, the arrival (the service worker says so)
 *  and Windows showing it, which only the member can tell. */
function NotifyTest({onDevices,onChannels}:{onDevices:()=>void;onChannels:()=>void}) {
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
      {!ready&&browser.device!==undefined&&<button onClick={onDevices}>到「通知方式」啟用</button>}
    </div>
    <ChannelTests onChannels={onChannels}/>
  </section>
}

// The member's Telegram chats and Discord webhooks, each with a test message;
// what arrives can only be seen there.
function ChannelTests({onChannels}:{onChannels:()=>void}) {
  const list=useResource<ChannelList>('/notify/channels',0)
  const [results,setResults]=useState<Record<number,{ok:boolean;text:string}|'sending'>>({})
  const test=async (c:NotifyChannel) => {
    setResults(old=>({...old,[c.id]:'sending'}))
    try {
      const d:NotifyDelivery=await post('/notify/channels/'+c.id+'/test')
      const r=d.results?.[0]
      setResults(old=>({...old,[c.id]:r?.ok?{ok:true,text:'已送出：請到 '+kindLabels[c.kind]+' 確認有沒有收到「測試通知」'}:{ok:false,text:r?.error||'沒有送出'}}))
    } catch (e) {setResults(old=>({...old,[c.id]:{ok:false,text:(e as Error).message}}))}
    void list.reload()
  }
  const items=list.data?.items||[]
  return <div className="notify-channel-tests">
    <h3>Telegram 與 Discord</h3>
    {list.data&&!items.length&&<p className="small-note">還沒有加入 Telegram 或 Discord。<button className="link-button" onClick={onChannels}>到「通知方式」加入</button></p>}
    {items.length>0&&<ul className="notify-test-steps">{items.map(c=>{
      const r=results[c.id]
      const state=r==='sending'?'wait':r?(r.ok?'ok':'fail'):c.disabled_at?'fail':'todo'
      return <li key={c.id} className={'notify-test-step '+state} data-state={state} data-channel={c.id}>
        <span className="notify-test-mark" aria-hidden>{({ok:'✓',fail:'✕',wait:'…',todo:'·'})[state]}</span>
        <div><b>{c.label||kindLabels[c.kind]}</b><p>{r==='sending'?'送出中…':r?r.text:c.disabled_at?`已停用：${c.last_error||'連續失敗'}。送測試訊息會重新啟用。`:c.hint}</p></div>
        <button disabled={r==='sending'} onClick={()=>void test(c)}>送測試訊息</button>
      </li>})}</ul>}
  </div>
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
        {detail.results.map(r=><li key={(r.kind??'browser')+':'+(r.subscription??r.channel)}>{resultLabel(r)}：{r.ok?(r.kind&&r.kind!=='browser'?'已送出':'已送達推播服務'):r.error||'失敗'}</li>)}</ul></details>}
    </div>}
  </section>
}
